'use strict';

/**
 * 通知接口集成测试：真实 HTTP 请求 + 真实 SQLite（临时库）。
 * 验证的是 server.js 里那段 ORDER BY ... LIMIT ? OFFSET ? 的实际行为，
 * 包括未读置顶、跨页边界、越界收敛、权限隔离。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-test-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db } = require('../db.js');

let baseUrl;
let orgCookie;
let volunteerCookie;
let orgId;
let volunteerId;
let idByTitle = {};

function insertNotif(userId, title, createdAt, read = false) {
  const info = db.prepare(`
    INSERT INTO notifications (user_id, type, title, body, link, dedupe_key, read_at, created_at)
    VALUES (?, 'system', ?, '', '', ?, ?, ?)
  `).run(userId, title, `test-${userId}-${title}`, read ? new Date().toISOString() : null, createdAt);
  return Number(info.lastInsertRowid);
}

async function api(pathname, { method = 'GET', body, cookie = orgCookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;

  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await res.json().catch(() => ({}));
  return { status: res.status, body: payload };
}

async function login(email) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: '123456' }),
  });
  assert.equal(res.status, 200, `登录 ${email} 应成功`);
  return res.headers.getSetCookie()[0].split(';')[0];
}

const titles = (list) => list.map((n) => n.title);

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  orgCookie = await login('org@demo.com');
  volunteerCookie = await login('volunteer@demo.com');

  orgId = db.prepare("SELECT id FROM users WHERE email = 'org@demo.com'").get().id;
  volunteerId = db.prepare("SELECT id FROM users WHERE email = 'volunteer@demo.com'").get().id;

  // 清空组织方通知，构造确定的数据：6 条已读（时间更新）+ 10 条未读（时间更早）
  db.prepare('DELETE FROM notifications WHERE user_id = ?').run(orgId);
  for (let i = 1; i <= 6; i += 1) {
    insertNotif(orgId, `已读 ${i}`, new Date(Date.UTC(2026, 2, 1, 10, 0, i)).toISOString(), true);
  }
  for (let i = 1; i <= 10; i += 1) {
    insertNotif(orgId, `未读 ${i}`, new Date(Date.UTC(2026, 0, 1, 10, 0, i)).toISOString(), false);
  }

  idByTitle = Object.fromEntries(
    db.prepare('SELECT id, title FROM notifications WHERE user_id = ?').all(orgId)
      .map((row) => [row.title, row.id]),
  );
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

test('第 1 页：未读全部在前，已读即使时间更新也不得插入', async () => {
  const { status, body } = await api('/api/notifications?page=1&pageSize=8');

  assert.equal(status, 200);
  assert.equal(body.total, 16);
  assert.equal(body.totalPages, 2);
  assert.equal(body.unread, 10);
  assert.deepEqual(titles(body.notifications), [
    '未读 10', '未读 9', '未读 8', '未读 7', '未读 6', '未读 5', '未读 4', '未读 3',
  ]);
  assert.ok(body.notifications.every((n) => n.read === false));
});

test('第 2 页：先补齐剩余未读，再进入已读区且时间倒序', async () => {
  const { body } = await api('/api/notifications?page=2&pageSize=8');

  assert.equal(body.page, 2);
  assert.deepEqual(titles(body.notifications), [
    '未读 2', '未读 1', '已读 6', '已读 5', '已读 4', '已读 3', '已读 2', '已读 1',
  ]);
});

test('跨页边界：标记第 1 页首条已读后，第 1 页末尾会从第 2 页补入一条未读', async () => {
  const before = await api('/api/notifications?page=1&pageSize=8');
  const firstId = before.body.notifications[0].id;
  assert.equal(before.body.notifications.at(-1).title, '未读 3');

  const marked = await api('/api/notifications/read', { method: 'POST', body: { id: firstId } });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.unread, 9);

  const after = await api('/api/notifications?page=1&pageSize=8');

  // 原来第 2 页的「未读 2」被拉到第 1 页末尾，正是前端本地重排覆盖不到的边界
  assert.deepEqual(titles(after.body.notifications), [
    '未读 9', '未读 8', '未读 7', '未读 6', '未读 5', '未读 4', '未读 3', '未读 2',
  ]);
  assert.equal(after.body.unread, 9);
  assert.equal(after.body.total, 16);
});

test('未读筛选：只返回未读，总数按筛选后的口径计算', async () => {
  const page1 = await api('/api/notifications?page=1&pageSize=8&filter=unread');
  assert.equal(page1.body.total, 9);
  assert.equal(page1.body.totalPages, 2);
  assert.ok(page1.body.notifications.every((n) => n.read === false));
  assert.equal(page1.body.notifications.length, 8);

  const page2 = await api('/api/notifications?page=2&pageSize=8&filter=unread');
  assert.deepEqual(titles(page2.body.notifications), ['未读 1']);
});

test('页码越界：page=99 收敛到最后一页而非返回空页', async () => {
  const { body } = await api('/api/notifications?page=99&pageSize=8');
  assert.equal(body.page, 2);
  assert.equal(body.notifications.length, 8);
});

test('分页不重不漏：两页合并正好覆盖全部 16 条且无重复', async () => {
  const page1 = await api('/api/notifications?page=1&pageSize=8');
  const page2 = await api('/api/notifications?page=2&pageSize=8');

  const ids = [...page1.body.notifications, ...page2.body.notifications].map((n) => n.id);
  assert.equal(ids.length, 16);
  assert.equal(new Set(ids).size, 16);
});

test('权限隔离：不能读别人的通知，未登录直接 401', async () => {
  const orgNotifId = idByTitle['未读 9'];

  const forbidden = await api(`/api/notifications/${orgNotifId}`, {
    method: 'DELETE',
    cookie: volunteerCookie,
  });
  assert.equal(forbidden.status, 403);

  const notFound = await api('/api/notifications/999999', { method: 'DELETE' });
  assert.equal(notFound.status, 404);

  const anonymous = await api('/api/notifications', { cookie: null });
  assert.equal(anonymous.status, 401);

  // 志愿者自己的接口看不到组织方的通知
  const mine = await api('/api/notifications?page=1&pageSize=8', { cookie: volunteerCookie });
  assert.equal(mine.status, 200);
  assert.ok(!mine.body.notifications.some((n) => n.title.startsWith('未读 ')));
});

test('删除：总数与未读数同步下降，条目确实消失', async () => {
  const targetId = idByTitle['未读 1'];

  const removed = await api(`/api/notifications/${targetId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.unread, 8);

  const after = await api('/api/notifications?page=1&pageSize=8&filter=unread');
  assert.equal(after.body.total, 8);
  assert.ok(!after.body.notifications.some((n) => n.id === targetId));
});

test('全部标记已读：未读清零，排序切回纯时间倒序', async () => {
  const marked = await api('/api/notifications/read', { method: 'POST', body: { all: true } });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.unread, 0);

  const { body } = await api('/api/notifications?page=1&pageSize=8');
  assert.equal(body.unread, 0);
  assert.equal(body.total, 15);
  assert.deepEqual(titles(body.notifications), [
    '已读 6', '已读 5', '已读 4', '已读 3', '已读 2', '已读 1',
    '未读 10', '未读 9',
  ]);
});

/* ---------------- 追加的边界用例 ---------------- */

test('重复标记同一条已读：幂等，未读数不会被改成负数', async () => {
  const page = await api('/api/notifications?page=1&pageSize=8');
  const id = page.body.notifications[0].id;

  const first = await api('/api/notifications/read', { method: 'POST', body: { id } });
  const second = await api('/api/notifications/read', { method: 'POST', body: { id } });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body.unread, 0);
  assert.equal(second.body.unread, 0);
});

test('pageSize 越界：小于 5 抬到 5，大于 50 压到 50', async () => {
  const tiny = await api('/api/notifications?page=1&pageSize=1');
  assert.equal(tiny.body.pageSize, 5);
  assert.equal(tiny.body.notifications.length, 5);

  const huge = await api('/api/notifications?page=1&pageSize=999');
  assert.equal(huge.body.pageSize, 50);
  assert.equal(huge.body.notifications.length, huge.body.total);
  assert.equal(huge.body.totalPages, 1);
});

test('非法分页参数：page 为 0、负数、非数字时回落到第 1 页', async () => {
  for (const page of ['0', '-3', 'abc']) {
    const { body } = await api(`/api/notifications?page=${page}&pageSize=8`);
    assert.equal(body.page, 1, `page=${page} 应回落到第 1 页`);
    assert.equal(body.notifications.length, 8);
  }
});

test('filter 传非法值时按 all 处理，不会返回空集', async () => {
  const all = await api('/api/notifications?page=1&pageSize=8');
  const weird = await api('/api/notifications?page=1&pageSize=8&filter=%E4%B9%B1%E5%86%99');

  assert.equal(weird.body.total, all.body.total);
  assert.equal(weird.body.notifications.length, all.body.notifications.length);
});

test('删除后再次删除同一 ID 返回 404，不会静默成功', async () => {
  const page = await api('/api/notifications?page=1&pageSize=8');
  const id = page.body.notifications[1].id;

  const first = await api(`/api/notifications/${id}`, { method: 'DELETE' });
  const second = await api(`/api/notifications/${id}`, { method: 'DELETE' });

  assert.equal(first.status, 200);
  assert.equal(second.status, 404);

  const after = await api('/api/notifications?page=1&pageSize=50');
  assert.equal(after.body.total, page.body.total - 1);
  assert.ok(!after.body.notifications.some((n) => n.id === id));
});
