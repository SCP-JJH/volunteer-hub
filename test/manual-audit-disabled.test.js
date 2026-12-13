'use strict';

/**
 * 人工审核关闭（MANUAL_AUDIT=0）时的行为回归：
 * - AI 未驳回的项目发布后自动通过并公开，志愿者可直接报名；
 * - AI 明确驳回的项目仍不可见、不可报名；
 * - 对已自动通过的项目重复走审批接口不会重复通知（幂等）；
 * - /api/meta 暴露 manualAudit=false。
 *
 * 测试内移除 AI 配置，使 reviewProject 走本地规则：不发网络请求、快速且确定。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.MANUAL_AUDIT = '0';
delete process.env.AI_REVIEW_API_KEY;
delete process.env.AI_REVIEW_BASE_URL;
delete process.env.AI_REVIEW_MODEL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-manual-off-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db } = require('../db.js');

let baseUrl;
let orgCookie;
let adminCookie;
let volunteerCookie;
let seq = 0;

async function api(pathname, { method = 'GET', body, cookie } = {}) {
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
  assert.equal(res.status, 200, `${email} 应能登录`);
  return res.headers.getSetCookie()[0].split(';')[0];
}

async function createProject(overrides = {}) {
  seq += 1;
  const res = await api('/api/projects', {
    method: 'POST',
    cookie: orgCookie,
    body: {
      title: `免审测试项目 ${seq}`,
      description: '用于验证关闭人工审核后自动公开的项目介绍文本。',
      category: '环境保护',
      city: '杭州',
      address: '集合点',
      startDate: '2026-12-26',
      endDate: '2026-12-27',
      tags: ['活动执行'],
      shifts: [{ name: '上午班', startAt: '2026-12-26T09:00', endAt: '2026-12-26T12:00', capacity: 5 }],
      ...overrides,
    },
  });
  assert.equal(res.status, 200);
  return res.body.project;
}

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  orgCookie = await login('org@demo.com');
  adminCookie = await login('admin@demo.com');
  volunteerCookie = await login('volunteer@demo.com');
});

after(async () => {
  await new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
  db.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('/api/meta 暴露 manualAudit 为 false', async () => {
  const meta = await api('/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.body.manualAudit, false);
});

test('关闭人工审核后，AI 未驳回的项目自动通过并公开、可报名', async () => {
  const project = await createProject();
  assert.equal(project.auditStatus, 'approved', '应自动通过');

  const list = await api('/api/projects?pageSize=50', { cookie: volunteerCookie });
  assert.equal(list.status, 200);
  assert.ok(list.body.projects.some((p) => p.id === project.id), '应出现在广场');

  const shiftId = db.prepare('SELECT id FROM shifts WHERE project_id = ?').get(project.id).id;
  const apply = await api('/api/applications', {
    method: 'POST',
    cookie: volunteerCookie,
    body: { projectId: project.id, shiftId, message: '' },
  });
  assert.ok(apply.status >= 200 && apply.status < 300, `应报名成功，实际 ${apply.status}`);
});

test('AI 明确驳回的项目仍不可见、不可报名', async () => {
  // 用纯 ASCII 随机串让「项目名称 / 所在城市 / 项目介绍」同时命中本地无意义规则，
  // 触发本地直接驳回（不依赖真实 AI 接口），验证驳回内容不会因关闭人工审核而放行
  const project = await createProject({
    title: 'qzxvbpj',
    city: 'qzxvbpj',
    description: 'qzxvbpjqzx',
  });
  assert.equal(project.auditStatus, 'rejected', '应被 AI 驳回');

  const list = await api('/api/projects?pageSize=50', { cookie: volunteerCookie });
  assert.ok(!list.body.projects.some((p) => p.id === project.id), '驳回项目不应出现在广场');

  const shiftId = db.prepare('SELECT id FROM shifts WHERE project_id = ?').get(project.id).id;
  const apply = await api('/api/applications', {
    method: 'POST',
    cookie: volunteerCookie,
    body: { projectId: project.id, shiftId, message: '' },
  });
  assert.equal(apply.status, 409);
});

test('对已自动通过的项目重复审批不会重复通知（幂等）', async () => {
  const project = await createProject();
  assert.equal(project.auditStatus, 'approved');

  const before = await api('/api/notifications?pageSize=50', { cookie: orgCookie });
  const beforeCount = before.body.notifications.length;

  const again = await api(`/api/admin/projects/${project.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'approve', note: '' },
  });
  assert.equal(again.status, 200);

  const after = await api('/api/notifications?pageSize=50', { cookie: orgCookie });
  assert.equal(after.body.notifications.length, beforeCount, '重复审批不应产生新通知');
});
