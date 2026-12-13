'use strict';

/**
 * 提醒时间窗口集成测试：验证 generateReminders() 里那套
 * "服务开始前 48 小时内、已通过、未签到" 的筛选条件。
 * 时间全部相对"现在"构造，所以任何一天跑都成立。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volunteer-remind-'));
process.env.VOLUNTEER_DB_PATH = path.join(tmpDir, 'test.db');

const { server } = require('../server.js');
const { db } = require('../db.js');

let baseUrl;
let cookie;
let volunteerId;
let organizerId;

// 与服务端一致：本地时区的 "YYYY-MM-DDTHH:mm"
function localISO(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

const hoursLater = (h) => localISO(new Date(Date.now() + h * 3600 * 1000));

// 明天这类"只精确到日"的时间，用它构造跨天但仍然确定的场景
function dateOnlyLater(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function getNotifications() {
  const res = await fetch(`${baseUrl}/api/notifications?page=1&pageSize=50`, {
    headers: { Cookie: cookie },
  });
  assert.equal(res.status, 200);
  return (await res.json()).notifications;
}

const reminderTitles = (list) => list.filter((n) => n.type === 'reminder').map((n) => n.title);

let seq = 0;
const expectedReminders = [];

function addShift(projectId, name, startAt) {
  return Number(db.prepare(`
    INSERT INTO shifts (project_id, name, start_at, end_at, capacity) VALUES (?, ?, ?, ?, 5)
  `).run(projectId, name, startAt, startAt).lastInsertRowid);
}

// 造一个项目 + 排班 + 报名记录，用于验证该报名会不会触发提醒
function createApplication({
  title,
  startAt,
  status = 'approved',
  checkedIn = null,
  shiftName = '上午班',
  extraShift = null,
  noShift = false,
  projectStartDate = null,
}) {
  seq += 1;
  const name = `${title}-${seq}`;
  // 项目日期默认取排班当天，可单独指定，用来构造「项目日期」与「排班时间」不一致的场景
  const projectDate = projectStartDate || startAt.split('T')[0];
  const projectId = Number(db.prepare(`
    INSERT INTO projects (organizer_id, title, description, category, city, address, start_date, end_date, created_at)
    VALUES (?, ?, '', '综合', '杭州', '', ?, ?, ?)
  `).run(organizerId, name, projectDate, projectDate, new Date().toISOString())
    .lastInsertRowid);

  const shiftId = noShift ? null : addShift(projectId, shiftName, startAt);
  if (extraShift) addShift(projectId, extraShift, startAt);

  db.prepare(`
    INSERT INTO applications (project_id, shift_id, user_id, status, created_at, checked_in_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(projectId, shiftId, volunteerId, status, new Date().toISOString(), checkedIn);

  return { projectId, title: name, shiftId };
}

// 该报名应当产生提醒时登记下来，供最后的汇总用例比对
function expectReminder(scenario) {
  expectedReminders.push(`即将开始：${scenario.title}`);
}

async function markRead(id) {
  const res = await fetch(`${baseUrl}/api/notifications/read`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ id }),
  });
  assert.equal(res.status, 200);
  return res.json();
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
  cookie = res.headers.getSetCookie()[0].split(';')[0];

  volunteerId = db.prepare("SELECT id FROM users WHERE email = 'volunteer@demo.com'").get().id;
  organizerId = db.prepare("SELECT id FROM users WHERE email = 'org@demo.com'").get().id;

  // 清掉演示数据里的报名与通知，避免干扰条数断言
  db.prepare('DELETE FROM applications WHERE user_id = ?').run(volunteerId);
  db.prepare('DELETE FROM notifications WHERE user_id = ?').run(volunteerId);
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

test('窗口内：24 小时后的活动会生成提醒，带项目链接与岗位信息', async () => {
  const scenario = createApplication({ title: '窗口内24h', startAt: hoursLater(24) });

  const list = await getNotifications();
  const hit = list.find((n) => n.title === `即将开始：${scenario.title}`);

  assert.ok(hit, '24 小时后的活动应生成提醒');
  assert.equal(hit.type, 'reminder');
  assert.equal(hit.link, `/projects/${scenario.projectId}`);
  assert.match(hit.body, /上午班/);
  assert.equal(hit.read, false);
  expectReminder(scenario);
});

test('窗口边界内：47 小时后的活动仍在 48 小时窗口里', async () => {
  const scenario = createApplication({ title: '窗口内47h', startAt: hoursLater(47) });

  const list = await getNotifications();
  assert.ok(list.some((n) => n.title === `即将开始：${scenario.title}`));
  expectReminder(scenario);
});

test('窗口外：50 小时后的活动不提醒', async () => {
  const scenario = createApplication({ title: '窗口外50h', startAt: hoursLater(50) });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('已过开始时间：start_at 早于当前时间的活动不提醒', async () => {
  const scenario = createApplication({ title: '已开始', startAt: hoursLater(-2) });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('审核未通过：pending 状态的报名在窗口内也不提醒', async () => {
  const scenario = createApplication({
    title: '待审核',
    startAt: hoursLater(12),
    status: 'pending',
  });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('已签到：即使活动在窗口内也不再提醒', async () => {
  const scenario = createApplication({
    title: '已签到',
    startAt: hoursLater(12),
    checkedIn: new Date().toISOString(),
  });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('幂等：重复读取不会重复生成同一条提醒', async () => {
  const scenario = createApplication({ title: '幂等性', startAt: hoursLater(20) });

  const first = await getNotifications();
  const second = await getNotifications();
  const third = await getNotifications();

  const count = (list) => list.filter((n) => n.title === `即将开始：${scenario.title}`).length;
  assert.equal(count(first), 1);
  assert.equal(count(second), 1);
  assert.equal(count(third), 1);

  // 数据库里也只有一条，是真去重而不是页面层过滤
  const rows = db.prepare(`
    SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND title = ?
  `).get(volunteerId, `即将开始：${scenario.title}`);
  assert.equal(rows.c, 1);
  expectReminder(scenario);
});

test('审核被拒：rejected 状态在窗口内也不提醒', async () => {
  const scenario = createApplication({ title: '已拒绝', startAt: hoursLater(8), status: 'rejected' });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('同一项目多个岗位：只提醒被报名的那个岗位，且只一条', async () => {
  const scenario = createApplication({
    title: '多岗位',
    startAt: hoursLater(10),
    shiftName: '上午班',
    extraShift: '下午班',
  });
  expectReminder(scenario);

  const list = await getNotifications();
  const hits = list.filter((n) => n.title === `即将开始：${scenario.title}`);

  assert.equal(hits.length, 1);
  assert.match(hits[0].body, /上午班/);
  assert.ok(!/下午班/.test(hits[0].body), '未被报名的岗位不应出现在提醒里');
});

test('报名没有关联排班（shift_id 为空）：回退到项目开始日期，仍会提醒', async () => {
  const startDate = dateOnlyLater(1);
  const scenario = createApplication({
    title: '无排班',
    startAt: `${startDate}T00:00`,
    noShift: true,
  });
  expectReminder(scenario);

  const list = await getNotifications();
  const hit = list.find((n) => n.title === `即将开始：${scenario.title}`);

  assert.ok(hit, '没有排班的报名也应回退到项目日期提醒');
  assert.match(hit.body, /活动于/);
  assert.ok(!/岗位/.test(hit.body), '没有排班时不应出现岗位描述');
  assert.equal(hit.link, `/projects/${scenario.projectId}`);
});

test('排班被删除后（shift_id 置空）：回退到项目日期继续提醒', async () => {
  const startDate = dateOnlyLater(1);
  const scenario = createApplication({ title: '排班已删', startAt: `${startDate}T00:00` });
  db.prepare('DELETE FROM shifts WHERE id = ?').run(scenario.shiftId);
  expectReminder(scenario);

  const list = await getNotifications();
  const hit = list.find((n) => n.title === `即将开始：${scenario.title}`);

  assert.ok(hit);
  assert.match(hit.body, /活动于/);
});

test('回退口径：项目昨天开始的不再提醒', async () => {
  const scenario = createApplication({
    title: '昨天开始',
    startAt: `${dateOnlyLater(-1)}T00:00`,
    noShift: true,
  });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('回退边界：项目后天开始仍在 48 小时窗口内，重复读取只有一条', async () => {
  const scenario = createApplication({
    title: '后天开始',
    startAt: `${dateOnlyLater(2)}T00:00`,
    noShift: true,
  });
  expectReminder(scenario);

  const first = await getNotifications();
  const second = await getNotifications();
  const count = (list) => list.filter((n) => n.title === `即将开始：${scenario.title}`).length;

  assert.equal(count(first), 1);
  assert.equal(count(second), 1);
});

test('回退边界：项目大后天开始超出 48 小时窗口，不提醒', async () => {
  const scenario = createApplication({
    title: '大后天开始',
    startAt: `${dateOnlyLater(3)}T00:00`,
    noShift: true,
  });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('排班优先：项目日期在窗口内但排班在窗口外，以排班为准不提醒', async () => {
  const scenario = createApplication({
    title: '排班在窗口外',
    startAt: hoursLater(50),
    projectStartDate: dateOnlyLater(1),
  });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('排班优先：排班在窗口内时用岗位文案，时间取排班时刻', async () => {
  const startAt = hoursLater(10);
  const scenario = createApplication({
    title: '排班优先文案',
    startAt,
    projectStartDate: dateOnlyLater(5),
  });
  expectReminder(scenario);

  const list = await getNotifications();
  const hit = list.find((n) => n.title === `即将开始：${scenario.title}`);

  assert.ok(hit);
  assert.match(hit.body, /岗位「上午班」/);
  assert.ok(!/活动于/.test(hit.body), '有排班时不应走回退文案');
  assert.ok(hit.body.includes(startAt.split('T')[1]), '时间应取排班时刻');
});

test('无排班 + 未审核通过：不提醒', async () => {
  const scenario = createApplication({
    title: '无排班待审核',
    startAt: `${dateOnlyLater(1)}T00:00`,
    noShift: true,
    status: 'pending',
  });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('无排班 + 已签到：不提醒', async () => {
  const scenario = createApplication({
    title: '无排班已签到',
    startAt: `${dateOnlyLater(1)}T00:00`,
    noShift: true,
    checkedIn: new Date().toISOString(),
  });

  const list = await getNotifications();
  assert.ok(!list.some((n) => n.title === `即将开始：${scenario.title}`));
});

test('已读的提醒不会被重新生成：再读一次还是同一条', async () => {
  const scenario = createApplication({ title: '已读提醒', startAt: hoursLater(18) });
  expectReminder(scenario);

  const before = await getNotifications();
  const target = before.find((n) => n.title === `即将开始：${scenario.title}`);
  assert.ok(target, '首次读取应生成提醒');

  await markRead(target.id);

  const after = await getNotifications();
  const hits = after.filter((n) => n.title === `即将开始：${scenario.title}`);

  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, target.id);
  assert.equal(hits[0].read, true);
});

test('汇总：提醒条目与「窗口内且满足条件」的报名一一对应', async () => {
  const list = await getNotifications();

  assert.ok(expectedReminders.length > 0, '汇总用例本身要有样本才有效');
  assert.equal(new Set(expectedReminders).size, expectedReminders.length, '登记表不应有重复');
  assert.deepEqual(reminderTitles(list).sort(), [...expectedReminders].sort());
});
