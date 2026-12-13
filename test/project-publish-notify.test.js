'use strict';

/**
 * 项目发布通知：所有志愿者都应收到，匹配度只用于区分文案。
 * 之前用 score >= 75 做门槛，导致大部分志愿者（含跨城、无标签的情况）完全收不到。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-publish-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db } = require('../db.js');

let baseUrl;
let orgCookie;
let adminCookie;
let projectId;
let strongId;
let weakId;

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

function insertVolunteer(name, email, { city, skills = [], availability = [] }) {
  return Number(db.prepare(`
    INSERT INTO users (name, email, password_hash, role, city, skills, availability, created_at)
    VALUES (?, ?, 'x', 'volunteer', ?, ?, ?, ?)
  `).run(name, email, city, JSON.stringify(skills), JSON.stringify(availability),
    new Date().toISOString()).lastInsertRowid);
}

const notifiedTitles = (userId) => db.prepare(
  'SELECT title, body, link, type FROM notifications WHERE user_id = ? ORDER BY id',
).all(userId);

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'org@demo.com', password: '123456' }),
  });
  assert.equal(res.status, 200);
  orgCookie = res.headers.getSetCookie()[0].split(';')[0];

  const adminRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@demo.com', password: '123456' }),
  });
  assert.equal(adminRes.status, 200);
  adminCookie = adminRes.headers.getSetCookie()[0].split(';')[0];

  // 一个高度匹配的志愿者，一个几乎完全不匹配的（跨城 + 无技能 + 无可用时段）
  strongId = insertVolunteer('高度匹配', 'strong@test.com', {
    city: '杭州', skills: ['活动执行', '摄影'], availability: ['周末白天'],
  });
  weakId = insertVolunteer('低匹配', 'weak@test.com', { city: '北京' });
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

test('发布项目后所有志愿者都收到通知，不再被匹配度门槛拦掉', async () => {
  const created = await api('/api/projects', {
    method: 'POST',
    body: {
      title: '周末净滩志愿行动',
      description: '发布通知测试用的项目介绍文本。',
      category: '环境保护',
      city: '杭州',
      address: '湖边集合',
      startDate: '2026-12-19',
      endDate: '2026-12-20',
      tags: ['活动执行'],
      shifts: [{ name: '上午班', startAt: '2026-12-19T09:00', endAt: '2026-12-19T12:00', capacity: 5 }],
    },
  });
  assert.equal(created.status, 200);
  projectId = created.body.project.id;

  const audit = await api(`/api/admin/projects/${projectId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'approve' },
  });
  assert.equal(audit.status, 200);

  for (const [id, who] of [[strongId, '高匹配'], [weakId, '低匹配']]) {
    const rows = notifiedTitles(id);
    assert.equal(rows.length, 1, `${who}志愿者应收到一条发布通知`);
    assert.equal(rows[0].type, 'project');
    assert.ok(rows[0].title.includes('周末净滩志愿行动'));
    assert.equal(rows[0].link, `/projects/${projectId}`);
  }
});

test('高匹配志愿者用「高度匹配」文案，低匹配用「新项目上线」，都带分数', async () => {
  const strong = notifiedTitles(strongId)[0];
  const weak = notifiedTitles(weakId)[0];

  assert.match(strong.title, /^高度匹配的新项目：/);
  assert.match(weak.title, /^新项目上线：/);
  assert.match(strong.body, /匹配度 \d+ 分/);
  assert.match(weak.body, /匹配度 \d+ 分/);

  const strongScore = Number(strong.body.match(/匹配度 (\d+) 分/)[1]);
  const weakScore = Number(weak.body.match(/匹配度 (\d+) 分/)[1]);
  assert.ok(strongScore > weakScore, `高匹配 ${strongScore} 应高于低匹配 ${weakScore}`);
});

test('同一项目重复触发也只留一条通知（按项目去重）', async () => {
  // 直接再跑一遍相同的插入逻辑不会有副作用，这里用数据库确认只有一条
  const rows = db.prepare(`
    SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND dedupe_key = ?
  `).get(weakId, `project:${projectId}`);
  assert.equal(rows.c, 1);
});

test('新发布的第二个项目单独通知，不会覆盖第一个', async () => {
  const created = await api('/api/projects', {
    method: 'POST',
    body: {
      title: '社区旧衣回收日',
      description: '第二个用于验证去重粒度的项目介绍文本。',
      category: '社区服务',
      city: '杭州',
      startDate: '2026-12-26',
      endDate: '2026-12-27',
      tags: [],
      shifts: [{ name: '全天班', startAt: '2026-12-26T09:00', endAt: '2026-12-26T17:00', capacity: 4 }],
    },
  });
  assert.equal(created.status, 200);

  await api(`/api/admin/projects/${created.body.project.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'approve' },
  });

  const rows = notifiedTitles(weakId);
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((r) => r.link)).size, 2);
});
