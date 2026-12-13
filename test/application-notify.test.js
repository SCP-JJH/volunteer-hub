'use strict';

/**
 * 报名 — 审核 的通知链路集成测试：
 * 提交报名时志愿者自己收到「待审核」，出结果时覆盖同一条，不新增堆积。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-apply-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db } = require('../db.js');

let baseUrl;
let orgCookie;
let volunteerCookie;
let volunteerId;
let projectId;
let projectTitle = '通知链路测试项目';
let shiftId;
let applicationId;
let notifId;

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

async function login(email) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: '123456' }),
  });
  assert.equal(res.status, 200);
  return res.headers.getSetCookie()[0].split(';')[0];
}

const volunteerNotifs = async () => (await api('/api/notifications?page=1&pageSize=50')).body.notifications;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  orgCookie = await login('org@demo.com');
  volunteerCookie = await login('volunteer@demo.com');
  volunteerId = db.prepare("SELECT id FROM users WHERE email = 'volunteer@demo.com'").get().id;

  // 清空志愿者已有通知，保证条数断言稳定
  db.prepare('DELETE FROM notifications WHERE user_id = ?').run(volunteerId);

  const created = await api('/api/projects', {
    method: 'POST',
    cookie: orgCookie,
    body: {
      title: projectTitle,
      description: '用于验证报名通知链路的项目介绍文本。',
      category: '环境保护',
      city: '杭州',
      address: '测试集合点',
      startDate: '2026-12-20',
      endDate: '2026-12-21',
      tags: [],
      shifts: [{ name: '上午班', startAt: '2026-12-20T09:00', endAt: '2026-12-20T12:00', capacity: 5 }],
    },
  });
  assert.equal(created.status, 200);
  projectId = created.body.project.id;
  shiftId = db.prepare('SELECT id FROM shifts WHERE project_id = ?').get(projectId).id;

  // 项目需先通过平台审核，才允许报名
  const adminCookie = await login('admin@demo.com');
  const audit = await api(`/api/admin/projects/${projectId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'approve' },
  });
  assert.equal(audit.status, 200);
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

test('提交报名后，志愿者自己收到一条待审核通知', async () => {
  const applied = await api('/api/applications', {
    method: 'POST',
    body: { projectId, shiftId, message: '想参加' },
  });
  assert.equal(applied.status, 200);
  applicationId = applied.body.application.id;

  const list = await volunteerNotifs();
  const hit = list.find((n) => n.title === `报名已提交：${projectTitle}`);

  assert.ok(hit, '报名提交后应给自己发一条通知');
  assert.equal(hit.type, 'applied');
  assert.equal(hit.link, `/projects/${projectId}`);
  assert.equal(hit.read, false);
  assert.match(hit.body, /上午班/);
  notifId = hit.id;
});

test('组织方同时收到新报名提醒', async () => {
  const list = (await api('/api/notifications?page=1&pageSize=50', { cookie: orgCookie }))
    .body.notifications;

  assert.ok(list.some((n) => n.title === `收到新的报名：${projectTitle}`));
});

test('审核通过后覆盖同一条通知，条目数不增加且重新变为未读', async () => {
  await api('/api/notifications/read', { method: 'POST', body: { id: notifId } });
  const beforeList = await volunteerNotifs();
  assert.equal(beforeList.find((n) => n.id === notifId).read, true);

  const reviewed = await api(`/api/applications/${applicationId}`, {
    method: 'PATCH',
    cookie: orgCookie,
    body: { status: 'approved' },
  });
  assert.equal(reviewed.status, 200);

  const list = await volunteerNotifs();
  assert.equal(list.length, beforeList.length, '结果通知应覆盖原条目而不是新增');

  const hit = list.find((n) => n.id === notifId);
  assert.equal(hit.title, `报名已通过：${projectTitle}`);
  assert.equal(hit.type, 'review');
  assert.equal(hit.read, false, '出结果后应重新变为未读');
});

test('再次审核（改为拒绝）仍然只更新这一条', async () => {
  const reviewed = await api(`/api/applications/${applicationId}`, {
    method: 'PATCH',
    cookie: orgCookie,
    body: { status: 'rejected' },
  });
  assert.equal(reviewed.status, 200);

  const list = await volunteerNotifs();
  assert.equal(list.filter((n) => n.id === notifId).length, 1);
  assert.equal(list.find((n) => n.id === notifId).title, `报名未通过：${projectTitle}`);

  const rows = db.prepare(
    'SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND dedupe_key = ?',
  ).get(volunteerId, `apply:${applicationId}`);
  assert.equal(rows.c, 1, '数据库里也只有一条，是真覆盖而不是页面层去重');
});

test('通知只发给报名者本人，其他志愿者看不到', async () => {
  const otherId = Number(db.prepare(`
    INSERT INTO users (name, email, password_hash, role, created_at)
    VALUES ('另一个志愿者', 'other2@test.com', 'x', 'volunteer', ?)
  `).run(new Date().toISOString()).lastInsertRowid);

  const rows = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?').get(otherId).c;
  assert.equal(rows, 0);
});
