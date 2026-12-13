'use strict';

/**
 * 项目编辑接口集成测试：PATCH /api/projects/:id
 * 重点覆盖"已有人报名"的岗位约束，以及失败时的事务回滚。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-edit-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db } = require('../db.js');

let baseUrl;
let orgCookie;
let volunteerCookie;
let orgId;
let volunteerId;
let projectId;
let shiftIds = [];

async function api(pathname, { method = 'GET', body, cookie = orgCookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function login(email) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: '123456' }),
  });
  assert.equal(res.status, 200);
  return res.headers.getSetCookie()[0].split(';')[0];
}

const getProject = async () => (await api(`/api/projects/${projectId}`)).body.project;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  orgCookie = await login('org@demo.com');
  volunteerCookie = await login('volunteer@demo.com');
  orgId = db.prepare("SELECT id FROM users WHERE email = 'org@demo.com'").get().id;
  volunteerId = db.prepare("SELECT id FROM users WHERE email = 'volunteer@demo.com'").get().id;

  const created = await api('/api/projects', {
    method: 'POST',
    body: {
      title: '编辑测试项目',
      description: '用于验证编辑接口的项目介绍文本。',
      category: '环境保护',
      city: '杭州',
      address: '测试集合点',
      startDate: '2026-12-01',
      endDate: '2026-12-20',
      tags: ['活动执行'],
      shifts: [
        { name: '上午班', startAt: '2026-12-05T09:00', endAt: '2026-12-05T12:00', capacity: 5 },
        { name: '下午班', startAt: '2026-12-06T13:00', endAt: '2026-12-06T17:00', capacity: 5 },
      ],
    },
  });
  assert.equal(created.status, 200);
  projectId = created.body.project.id;
  shiftIds = db.prepare('SELECT id FROM shifts WHERE project_id = ? ORDER BY id').all(projectId)
    .map((r) => r.id);
});

after(async () => {
  await new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
  db.close();
  // Windows 上 WAL 文件可能仍被占用，清理失败不应影响测试结论
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('可以修改基本信息，未提交的字段保持原值', async () => {
  const { status, body } = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: { title: '编辑后的标题', city: '宁波' },
  });

  assert.equal(status, 200);
  assert.equal(body.project.title, '编辑后的标题');
  assert.equal(body.project.city, '宁波');
  assert.equal(body.project.category, '环境保护');
  assert.equal(body.project.startDate, '2026-12-01');
});

test('只传 status 时仍然只切换招募状态', async () => {
  const closed = await api(`/api/projects/${projectId}`, { method: 'PATCH', body: { status: 'closed' } });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.project.status, 'closed');

  const reopened = await api(`/api/projects/${projectId}`, { method: 'PATCH', body: { status: 'open' } });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.project.status, 'open');
});

test('结束日期早于开始日期时拒绝修改', async () => {
  const { status } = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: { startDate: '2026-12-20', endDate: '2026-12-01' },
  });
  assert.equal(status, 400);
});

test('非本项目组织方无权编辑', async () => {
  const res = await fetch(`${baseUrl}/api/projects/${projectId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: volunteerCookie },
    body: JSON.stringify({ title: '越权修改' }),
  });
  assert.equal(res.status, 403);
});

test('岗位名额不能改到低于已报名人数', async () => {
  const now = new Date().toISOString();

  // 造第二个已通过的报名，让该岗位的已报名人数达到 2
  const otherId = Number(db.prepare(`
    INSERT INTO users (name, email, password_hash, role, created_at)
    VALUES ('测试志愿者', 'other@test.com', 'x', 'volunteer', ?)
  `).run(now).lastInsertRowid);

  db.prepare(`
    INSERT INTO applications (project_id, shift_id, user_id, status, created_at)
    VALUES (?, ?, ?, 'approved', ?)
  `).run(projectId, shiftIds[0], volunteerId, now);
  db.prepare(`
    INSERT INTO applications (project_id, shift_id, user_id, status, created_at)
    VALUES (?, ?, ?, 'approved', ?)
  `).run(projectId, shiftIds[0], otherId, now);

  const tooFew = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: {
      shifts: [
        { id: shiftIds[0], name: '上午班', startAt: '2026-12-05T09:00', endAt: '2026-12-05T12:00', capacity: 1 },
      ],
    },
  });

  assert.equal(tooFew.status, 409);
  assert.match(tooFew.body.error, /不能小于该人数/);

  // 名额等于已报名人数是允许的（同时保留另一个岗位，避免误删）
  const exact = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: {
      shifts: [
        { id: shiftIds[0], name: '上午班', startAt: '2026-12-05T09:00', endAt: '2026-12-05T12:00', capacity: 2 },
        { id: shiftIds[1], name: '下午班', startAt: '2026-12-06T13:00', endAt: '2026-12-06T17:00', capacity: 5 },
      ],
    },
  });
  assert.equal(exact.status, 200);

  // 恢复成一条报名，避免影响后续用例
  db.prepare('DELETE FROM applications WHERE user_id = ?').run(otherId);
});

test('已有报名的岗位不能被删除', async () => {
  const { status, body } = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: {
      shifts: [
        { id: shiftIds[1], name: '下午班', startAt: '2026-12-06T13:00', endAt: '2026-12-06T17:00', capacity: 5 },
      ],
    },
  });

  assert.equal(status, 409, JSON.stringify(body));
  assert.match(body.error, /不能删除/);

  const project = await getProject();
  assert.equal(project.shifts.length, 2, '失败的请求不应真的删掉岗位');
});

test('没有报名的岗位可以直接删除', async () => {
  const { status } = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: {
      shifts: [
        { id: shiftIds[0], name: '上午班', startAt: '2026-12-05T09:00', endAt: '2026-12-05T12:00', capacity: 5 },
      ],
    },
  });

  assert.equal(status, 200);
  const project = await getProject();
  assert.equal(project.shifts.length, 1);
  assert.equal(project.shifts[0].name, '上午班');
});

test('可以新增岗位，且不影响已有报名的岗位', async () => {
  const { status } = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: {
      shifts: [
        { id: shiftIds[0], name: '上午班', startAt: '2026-12-05T09:00', endAt: '2026-12-05T12:00', capacity: 5 },
        { name: '夜班', startAt: '2026-12-07T19:00', endAt: '2026-12-07T22:00', capacity: 3 },
      ],
    },
  });

  assert.equal(status, 200);
  const project = await getProject();
  assert.equal(project.shifts.length, 2);
  assert.ok(project.shifts.some((s) => s.name === '夜班' && s.capacity === 3));
  assert.ok(project.shifts.some((s) => s.name === '上午班' && s.taken === 1), '原有报名应仍挂在岗位上');
});

test('任一岗位校验失败时整批回滚，标题不会被改掉', async () => {
  const before = await getProject();

  const { status } = await api(`/api/projects/${projectId}`, {
    method: 'PATCH',
    body: {
      title: '不该生效的标题',
      shifts: [
        { id: shiftIds[0], name: '上午班', startAt: '2026-12-05T09:00', endAt: '2026-12-05T12:00', capacity: 5 },
        { name: '坏岗位', startAt: '2026-12-07T22:00', endAt: '2026-12-07T19:00', capacity: 3 },
      ],
    },
  });

  assert.equal(status, 400);
  const after = await getProject();
  assert.equal(after.title, before.title, '标题应随事务一起回滚');
  assert.equal(after.shifts.length, before.shifts.length, '岗位也不应被改动');
});
