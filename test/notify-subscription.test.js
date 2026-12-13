'use strict';

/**
 * 新项目通知订阅开关：
 * 默认开启；关闭后发布项目不再推送；重新开启后恢复。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-sub-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db, hashPassword } = require('../db.js');

let baseUrl;
let orgCookie;
let adminCookie;
let volunteerCookie;
let volunteerId;
let seq = 0;

async function api(pathname, { method = 'GET', body, cookie = volunteerCookie } = {}) {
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

async function login(email, password = '123456') {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  return res.status === 200 ? res.headers.getSetCookie()[0].split(';')[0] : null;
}

async function publishProject() {
  seq += 1;
  const res = await api('/api/projects', {
    method: 'POST',
    cookie: orgCookie,
    body: {
      title: `订阅测试项目 ${seq}`,
      description: '用于验证订阅开关的项目介绍文本。',
      category: '社区服务',
      city: '杭州',
      startDate: '2026-12-26',
      endDate: '2026-12-27',
      tags: ['活动执行'],
      shifts: [{ name: '上午班', startAt: '2026-12-26T09:00', endAt: '2026-12-26T12:00', capacity: 5 }],
    },
  });
  assert.equal(res.status, 200);
  const projectId = res.body.project.id;

  // 新项目需先过审才会推送给志愿者
  const audit = await api(`/api/admin/projects/${projectId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'approve' },
  });
  assert.equal(audit.status, 200);
  return projectId;
}

const receivedFor = (projectId) => db.prepare(
  "SELECT id, title FROM notifications WHERE user_id = ? AND dedupe_key = ?",
).all(volunteerId, `project:${projectId}`);

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  orgCookie = await login('org@demo.com');
  adminCookie = await login('admin@demo.com');

  volunteerId = Number(db.prepare(`
    INSERT INTO users (name, email, password_hash, role, city, skills, availability, created_at)
    VALUES ('订阅测试', 'sub@test.com', ?, 'volunteer', '杭州', '["活动执行"]', '["周末白天"]', ?)
  `).run(hashPassword('123456'), new Date().toISOString()).lastInsertRowid);

  volunteerCookie = await login('sub@test.com');
  assert.ok(volunteerCookie, '测试志愿者应能登录');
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

test('默认开启订阅：新注册的志愿者能收到发布通知', async () => {
  const me = await api('/api/auth/me');
  assert.equal(me.body.user.notifyNewProjects, true);

  const projectId = await publishProject();
  assert.equal(receivedFor(projectId).length, 1);
});

test('关闭订阅后不再收到新项目通知，接口返回 false', async () => {
  const res = await api('/api/profile', {
    method: 'PATCH',
    body: { notifyNewProjects: false },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.user.notifyNewProjects, false);

  const me = await api('/api/auth/me');
  assert.equal(me.body.user.notifyNewProjects, false);

  const projectId = await publishProject();
  assert.equal(receivedFor(projectId).length, 0, '关闭后不应再收到推送');
});

test('关闭订阅不影响其他志愿者收到通知', async () => {
  const demoId = db.prepare("SELECT id FROM users WHERE email = 'volunteer@demo.com'").get().id;
  const projectId = await publishProject();

  const rows = db.prepare('SELECT id FROM notifications WHERE user_id = ? AND dedupe_key = ?')
    .all(demoId, `project:${projectId}`);
  assert.equal(rows.length, 1, '其他志愿者的订阅状态不应被影响');
});

test('重新开启订阅后恢复推送', async () => {
  const res = await api('/api/profile', { method: 'PATCH', body: { notifyNewProjects: true } });
  assert.equal(res.status, 200);
  assert.equal(res.body.user.notifyNewProjects, true);

  const projectId = await publishProject();
  assert.equal(receivedFor(projectId).length, 1);
});

test('只改订阅开关不会覆盖昵称、城市等资料', async () => {
  await api('/api/profile', { method: 'PATCH', body: { notifyNewProjects: false } });

  const me = await api('/api/auth/me');
  assert.equal(me.body.user.name, '订阅测试');
  assert.equal(me.body.user.city, '杭州');
  assert.deepEqual(me.body.user.skills, ['活动执行']);
});
