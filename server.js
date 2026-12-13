'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db, parseJSON, hashPassword, verifyPassword, localISO } = require('./db');
const { scoreProject } = require('./matching');
const { reviewProject } = require('./ai-review');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_DAYS = 7;
// 人工审核开关：默认开启；部署时设 MANUAL_AUDIT=0 即关闭，AI 未驳回的项目会自动通过并公开。
const MANUAL_AUDIT = process.env.MANUAL_AUDIT !== '0';

const CATEGORIES = ['环境保护', '助老服务', '动物关怀', '教育助学', '医疗健康', '文化传播', '社区服务', '线上支持'];
const SKILL_OPTIONS = [
  '活动执行', '摄影', '文案写作', '设计', '教学', '儿童陪伴', '耐心沟通',
  '急救', '驾驶', '编程', '数据分析', '翻译', '动物护理', '体力劳动', '团队协作',
];
const AVAILABILITY_OPTIONS = ['工作日白天', '工作日晚间', '周末白天', '周末晚间', '周末全天'];

// ---------------- 基础工具 ----------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJSON(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function str(value, field, { min = 0, max = 2000, required = true } = {}) {
  const v = value == null ? '' : String(value).trim();
  if (required && !v) throw new HttpError(400, `${field}不能为空`);
  if (v.length < min) throw new HttpError(400, `${field}至少 ${min} 个字符`);
  if (v.length > max) throw new HttpError(400, `${field}最多 ${max} 个字符`);
  return v;
}

function strArray(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((v) => String(v).trim()).filter(Boolean))].slice(0, 20);
}

// ---------------- 用户与鉴权 ----------------

function publicUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    city: row.city || '',
    phone: row.phone || '',
    bio: row.bio || '',
    skills: parseJSON(row.skills, []),
    availability: parseJSON(row.availability, []),
    notifyNewProjects: row.notify_new_projects !== 0,
    createdAt: row.created_at,
  };
}

function findUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function currentUser(req) {
  const token = parseCookies(req.headers.cookie).sid;
  if (!token) return null;
  const session = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!session) return null;
  if (new Date(session.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  const user = findUserById(session.user_id);
  return user ? publicUser(user) : null;
}

function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_DAYS * 864e5);
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, userId, now.toISOString(), expires.toISOString());
  res.setHeader('Set-Cookie',
    `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`);
}

function requireUser(ctx) {
  if (!ctx.user) throw new HttpError(401, '请先登录');
  return ctx.user;
}

function requireRole(ctx, role) {
  const user = requireUser(ctx);
  if (user.role !== role) throw new HttpError(403, '当前账号无权执行该操作');
  return user;
}

// ---------------- 数据序列化 ----------------

function serializeShift(row, taken = 0) {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    startAt: row.start_at,
    endAt: row.end_at,
    capacity: row.capacity,
    taken,
    remaining: Math.max(0, row.capacity - taken),
  };
}

function serializeProject(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category,
    city: row.city,
    address: row.address,
    startDate: row.start_date,
    endDate: row.end_date,
    tags: parseJSON(row.tags, []),
    status: row.status,
    auditStatus: row.audit_status || 'approved',
    auditNote: row.audit_note || '',
    auditedAt: row.audited_at || null,
    aiStatus: row.ai_status || 'passed',
    aiNote: row.ai_note || '',
    aiReviewedAt: row.ai_reviewed_at || null,
    organizerId: row.organizer_id,
    organizerName: row.organizer_name || '',
    shiftCount: row.shift_count || 0,
    capacity: row.capacity || 0,
    applicantCount: row.applicant_count || 0,
    createdAt: row.created_at,
  };
}

const PROJECT_SELECT = `
  SELECT p.*, u.name AS organizer_name,
    (SELECT COUNT(*) FROM shifts s WHERE s.project_id = p.id) AS shift_count,
    (SELECT COALESCE(SUM(s.capacity), 0) FROM shifts s WHERE s.project_id = p.id) AS capacity,
    (SELECT COUNT(*) FROM applications a
      WHERE a.project_id = p.id AND a.status IN ('pending', 'approved')) AS applicant_count
  FROM projects p
  JOIN users u ON u.id = p.organizer_id
`;

function listProjects({ q, category, city, openOnly = true, organizerId, auditStatus = 'approved' } = {}) {
  const where = [];
  const args = [];
  if (openOnly) where.push("p.status = 'open'");
  if (auditStatus) { where.push('p.audit_status = ?'); args.push(auditStatus); }
  if (category) { where.push('p.category = ?'); args.push(category); }
  if (city) { where.push('p.city = ?'); args.push(city); }
  if (organizerId) { where.push('p.organizer_id = ?'); args.push(organizerId); }
  if (q) {
    where.push('(p.title LIKE ? OR p.description LIKE ? OR p.tags LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like);
  }
  const sql = `${PROJECT_SELECT}
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY CASE WHEN p.status = 'open' THEN 0 ELSE 1 END, p.start_date ASC, p.id ASC`;
  return db.prepare(sql).all(...args).map(serializeProject);
}

function shiftsWithOccupancy(projectId) {
  const rows = db.prepare('SELECT * FROM shifts WHERE project_id = ? ORDER BY start_at ASC').all(projectId);
  return rows.map((s) => {
    const taken = db.prepare(
      "SELECT COUNT(*) AS c FROM applications WHERE shift_id = ? AND status IN ('pending', 'approved')",
    ).get(s.id).c;
    return serializeShift(s, taken);
  });
}

function serializeApplication(row, { withUser = false, withProject = false } = {}) {
  const out = {
    id: row.id,
    projectId: row.project_id,
    shiftId: row.shift_id,
    userId: row.user_id,
    status: row.status,
    message: row.message || '',
    createdAt: row.created_at,
    checkedInAt: row.checked_in_at,
    checkedOutAt: row.checked_out_at,
    hours: row.hours || 0,
    rating: row.rating,
    feedback: row.feedback || '',
  };
  if (withProject) {
    out.project = {
      id: row.project_id,
      title: row.project_title,
      category: row.project_category,
      city: row.project_city,
      startDate: row.project_start,
      endDate: row.project_end,
      status: row.project_status,
      organizerName: row.organizer_name || '',
    };
    out.shift = row.shift_name
      ? { id: row.shift_id, name: row.shift_name, startAt: row.shift_start, endAt: row.shift_end }
      : null;
  }
  if (withUser) {
    out.volunteer = {
      id: row.user_id,
      name: row.user_name,
      email: row.user_email,
      city: row.user_city,
      phone: row.user_phone,
      skills: parseJSON(row.user_skills, []),
    };
  }
  return out;
}

// ---------------- 业务查询 ----------------

function volunteerStats(userId) {
  const row = db.prepare(`
    SELECT
      COUNT(*) AS joined,
      COALESCE(SUM(hours), 0) AS hours,
      SUM(CASE WHEN checked_in_at IS NOT NULL THEN 1 ELSE 0 END) AS attended,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
    FROM applications WHERE user_id = ? AND status IN ('pending', 'approved')
  `).get(userId);
  return {
    joinedProjects: row.joined || 0,
    totalHours: Math.round((row.hours || 0) * 10) / 10,
    attended: row.attended || 0,
    pending: row.pending || 0,
  };
}

function preferredCategories(userId) {
  const rows = db.prepare(`
    SELECT DISTINCT p.category FROM applications a
    JOIN projects p ON p.id = a.project_id
    WHERE a.user_id = ? AND a.status IN ('approved')
  `).all(userId);
  return rows.map((r) => r.category);
}

// ---------------- 站内通知 ----------------

function notify(userId, { type = 'system', title, body = '', link = '', dedupeKey = null }) {
  db.prepare(`
    INSERT OR IGNORE INTO notifications
      (user_id, type, title, body, link, dedupe_key, read_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(userId, type, title, body, link, dedupeKey, new Date().toISOString());
}

// 项目开始前 48 小时内的提醒：读取通知时按需生成，用 dedupe_key 保证只提醒一次
// 没有排班（含排班被删除）的报名回退到项目开始日期，避免这类报名永远收不到提醒
function generateReminders(userId) {
  const now = localISO(new Date());
  const soon = localISO(new Date(Date.now() + 48 * 3600 * 1000));
  const rows = db.prepare(`
    SELECT a.id, a.project_id, p.title, s.name AS shift_name,
           COALESCE(s.start_at, p.start_date || 'T00:00') AS start_at
    FROM applications a
    JOIN projects p ON p.id = a.project_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    WHERE a.user_id = ? AND a.status = 'approved' AND a.checked_in_at IS NULL
      AND COALESCE(s.start_at, p.start_date || 'T00:00') >= ?
      AND COALESCE(s.start_at, p.start_date || 'T00:00') <= ?
  `).all(userId, now, soon);

  for (const row of rows) {
    const [date, time] = row.start_at.split('T');
    const [, month, day] = date.split('-');
    const when = `${Number(month)}月${Number(day)}日`;
    notify(userId, {
      type: 'reminder',
      title: `即将开始：${row.title}`,
      body: row.shift_name
        ? `岗位「${row.shift_name}」于 ${when} ${time || ''} 开始，请提前到场并完成签到。`
        : `活动于 ${when} 开始，请提前到场并完成签到。`,
      link: `/projects/${row.project_id}`,
      dedupeKey: `reminder:${row.id}`,
    });
  }
}

function unreadCount(userId) {
  return db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL')
    .get(userId).c;
}

// ---------------- 路由定义 ----------------

const routes = [];

function route(method, pattern, handler, opts = {}) {
  const keys = [];
  const regex = new RegExp(`^${pattern.replace(/:[A-Za-z]+/g, (m) => {
    keys.push(m.slice(1));
    return '([^/]+)';
  })}$`);
  routes.push({ method, regex, keys, handler, public: Boolean(opts.public) });
}

// --- 元数据 ---

route('GET', '/api/meta', async () => {
  // 城市筛选只统计已过审项目，避免驳回内容污染广场筛选项
  const cities = [...new Set(db.prepare(
    "SELECT DISTINCT city FROM projects WHERE audit_status = 'approved'",
  ).all().map((r) => r.city))].filter(Boolean);
  return {
    categories: CATEGORIES,
    cities,
    skills: SKILL_OPTIONS,
    availability: AVAILABILITY_OPTIONS,
    manualAudit: MANUAL_AUDIT,
  };
}, { public: true });

// --- 注册 / 登录 ---

route('POST', '/api/auth/register', async (ctx) => {
  const name = str(ctx.body.name, '昵称', { min: 1, max: 40 });
  const email = str(ctx.body.email, '邮箱', { max: 120 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, '邮箱格式不正确');
  const password = str(ctx.body.password, '密码', { min: 6, max: 64 });
  const role = ctx.body.role === 'organizer' ? 'organizer' : 'volunteer';
  const city = String(ctx.body.city || '').trim().slice(0, 40);
  const skills = strArray(ctx.body.skills);
  const availability = strArray(ctx.body.availability);

  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    throw new HttpError(409, '该邮箱已注册，请直接登录');
  }

  const info = db.prepare(`
    INSERT INTO users (name, email, password_hash, role, city, phone, bio, skills, availability, created_at)
    VALUES (?, ?, ?, ?, ?, '', '', ?, ?, ?)
  `).run(name, email, hashPassword(password), role, city, JSON.stringify(skills),
    JSON.stringify(availability), new Date().toISOString());

  const userId = Number(info.lastInsertRowid);
  createSession(ctx.res, userId);
  return { user: publicUser(findUserById(userId)) };
}, { public: true });

route('POST', '/api/auth/login', async (ctx) => {
  const email = str(ctx.body.email, '邮箱', { max: 120 }).toLowerCase();
  const password = str(ctx.body.password, '密码', { min: 1, max: 64 });
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new HttpError(401, '邮箱或密码不正确');
  }
  createSession(ctx.res, row.id);
  return { user: publicUser(row) };
}, { public: true });

route('POST', '/api/auth/logout', async (ctx) => {
  const token = parseCookies(ctx.req.headers.cookie).sid;
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  ctx.res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  return { ok: true };
}, { public: true });

route('GET', '/api/auth/me', async (ctx) => {
  if (!ctx.user) return { user: null };
  if (ctx.user.role === 'organizer') {
    const pending = db.prepare(`
      SELECT COUNT(*) AS c FROM applications a
      JOIN projects p ON p.id = a.project_id
      WHERE p.organizer_id = ? AND a.status = 'pending'
    `).get(ctx.user.id).c;
    return { user: ctx.user, stats: { pendingApplications: pending } };
  }
  if (ctx.user.role === 'admin') {
    const pending = db.prepare("SELECT COUNT(*) AS c FROM projects WHERE audit_status = 'pending'").get().c;
    return { user: ctx.user, stats: { pendingProjects: pending } };
  }
  return { user: ctx.user, stats: volunteerStats(ctx.user.id) };
}, { public: true });

route('PATCH', '/api/profile', async (ctx) => {
  const user = requireUser(ctx);
  const name = ctx.body.name === undefined ? user.name : str(ctx.body.name, '昵称', { max: 40 });
  const city = ctx.body.city === undefined ? user.city : String(ctx.body.city).trim().slice(0, 40);
  const phone = ctx.body.phone === undefined ? user.phone : String(ctx.body.phone).trim().slice(0, 30);
  const bio = ctx.body.bio === undefined ? user.bio : String(ctx.body.bio).trim().slice(0, 500);
  const skills = ctx.body.skills === undefined ? user.skills : strArray(ctx.body.skills);
  const availability = ctx.body.availability === undefined
    ? user.availability : strArray(ctx.body.availability);
  const notifyNewProjects = ctx.body.notifyNewProjects === undefined
    ? user.notifyNewProjects
    : Boolean(ctx.body.notifyNewProjects);

  db.prepare(`
    UPDATE users SET name = ?, city = ?, phone = ?, bio = ?, skills = ?, availability = ?,
      notify_new_projects = ?
    WHERE id = ?
  `).run(name, city, phone, bio, JSON.stringify(skills), JSON.stringify(availability),
    notifyNewProjects ? 1 : 0, user.id);

  return { user: publicUser(findUserById(user.id)) };
});

// --- 项目 ---

// 审核通过后才推送给订阅了「新项目」的志愿者，待审核内容不外泄
function broadcastNewProject(projectId) {
  const row = db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(projectId);
  if (!row) return;
  const project = serializeProject(row);
  const shifts = db.prepare('SELECT * FROM shifts WHERE project_id = ?').all(projectId);
  const subscribers = db.prepare(
    "SELECT * FROM users WHERE role = 'volunteer' AND notify_new_projects = 1",
  ).all();

  for (const volunteer of subscribers) {
    const match = scoreProject(publicUser(volunteer), project, shifts,
      preferredCategories(volunteer.id));
    const strong = match.score >= 75;
    notify(volunteer.id, {
      type: 'project',
      title: `${strong ? '高度匹配的新项目' : '新项目上线'}：${project.title}`,
      body: `匹配度 ${match.score} 分（${match.label}）· ${project.city || '地点待定'} · ${match.reasons[0] || '欢迎了解详情'}`,
      link: `/projects/${projectId}`,
      dedupeKey: `project:${projectId}`,
    });
  }
}

route('GET', '/api/projects', async (ctx) => {
  const q = (ctx.query.get('q') || '').trim();
  const category = (ctx.query.get('category') || '').trim();
  const city = (ctx.query.get('city') || '').trim();
  const scope = ctx.query.get('scope') || '';
  const includeClosed = ctx.query.get('includeClosed') === '1';

  let organizerId;
  if (scope === 'mine') {
    const user = requireUser(ctx);
    if (user.role !== 'organizer') throw new HttpError(403, '仅组织方可以查看自己的项目');
    organizerId = user.id;
  }

  // 自己的项目连待审核、被驳回的一起返回；广场只展示已通过的
  const projects = listProjects({
    q,
    category,
    city,
    organizerId,
    openOnly: !includeClosed,
    auditStatus: scope === 'mine' ? null : 'approved',
  });

  return { projects };
}, { public: true });

route('GET', '/api/recommendations', async (ctx) => {
  const user = requireRole(ctx, 'volunteer');
  const projects = listProjects({ openOnly: true });
  const prefs = preferredCategories(user.id);
  const appliedIds = new Set(
    db.prepare('SELECT project_id FROM applications WHERE user_id = ?').all(user.id)
      .map((r) => r.project_id),
  );

  const scored = projects
    .filter((p) => p.organizerId !== user.id)
    .map((p) => {
      const shifts = db.prepare('SELECT * FROM shifts WHERE project_id = ?').all(p.id);
      const match = scoreProject(user, p, shifts, prefs);
      return { ...p, match, applied: appliedIds.has(p.id) };
    })
    .sort((a, b) => b.match.score - a.match.score || a.startDate.localeCompare(b.startDate));

  return { projects: scored.slice(0, 10) };
}, { public: false });

route('GET', '/api/projects/:id', async (ctx) => {
  const id = Number(ctx.params.id);
  if (!Number.isInteger(id)) throw new HttpError(400, '项目 ID 不合法');
  const row = db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(id);
  if (!row) throw new HttpError(404, '项目不存在');

  const project = serializeProject(row);
  project.shifts = shiftsWithOccupancy(id);

  const isOwner = ctx.user && ctx.user.id === project.organizerId;
  const isAdmin = ctx.user && ctx.user.role === 'admin';
  if (project.auditStatus !== 'approved' && !isOwner && !isAdmin) {
    throw new HttpError(403, '该项目正在审核中，暂时无法查看');
  }

  let myApplication = null;
  if (ctx.user) {
    const app = db.prepare('SELECT * FROM applications WHERE project_id = ? AND user_id = ?')
      .get(id, ctx.user.id);
    if (app) {
      myApplication = serializeApplication(app);
      myApplication.attendance = attendanceWindow(app);
      const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(app.shift_id);
      if (shift) {
        myApplication.shift = { id: shift.id, name: shift.name, startAt: shift.start_at, endAt: shift.end_at };
      }
    }
    if (ctx.user.role === 'volunteer') {
      const pref = preferredCategories(ctx.user.id);
      project.match = scoreProject(ctx.user, project, project.shifts.map((s) => ({
        start_at: s.startAt,
      })), pref);
    }
  }

  project.applicationCount = db.prepare('SELECT COUNT(*) AS c FROM applications WHERE project_id = ?')
    .get(id).c;

  return { project, myApplication };
}, { public: true });

// AI 初审先于人工审核：明确驳回的不公开。
// 人工审核开启时，通过/存疑的项目进入待审队列；关闭时（MANUAL_AUDIT=0）自动通过并公开。
async function runAIReview(projectId, { resubmitted = false } = {}) {
  const row = db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(projectId);
  if (!row) throw new HttpError(404, '项目不存在');

  const project = serializeProject(row);
  const shifts = db.prepare('SELECT * FROM shifts WHERE project_id = ? ORDER BY start_at ASC').all(projectId);
  const result = await reviewProject(project, shifts);
  const rejected = result.status === 'rejected';
  const autoApproved = !rejected && !MANUAL_AUDIT;
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE projects SET ai_status = ?, ai_note = ?, ai_reviewed_at = ?,
      audit_status = ?, audit_note = ?, audited_at = ?
    WHERE id = ?
  `).run(result.status, result.note, now,
    rejected ? 'rejected' : (autoApproved ? 'approved' : 'pending'),
    rejected ? `AI 初审未通过：${result.note}` : '',
    autoApproved ? now : null, projectId);

  if (rejected) {
    notify(row.organizer_id, {
      type: 'audit',
      title: `AI 初审未通过：${row.title}`,
      body: `${result.note}。请修改项目后重新提交，再次发布前会重新进行 AI 初审。`,
      link: `/projects/${projectId}`,
      dedupeKey: `ai-reject:${projectId}:${Date.now()}`,
    });
  } else if (autoApproved) {
    notify(row.organizer_id, {
      type: 'audit',
      title: `项目已通过：${row.title}`,
      body: '当前已关闭人工审核，AI 初审未发现明显问题，项目已直接公开，志愿者可以报名。',
      link: `/projects/${projectId}`,
      dedupeKey: `audit-auto:${projectId}:${Date.now()}`,
    });
    broadcastNewProject(projectId);
  } else {
    for (const admin of db.prepare("SELECT id FROM users WHERE role = 'admin'").all()) {
      notify(admin.id, {
        type: 'audit',
        title: `${resubmitted ? '待复审项目' : '待审核项目'}：${row.title}`,
        body: `AI 初审${result.status === 'passed' ? '通过' : '建议人工复核'}：${result.note}`,
        link: '/admin',
        dedupeKey: resubmitted ? `audit:edit:${projectId}:${Date.now()}` : `audit:${projectId}`,
      });
    }
  }
}

route('POST', '/api/projects', async (ctx) => {
  const org = requireRole(ctx, 'organizer');
  const title = str(ctx.body.title, '项目名称', { min: 2, max: 80 });
  const description = str(ctx.body.description, '项目介绍', { min: 10, max: 3000 });
  const category = str(ctx.body.category, '项目分类', { max: 20 });
  const city = str(ctx.body.city, '所在城市', { max: 40 });
  const address = ctx.body.address ? String(ctx.body.address).trim().slice(0, 200) : '';
  const startDate = str(ctx.body.startDate, '开始日期', { max: 20 });
  const endDate = str(ctx.body.endDate, '结束日期', { max: 20 });
  const tags = strArray(ctx.body.tags);
  const shifts = Array.isArray(ctx.body.shifts) ? ctx.body.shifts : [];

  if (endDate < startDate) throw new HttpError(400, '结束日期不能早于开始日期');
  if (shifts.length === 0) throw new HttpError(400, '请至少添加一个服务岗位');

  for (const [i, s] of shifts.entries()) {
    str(s.name, `第 ${i + 1} 个岗位名称`, { max: 60 });
    str(s.startAt, `第 ${i + 1} 个岗位开始时间`, { max: 20 });
    str(s.endAt, `第 ${i + 1} 个岗位结束时间`, { max: 20 });
    if (new Date(s.endAt) <= new Date(s.startAt)) {
      throw new HttpError(400, `第 ${i + 1} 个岗位的结束时间必须晚于开始时间`);
    }
    if (!(Number(s.capacity) > 0)) throw new HttpError(400, `第 ${i + 1} 个岗位人数需大于 0`);
  }

  const info = db.prepare(`
    INSERT INTO projects (organizer_id, title, description, category, city, address,
      start_date, end_date, tags, status, audit_status, ai_status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'pending', 'pending', ?)
  `).run(org.id, title, description, category, city, address, startDate, endDate,
    JSON.stringify(tags), new Date().toISOString());

  const projectId = Number(info.lastInsertRowid);
  const insertShift = db.prepare(
    'INSERT INTO shifts (project_id, name, start_at, end_at, capacity) VALUES (?, ?, ?, ?, ?)',
  );
  for (const s of shifts) {
    insertShift.run(projectId, String(s.name).trim(), s.startAt, s.endAt, Number(s.capacity));
  }

  await runAIReview(projectId);
  const row = db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(projectId);
  return { project: serializeProject(row) };
});

route('PATCH', '/api/projects/:id', async (ctx) => {
  const org = requireRole(ctx, 'organizer');
  const id = Number(ctx.params.id);
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, '项目不存在');
  if (row.organizer_id !== org.id) throw new HttpError(403, '只能管理自己发布的项目');

  const body = ctx.body || {};
  const editFields = ['title', 'description', 'category', 'city', 'address', 'startDate', 'endDate', 'tags', 'shifts'];
  const editsContent = editFields.some((k) => body[k] !== undefined);

  // 只传 status 时走原来的开关逻辑
  if (!editsContent) {
    if (!['open', 'closed'].includes(body.status)) throw new HttpError(400, '状态只能是 open 或 closed');
    db.prepare('UPDATE projects SET status = ? WHERE id = ?').run(body.status, id);
    const updated = db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(id);
    return { project: serializeProject(updated) };
  }

  const title = body.title === undefined ? row.title : str(body.title, '项目名称', { min: 2, max: 80 });
  const description = body.description === undefined
    ? row.description
    : str(body.description, '项目介绍', { min: 10, max: 3000 });
  const category = body.category === undefined ? row.category : str(body.category, '项目分类', { max: 20 });
  const city = body.city === undefined ? row.city : str(body.city, '所在城市', { max: 40 });
  const address = body.address === undefined ? row.address : String(body.address || '').trim().slice(0, 200);
  const startDate = body.startDate === undefined ? row.start_date : str(body.startDate, '开始日期', { max: 20 });
  const endDate = body.endDate === undefined ? row.end_date : str(body.endDate, '结束日期', { max: 20 });
  const tags = body.tags === undefined ? parseJSON(row.tags, []) : strArray(body.tags);
  const status = body.status === undefined ? row.status : body.status;

  if (!['open', 'closed'].includes(status)) throw new HttpError(400, '状态只能是 open 或 closed');
  if (endDate < startDate) throw new HttpError(400, '结束日期不能早于开始日期');
  if (body.shifts !== undefined && (!Array.isArray(body.shifts) || body.shifts.length === 0)) {
    throw new HttpError(400, '请至少保留一个服务岗位');
  }

  db.exec('BEGIN');
  try {
    db.prepare(`
      UPDATE projects SET title = ?, description = ?, category = ?, city = ?, address = ?,
        start_date = ?, end_date = ?, tags = ?, status = ?
      WHERE id = ?
    `).run(title, description, category, city, address, startDate, endDate,
      JSON.stringify(tags), status, id);

    if (body.shifts !== undefined) {
      const existing = db.prepare('SELECT * FROM shifts WHERE project_id = ?').all(id);
      const keptIds = new Set();

      for (const [i, s] of body.shifts.entries()) {
        const label = `第 ${i + 1} 个岗位`;
        const name = str(s.name, `${label}名称`, { max: 60 });
        const startAt = str(s.startAt, `${label}开始时间`, { max: 20 });
        const endAt = str(s.endAt, `${label}结束时间`, { max: 20 });
        if (new Date(endAt) <= new Date(startAt)) {
          throw new HttpError(400, `${label}的结束时间必须晚于开始时间`);
        }
        const capacity = Number(s.capacity);
        if (!(capacity > 0)) throw new HttpError(400, `${label}人数需大于 0`);

        if (s.id != null) {
          const shiftId = Number(s.id);
          const current = existing.find((x) => x.id === shiftId);
          if (!current) throw new HttpError(400, `${label}不属于该项目`);
          const taken = db.prepare(
            "SELECT COUNT(*) AS c FROM applications WHERE shift_id = ? AND status IN ('pending', 'approved')",
          ).get(shiftId).c;
          if (capacity < taken) {
            throw new HttpError(409, `${label}已有 ${taken} 人报名，名额不能小于该人数`);
          }
          db.prepare('UPDATE shifts SET name = ?, start_at = ?, end_at = ?, capacity = ? WHERE id = ?')
            .run(name, startAt, endAt, capacity, shiftId);
          keptIds.add(shiftId);
        } else {
          const info = db.prepare(
            'INSERT INTO shifts (project_id, name, start_at, end_at, capacity) VALUES (?, ?, ?, ?, ?)',
          ).run(id, name, startAt, endAt, capacity);
          keptIds.add(Number(info.lastInsertRowid));
        }
      }

      // 被移除的岗位：已有报名的不能直接删，避免报名记录失去岗位信息
      for (const s of existing) {
        if (keptIds.has(s.id)) continue;
        const used = db.prepare('SELECT COUNT(*) AS c FROM applications WHERE shift_id = ?').get(s.id).c;
        if (used > 0) throw new HttpError(409, `岗位「${s.name}」已有 ${used} 人报名，不能删除`);
        db.prepare('DELETE FROM shifts WHERE id = ?').run(s.id);
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // 每次内容修改都重新经过 AI 初审，已被驳回的项目也可通过修改重新提交
  await runAIReview(id, { resubmitted: row.audit_status !== 'pending' });
  const updated = db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(id);
  return { project: serializeProject(updated) };
});

// --- 平台审核 ---

route('GET', '/api/admin/projects', async (ctx) => {
  requireRole(ctx, 'admin');
  const status = ['pending', 'approved', 'rejected'].includes(ctx.query.get('status'))
    ? ctx.query.get('status')
    : 'pending';

  const rows = db.prepare(`${PROJECT_SELECT} WHERE p.audit_status = ?
    ORDER BY p.created_at ASC, p.id ASC`).all(status);
  return { projects: rows.map(serializeProject), status };
});

route('PATCH', '/api/admin/projects/:id', async (ctx) => {
  const admin = requireRole(ctx, 'admin');
  const id = Number(ctx.params.id);
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, '项目不存在');
  if (row.ai_status === 'rejected') {
    throw new HttpError(409, 'AI 初审未通过，请组织方修改后重新提交');
  }
  if (row.ai_status === 'pending') {
    throw new HttpError(409, 'AI 初审尚未完成，暂时不能进行人工审核');
  }

  const action = ctx.body.action;
  if (!['approve', 'reject'].includes(action)) {
    throw new HttpError(400, '操作只能是 approve 或 reject');
  }
  const note = String(ctx.body.note || '').trim().slice(0, 300);
  if (action === 'reject' && !note) throw new HttpError(400, '驳回时必须填写原因');

  const alreadyApproved = row.audit_status === 'approved';
  const auditStatus = action === 'approve' ? 'approved' : 'rejected';
  db.prepare('UPDATE projects SET audit_status = ?, audit_note = ?, audited_at = ? WHERE id = ?')
    .run(auditStatus, note, new Date().toISOString(), id);

  if (action === 'approve') {
    // 幂等：已是通过状态时不再重复通知与广播，避免重复推送
    if (!alreadyApproved) {
      notify(row.organizer_id, {
        type: 'audit',
        title: `项目已通过审核：${row.title}`,
        body: '项目已出现在项目广场，志愿者可以报名了。',
        link: `/projects/${id}`,
        dedupeKey: `audit-result:${id}:${Date.now()}`,
      });
      broadcastNewProject(id);
    }
  } else {
    notify(row.organizer_id, {
      type: 'audit',
      title: `项目未通过审核：${row.title}`,
      body: `原因：${note}。修改后可以重新提交审核。`,
      link: `/projects/${id}`,
      dedupeKey: `audit-result:${id}:${Date.now()}`,
    });
  }

  const updated = db.prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(id);
  return { project: serializeProject(updated), reviewer: admin.name };
});

// --- 报名与审核 ---

route('POST', '/api/applications', async (ctx) => {
  const user = requireRole(ctx, 'volunteer');
  const projectId = Number(ctx.body.projectId);
  const shiftId = ctx.body.shiftId == null ? null : Number(ctx.body.shiftId);
  const message = String(ctx.body.message || '').trim().slice(0, 300);

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new HttpError(404, '项目不存在');
  if (project.audit_status !== 'approved') {
    throw new HttpError(409, '项目尚未通过审核，暂时不能报名');
  }
  if (project.status !== 'open') throw new HttpError(409, '该项目已停止招募');

  let shift = null;
  if (shiftId != null) {
    shift = db.prepare('SELECT * FROM shifts WHERE id = ? AND project_id = ?').get(shiftId, projectId);
    if (!shift) throw new HttpError(400, '岗位与项目不匹配');
    const taken = db.prepare(
      "SELECT COUNT(*) AS c FROM applications WHERE shift_id = ? AND status IN ('pending', 'approved')",
    ).get(shiftId).c;
    if (taken >= shift.capacity) throw new HttpError(409, '该岗位名额已满，请选择其他场次');
  }

  if (db.prepare('SELECT id FROM applications WHERE project_id = ? AND user_id = ?')
    .get(projectId, user.id)) {
    throw new HttpError(409, '你已报名过该项目，请勿重复提交');
  }

  const info = db.prepare(`
    INSERT INTO applications (project_id, shift_id, user_id, status, message, created_at)
    VALUES (?, ?, ?, 'pending', ?, ?)
  `).run(projectId, shiftId, user.id, message, new Date().toISOString());
  const applicationId = Number(info.lastInsertRowid);

  // 报名成功后给志愿者自己也留一条，消息中心里能直接看到「待审核」
  notify(user.id, {
    type: 'applied',
    title: `报名已提交：${project.title}`,
    body: `${shift ? `岗位「${shift.name}」` : '未指定岗位'}，等待组织方审核，结果会在这里通知你。`,
    link: `/projects/${projectId}`,
    dedupeKey: `apply:${applicationId}`,
  });

  notify(project.organizer_id, {
    type: 'application',
    title: `收到新的报名：${project.title}`,
    body: `${user.name} 报名了「${shift ? shift.name : '未指定岗位'}」，等待你的审核。`,
    link: `/projects/${projectId}`,
  });

  const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(applicationId);
  return { application: serializeApplication(app) };
});

route('GET', '/api/applications/mine', async (ctx) => {
  const user = requireUser(ctx);
  const rows = db.prepare(`
    SELECT a.*, p.title AS project_title, p.category AS project_category, p.city AS project_city,
           p.start_date AS project_start, p.end_date AS project_end, p.status AS project_status,
           s.name AS shift_name, s.start_at AS shift_start, s.end_at AS shift_end,
           u.name AS organizer_name
    FROM applications a
    JOIN projects p ON p.id = a.project_id
    JOIN users u ON u.id = p.organizer_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    WHERE a.user_id = ?
    ORDER BY a.created_at DESC
  `).all(user.id);
  return { applications: rows.map((r) => serializeApplication(r, { withProject: true })) };
});

route('GET', '/api/projects/:id/applications', async (ctx) => {
  const user = requireUser(ctx);
  const projectId = Number(ctx.params.id);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new HttpError(404, '项目不存在');
  if (project.organizer_id !== user.id) throw new HttpError(403, '只能查看自己项目的报名');

  const rows = db.prepare(`
    SELECT a.*, u.name AS user_name, u.email AS user_email, u.city AS user_city,
           u.phone AS user_phone, u.skills AS user_skills
    FROM applications a JOIN users u ON u.id = a.user_id
    WHERE a.project_id = ?
    ORDER BY CASE a.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, a.created_at ASC
  `).all(projectId);

  return { applications: rows.map((r) => serializeApplication(r, { withUser: true })) };
});

route('PATCH', '/api/applications/:id', async (ctx) => {
  const user = requireUser(ctx);
  const id = Number(ctx.params.id);
  const row = db.prepare(`
    SELECT a.*, p.organizer_id FROM applications a
    JOIN projects p ON p.id = a.project_id WHERE a.id = ?
  `).get(id);
  if (!row) throw new HttpError(404, '报名记录不存在');

  const status = ctx.body.status;
  if (!['approved', 'rejected'].includes(status)) {
    throw new HttpError(400, '状态只能是 approved 或 rejected');
  }

  if (row.organizer_id !== user.id) throw new HttpError(403, '只能审核自己项目的报名');

  if (status === 'approved' && row.shift_id) {
    const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(row.shift_id);
    const taken = db.prepare(
      "SELECT COUNT(*) AS c FROM applications WHERE shift_id = ? AND status = 'approved' AND id != ?",
    ).get(row.shift_id, id).c;
    if (taken >= shift.capacity) throw new HttpError(409, '该岗位通过人数已达上限');
  }

  db.prepare('UPDATE applications SET status = ? WHERE id = ?').run(status, id);

  const project = db.prepare('SELECT title FROM projects WHERE id = ?').get(row.project_id);
  const shift = row.shift_id ? db.prepare('SELECT * FROM shifts WHERE id = ?').get(row.shift_id) : null;

  const decidedTitle = status === 'approved'
    ? `报名已通过：${project.title}`
    : `报名未通过：${project.title}`;
  const decidedBody = status === 'approved'
    ? `${shift ? `岗位「${shift.name}」，` : ''}请按时间到场并在「我的服务」中签到。`
    : '组织方暂时无法接收你的报名，可以看看其他匹配的项目。';
  const dedupeKey = `apply:${id}`;

  // 提交报名时发过「待审核」，出结果时覆盖同一条，而不是再堆一条消息
  const touched = db.prepare(`
    UPDATE notifications
    SET type = 'review', title = ?, body = ?, link = ?, read_at = NULL, created_at = ?
    WHERE user_id = ? AND dedupe_key = ?
  `).run(decidedTitle, decidedBody, `/projects/${row.project_id}`, new Date().toISOString(),
    row.user_id, dedupeKey);

  if (touched.changes === 0) {
    notify(row.user_id, {
      type: 'review',
      title: decidedTitle,
      body: decidedBody,
      link: `/projects/${row.project_id}`,
      dedupeKey,
    });
  }

  const updated = db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
  return { application: serializeApplication(updated) };
});

const CHECKIN_EARLY_MS = 30 * 60 * 1000;
const CHECKOUT_GRACE_MS = 2 * 60 * 60 * 1000;

// 签到、签退共用同一个服务时间窗口，前端展示与接口校验保持一致
function attendanceWindow(application, now = new Date()) {
  const row = db.prepare(`
    SELECT p.start_date, p.end_date, s.start_at AS shift_start, s.end_at AS shift_end
    FROM applications a
    JOIN projects p ON p.id = a.project_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    WHERE a.id = ?
  `).get(application.id);

  const start = new Date(row.shift_start || `${row.start_date}T00:00`);
  const end = new Date(row.shift_end || `${row.end_date}T23:59`);
  const time = now.getTime();
  const checkInOpens = start.getTime() - CHECKIN_EARLY_MS;
  const checkOutDeadline = end.getTime() + CHECKOUT_GRACE_MS;

  let checkInMessage = '';
  if (time < checkInOpens) checkInMessage = '未到签到时间，请在服务开始前 30 分钟内签到';
  else if (time > end.getTime()) checkInMessage = '该岗位服务已结束，无法签到';

  let checkOutMessage = '';
  if (time < start.getTime()) checkOutMessage = '服务尚未开始，不能提前签退';
  else if (time > checkOutDeadline) checkOutMessage = '已超过签退截止时间，请联系组织方补录服务时长';

  return {
    canCheckIn: time >= checkInOpens && time <= end.getTime(),
    canCheckOut: time >= start.getTime() && time <= checkOutDeadline,
    checkInMessage,
    checkOutMessage,
  };
}

route('POST', '/api/applications/:id/checkin', async (ctx) => {
  const user = requireUser(ctx);
  const id = Number(ctx.params.id);
  const row = db.prepare(`
    SELECT a.*, p.organizer_id FROM applications a
    JOIN projects p ON p.id = a.project_id WHERE a.id = ?
  `).get(id);
  if (!row) throw new HttpError(404, '报名记录不存在');
  if (row.organizer_id !== user.id && row.user_id !== user.id) {
    throw new HttpError(403, '无权操作该报名记录');
  }
  if (row.status !== 'approved') throw new HttpError(409, '仅审核通过的报名可以签到');
  if (row.checked_in_at) throw new HttpError(409, '已签到，请勿重复打卡');

  const attendance = attendanceWindow(row);
  if (!attendance.canCheckIn) throw new HttpError(409, attendance.checkInMessage);

  const now = new Date().toISOString();
  db.prepare('UPDATE applications SET checked_in_at = ? WHERE id = ?').run(now, id);
  return { application: serializeApplication(db.prepare('SELECT * FROM applications WHERE id = ?').get(id)) };
});

route('POST', '/api/applications/:id/checkout', async (ctx) => {
  const user = requireUser(ctx);
  const id = Number(ctx.params.id);
  const row = db.prepare(`
    SELECT a.*, p.organizer_id FROM applications a
    JOIN projects p ON p.id = a.project_id WHERE a.id = ?
  `).get(id);
  if (!row) throw new HttpError(404, '报名记录不存在');
  if (row.organizer_id !== user.id && row.user_id !== user.id) {
    throw new HttpError(403, '无权操作该报名记录');
  }
  if (!row.checked_in_at) throw new HttpError(409, '请先签到再签退');
  if (row.checked_out_at) throw new HttpError(409, '已签退，请勿重复操作');

  const attendance = attendanceWindow(row);
  if (!attendance.canCheckOut) throw new HttpError(409, attendance.checkOutMessage);

  const now = new Date();
  const start = new Date(row.checked_in_at);
  const hours = Math.max(0.5, Math.round(((now - start) / 36e5) * 2) / 2);

  db.prepare('UPDATE applications SET checked_out_at = ?, hours = ? WHERE id = ?')
    .run(now.toISOString(), hours, id);

  const project = db.prepare('SELECT title FROM projects WHERE id = ?').get(row.project_id);
  notify(row.user_id, {
    type: 'hours',
    title: `服务时长已记录 ${hours} 小时`,
    body: `「${project.title}」的签退记录已计入你的志愿时长，可在「我的服务」里开具证明。`,
    link: '/me',
  });

  return {
    application: serializeApplication(db.prepare('SELECT * FROM applications WHERE id = ?').get(id)),
    hours,
  };
});

route('POST', '/api/applications/:id/feedback', async (ctx) => {
  const user = requireRole(ctx, 'volunteer');
  const id = Number(ctx.params.id);
  const row = db.prepare('SELECT * FROM applications WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, '报名记录不存在');
  if (row.user_id !== user.id) throw new HttpError(403, '只能评价自己的服务记录');
  if (row.status !== 'approved') throw new HttpError(409, '仅审核通过的记录可以评价');

  const rating = Number(ctx.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpError(400, '评分需为 1-5 的整数');
  }
  const feedback = String(ctx.body.feedback || '').trim().slice(0, 300);

  db.prepare('UPDATE applications SET rating = ?, feedback = ? WHERE id = ?').run(rating, feedback, id);
  return { application: serializeApplication(db.prepare('SELECT * FROM applications WHERE id = ?').get(id)) };
});

// --- 组织方数据看板 ---

route('GET', '/api/dashboard', async (ctx) => {
  const org = requireRole(ctx, 'organizer');

  const totals = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM projects WHERE organizer_id = ?) AS projects,
      (SELECT COUNT(*) FROM applications a JOIN projects p ON p.id = a.project_id
        WHERE p.organizer_id = ?) AS applications,
      (SELECT COUNT(*) FROM applications a JOIN projects p ON p.id = a.project_id
        WHERE p.organizer_id = ? AND a.status = 'pending') AS pending,
      (SELECT COUNT(*) FROM applications a JOIN projects p ON p.id = a.project_id
        WHERE p.organizer_id = ? AND a.status = 'approved') AS approved,
      (SELECT COUNT(*) FROM applications a JOIN projects p ON p.id = a.project_id
        WHERE p.organizer_id = ? AND a.checked_in_at IS NOT NULL) AS attended,
      (SELECT COALESCE(SUM(a.hours), 0) FROM applications a JOIN projects p ON p.id = a.project_id
        WHERE p.organizer_id = ?) AS hours,
      (SELECT COALESCE(AVG(a.rating), 0) FROM applications a JOIN projects p ON p.id = a.project_id
        WHERE p.organizer_id = ? AND a.rating IS NOT NULL) AS rating
  `).get(org.id, org.id, org.id, org.id, org.id, org.id, org.id);

  const projects = db.prepare(`${PROJECT_SELECT} WHERE p.organizer_id = ?
    ORDER BY CASE WHEN p.status = 'open' THEN 0 ELSE 1 END, p.start_date ASC`).all(org.id)
    .map((row) => {
      const p = serializeProject(row);
      const stat = db.prepare(`
        SELECT
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
          SUM(CASE WHEN checked_in_at IS NOT NULL THEN 1 ELSE 0 END) AS attended,
          COALESCE(SUM(hours), 0) AS hours
        FROM applications WHERE project_id = ?
      `).get(p.id);
      p.approvedCount = stat.approved || 0;
      p.attendedCount = stat.attended || 0;
      p.totalHours = Math.round((stat.hours || 0) * 10) / 10;
      p.fillRate = p.capacity ? Math.round((p.applicantCount / p.capacity) * 100) : 0;
      return p;
    });

  const skillRows = db.prepare(`
    SELECT u.skills FROM applications a
    JOIN projects p ON p.id = a.project_id
    JOIN users u ON u.id = a.user_id
    WHERE p.organizer_id = ?
  `).all(org.id);

  const skillCount = {};
  for (const row of skillRows) {
    for (const s of parseJSON(row.skills, [])) {
      skillCount[s] = (skillCount[s] || 0) + 1;
    }
  }
  const skillDistribution = Object.entries(skillCount)
    .map(([skill, count]) => ({ skill, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  const recent = db.prepare(`
    SELECT a.*, p.title AS project_title, u.name AS user_name
    FROM applications a
    JOIN projects p ON p.id = a.project_id
    JOIN users u ON u.id = a.user_id
    WHERE p.organizer_id = ?
    ORDER BY a.created_at DESC LIMIT 6
  `).all(org.id);

  const approved = totals.approved || 0;
  const attended = totals.attended || 0;

  return {
    summary: {
      projects: totals.projects,
      applications: totals.applications,
      pending: totals.pending,
      approved,
      attended,
      totalHours: Math.round((totals.hours || 0) * 10) / 10,
      avgRating: Math.round((totals.rating || 0) * 10) / 10,
      attendanceRate: approved ? Math.round((attended / approved) * 100) : 0,
      approvalRate: totals.applications ? Math.round((approved / totals.applications) * 100) : 0,
    },
    projects,
    skillDistribution,
    recentApplications: recent.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      projectTitle: r.project_title,
      volunteerName: r.user_name,
      status: r.status,
      createdAt: r.created_at,
    })),
  };
});

// --- 服务证书 ---

route('GET', '/api/certificate', async (ctx) => {
  const user = requireRole(ctx, 'volunteer');
  const rows = db.prepare(`
    SELECT a.hours, a.checked_out_at, p.title, p.category, p.start_date, p.city, u.name AS organizer_name
    FROM applications a
    JOIN projects p ON p.id = a.project_id
    JOIN users u ON u.id = p.organizer_id
    WHERE a.user_id = ? AND a.hours > 0
    ORDER BY a.checked_out_at DESC
  `).all(user.id);

  const totalHours = Math.round(rows.reduce((sum, r) => sum + r.hours, 0) * 10) / 10;
  const year = new Date().getFullYear();
  const certNo = totalHours > 0
    ? `VH-${year}-${crypto.createHash('md5').update(`${user.id}:${totalHours}`).digest('hex').slice(0, 6).toUpperCase()}`
    : '';

  return {
    certificate: {
      certNo,
      name: user.name,
      totalHours,
      projects: rows.map((r) => ({
        title: r.title,
        category: r.category,
        city: r.city,
        date: r.start_date,
        hours: r.hours,
        organizerName: r.organizer_name,
      })),
      issuedAt: new Date().toISOString(),
      canIssue: totalHours > 0,
    },
  };
});

// ---------------- 站内通知接口 ----------------

route('GET', '/api/notifications', async (ctx) => {
  const user = requireUser(ctx);
  if (user.role === 'volunteer') generateReminders(user.id);

  const filter = ctx.query.get('filter') === 'unread' ? 'unread' : 'all';
  const pageSize = Math.min(50, Math.max(5, Number(ctx.query.get('pageSize')) || 8));
  const requestedPage = Math.max(1, Number(ctx.query.get('page')) || 1);
  const where = filter === 'unread' ? 'user_id = ? AND read_at IS NULL' : 'user_id = ?';

  const total = db.prepare(`SELECT COUNT(*) AS c FROM notifications WHERE ${where}`).get(user.id).c;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const offset = (page - 1) * pageSize;

  const rows = db.prepare(`
    SELECT * FROM notifications WHERE ${where}
    ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(user.id, pageSize, offset);

  return {
    notifications: rows.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      body: n.body,
      link: n.link,
      read: Boolean(n.read_at),
      createdAt: n.created_at,
    })),
    unread: unreadCount(user.id),
    page,
    pageSize,
    total,
    totalPages,
  };
});

route('DELETE', '/api/notifications/:id', async (ctx) => {
  const user = requireUser(ctx);
  const id = Number(ctx.params.id);
  if (!Number.isInteger(id)) throw new HttpError(400, '通知 ID 不合法');

  const row = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, '通知不存在');
  if (row.user_id !== user.id) throw new HttpError(403, '无权删除该通知');

  db.prepare('DELETE FROM notifications WHERE id = ?').run(id);
  return { ok: true, unread: unreadCount(user.id) };
});

route('POST', '/api/notifications/read', async (ctx) => {
  const user = requireUser(ctx);
  const now = new Date().toISOString();

  if (ctx.body.all === true) {
    db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
      .run(now, user.id);
    return { unread: 0 };
  }

  const id = Number(ctx.body.id);
  if (!Number.isInteger(id)) throw new HttpError(400, '通知 ID 不合法');
  const row = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, '通知不存在');
  if (row.user_id !== user.id) throw new HttpError(403, '无权操作该通知');

  db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(now, id);
  return { unread: unreadCount(user.id) };
});

// ---------------- HTTP 服务 ----------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const filePath = path.join(PUBLIC_DIR, rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // 前端为单页应用，未知路径回退到 index.html
      if (path.extname(pathname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
        return;
      }
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
        if (err2) {
          res.writeHead(404).end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(html);
      });
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type }).end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (!pathname.startsWith('/api/')) {
    serveStatic(req, res, pathname);
    return;
  }

  const ctx = {
    req,
    res,
    params: {},
    query: url.searchParams,
    body: {},
    user: currentUser(req),
  };

  try {
    let matched = null;
    let methodMismatch = false;
    for (const item of routes) {
      const m = item.regex.exec(pathname);
      if (!m) continue;
      if (item.method !== req.method) {
        methodMismatch = true;
        continue;
      }
      matched = { item, m };
      break;
    }

    if (!matched) {
      if (methodMismatch) throw new HttpError(405, '请求方法不被支持');
      throw new HttpError(404, '接口不存在');
    }

    matched.item.keys.forEach((key, i) => {
      ctx.params[key] = matched.m[i + 1];
    });

    if (req.method === 'POST' || req.method === 'PATCH') {
      ctx.body = await readBody(req);
    }

    if (!matched.item.public && !ctx.user) throw new HttpError(401, '请先登录');

    const result = await matched.item.handler(ctx);
    sendJSON(res, 200, result);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error('[server]', err);
    sendJSON(res, status, { error: err.message || '服务器内部错误' });
  }
});

if (require.main === module) {
  if (!MANUAL_AUDIT) {
    // 关闭人工审核时，放行此前卡在「待审核」的项目（AI 未驳回的），避免无人审核导致永久不可见
    const stuck = db.prepare(
      "SELECT id FROM projects WHERE audit_status = 'pending' AND ai_status != 'rejected'",
    ).all();
    const now = new Date().toISOString();
    for (const p of stuck) {
      db.prepare("UPDATE projects SET audit_status = 'approved', audit_note = '', audited_at = ? WHERE id = ?")
        .run(now, p.id);
      broadcastNewProject(p.id);
    }
    if (stuck.length) console.log(`  人工审核已关闭，自动放行 ${stuck.length} 个待审核项目`);
  }
  server.listen(PORT, () => {
    console.log(`\n  同心志愿 · 志愿者与公益项目协作平台`);
    console.log(`  已启动: http://localhost:${PORT}`);
    console.log(`  人工审核: ${MANUAL_AUDIT ? '开启（项目需审核员通过后公开）' : '关闭（AI 未驳回即自动公开）'}`);
    console.log(`  演示账号: volunteer@demo.com / org@demo.com / admin@demo.com  密码均为 123456\n`);
  });
}

module.exports = { server };
