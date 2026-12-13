'use strict';

/**
 * 签到签退时间窗口：
 * 签到可在开始前 30 分钟至服务结束；签退须在服务开始后，且不超过结束后 2 小时。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-attendance-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db } = require('../db.js');

let baseUrl;
let volunteerCookie;
let volunteerId;
let organizerId;
let seq = 0;

function pad(value) {
  return String(value).padStart(2, '0');
}

function localDateTime(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function localDate(date) {
  return localDateTime(date).slice(0, 10);
}

async function api(pathname, { method = 'GET', body } = {}) {
  const headers = { Cookie: volunteerCookie };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function makeApplication({ startOffset, endOffset, checkedIn = false }) {
  seq += 1;
  const start = new Date(Date.now() + startOffset * 60000);
  const end = new Date(Date.now() + endOffset * 60000);
  const createdAt = new Date().toISOString();

  const projectId = Number(db.prepare(`
    INSERT INTO projects (organizer_id, title, description, category, city, address,
      start_date, end_date, tags, status, audit_status, created_at)
    VALUES (?, ?, ?, '社区服务', '杭州', '测试集合点', ?, ?, '[]', 'open', 'approved', ?)
  `).run(organizerId, `考勤窗口测试 ${seq}`, '用于验证签到签退时间窗口的测试项目。',
    localDate(start), localDate(end), createdAt).lastInsertRowid);

  const shiftId = Number(db.prepare(`
    INSERT INTO shifts (project_id, name, start_at, end_at, capacity)
    VALUES (?, '测试岗位', ?, ?, 5)
  `).run(projectId, localDateTime(start), localDateTime(end)).lastInsertRowid);

  const applicationId = Number(db.prepare(`
    INSERT INTO applications (project_id, shift_id, user_id, status, message,
      checked_in_at, hours, created_at)
    VALUES (?, ?, ?, 'approved', '', ?, 0, ?)
  `).run(projectId, shiftId, volunteerId, checkedIn ? createdAt : null, createdAt).lastInsertRowid);

  return { applicationId, projectId };
}

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'volunteer@demo.com', password: '123456' }),
  });
  assert.equal(res.status, 200);
  volunteerCookie = res.headers.getSetCookie()[0].split(';')[0];
  volunteerId = db.prepare("SELECT id FROM users WHERE email = 'volunteer@demo.com'").get().id;
  organizerId = db.prepare("SELECT id FROM users WHERE email = 'org@demo.com'").get().id;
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

test('服务开始前 30 分钟以上不能签到，详情接口也返回不可签到', async () => {
  const { applicationId, projectId } = makeApplication({ startOffset: 120, endOffset: 240 });

  const res = await api(`/api/applications/${applicationId}/checkin`, { method: 'POST' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /未到签到时间/);

  const detail = await api(`/api/projects/${projectId}`);
  assert.equal(detail.body.myApplication.attendance.canCheckIn, false);
  assert.equal(detail.body.myApplication.attendance.canCheckOut, false);
});

test('服务未开始时，即使已有签到记录也不能提前签退', async () => {
  const { applicationId } = makeApplication({ startOffset: 60, endOffset: 120, checkedIn: true });

  const res = await api(`/api/applications/${applicationId}/checkout`, { method: 'POST' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /服务尚未开始/);

  const row = db.prepare('SELECT checked_out_at, hours FROM applications WHERE id = ?').get(applicationId);
  assert.equal(row.checked_out_at, null);
  assert.equal(row.hours, 0);
});

test('服务开始前 30 分钟内可以签到', async () => {
  const { applicationId } = makeApplication({ startOffset: 10, endOffset: 60 });

  const res = await api(`/api/applications/${applicationId}/checkin`, { method: 'POST' });
  assert.equal(res.status, 200);
  assert.ok(res.body.application.checkedInAt);
});

test('服务进行中可以签到并签退', async () => {
  const { applicationId } = makeApplication({ startOffset: -30, endOffset: 60 });

  const checkin = await api(`/api/applications/${applicationId}/checkin`, { method: 'POST' });
  assert.equal(checkin.status, 200);

  const checkout = await api(`/api/applications/${applicationId}/checkout`, { method: 'POST' });
  assert.equal(checkout.status, 200);
  assert.ok(checkout.body.application.checkedOutAt);
  assert.ok(checkout.body.hours >= 0.5);
});

test('服务结束后不能签到', async () => {
  const { applicationId } = makeApplication({ startOffset: -180, endOffset: -60 });

  const res = await api(`/api/applications/${applicationId}/checkin`, { method: 'POST' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /服务已结束/);
});

test('服务结束后两小时内仍可签退', async () => {
  const { applicationId } = makeApplication({ startOffset: -180, endOffset: -60, checkedIn: true });

  const res = await api(`/api/applications/${applicationId}/checkout`, { method: 'POST' });
  assert.equal(res.status, 200);
  assert.ok(res.body.application.checkedOutAt);
});

test('超过服务结束后两小时不能签退，也不会写入时长', async () => {
  const { applicationId, projectId } = makeApplication({ startOffset: -300, endOffset: -240, checkedIn: true });

  const res = await api(`/api/applications/${applicationId}/checkout`, { method: 'POST' });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /超过签退截止时间/);

  const row = db.prepare('SELECT checked_out_at, hours FROM applications WHERE id = ?').get(applicationId);
  assert.equal(row.checked_out_at, null);
  assert.equal(row.hours, 0);

  const detail = await api(`/api/projects/${projectId}`);
  assert.equal(detail.body.myApplication.attendance.canCheckOut, false);
  assert.match(detail.body.myApplication.attendance.checkOutMessage, /超过签退截止时间/);
});
