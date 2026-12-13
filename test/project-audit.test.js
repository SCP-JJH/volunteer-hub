'use strict';

/**
 * 项目审核：新项目默认待审核，广场不可见、不能报名；
 * 审核员通过后公开并推送，驳回时要求填写原因并通知组织方。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-audit-'));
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
      title: `审核测试项目 ${seq}`,
      description: '用于验证审核链路的项目介绍文本。',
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
  // Windows 上 WAL 文件可能仍被占用，清理失败不应影响测试结论
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('新项目默认待审核，不出现在项目广场', async () => {
  const project = await createProject();
  assert.equal(project.auditStatus, 'pending');

  const list = await api('/api/projects?pageSize=50', { cookie: volunteerCookie });
  assert.equal(list.status, 200);
  assert.ok(!list.body.projects.some((p) => p.id === project.id), '待审核项目不应出现在广场');

  const mine = await api('/api/projects?scope=mine', { cookie: orgCookie });
  assert.ok(mine.body.projects.some((p) => p.id === project.id), '组织方自己应能看到');
});

test('待审核项目不能被报名，返回 409', async () => {
  const project = await createProject();
  const shiftId = db.prepare('SELECT id FROM shifts WHERE project_id = ?').get(project.id).id;

  const res = await api('/api/applications', {
    method: 'POST',
    cookie: volunteerCookie,
    body: { projectId: project.id, shiftId, message: '' },
  });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /审核/);
});

test('志愿者看不到待审核项目详情，组织方和审核员可以', async () => {
  const project = await createProject();

  const asVolunteer = await api(`/api/projects/${project.id}`, { cookie: volunteerCookie });
  assert.equal(asVolunteer.status, 403);

  const asOwner = await api(`/api/projects/${project.id}`, { cookie: orgCookie });
  assert.equal(asOwner.status, 200);

  const asAdmin = await api(`/api/projects/${project.id}`, { cookie: adminCookie });
  assert.equal(asAdmin.status, 200);
});

test('审核员待审列表按时间正序，包含新提交的项目', async () => {
  const project = await createProject();
  const res = await api('/api/admin/projects?status=pending', { cookie: adminCookie });

  assert.equal(res.status, 200);
  const ids = res.body.projects.map((p) => p.id);
  assert.ok(ids.includes(project.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), '先提交的排在前面');
});

test('通过后出现在广场、可以报名，并推送订阅了提醒的志愿者', async () => {
  const project = await createProject();
  const shiftId = db.prepare('SELECT id FROM shifts WHERE project_id = ?').get(project.id).id;

  const res = await api(`/api/admin/projects/${project.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'approve' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.project.auditStatus, 'approved');

  const list = await api('/api/projects?pageSize=50', { cookie: volunteerCookie });
  assert.ok(list.body.projects.some((p) => p.id === project.id));

  const apply = await api('/api/applications', {
    method: 'POST',
    cookie: volunteerCookie,
    body: { projectId: project.id, shiftId, message: '' },
  });
  assert.equal(apply.status, 200);

  const demoId = db.prepare("SELECT id FROM users WHERE email = 'volunteer@demo.com'").get().id;
  const pushed = db.prepare('SELECT title FROM notifications WHERE user_id = ? AND dedupe_key = ?')
    .all(demoId, `project:${project.id}`);
  assert.equal(pushed.length, 1, '通过审核后才应推送新项目提醒');

  const orgNotified = db.prepare(`
    SELECT COUNT(*) AS c FROM notifications n JOIN users u ON u.id = n.user_id
    WHERE u.email = 'org@demo.com' AND n.title LIKE ?
  `).get(`项目已通过审核：${project.title}`).c;
  assert.equal(orgNotified, 1);
});

test('驳回必须填写原因，驳回后广场不可见并通知组织方', async () => {
  const project = await createProject();

  const noReason = await api(`/api/admin/projects/${project.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'reject' },
  });
  assert.equal(noReason.status, 400);

  const res = await api(`/api/admin/projects/${project.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'reject', note: '缺少安全预案，请补充后重新提交' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.project.auditStatus, 'rejected');

  const list = await api('/api/projects?pageSize=50', { cookie: volunteerCookie });
  assert.ok(!list.body.projects.some((p) => p.id === project.id));

  const notified = db.prepare(`
    SELECT body FROM notifications n JOIN users u ON u.id = n.user_id
    WHERE u.email = 'org@demo.com' AND n.title = ?
  `).get(`项目未通过审核：${project.title}`);
  assert.ok(notified);
  assert.match(notified.body, /缺少安全预案/);
});

test('只有审核员能调用审核接口，组织方和志愿者都是 403', async () => {
  const project = await createProject();

  for (const cookie of [orgCookie, volunteerCookie]) {
    const res = await api(`/api/admin/projects/${project.id}`, {
      method: 'PATCH',
      cookie,
      body: { action: 'approve' },
    });
    assert.equal(res.status, 403);
  }

  const list = await api('/api/admin/projects', { cookie: orgCookie });
  assert.equal(list.status, 403);

  const still = db.prepare('SELECT audit_status FROM projects WHERE id = ?').get(project.id);
  assert.equal(still.audit_status, 'pending');
});

test('已通过的项目修改内容后重新回到待审核', async () => {
  const project = await createProject();
  await api(`/api/admin/projects/${project.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { action: 'approve' },
  });

  const edited = await api(`/api/projects/${project.id}`, {
    method: 'PATCH',
    cookie: orgCookie,
    body: { title: '改过标题的审核测试项目', description: '修改后的介绍文本，需要重新确认合规性。' },
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.project.auditStatus, 'pending');

  const list = await api('/api/projects?pageSize=50', { cookie: volunteerCookie });
  assert.ok(!list.body.projects.some((p) => p.id === project.id), '改完内容应先下架再复审');
});

test('城市筛选项只包含审核通过的项目', async () => {
  const city = '审核隔离市';
  const project = await createProject({ city });

  const pendingMeta = await api('/api/meta');
  assert.ok(!pendingMeta.body.cities.includes(city), '待审核项目不能污染城市选项');

  await api(`/api/admin/projects/${project.id}`, {
    method: 'PATCH', cookie: adminCookie, body: { action: 'approve' },
  });
  const approvedMeta = await api('/api/meta');
  assert.ok(approvedMeta.body.cities.includes(city), '通过审核后城市应进入筛选项');

  await api(`/api/admin/projects/${project.id}`, {
    method: 'PATCH', cookie: adminCookie, body: { action: 'reject', note: '测试下架' },
  });
  const rejectedMeta = await api('/api/meta');
  assert.ok(!rejectedMeta.body.cities.includes(city), '驳回后城市选项应同步移除');
});
