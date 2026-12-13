'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// 测试可用 VOLUNTEER_DB_PATH 指向临时库，避免污染演示数据
const DB_PATH = process.env.VOLUNTEER_DB_PATH || path.join(DATA_DIR, 'volunteer.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'volunteer',
  city TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  skills TEXT NOT NULL DEFAULT '[]',
  availability TEXT NOT NULL DEFAULT '[]',
  notify_new_projects INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organizer_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '综合',
  city TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  audit_status TEXT NOT NULL DEFAULT 'approved',
  audit_note TEXT NOT NULL DEFAULT '',
  audited_at TEXT,
  ai_status TEXT NOT NULL DEFAULT 'passed',
  ai_note TEXT NOT NULL DEFAULT '',
  ai_reviewed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  shift_id INTEGER REFERENCES shifts(id) ON DELETE SET NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  checked_in_at TEXT,
  checked_out_at TEXT,
  hours REAL NOT NULL DEFAULT 0,
  rating INTEGER,
  feedback TEXT NOT NULL DEFAULT '',
  UNIQUE(project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_app_project ON applications(project_id);
CREATE INDEX IF NOT EXISTS idx_app_user ON applications(user_id);
CREATE INDEX IF NOT EXISTS idx_shift_project ON shifts(project_id);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'system',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_dedupe
  ON notifications(user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
`);

// 老库补列：新增字段用 ALTER 补齐，避免已有数据打不开
const userColumns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userColumns.includes('notify_new_projects')) {
  db.exec('ALTER TABLE users ADD COLUMN notify_new_projects INTEGER NOT NULL DEFAULT 1');
}

// 项目审核字段：老项目默认视为已通过，避免升级后集体下架
const projectColumns = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
if (!projectColumns.includes('audit_status')) {
  db.exec("ALTER TABLE projects ADD COLUMN audit_status TEXT NOT NULL DEFAULT 'approved'");
}
if (!projectColumns.includes('audit_note')) {
  db.exec("ALTER TABLE projects ADD COLUMN audit_note TEXT NOT NULL DEFAULT ''");
}
if (!projectColumns.includes('audited_at')) {
  db.exec('ALTER TABLE projects ADD COLUMN audited_at TEXT');
}
// AI 初审在人工审核之前完成；老项目保留原审核结果，不自动改判
if (!projectColumns.includes('ai_status')) {
  db.exec("ALTER TABLE projects ADD COLUMN ai_status TEXT NOT NULL DEFAULT 'passed'");
}
if (!projectColumns.includes('ai_note')) {
  db.exec("ALTER TABLE projects ADD COLUMN ai_note TEXT NOT NULL DEFAULT ''");
}
if (!projectColumns.includes('ai_reviewed_at')) {
  db.exec('ALTER TABLE projects ADD COLUMN ai_reviewed_at TEXT');
}

// ---------- 工具函数 ----------

function parseJSON(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value == null ? fallback : value;
  } catch {
    return fallback;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(String(password), salt, 64).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(candidate, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 生成本地时区的 "YYYY-MM-DDTHH:mm"，避免 toISOString 造成 8 小时偏移
function localISO(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

function dayOffset(days, hour = 9) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(hour, 0, 0, 0);
  return localISO(d);
}

function dateOnly(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 取最近的第 N 个周末（保证是未来时间），用于生成"周末类"项目的排班
function nextWeekend(weeksAhead = 0, hour = 9, sunday = false) {
  const d = new Date();
  let add = (6 - d.getDay() + 7) % 7;
  if (add === 0) add = 7;
  if (sunday) add += 1;
  add += weeksAhead * 7;
  d.setDate(d.getDate() + add);
  d.setHours(hour, 0, 0, 0);
  return localISO(d);
}

// ---------- 演示数据 ----------

function seedData() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (existing > 0) return;

  const insertUser = db.prepare(`
    INSERT INTO users (name, email, password_hash, role, city, phone, bio, skills, availability, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const createdAt = new Date().toISOString();

  const userSeeds = [
    {
      name: '林小满', email: 'volunteer@demo.com', role: 'volunteer',
      city: '杭州', phone: '13800000001',
      bio: '大四学生，做过校园活动执行和摄影记录，希望能用周末时间做点实在的事。',
      skills: ['活动执行', '摄影', '文案写作'],
      availability: ['周末白天', '工作日晚间'],
    },
    {
      name: '周野', email: 'zhouye@demo.com', role: 'volunteer',
      city: '杭州', phone: '13800000002',
      bio: '户外爱好者，持急救证，有车。',
      skills: ['急救', '活动执行', '驾驶'],
      availability: ['周末白天'],
    },
    {
      name: '陈默', email: 'chenmo@demo.com', role: 'volunteer',
      city: '杭州', phone: '13800000003',
      bio: '后端工程师，业余时间帮公益组织做数据整理和小工具。',
      skills: ['编程', '数据分析', '设计'],
      availability: ['周末全天', '工作日晚间'],
    },
    {
      name: '苏雨', email: 'suyu@demo.com', role: 'volunteer',
      city: '杭州', phone: '13800000004',
      bio: '自由译者，喜欢写人和故事。',
      skills: ['文案写作', '翻译', '摄影'],
      availability: ['工作日白天', '周末白天'],
    },
    {
      name: '何一', email: 'heyi@demo.com', role: 'volunteer',
      city: '上海', phone: '13800000005',
      bio: '小学老师，擅长和孩子打交道，可以线上支持。',
      skills: ['教学', '儿童陪伴', '活动执行'],
      availability: ['周末白天'],
    },
    {
      name: '杭州青禾公益服务中心', email: 'org@demo.com', role: 'organizer',
      city: '杭州', phone: '0571-88880000',
      bio: '扎根杭州的社区公益机构，长期运营环保、助老、儿童阅读三类项目。',
      skills: [], availability: [],
    },
    {
      name: '平台审核员', email: 'admin@demo.com', role: 'admin',
      city: '杭州', phone: '', bio: '负责审核新发布的公益项目，拦截虚假与违规内容。',
      skills: [], availability: [],
    },
  ];

  const ids = {};
  for (const u of userSeeds) {
    const info = insertUser.run(
      u.name, u.email, hashPassword('123456'), u.role, u.city, u.phone, u.bio,
      JSON.stringify(u.skills), JSON.stringify(u.availability), createdAt,
    );
    ids[u.email] = Number(info.lastInsertRowid);
  }

  const orgId = ids['org@demo.com'];

  const insertProject = db.prepare(`
    INSERT INTO projects (organizer_id, title, description, category, city, address, start_date, end_date, tags, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertShift = db.prepare(`
    INSERT INTO shifts (project_id, name, start_at, end_at, capacity) VALUES (?, ?, ?, ?, ?)
  `);

  const projectSeeds = [
    {
      title: '西湖晨间净滩行动',
      description: '沿着西湖西岸步道清理塑料垃圾，按 3 人小组分区作业。现场提供手套、夹子和垃圾袋，主办方会做 15 分钟的垃圾分类讲解。适合想动起来、又希望当天就看到成果的志愿者。',
      category: '环境保护', city: '杭州', address: '西湖区北山街 78 号（断桥集合点）',
      start: nextWeekend(1, 7).slice(0, 10), end: nextWeekend(1, 7).slice(0, 10),
      tags: ['活动执行', '体力劳动', '团队协作'],
      shifts: [
        { name: '周六上午 07:30-11:00', start: nextWeekend(1, 7), end: nextWeekend(1, 11), capacity: 12 },
      ],
    },
    {
      title: '社区老年人智能手机课堂',
      description: '面向社区 60 岁以上老人，一对一教微信视频、医院挂号、防诈骗识别。我们有现成课件，需要的是耐心和愿意重复讲解的人。每场 2 小时，一名志愿者对接 2 位老人。',
      category: '助老服务', city: '杭州', address: '拱墅区米市巷街道文体中心 2 楼',
      start: dateOnly(9), end: dateOnly(23),
      tags: ['教学', '耐心沟通', '活动执行'],
      shifts: [
        { name: '第一场 14:00-16:00', start: dayOffset(9, 14), end: dayOffset(9, 16), capacity: 8 },
        { name: '第二场 14:00-16:00', start: dayOffset(16, 14), end: dayOffset(16, 16), capacity: 8 },
        { name: '第三场 14:00-16:00', start: dayOffset(23, 14), end: dayOffset(23, 16), capacity: 8 },
      ],
    },
    {
      title: '流浪动物救助站周末照护',
      description: '协助救助站完成笼舍清洁、投喂和遛狗，同时拍一组待领养动物的照片用于线上发布。站内有 40 多只猫狗，气味和声音会比较吵，请对动物毛发过敏的同学谨慎报名。',
      category: '动物关怀', city: '杭州', address: '余杭区良渚街道动物救助站',
      start: nextWeekend(0, 9).slice(0, 10), end: nextWeekend(1, 9).slice(0, 10),
      tags: ['动物护理', '摄影', '活动执行'],
      shifts: [
        { name: '本周六 09:00-12:00', start: nextWeekend(0, 9), end: nextWeekend(0, 12), capacity: 6 },
        { name: '本周日 09:00-12:00', start: nextWeekend(0, 9, true), end: nextWeekend(0, 12, true), capacity: 6 },
      ],
    },
    {
      title: '乡村儿童阅读陪伴计划',
      description: '每周六上午到临安的两所乡村小学做阅读陪伴：读绘本、做手工、带一节 40 分钟的分享课。需要能连续参与 4 周以上的志愿者，主办方统一安排车辆。',
      category: '教育助学', city: '杭州', address: '临安区湍口镇中心小学',
      start: nextWeekend(0, 8).slice(0, 10), end: nextWeekend(3, 8).slice(0, 10),
      tags: ['教学', '儿童陪伴', '文案写作'],
      shifts: [
        { name: '第 1 周 周六 08:00-12:00', start: nextWeekend(0, 8), end: nextWeekend(0, 12), capacity: 10 },
        { name: '第 2 周 周六 08:00-12:00', start: nextWeekend(1, 8), end: nextWeekend(1, 12), capacity: 10 },
      ],
    },
    {
      title: '城市马拉松医疗保障志愿队',
      description: '在赛道 5 个医疗点协助医护人员做补给分发、伤员引导和记录。要求持急救证或有医疗背景，赛前需参加一次 2 小时的线上培训。',
      category: '医疗健康', city: '杭州', address: '钱塘江沿岸赛道（集合点另行通知）',
      start: nextWeekend(2, 5, true).slice(0, 10), end: nextWeekend(2, 5, true).slice(0, 10),
      tags: ['急救', '团队协作', '驾驶'],
      shifts: [
        { name: '赛事日 05:30-13:00', start: nextWeekend(2, 5, true), end: nextWeekend(2, 13, true), capacity: 20 },
      ],
    },
    {
      title: '公益摄影展布展志愿',
      description: '协助策展团队完成 120 幅作品的上墙、灯光调试和展签排版。有摄影或设计经验优先，没有也可以做体力活。展期两周，布展两天。',
      category: '文化传播', city: '杭州', address: '西湖区转塘艺术街区 A 馆',
      start: dateOnly(3), end: dateOnly(4),
      tags: ['摄影', '设计', '活动执行'],
      shifts: [
        { name: '布展第一天 10:00-18:00', start: dayOffset(3, 10), end: dayOffset(3, 18), capacity: 8 },
        { name: '布展第二天 10:00-18:00', start: dayOffset(4, 10), end: dayOffset(4, 18), capacity: 8 },
      ],
    },
    {
      title: '社区义诊现场协助',
      description: '（已结束）协助社区义诊完成签到、排队引导、老人陪诊和物资清点。',
      category: '医疗健康', city: '杭州', address: '上城区小营街道社区服务中心',
      start: dateOnly(-20), end: dateOnly(-20),
      tags: ['活动执行', '耐心沟通', '急救'],
      shifts: [
        { name: '义诊日 08:30-15:00', start: dayOffset(-20, 8), end: dayOffset(-20, 15), capacity: 10 },
      ],
      status: 'closed',
    },
  ];

  const projectIds = [];
  for (const p of projectSeeds) {
    const info = insertProject.run(
      orgId, p.title, p.description, p.category, p.city, p.address,
      p.start, p.end, JSON.stringify(p.tags), p.status || 'open', createdAt,
    );
    const pid = Number(info.lastInsertRowid);
    projectIds.push(pid);
    p.shiftIds = p.shifts.map((s) =>
      Number(insertShift.run(pid, s.name, s.start, s.end, s.capacity).lastInsertRowid),
    );
  }

  const insertApp = db.prepare(`
    INSERT INTO applications (project_id, shift_id, user_id, status, message, created_at, checked_in_at, checked_out_at, hours, rating, feedback)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const lin = ids['volunteer@demo.com'];
  const zhou = ids['zhouye@demo.com'];
  const chen = ids['chenmo@demo.com'];
  const su = ids['suyu@demo.com'];
  const he = ids['heyi@demo.com'];

  // 已结束项目：产生真实服务时长，用于证书
  insertApp.run(projectIds[6], projectSeeds[6].shiftIds[0], lin, 'approved', '之前做过义诊引导，熟悉流程。',
    dayOffset(-26, 10), dayOffset(-20, 8), dayOffset(-20, 15), 6.5, 5, '组织方安排很清晰，老人反馈很好。');
  insertApp.run(projectIds[6], projectSeeds[6].shiftIds[0], zhou, 'approved', '',
    dayOffset(-24, 15), dayOffset(-20, 8), dayOffset(-20, 15), 6.5, 5, '流程顺畅。');
  insertApp.run(projectIds[6], projectSeeds[6].shiftIds[0], su, 'approved', '',
    dayOffset(-23, 9), dayOffset(-20, 8), dayOffset(-20, 14), 5.5, 4, '现场稍显拥挤。');

  // 进行中 / 待审核的报名
  insertApp.run(projectIds[0], projectSeeds[0].shiftIds[0], lin, 'approved', '想参与净滩，可以帮忙拍照记录。',
    dayOffset(-2, 11), null, null, 0, null, '');
  insertApp.run(projectIds[0], projectSeeds[0].shiftIds[0], zhou, 'approved', '',
    dayOffset(-1, 9), null, null, 0, null, '');
  insertApp.run(projectIds[0], projectSeeds[0].shiftIds[0], chen, 'pending', '周末有空。',
    dayOffset(-1, 20), null, null, 0, null, '');

  insertApp.run(projectIds[1], projectSeeds[1].shiftIds[0], su, 'pending', '做过两次社区助老，会讲方言。',
    dayOffset(-3, 14), null, null, 0, null, '');
  insertApp.run(projectIds[1], projectSeeds[1].shiftIds[0], he, 'approved', '小学老师，可以从上海过来。',
    dayOffset(-5, 10), null, null, 0, null, '');

  insertApp.run(projectIds[2], projectSeeds[2].shiftIds[0], lin, 'pending', '可以拍照并帮忙清洁。',
    dayOffset(-1, 8), null, null, 0, null, '');
  insertApp.run(projectIds[2], projectSeeds[2].shiftIds[0], su, 'approved', '',
    dayOffset(-4, 16), null, null, 0, null, '');

  insertApp.run(projectIds[3], projectSeeds[3].shiftIds[0], he, 'approved', '教过三年级，可以带分享课。',
    dayOffset(-6, 9), null, null, 0, null, '');
  insertApp.run(projectIds[3], projectSeeds[3].shiftIds[0], su, 'pending', '',
    dayOffset(-2, 21), null, null, 0, null, '');

  insertApp.run(projectIds[4], projectSeeds[4].shiftIds[0], zhou, 'approved', '持急救证。',
    dayOffset(-3, 12), null, null, 0, null, '');

  insertApp.run(projectIds[5], projectSeeds[5].shiftIds[0], chen, 'approved', '做过展览志愿者。',
    dayOffset(-2, 19), null, null, 0, null, '');
  insertApp.run(projectIds[5], projectSeeds[5].shiftIds[1], lin, 'pending', '可以拍照记录布展过程。',
    dayOffset(-1, 13), null, null, 0, null, '');

  const insertNotif = db.prepare(`
    INSERT INTO notifications (user_id, type, title, body, link, dedupe_key, read_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertNotif.run(lin, 'review', '报名已通过：西湖晨间净滩行动',
    '岗位：周六上午 07:30-11:00，请提前 10 分钟到断桥集合点。',
    '/projects/' + projectIds[0], null, null, dayOffset(-2, 11));
  insertNotif.run(lin, 'hours', '服务时长已记录 6.5 小时',
    '「社区义诊现场协助」的签退记录已计入你的志愿时长，可开具证明。',
    '/me', null, dayOffset(-19, 16), dayOffset(-19, 16));
  insertNotif.run(orgId, 'application', '收到新的报名：西湖晨间净滩行动',
    '陈默 报名了「周六上午 07:30-11:00」，等待你的审核。',
    '/projects/' + projectIds[0], null, null, dayOffset(-1, 20));
}

// 审核功能上线后，老库里可能还没有审核员，补一个保证升级后能直接用
function ensureAdmin() {
  const exists = db.prepare("SELECT 1 FROM users WHERE role = 'admin'").get();
  if (exists) return;
  db.prepare(`
    INSERT INTO users (name, email, password_hash, role, city, phone, bio, skills, availability, created_at)
    VALUES (?, ?, ?, 'admin', ?, '', ?, '[]', '[]', ?)
  `).run('平台审核员', 'admin@demo.com', hashPassword('123456'), '杭州',
    '负责审核新发布的公益项目，拦截虚假与违规内容。', new Date().toISOString());
}

// 审核功能上线后，老库里没有审核员时补一个，保证升级即用
function ensureAdmin() {
  const existing = db.prepare("SELECT id, role FROM users WHERE email = 'admin@demo.com'").get();
  if (existing) {
    // 该邮箱被占用但不是审核员（比如被人抢注），直接升为审核员并重置演示密码
    if (existing.role !== 'admin') {
      db.prepare("UPDATE users SET role = 'admin', password_hash = ? WHERE id = ?")
        .run(hashPassword('123456'), existing.id);
    }
    return;
  }
  if (db.prepare("SELECT 1 FROM users WHERE role = 'admin'").get()) return;

  db.prepare(`
    INSERT INTO users (name, email, password_hash, role, city, phone, bio, skills, availability, created_at)
    VALUES (?, ?, ?, 'admin', '杭州', '', ?, '[]', '[]', ?)
  `).run('平台审核员', 'admin@demo.com', hashPassword('123456'),
    '负责审核新发布的公益项目，拦截虚假与违规内容。', new Date().toISOString());
}

// 演示数据一次性写入，放在事务里，避免中途失败留下半套数据
function seed() {
  const existing = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (existing > 0) {
    ensureAdmin();
    return;
  }
  db.exec('BEGIN');
  try {
    seedData();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

seed();

module.exports = {
  db, parseJSON, hashPassword, verifyPassword, localISO, dayOffset,
};
