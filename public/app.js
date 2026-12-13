'use strict';

/* ---------------- 全局状态与工具 ---------------- */

const state = {
  user: null,
  stats: {},
  meta: { categories: [], cities: [], skills: [], availability: [], manualAudit: true },
  filters: { q: '', category: '', city: '' },
  notifications: [],
  unread: 0,
  notifPage: 1,
  notifFilter: 'all',
  notifTotal: 0,
  notifTotalPages: 1,
};

const NOTIFICATION_TYPES = {
  review: { text: '审核结果', cls: 'ok' },
  audit: { text: '项目审核', cls: 'warn' },
  applied: { text: '待审核', cls: 'warn' },
  application: { text: '新报名', cls: 'warn' },
  reminder: { text: '开始提醒', cls: 'warn' },
  hours: { text: '时长记录', cls: '' },
  project: { text: '项目推荐', cls: '' },
  system: { text: '系统', cls: 'gray' },
};

const {
  PAGE_SIZE, markReadLocally, pageChanged,
} = window.NotificationLogic;

const STATUS = {
  pending: { text: '待审核', cls: 'warn' },
  approved: { text: '已通过', cls: 'ok' },
  rejected: { text: '未通过', cls: 'bad' },
};

const AI_STATUS = {
  pending: { text: 'AI 审核中', cls: 'warn' },
  passed: { text: 'AI 初审通过', cls: 'ok' },
  manual: { text: 'AI 建议复核', cls: 'warn' },
  rejected: { text: 'AI 初审驳回', cls: 'bad' },
};

function aiStatusBadge(project) {
  const status = AI_STATUS[project.aiStatus];
  if (!status || !project.aiReviewedAt) return '';
  return `<span class="badge ${status.cls}">${status.text}</span>`;
}

async function api(path, options = {}) {
  const opts = { method: options.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (options.body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(options.body);
  }
  const res = await fetch(`/api${path}`, opts);
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function fmtDate(value) {
  if (!value) return '待定';
  const [date] = String(value).split('T');
  const [, m, d] = date.split('-');
  return `${Number(m)}月${Number(d)}日`;
}

function fmtDateTime(value) {
  if (!value) return '待定';
  const [date, time] = String(value).split('T');
  const [, m, d] = date.split('-');
  return `${Number(m)}月${Number(d)}日 ${time || ''}`.trim();
}

function dateRange(start, end) {
  if (!start || !end || start === end) return fmtDate(start);
  return `${fmtDate(start)} — ${fmtDate(end)}`;
}

// 岗位时间：同一天只显示一次日期，跨天时补出结束日期，避免看成零时长
function fmtShiftRange(startAt, endAt) {
  if (!startAt) return '待定';
  const start = fmtDateTime(startAt);
  if (!endAt) return start;

  const sameDay = String(startAt).slice(0, 10) === String(endAt).slice(0, 10);
  const end = sameDay ? String(endAt).split('T')[1] || '' : fmtDateTime(endAt);
  return `${start} — ${end}`.trim();
}

function toast(message, type = 'ok') {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = `toast show ${type === 'error' ? 'error' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.className = 'toast'; }, 2600);
}

function initial(name) {
  return String(name || '?').trim().slice(0, 1);
}

function currentPath() {
  return location.hash.replace(/^#/, '') || '/projects';
}

/* ---------------- 认证页 ---------------- */

function renderAuth() {
  const mode = currentPath() === '/register' ? 'register' : 'login';
  document.title = mode === 'register' ? '注册 · 同心志愿' : '登录 · 同心志愿';

  document.getElementById('app').innerHTML = `
    <div class="auth">
      <section class="auth-hero">
        <div class="brand">
          <span class="brand-mark">同</span>
          <span>同心志愿</span>
        </div>
        <h1>让每一次想帮忙的心意，<br>都落到具体的岗位上</h1>
        <p>一边是不知道去哪做事的志愿者，一边是缺人手、缺技能的公益机构。这个平台把两边的信息对齐：你能做什么、什么时候有空，就直接决定你能接到什么项目。</p>
        <ul class="hero-points">
          <li><b>01</b> 按技能、地域、可用时段计算匹配度，不再靠碰运气报名</li>
          <li><b>02</b> 项目方可以发布岗位、设置名额、审核报名、现场签到签退</li>
          <li><b>03</b> 服务时长自动累计，可生成带编号的志愿证明</li>
          <li><b>04</b> 组织方有独立的报名率、到岗率与技能画像看板</li>
        </ul>
      </section>

      <section class="auth-panel">
        <div class="auth-card">
          <h2>${mode === 'register' ? '创建账号' : '欢迎回来'}</h2>
          <p class="sub">${mode === 'register' ? '选好身份，之后可以随时完善技能和时间偏好。' : '登录后查看为你计算好的匹配项目。'}</p>

          <div class="tabs">
            <button class="tab ${mode === 'login' ? 'active' : ''}" data-nav="/login">登录</button>
            <button class="tab ${mode === 'register' ? 'active' : ''}" data-nav="/register">注册</button>
          </div>

          ${mode === 'login' ? loginFormHtml() : registerFormHtml()}
        </div>
      </section>
    </div>
  `;
}

function loginFormHtml() {
  return `
    <form data-form="login">
      <div class="field">
        <label for="email">邮箱</label>
        <input id="email" name="email" type="email" autocomplete="username" placeholder="you@example.com" required>
      </div>
      <div class="field">
        <label for="password">密码</label>
        <input id="password" name="password" type="password" autocomplete="current-password" placeholder="至少 6 位" required>
      </div>
      <button class="btn block" type="submit">登录</button>
      <div class="demo-box">
        <p>演示账号（密码均为 123456）</p>
        <div class="demo-btns">
          <button type="button" class="btn ghost sm" data-action="fill-demo" data-email="volunteer@demo.com">志愿者账号</button>
          <button type="button" class="btn ghost sm" data-action="fill-demo" data-email="org@demo.com">组织方账号</button>
          <button type="button" class="btn ghost sm" data-action="fill-demo" data-email="admin@demo.com">审核员账号</button>
        </div>
      </div>
    </form>
  `;
}

function registerFormHtml() {
  return `
    <form data-form="register">
      <div class="field">
        <label for="name">昵称 / 机构名称</label>
        <input id="name" name="name" type="text" placeholder="林小满" required>
      </div>
      <div class="field">
        <label for="email">邮箱</label>
        <input id="email" name="email" type="email" placeholder="you@example.com" required>
      </div>
      <div class="field">
        <label for="password">密码</label>
        <input id="password" name="password" type="password" placeholder="至少 6 位" required minlength="6">
      </div>
      <div class="field">
        <label for="city">所在城市</label>
        <input id="city" name="city" type="text" placeholder="杭州">
        <div class="hint">同城项目匹配度更高，留空也可以。</div>
      </div>
      <div class="field">
        <label>你的身份</label>
        <div class="role-select">
          <label class="role-opt">
            <input type="radio" name="role" value="volunteer" checked>
            <strong>志愿者</strong>
            <span>寻找项目、报名参与</span>
          </label>
          <label class="role-opt">
            <input type="radio" name="role" value="organizer">
            <strong>公益组织</strong>
            <span>发布项目、招募管理</span>
          </label>
        </div>
      </div>
      <button class="btn block" type="submit">注册并登录</button>
    </form>
  `;
}

/* ---------------- 主框架 ---------------- */

const NAVS = {
  volunteer: [['/projects', '项目广场'], ['/recommend', '为我推荐'], ['/me', '我的服务']],
  organizer: [['/projects', '项目广场'], ['/org', '组织方工作台']],
  admin: [['/admin', '项目审核'], ['/projects', '项目广场']],
};

const ROLE_LABEL = { volunteer: '志愿者', organizer: '组织方', admin: '审核员' };

function landingFor(role) {
  if (role === 'organizer') return '/org';
  if (role === 'admin') return '/admin';
  return '/recommend';
}

function renderShell(path) {
  const nav = NAVS[state.user.role] || NAVS.volunteer;
  document.title = '同心志愿 · 志愿者与公益项目协作平台';

  document.getElementById('app').innerHTML = `
    <header class="topbar">
      <div class="topbar-inner">
        <a class="brand" href="#/projects">
          <span class="brand-mark">同</span>
          <span>同心志愿</span>
        </a>
        <nav class="nav">
          ${nav.map(([href, label]) => `
            <a href="#${href}" class="${path.startsWith(href) ? 'active' : ''}">${label}</a>
          `).join('')}
        </nav>
        <div class="userbox">
          <a class="bell" href="#/notifications" title="消息中心" aria-label="消息中心">
            <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor"
                 stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"></path>
              <path d="M13.7 21a2 2 0 0 1-3.4 0"></path>
            </svg>
            <span class="bell-badge" id="bell-badge" ${state.unread ? '' : 'hidden'}>${state.unread > 99 ? '99+' : state.unread}</span>
          </a>
          <span class="badge line">${ROLE_LABEL[state.user.role] || '志愿者'}</span>
          <span class="avatar">${esc(initial(state.user.name))}</span>
          <span class="uname">${esc(state.user.name)}</span>
          <button class="btn ghost sm" data-action="logout">退出</button>
        </div>
      </div>
    </header>
    <main class="page">
      <div class="container" id="view">
        <div class="skeleton">加载中…</div>
      </div>
    </main>
  `;
}

async function render() {
  const path = currentPath();

  if (!state.user) {
    renderAuth();
    return;
  }

  // 身份路由保护
  const organizerOnly = path.startsWith('/org');
  const volunteerOnly = path.startsWith('/recommend') || path.startsWith('/me')
    || path.startsWith('/certificate');
  if (organizerOnly && state.user.role !== 'organizer') {
    location.hash = '/projects';
    return;
  }
  if (volunteerOnly && state.user.role !== 'volunteer') {
    location.hash = '/org';
    return;
  }
  if (path.startsWith('/admin') && state.user.role !== 'admin') {
    location.hash = '/projects';
    return;
  }

  renderShell(path);
  const root = document.getElementById('view');
  window.scrollTo({ top: 0 });

  try {
    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'projects' && parts[2] === 'edit') await viewEditProject(root, Number(parts[1]));
    else if (parts[0] === 'projects' && parts[1]) await viewProject(root, Number(parts[1]));
    else if (parts[0] === 'projects') await viewProjects(root);
    else if (parts[0] === 'recommend') await viewRecommend(root);
    else if (parts[0] === 'me') await viewMe(root);
    else if (parts[0] === 'notifications') await viewNotifications(root);
    else if (parts[0] === 'admin') await viewAdminAudit(root);
    else if (parts[0] === 'org' && parts[1] === 'new') await viewNewProject(root);
    else if (parts[0] === 'org') await viewOrg(root);
    else if (parts[0] === 'certificate') await viewCertificate(root);
    else await viewProjects(root);
  } catch (err) {
    root.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

/* ---------------- 项目广场 ---------------- */

function projectCard(p) {
  const fill = p.capacity ? Math.min(100, Math.round((p.applicantCount / p.capacity) * 100)) : 0;
  return `
    <article class="pcard" data-nav="/projects/${p.id}">
      <div class="pcard-top">
        <span class="badge">${esc(p.category)}</span>
        ${p.match ? `<span class="badge ${p.match.score >= 75 ? 'ok' : p.match.score >= 50 ? 'warn' : 'gray'}">${p.match.score} 分 · ${p.match.label}</span>` : `<span class="badge gray">${p.status === 'open' ? '招募中' : '已结束'}</span>`}
      </div>
      <h3>${esc(p.title)}</h3>
      <p class="pcard-desc">${esc(p.description)}</p>
      <div class="pcard-meta">
        <span>${esc(p.city)}</span>
        <span>${dateRange(p.startDate, p.endDate)}</span>
        <span>${esc(p.organizerName)}</span>
      </div>
      <div class="tags">${p.tags.slice(0, 4).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      <div class="pcard-foot">
        <div class="progress ${fill >= 80 ? 'warn' : ''}"><i style="width:${fill}%"></i></div>
        <span class="small muted mono">${p.applicantCount}/${p.capacity || 0} 人</span>
      </div>
    </article>
  `;
}

async function viewProjects(root) {
  const f = state.filters;
  const params = new URLSearchParams();
  if (f.q) params.set('q', f.q);
  if (f.category) params.set('category', f.category);
  if (f.city) params.set('city', f.city);

  const { projects } = await api(`/projects?${params.toString()}`);

  const cityOptions = ['', ...state.meta.cities]
    .map((c) => `<option value="${esc(c)}" ${f.city === c ? 'selected' : ''}>${c ? esc(c) : '全部城市'}</option>`)
    .join('');

  const chips = ['', ...state.meta.categories].map((c) => `
    <button class="chip ${f.category === c ? 'active' : ''}" data-action="filter-category" data-value="${esc(c)}">
      ${c ? esc(c) : '全部分类'}
    </button>
  `).join('');

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>公益项目广场</h1>
        <p class="desc">当前有 ${projects.length} 个招募中的项目。点开就能看到具体岗位和剩余名额。</p>
      </div>
      ${state.user.role === 'organizer'
        ? '<a class="btn" href="#/org/new">发布新项目</a>'
        : '<a class="btn soft" href="#/recommend">看看为我推荐的</a>'}
    </div>

    <form class="filterbar" data-form="filter">
      <input type="text" name="q" placeholder="搜索项目名称、介绍或技能标签" value="${esc(f.q)}">
      <select name="city">${cityOptions}</select>
      <button class="btn soft sm" type="submit">搜索</button>
    </form>

    <div class="chips">${chips}</div>

    ${projects.length
      ? `<div class="grid">${projects.map(projectCard).join('')}</div>`
      : '<div class="empty">没有符合条件的项目。试试清空筛选条件，或换个关键词。</div>'}
  `;
}

/* ---------------- 项目详情 ---------------- */

async function viewProject(root, id) {
  const { project, myApplication } = await api(`/projects/${id}`);
  const isOwner = state.user.role === 'organizer' && project.organizerId === state.user.id;

  let applications = [];
  if (isOwner) {
    const data = await api(`/projects/${project.id}/applications`);
    applications = data.applications;
  }

  const applied = Boolean(myApplication);
  const canApply = state.user.role === 'volunteer' && !applied && project.status === 'open';

  const shiftsHtml = project.shifts.map((s) => `
    <label class="shift ${s.remaining === 0 ? 'shift-full' : ''}">
      <input type="radio" name="shift" value="${s.id}" ${s.remaining === 0 ? 'disabled' : ''} ${project.shifts.length === 1 ? 'checked' : ''}>
      <span class="shift-info">
        <strong>${esc(s.name)}</strong>
        <span>${fmtShiftRange(s.startAt, s.endAt)} · 剩余 ${s.remaining} / ${s.capacity} 个名额</span>
      </span>
      ${s.remaining === 0 ? '<span class="badge gray">已满</span>' : '<span class="badge">可报名</span>'}
    </label>
  `).join('');

  const applyBlock = () => {
    if (state.user.role !== 'volunteer') {
      return `<div class="alert">当前账号无法报名项目。${state.user.role === 'organizer' ? '可在下方审核志愿者报名。' : '请用志愿者账号报名。'}</div>`;
    }
    if (myApplication) {
      const s = STATUS[myApplication.status];
      const attendance = myApplication.attendance || {};
      const canCheckIn = attendance.canCheckIn !== false;
      const canCheckOut = attendance.canCheckOut !== false;
      const actions = myApplication.status === 'approved'
        ? `${myApplication.checkedInAt || !canCheckIn ? '' : '<button class="btn sm block" style="margin-top:12px" data-action="checkin" data-id="' + myApplication.id + '">现场签到</button>'}
           ${myApplication.checkedInAt && !myApplication.checkedOutAt && canCheckOut ? '<button class="btn sm block" style="margin-top:12px" data-action="checkout" data-id="' + myApplication.id + '">结束服务并签退</button>' : ''}`
        : '';
      const attendanceHint = myApplication.status === 'approved'
        ? `${!myApplication.checkedInAt && !canCheckIn ? `<p class="small muted" style="margin-top:10px">${esc(attendance.checkInMessage)}</p>` : ''}
           ${myApplication.checkedInAt && !myApplication.checkedOutAt && !canCheckOut ? `<p class="small muted" style="margin-top:10px">${esc(attendance.checkOutMessage)}</p>` : ''}`
        : '';
      return `
        <div class="alert ${myApplication.status === 'rejected' ? 'bad' : myApplication.status === 'approved' ? 'ok' : 'warn'}">
          报名状态：${s.text}${myApplication.shift ? ` · ${esc(myApplication.shift.name)}` : ''}
        </div>
        ${myApplication.status === 'pending' ? '<p class="small muted" style="margin-top:10px">组织方审核通过后，你会在「我的服务」里看到签到入口。</p>' : ''}
        ${myApplication.checkedOutAt ? `<p class="small muted" style="margin-top:10px">本次服务已签退，计入 ${myApplication.hours} 小时。</p>` : ''}
        ${attendanceHint}
        ${actions}
      `;
    }
    if (project.status !== 'open') {
      return `<div class="alert">该项目已停止招募。</div>`;
    }
    if (project.auditStatus === 'pending') {
      return `<div class="alert warn">该项目正在等待平台审核，通过后才会开放报名。</div>`;
    }
    if (project.auditStatus === 'rejected') {
      return `<div class="alert bad">该项目未通过平台审核${project.auditNote ? `：${esc(project.auditNote)}` : ''}。</div>`;
    }
    return `
      <p class="small muted" style="margin-bottom:12px">选择一个岗位后提交报名，组织方审核通过即可参与。</p>
      <form data-form="apply" data-id="${project.id}">
        ${shiftsHtml}
        <div class="field" style="margin-top:14px">
          <label for="message">给组织方留言（选填）</label>
          <textarea id="message" name="message" placeholder="比如：我有相关经验 / 可以帮忙拍照记录 / 需要提前知道什么"></textarea>
        </div>
        <button class="btn block" type="submit">提交报名</button>
      </form>
    `;
  };

  root.innerHTML = `
    <div class="crumbs">
      <a href="#/projects">项目广场</a><span>/</span><span>${esc(project.category)}</span>
    </div>

    <div class="detail">
      <section class="card detail-main">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <span class="badge">${esc(project.category)}</span>
          <span class="badge ${project.status === 'open' ? 'ok' : 'gray'}">${project.status === 'open' ? '招募中' : '已结束'}</span>
          ${project.auditStatus === 'pending' ? '<span class="badge warn">待人工审核</span>' : ''}
          ${project.auditStatus === 'rejected' && project.aiStatus !== 'rejected' ? '<span class="badge bad">人工审核未通过</span>' : ''}
          ${aiStatusBadge(project)}
          ${project.match ? `<span class="badge warn">匹配度 ${project.match.score}</span>` : ''}
        </div>
        <h1>${esc(project.title)}</h1>
        <p class="detail-sub">由 ${esc(project.organizerName)} 发起 · 已收到 ${project.applicationCount} 份报名</p>
        ${project.aiNote && project.auditStatus !== 'approved' ? `
          <div class="alert ${project.aiStatus === 'rejected' ? 'bad' : project.aiStatus === 'passed' ? 'ok' : 'warn'}">
            ${project.aiStatus === 'rejected' ? 'AI 初审未通过' : 'AI 初审结果'}：${esc(project.aiNote)}
            ${project.aiStatus === 'rejected' ? '。请修改项目内容后重新提交。' : '，通过后才会开放报名。'}
          </div>
        ` : ''}

        <div class="meta-grid">
          <div><div class="k">所在城市</div><div class="v">${esc(project.city)}</div></div>
          <div><div class="k">项目周期</div><div class="v">${dateRange(project.startDate, project.endDate)}</div></div>
          <div><div class="k">岗位数量</div><div class="v">${project.shifts.length} 个 · 共 ${project.capacity} 个名额</div></div>
          <div><div class="k">集合地点</div><div class="v">${esc(project.address || '报名后由组织方通知')}</div></div>
        </div>

        <div class="tags" style="margin-top:18px">
          ${project.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
        </div>

        <div class="prose">${esc(project.description)}</div>

        <div class="divider"></div>

        <h2 style="font-size:16px;margin-bottom:14px">服务岗位与时间</h2>
        <div class="stack">
          ${project.shifts.map((s) => `
            <div class="shift">
              <span class="dot ${s.remaining === 0 ? 'gray' : ''}"></span>
              <span class="shift-info">
                <strong>${esc(s.name)}</strong>
                <span>${fmtShiftRange(s.startAt, s.endAt)}</span>
              </span>
              <span class="small muted mono">${s.taken}/${s.capacity}</span>
            </div>
          `).join('')}
        </div>
      </section>

      <aside class="side-sticky">
        <div class="panel">
          <div class="panel-head"><h2>${applied ? '我的报名' : '参与这个项目'}</h2></div>
          <div class="panel-body">${applyBlock()}</div>
        </div>

        ${project.match && !applied ? `
          <div class="panel matchbox">
            <div class="panel-head"><h2>为什么推荐给你</h2></div>
            <div class="panel-body">
              <div class="score-row">
                <div class="score-ring" style="--p:${project.match.score}%"><span>${project.match.score}</span></div>
                <div>
                  <strong style="display:block">${project.match.label}</strong>
                  <span class="small muted">基于技能、地域、时间与历史偏好计算</span>
                </div>
              </div>
              <div class="reason-list">
                ${project.match.reasons.map((r) => `<div>${esc(r)}</div>`).join('')}
              </div>
            </div>
          </div>
        ` : ''}
      </aside>
    </div>

    ${isOwner ? ownerPanelHtml(project, applications) : ''}
  `;
}

function ownerPanelHtml(project, applications) {
  const pending = applications.filter((a) => a.status === 'pending').length;
  const rows = applications.map((a) => {
    const st = STATUS[a.status];
    return `
      <tr>
        <td>
          <strong>${esc(a.volunteer.name)}</strong>
          <div class="small muted">${esc(a.volunteer.email)}${a.volunteer.city ? ' · ' + esc(a.volunteer.city) : ''}</div>
        </td>
        <td><div class="tags">${a.volunteer.skills.slice(0, 3).map((s) => `<span class="tag">${esc(s)}</span>`).join('') || '<span class="small muted">未填写</span>'}</div></td>
        <td class="small muted">${esc(a.message || '—')}</td>
        <td><span class="badge ${st.cls}">${st.text}</span></td>
        <td>
          <div class="actions">
            ${a.status === 'pending' ? `
              <button class="btn sm" data-action="review" data-id="${a.id}" data-status="approved">通过</button>
              <button class="btn danger sm" data-action="review" data-id="${a.id}" data-status="rejected">拒绝</button>
            ` : ''}
            ${a.status === 'approved' && !a.checkedInAt ? `<button class="btn soft sm" data-action="checkin" data-id="${a.id}">签到</button>` : ''}
            ${a.checkedInAt && !a.checkedOutAt ? `<button class="btn soft sm" data-action="checkout" data-id="${a.id}">签退</button>` : ''}
            ${a.checkedOutAt ? `<span class="small muted mono">${a.hours} h</span>` : ''}
          </div>
        </td>
      </tr>
    `;
  }).join('');

  return `
    <section class="panel" style="margin-top:22px">
      <div class="panel-head">
        <h2>报名管理${pending ? ` · ${pending} 条待审核` : ''}</h2>
        <div style="display:flex;gap:8px">
          <a class="btn ghost sm" href="#/projects/${project.id}/edit">编辑项目</a>
          <button class="btn ghost sm" data-action="toggle-project" data-id="${project.id}" data-status="${project.status === 'open' ? 'closed' : 'open'}">
            ${project.status === 'open' ? '停止招募' : '重新开放'}
          </button>
        </div>
      </div>
      <div class="table-wrap">
        ${applications.length
          ? `<table class="table">
               <thead><tr><th>志愿者</th><th>技能</th><th>留言</th><th>状态</th><th style="text-align:right">操作</th></tr></thead>
               <tbody>${rows}</tbody>
             </table>`
          : '<div class="panel-body muted small">还没有人报名。把项目链接发给志愿者，或完善技能标签提高曝光度。</div>'}
      </div>
    </section>
  `;
}

/* ---------------- 推荐 ---------------- */

async function viewRecommend(root) {
  const { projects } = await api('/recommendations');

  const cards = projects.map((p) => {
    const m = p.match;
    const bd = [
      ['技能', m.detail.skill, 45],
      ['地域', m.detail.city, 20],
      ['时间', m.detail.time, 20],
      ['偏好', m.detail.interest, 15],
    ];
    return `
      <article class="panel" style="padding:22px" data-nav="/projects/${p.id}" role="link" tabindex="0">
        <div style="display:flex;gap:18px;align-items:flex-start;flex-wrap:wrap">
          <div class="score-ring" style="--p:${m.score}%"><span>${m.score}</span></div>
          <div style="flex:1;min-width:220px">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <span class="badge">${esc(p.category)}</span>
              <span class="badge ${m.score >= 75 ? 'ok' : m.score >= 50 ? 'warn' : 'gray'}">${m.label}</span>
              ${p.applied ? '<span class="badge line">已报名</span>' : ''}
            </div>
            <h3 style="font-size:18px;margin:8px 0 4px">${esc(p.title)}</h3>
            <p class="small muted">${esc(p.city)} · ${dateRange(p.startDate, p.endDate)} · ${esc(p.organizerName)}</p>
            <div class="reason-list" style="margin-top:10px">
              ${m.reasons.map((r) => `<div>${esc(r)}</div>`).join('')}
            </div>
          </div>
          <div class="breakdown" style="width:220px">
            ${bd.map(([label, value, max]) => `
              <div class="bd-row">
                <span>${label}</span>
                <span class="bar"><i style="width:${Math.round((value / max) * 100)}%"></i></span>
                <span class="mono">${value}/${max}</span>
              </div>
            `).join('')}
          </div>
        </div>
      </article>
    `;
  }).join('');

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>为我推荐</h1>
        <p class="desc">按你的技能标签、所在城市、可用时段和历史参与偏好排序。分数不是门槛，只是参考。</p>
      </div>
      <a class="btn ghost sm" href="#/me">完善我的资料</a>
    </div>
    <div class="stack">${cards || '<div class="empty">暂时没有可推荐的项目。完善技能和可用时段后再来看看。</div>'}</div>
  `;
}

/* ---------------- 我的服务 ---------------- */

async function viewMe(root) {
  const [{ applications }, { certificate }] = await Promise.all([
    api('/applications/mine'),
    api('/certificate'),
  ]);

  const user = state.user;
  const stats = state.stats || {};

  const skillChips = (user.skills || []).map((s) => `
    <span class="tag" style="padding:4px 6px 4px 10px;display:inline-flex;gap:6px;align-items:center">
      ${esc(s)}
      <button class="x-btn" data-action="rm-skill" data-skill="${esc(s)}" title="移除">×</button>
    </span>
  `).join('') || '<span class="small muted">还没有填写技能，添加后推荐会更准。</span>';

  const availChips = state.meta.availability.map((a) => `
    <button class="chip ${user.availability.includes(a) ? 'active' : ''}" data-action="toggle-avail" data-value="${esc(a)}">${esc(a)}</button>
  `).join('');

  const appRows = applications.map((a) => {
    const st = STATUS[a.status];
    const checkBtn = a.status === 'approved' && !a.checkedInAt
      ? `<button class="btn soft sm" data-action="checkin" data-id="${a.id}">签到</button>`
      : a.status === 'approved' && a.checkedInAt && !a.checkedOutAt
        ? `<button class="btn soft sm" data-action="checkout" data-id="${a.id}">签退</button>`
        : '';
    const feedbackBtn = a.status === 'approved' && !a.rating
      ? `<button class="btn ghost sm" data-action="toggle-feedback">评价</button>`
      : a.rating
        ? `<span class="badge line">已评价 ${a.rating} 星</span>`
        : '';

    return `
      <div class="apply-item">
        <div class="grow">
          <h4>${esc(a.project.title)}</h4>
          <div class="meta">
            ${esc(a.project.city)} · ${dateRange(a.project.startDate, a.project.endDate)}
            ${a.shift ? ` · ${esc(a.shift.name)}` : ''}
            ${a.checkedOutAt ? ` · 计入 ${a.hours} 小时` : ''}
          </div>
        </div>
        <span class="badge ${st.cls}">${st.text}</span>
        ${a.hours > 0 ? `<span class="small mono muted">${a.hours}h</span>` : ''}
        <a class="btn ghost sm" href="#/projects/${a.project.id}">查看</a>
        ${checkBtn}
        ${feedbackBtn}
      </div>
      <div class="fb-form" hidden>
        <form data-form="feedback" data-id="${a.id}" class="filterbar" style="margin:0 0 16px">
          <select name="rating" required>
            <option value="5">5 星 · 非常好</option>
            <option value="4">4 星 · 不错</option>
            <option value="3">3 星 · 一般</option>
            <option value="2">2 星 · 有待改进</option>
            <option value="1">1 星 · 不满意</option>
          </select>
          <input type="text" name="feedback" placeholder="说说这次服务的感受（选填）">
          <button class="btn sm" type="submit">提交评价</button>
        </form>
      </div>
    `;
  }).join('');

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>我的服务</h1>
        <p class="desc">维护技能与时间偏好，报名、签到签退和志愿证明都在这里。</p>
      </div>
      <button class="btn" data-action="go-certificate">查看志愿证明</button>
    </div>

    <div class="stat-grid">
      <div class="stat"><div class="label">累计服务时长</div><div class="value mono">${stats.totalHours || 0}<small>小时</small></div><div class="foot">仅统计已签退的记录</div></div>
      <div class="stat"><div class="label">参与项目</div><div class="value mono">${stats.joinedProjects || 0}<small>个</small></div><div class="foot">含待审核报名</div></div>
      <div class="stat"><div class="label">已到岗</div><div class="value mono">${stats.attended || 0}<small>次</small></div><div class="foot">完成签到的服务次数</div></div>
      <div class="stat"><div class="label">待审核</div><div class="value mono">${stats.pending || 0}<small>条</small></div><div class="foot">等待组织方处理</div></div>
    </div>

    <div class="stack">
      <section class="panel">
        <div class="panel-head"><h2>我的技能</h2></div>
        <div class="panel-body">
          <div class="tags" style="margin-bottom:14px">${skillChips}</div>
          <form class="filterbar" data-form="add-skill" style="margin:0">
            <input type="text" name="skill" placeholder="输入技能后回车添加，例如：摄影、急救、文案写作">
            <button class="btn soft sm" type="submit">添加</button>
          </form>
          <p class="small muted" style="margin-top:10px">技能标签会直接参与匹配度计算，建议填 3-6 个真实具备的能力。</p>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>可用时间</h2></div>
        <div class="panel-body">
          <div class="chips" style="margin:0">${availChips}</div>
          <p class="small muted" style="margin-top:12px">点选后立即保存，系统据此判断项目排班是否在你的空档里。</p>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>基本资料</h2></div>
        <div class="panel-body">
          <form data-form="profile">
            <div class="form-grid">
              <div class="field">
                <label for="p-name">昵称</label>
                <input id="p-name" name="name" type="text" value="${esc(user.name)}" required>
              </div>
              <div class="field">
                <label for="p-city">所在城市</label>
                <input id="p-city" name="city" type="text" value="${esc(user.city)}" placeholder="杭州">
              </div>
              <div class="field full">
                <label for="p-bio">一句话介绍</label>
                <textarea id="p-bio" name="bio" placeholder="你擅长什么、为什么想做志愿服务">${esc(user.bio)}</textarea>
              </div>
            </div>
            <button class="btn" type="submit">保存资料</button>
          </form>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>通知设置</h2></div>
        <div class="panel-body">
          <form data-form="notify-settings">
            <label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer">
              <input type="checkbox" name="notifyNewProjects" style="margin-top:3px" ${user.notifyNewProjects ? 'checked' : ''}>
              <span>
                <strong>有新项目发布时通知我</strong>
                <span class="small muted" style="display:block;margin-top:4px">关闭后仍可以在「项目广场」看到新项目，只是不再收到站内推送。</span>
              </span>
            </label>
            <button class="btn sm" type="submit" style="margin-top:14px">保存设置</button>
          </form>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>我的报名</h2><span class="small muted">${applications.length} 条记录</span></div>
        <div class="panel-body">
          ${appRows || '<div class="muted small">还没有报名记录，去<a href="#/projects" style="color:var(--primary)">项目广场</a>看看吧。</div>'}
        </div>
      </section>
    </div>
  `;
}

/* ---------------- 消息中心 ---------------- */

function timeAgo(value) {
  if (!value) return '';
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return String(value).slice(0, 10);
  const diff = Date.now() - time;
  if (diff < 0) return '刚刚';
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 86400000 * 7) return `${Math.floor(diff / 86400000)} 天前`;
  return String(value).slice(0, 10);
}

function updateBell() {
  const badge = document.getElementById('bell-badge');
  if (!badge) return;
  badge.hidden = !state.unread;
  badge.textContent = state.unread > 99 ? '99+' : String(state.unread);
}

async function refreshNotifications() {
  if (!state.user) {
    state.unread = 0;
    state.notifications = [];
    updateBell();
    return;
  }
  try {
    const data = await api('/notifications');
    state.notifications = data.notifications;
    state.unread = data.unread;
    updateBell();
  } catch {
    // 轮询失败不打扰用户，下次再取
  }
}

function notificationItemHtml(n) {
  const type = NOTIFICATION_TYPES[n.type] || NOTIFICATION_TYPES.system;
  return `
    <article class="notif ${n.read ? 'read' : ''}" data-action="notif-open" data-id="${n.id}" data-link="${esc(n.link)}">
      <span class="notif-dot ${n.read ? 'read' : ''}"></span>
      <div class="grow">
        <div class="notif-head">
          <span class="badge ${type.cls}">${type.text}</span>
          <span class="small muted">${timeAgo(n.createdAt)}</span>
        </div>
        <h3>${esc(n.title)}</h3>
        <p>${esc(n.body)}</p>
      </div>
      ${n.link ? '<span class="small muted nowrap">查看详情 ›</span>' : ''}
      <button class="notif-del" data-action="delete-notif" data-id="${n.id}" title="删除这条通知" aria-label="删除">×</button>
    </article>
  `;
}

// 只按内存里的数据重绘列表，标记已读后不再请求接口
function paintNotifications(root) {
  const items = state.notifications.map(notificationItemHtml).join('');
  const emptyText = state.notifFilter === 'unread'
    ? '没有未读消息，全部处理完了。'
    : '还没有消息。提交报名或发布项目后，这里会出现提醒。';

  const pager = state.notifTotalPages > 1
    ? `<div class="pager">
         <button class="btn ghost sm" data-action="notif-page" data-page="${state.notifPage - 1}" ${state.notifPage <= 1 ? 'disabled' : ''}>上一页</button>
         <span class="small muted mono">第 ${state.notifPage} / ${state.notifTotalPages} 页 · 共 ${state.notifTotal} 条</span>
         <button class="btn ghost sm" data-action="notif-page" data-page="${state.notifPage + 1}" ${state.notifPage >= state.notifTotalPages ? 'disabled' : ''}>下一页</button>
       </div>`
    : `<div class="pager"><span class="small muted">共 ${state.notifTotal} 条</span></div>`;

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>消息中心</h1>
        <p class="desc">报名审核结果、项目开始前的提醒、以及服务时长的变动都会汇总到这里。${state.unread ? `当前有 ${state.unread} 条未读。` : '暂无未读消息。'}</p>
      </div>
      <button class="btn ghost sm" data-action="notif-all-read" ${state.unread ? '' : 'disabled'}>全部标记已读</button>
    </div>
    <div class="chips" style="margin-bottom:16px">
      <button class="chip ${state.notifFilter === 'all' ? 'active' : ''}" data-action="notif-filter" data-value="all">全部</button>
      <button class="chip ${state.notifFilter === 'unread' ? 'active' : ''}" data-action="notif-filter" data-value="unread">未读${state.unread ? ` · ${state.unread}` : ''}</button>
    </div>
    <section class="panel">
      ${items || `<div class="panel-body muted small">${emptyText}</div>`}
      ${pager}
    </section>
  `;
}

async function viewNotifications(root) {
  const params = new URLSearchParams({
    page: String(state.notifPage),
    pageSize: String(PAGE_SIZE),
    filter: state.notifFilter,
  });
  const data = await api(`/notifications?${params.toString()}`);

  applyNotificationPayload(data);
  paintNotifications(root);
}

// 把接口返回的数据写回本地状态
function applyNotificationPayload(data) {
  state.notifications = data.notifications;
  state.unread = data.unread;
  state.notifPage = data.page;
  state.notifTotal = data.total;
  state.notifTotalPages = data.totalPages;
  updateBell();
}

let notifReconcileToken = 0;

// 本地重排只能保证当前页内部有序，跨页边界要回服务端对齐一次
async function reconcileNotifications(root) {
  const token = ++notifReconcileToken;
  try {
    const params = new URLSearchParams({
      page: String(state.notifPage),
      pageSize: String(PAGE_SIZE),
      filter: state.notifFilter,
    });
    const data = await api(`/notifications?${params.toString()}`);

    // 期间用户已经翻页、切筛选或离开该页面，丢弃这次结果
    if (token !== notifReconcileToken) return;
    if (currentPath() !== '/notifications') return;

    const changed = pageChanged(
      { notifications: data.notifications, total: data.total, unread: data.unread },
      { notifications: state.notifications, total: state.notifTotal, unread: state.unread },
    );

    applyNotificationPayload(data);
    if (changed) paintNotifications(root);
  } catch {
    // 对齐失败就保持本地状态，不影响继续操作
  }
}

/* ---------------- 证书 ---------------- */

async function viewCertificate(root) {
  const { certificate: c } = await api('/certificate');

  if (!c.canIssue) {
    root.innerHTML = `
      <div class="crumbs"><a href="#/me">我的服务</a><span>/</span><span>志愿证明</span></div>
      <div class="empty">
        还没有可开具的服务时长。<br>
        完成一次报名、签到并签退后，这里会自动生成带编号的志愿证明。
      </div>
    `;
    return;
  }

  const rows = c.projects.map((p) => `
    <tr>
      <td>${esc(p.title)}</td>
      <td>${esc(p.category)}</td>
      <td>${fmtDate(p.date)}</td>
      <td class="mono">${p.hours} h</td>
    </tr>
  `).join('');

  root.innerHTML = `
    <div class="crumbs no-print"><a href="#/me">我的服务</a><span>/</span><span>志愿证明</span></div>

    <div class="page-head no-print">
      <div>
        <h1>志愿服务时长证明</h1>
        <p class="desc">可打印或导出为 PDF 提交给学校、单位。证明编号由服务时长唯一生成。</p>
      </div>
      <button class="btn" data-action="print">打印 / 导出 PDF</button>
    </div>

    <div class="cert">
      <div class="cert-head">
        <div>
          <div class="cert-title">同 心 志 愿</div>
          <h2>志愿服务证明</h2>
        </div>
        <div class="cert-no">
          编号 ${esc(c.certNo)}<br>
          签发日期 ${new Date(c.issuedAt).toLocaleDateString('zh-CN')}
        </div>
      </div>

      <p class="cert-text">
        兹证明 <b>${esc(c.name)}</b> 同志于本平台参与公益志愿服务，
        累计完成服务时长
      </p>
      <div class="cert-hours mono">${c.totalHours} <span style="font-size:16px;font-weight:600">小时</span></div>

      <table class="table" style="margin-top:8px">
        <thead><tr><th>项目名称</th><th>类别</th><th>服务日期</th><th>时长</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>

      <div class="cert-foot">
        <div class="small muted">本证明由平台根据签到签退记录自动生成，仅证明参与事实，不替代机构盖章。</div>
        <div style="text-align:right">
          <div class="small muted">签发机构</div>
          <div style="font-weight:600;margin-top:2px">同心志愿平台</div>
        </div>
      </div>
    </div>
  `;
}

/* ---------------- 组织方工作台 ---------------- */

async function viewOrg(root) {
  const { summary, projects, skillDistribution, recentApplications } = await api('/dashboard');
  const maxSkill = Math.max(1, ...skillDistribution.map((s) => s.count));

  const projectRows = projects.map((p) => `
    <tr data-nav="/projects/${p.id}" style="cursor:pointer">
      <td>
        <strong>${esc(p.title)}</strong>
        <div class="small muted">${esc(p.city)} · ${dateRange(p.startDate, p.endDate)}</div>
      </td>
      <td><span class="badge ${p.status === 'open' ? 'ok' : 'gray'}">${p.status === 'open' ? '招募中' : '已结束'}</span>
        ${p.auditStatus === 'pending' ? '<span class="badge warn" style="margin-left:6px">待人工审核</span>' : ''}
        ${p.auditStatus === 'rejected' && p.aiStatus !== 'rejected' ? '<span class="badge bad" style="margin-left:6px">人工驳回</span>' : ''}
        ${aiStatusBadge(p)}</td>
      <td>
        <div style="display:flex;align-items:center;gap:8px;min-width:140px">
          <div class="progress"><i style="width:${Math.min(100, p.fillRate)}%"></i></div>
          <span class="small muted mono">${p.applicantCount}/${p.capacity}</span>
        </div>
      </td>
      <td class="mono">${p.approvedCount}</td>
      <td class="mono">${p.attendedCount}</td>
      <td class="mono">${p.totalHours}h</td>
    </tr>
  `).join('');

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>组织方工作台</h1>
        <p class="desc">报名、审核、到岗和技能画像都在这里。点项目行可进入报名管理。</p>
      </div>
      <a class="btn" href="#/org/new">发布新项目</a>
    </div>

    <div class="stat-grid">
      <div class="stat"><div class="label">运行中项目</div><div class="value mono">${summary.projects}</div><div class="foot">含已结束项目</div></div>
      <div class="stat"><div class="label">累计报名</div><div class="value mono">${summary.applications}</div><div class="foot">${summary.pending} 条待审核</div></div>
      <div class="stat"><div class="label">审核通过率</div><div class="value mono">${summary.approvalRate}<small>%</small></div><div class="foot">通过 ${summary.approved} 人</div></div>
      <div class="stat"><div class="label">到岗率</div><div class="value mono">${summary.attendanceRate}<small>%</small></div><div class="foot">${summary.attended} 人完成签到</div></div>
      <div class="stat"><div class="label">累计服务时长</div><div class="value mono">${summary.totalHours}<small>h</small></div><div class="foot">按签退记录统计</div></div>
      <div class="stat"><div class="label">平均满意度</div><div class="value mono">${summary.avgRating || '—'}${summary.avgRating ? '<small>/5</small>' : ''}</div><div class="foot">志愿者评分</div></div>
    </div>

    <div class="stack">
      <section class="panel">
        <div class="panel-head"><h2>项目报名情况</h2><span class="small muted">报名数 / 总名额</span></div>
        <div class="table-wrap">
          ${projects.length
            ? `<table class="table">
                 <thead><tr><th>项目</th><th>状态</th><th>报名进度</th><th>通过</th><th>到岗</th><th>时长</th></tr></thead>
                 <tbody>${projectRows}</tbody>
               </table>`
            : '<div class="panel-body muted small">还没有发布项目。</div>'}
        </div>
      </section>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:18px" class="org-two">
        <section class="panel">
          <div class="panel-head"><h2>志愿者技能画像</h2></div>
          <div class="panel-body">
            ${skillDistribution.length ? `<div class="bars">
              ${skillDistribution.map((s) => `
                <div class="bar-row">
                  <span>${esc(s.skill)}</span>
                  <span class="track"><i style="width:${Math.round((s.count / maxSkill) * 100)}%"></i></span>
                  <span class="num">${s.count}</span>
                </div>
              `).join('')}
            </div>` : '<div class="muted small">暂无报名数据。</div>'}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>最新报名</h2></div>
          <div class="panel-body">
            ${recentApplications.length ? recentApplications.map((a) => `
              <div class="apply-item" style="padding:10px 0">
                <div class="grow">
                  <h4 style="font-size:14px">${esc(a.volunteerName)}</h4>
                  <div class="meta">${esc(a.projectTitle)}</div>
                </div>
                <span class="badge ${STATUS[a.status].cls}">${STATUS[a.status].text}</span>
              </div>
            `).join('') : '<div class="muted small">暂无报名。</div>'}
          </div>
        </section>
      </div>
    </div>
  `;
}

/* ---------------- 发布项目 ---------------- */

function shiftRowHtml(index, shift = null) {
  return `
    <div class="shift-row">
      ${shift ? `<input type="hidden" name="shiftId" value="${shift.id}">` : ''}
      <div class="field">
        <label>岗位名称</label>
        <input type="text" name="shiftName" placeholder="上午场 09:00-12:00" required value="${shift ? esc(shift.name) : ''}">
      </div>
      <div class="field">
        <label>开始时间</label>
        <input type="datetime-local" name="shiftStart" required value="${shift ? esc(shift.startAt) : ''}">
      </div>
      <div class="field">
        <label>结束时间</label>
        <input type="datetime-local" name="shiftEnd" required value="${shift ? esc(shift.endAt) : ''}">
      </div>
      <div class="field">
        <label>名额</label>
        <input type="number" name="shiftCapacity" min="1" max="200" value="${shift ? shift.capacity : index === 0 ? 8 : 6}" required>
      </div>
      <button type="button" class="icon-btn" data-action="remove-shift" title="删除该岗位">×</button>
    </div>
  `;
}

async function viewNewProject(root) {
  const categories = state.meta.categories
    .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  const skillOptions = state.meta.skills
    .map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');

  root.innerHTML = `
    <div class="crumbs"><a href="#/org">组织方工作台</a><span>/</span><span>发布项目</span></div>
    <div class="page-head">
      <div>
        <h1>发布公益项目</h1>
        <p class="desc">${state.meta.manualAudit ? '提交后先进行 AI 初审，再进入人工审核。请填写真实清晰的项目与岗位信息，乱填内容会被直接驳回。' : '提交后进行 AI 初审，未发现明显问题即自动公开（当前已关闭人工审核）。请填写真实清晰的项目与岗位信息，乱填内容会被直接驳回。'}</p>
      </div>
    </div>

    <section class="panel">
      <div class="panel-body">
        <form data-form="new-project">
          <div class="form-grid">
            <div class="field full">
              <label for="n-title">项目名称</label>
              <input id="n-title" name="title" type="text" placeholder="西湖晨间净滩行动" required>
            </div>
            <div class="field">
              <label for="n-category">项目分类</label>
              <select id="n-category" name="category">${categories}</select>
            </div>
            <div class="field">
              <label for="n-city">所在城市</label>
              <input id="n-city" name="city" type="text" placeholder="杭州" required>
            </div>
            <div class="field">
              <label for="n-start">开始日期</label>
              <input id="n-start" name="startDate" type="date" required>
            </div>
            <div class="field">
              <label for="n-end">结束日期</label>
              <input id="n-end" name="endDate" type="date" required>
            </div>
            <div class="field full">
              <label for="n-address">集合地点</label>
              <input id="n-address" name="address" type="text" placeholder="西湖区北山街 78 号（断桥集合点）">
            </div>
            <div class="field full">
              <label for="n-tags">需要的技能标签</label>
              <input id="n-tags" name="tags" type="text" placeholder="活动执行, 摄影, 文案写作">
              <div class="hint">用逗号分隔。这些标签会和志愿者的技能做匹配，参考：${skillOptions ? state.meta.skills.slice(0, 8).join('、') : ''}</div>
            </div>
            <div class="field full">
              <label for="n-desc">项目介绍</label>
              <textarea id="n-desc" name="description" placeholder="做什么、需要什么样的人、现场提供什么支持、有什么注意事项" required></textarea>
            </div>
          </div>

          <div class="divider"></div>

          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
            <h2 style="font-size:15px">服务岗位</h2>
            <button type="button" class="btn ghost sm" data-action="add-shift">添加岗位</button>
          </div>
          <div id="shift-rows">${shiftRowHtml(0)}</div>

          <div class="divider"></div>
          <div style="display:flex;gap:10px;justify-content:flex-end">
            <a class="btn ghost" href="#/org">取消</a>
            <button class="btn" type="submit">发布项目</button>
          </div>
        </form>
      </div>
    </section>
  `;
}

/* ---------------- 编辑项目 ---------------- */

async function viewEditProject(root, id) {
  const { project } = await api(`/projects/${id}`);

  if (!(state.user.role === 'organizer' && project.organizerId === state.user.id)) {
    root.innerHTML = '<div class="empty">只能编辑自己发布的项目</div>';
    return;
  }

  const categories = state.meta.categories
    .map((c) => `<option value="${esc(c)}" ${c === project.category ? 'selected' : ''}>${esc(c)}</option>`)
    .join('');

  root.innerHTML = `
    <div class="crumbs">
      <a href="#/org">组织方工作台</a><span>/</span>
      <a href="#/projects/${project.id}">${esc(project.title)}</a><span>/</span>
      <span>编辑项目</span>
    </div>
    <div class="page-head">
      <div>
        <h1>编辑公益项目</h1>
        <p class="desc">已有报名的岗位不能把名额改到低于报名人数，也不能直接删除，避免志愿者记录失去岗位信息。</p>
      </div>
    </div>

    <section class="panel">
      <div class="panel-body">
        <form data-form="edit-project" data-id="${project.id}">
          <div class="form-grid">
            <div class="field full">
              <label for="e-title">项目名称</label>
              <input id="e-title" name="title" type="text" value="${esc(project.title)}" required>
            </div>
            <div class="field">
              <label for="e-category">项目分类</label>
              <select id="e-category" name="category">${categories}</select>
            </div>
            <div class="field">
              <label for="e-city">所在城市</label>
              <input id="e-city" name="city" type="text" value="${esc(project.city)}" required>
            </div>
            <div class="field">
              <label for="e-start">开始日期</label>
              <input id="e-start" name="startDate" type="date" value="${esc(project.startDate)}" required>
            </div>
            <div class="field">
              <label for="e-end">结束日期</label>
              <input id="e-end" name="endDate" type="date" value="${esc(project.endDate)}" required>
            </div>
            <div class="field full">
              <label for="e-address">集合地点</label>
              <input id="e-address" name="address" type="text" value="${esc(project.address || '')}">
            </div>
            <div class="field full">
              <label for="e-tags">需要的技能标签</label>
              <input id="e-tags" name="tags" type="text" value="${esc(project.tags.join(', '))}">
              <div class="hint">用逗号分隔。这些标签会和志愿者的技能做匹配。</div>
            </div>
            <div class="field full">
              <label for="e-desc">项目介绍</label>
              <textarea id="e-desc" name="description" required>${esc(project.description)}</textarea>
            </div>
          </div>

          <div class="divider"></div>

          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
            <h2 style="font-size:15px">服务岗位</h2>
            <button type="button" class="btn ghost sm" data-action="add-shift">添加岗位</button>
          </div>
          <div id="shift-rows">${project.shifts.map((s, i) => shiftRowHtml(i, s)).join('')}</div>

          <div class="divider"></div>
          <div style="display:flex;gap:10px;justify-content:flex-end">
            <a class="btn ghost" href="#/projects/${project.id}">取消</a>
            <button class="btn" type="submit">保存修改</button>
          </div>
        </form>
      </div>
    </section>
  `;
}

/* ---------------- 项目审核 ---------------- */

async function viewAdminAudit(root) {
  const { projects } = await api('/admin/projects?status=pending');

  const rows = projects.map((p) => `
    <article class="card" style="margin-bottom:14px">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <span class="badge warn">待人工审核</span>
        ${aiStatusBadge(p)}
        <span class="badge">${esc(p.category)}</span>
        <span class="badge line">${esc(p.city || '地点待定')}</span>
      </div>
      <h3 style="margin:10px 0 6px;font-size:17px">${esc(p.title)}</h3>
      <p class="small muted" style="margin:0 0 10px">
        ${esc(p.organizerName)} · ${fmtDate(p.startDate)} — ${fmtDate(p.endDate)} · 提交于 ${fmtDateTime(p.createdAt)}
      </p>
      <p style="margin:0 0 10px;white-space:pre-wrap">${esc(p.description).slice(0, 240)}</p>
      ${p.aiNote ? `<div class="alert ${p.aiStatus === 'passed' ? 'ok' : 'warn'}"><strong>AI 初审：</strong>${esc(p.aiNote)}</div>` : ''}
      ${p.tags.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">${p.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button class="btn ghost sm" data-action="audit" data-id="${p.id}" data-result="reject">人工驳回</button>
        <button class="btn sm" data-action="audit" data-id="${p.id}" data-result="approve">人工通过</button>
      </div>
    </article>
  `).join('');

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>项目审核</h1>
        <p class="desc">${state.meta.manualAudit ? '项目已完成 AI 初审。人工通过后才会出现在广场，并推送给订阅了新项目提醒的志愿者。' : '当前已关闭人工审核，AI 未驳回的项目会自动公开，此队列通常为空。'}</p>
      </div>
      <a class="btn ghost" href="#/projects">去项目广场</a>
    </div>
    ${projects.length ? rows : `
      <div class="empty">
        <h3>${state.meta.manualAudit ? '没有待人工审核的项目' : '人工审核已关闭'}</h3>
        <p>${state.meta.manualAudit ? '通过 AI 初审或需要人工复核的新项目会出现在这里，AI 明确驳回的项目不会进入此列表。' : '项目发布后经 AI 初审未发现明显问题即自动公开，无需人工审核。'}</p>
      </div>
    `}
  `;
}

/* ---------------- 事件处理 ---------------- */

document.addEventListener('click', async (event) => {
  const navEl = event.target.closest('[data-nav]');
  if (navEl) {
    const target = navEl.getAttribute('data-nav');
    if (target !== currentPath()) location.hash = target;
    return;
  }

  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  try {
    switch (action) {
      case 'logout': {
        await api('/auth/logout', { method: 'POST' });
        state.user = null;
        state.stats = {};
        state.notifications = [];
        state.unread = 0;
        state.notifPage = 1;
        state.notifFilter = 'all';
        state.notifTotal = 0;
        state.notifTotalPages = 1;
        location.hash = '/login';
        render();
        toast('已退出登录');
        break;
      }
      case 'fill-demo': {
        const form = document.querySelector('form[data-form="login"]');
        form.querySelector('[name=email]').value = btn.dataset.email;
        form.querySelector('[name=password]').value = '123456';
        toast('已填入演示账号，点击登录即可');
        break;
      }
      case 'audit': {
        const id = Number(btn.dataset.id);
        const approve = btn.dataset.result === 'approve';
        let note = '';
        if (!approve) {
          note = (window.prompt('驳回原因（会通知组织方）') || '').trim();
          if (!note) {
            toast('驳回必须填写原因', 'bad');
            break;
          }
        }
        await api(`/admin/projects/${id}`, {
          method: 'PATCH',
          body: { action: approve ? 'approve' : 'reject', note },
        });
        toast(approve ? '已通过审核，并推送给志愿者' : '已驳回并通知组织方');
        await viewAdminAudit(document.getElementById('view'));
        break;
      }
      case 'filter-category': {
        state.filters.category = btn.dataset.value;
        await viewProjects(document.getElementById('view'));
        break;
      }
      case 'review': {
        await api(`/applications/${btn.dataset.id}`, {
          method: 'PATCH',
          body: { status: btn.dataset.status },
        });
        toast(btn.dataset.status === 'approved' ? '已通过该报名' : '已拒绝该报名');
        render();
        break;
      }
      case 'toggle-project': {
        await api(`/projects/${btn.dataset.id}`, {
          method: 'PATCH',
          body: { status: btn.dataset.status },
        });
        toast('项目状态已更新');
        render();
        break;
      }
      case 'checkin': {
        await api(`/applications/${btn.dataset.id}/checkin`, { method: 'POST' });
        toast('签到成功，记得服务结束后签退');
        render();
        break;
      }
      case 'checkout': {
        const res = await api(`/applications/${btn.dataset.id}/checkout`, { method: 'POST' });
        toast(`签退成功，本次计入 ${res.hours} 小时`);
        render();
        break;
      }
      case 'toggle-feedback': {
        const wrapper = btn.closest('.apply-item').nextElementSibling;
        if (wrapper && wrapper.classList.contains('fb-form')) wrapper.hidden = !wrapper.hidden;
        break;
      }
      case 'go-certificate': {
        location.hash = '/certificate';
        break;
      }
      case 'notif-open': {
        const id = Number(btn.dataset.id);
        const link = btn.dataset.link;
        const target = state.notifications.find((n) => n.id === id);
        if (target && !target.read) {
          const res = await api('/notifications/read', { method: 'POST', body: { id } });
          state.unread = res.unread;
          target.read = true;
          updateBell();

          const local = markReadLocally({
            notifications: state.notifications,
            total: state.notifTotal,
            totalPages: state.notifTotalPages,
            filter: state.notifFilter,
          }, id);
          state.notifications = local.notifications;
          state.notifTotal = local.total;
          state.notifTotalPages = local.totalPages;
          paintNotifications(document.getElementById('view'));
        }
        if (link && link !== currentPath()) {
          location.hash = link;
        } else if (link) {
          render();
        } else {
          // 停留当前页：先本地沉底，再回服务端把跨页边界对齐
          await reconcileNotifications(document.getElementById('view'));
        }
        break;
      }
      case 'notif-all-read': {
        await api('/notifications/read', { method: 'POST', body: { all: true } });
        state.unread = 0;
        updateBell();
        await viewNotifications(document.getElementById('view'));
        toast('已全部标记为已读');
        break;
      }
      case 'notif-filter': {
        state.notifFilter = btn.dataset.value === 'unread' ? 'unread' : 'all';
        state.notifPage = 1;
        await viewNotifications(document.getElementById('view'));
        break;
      }
      case 'notif-page': {
        state.notifPage = Math.max(1, Number(btn.dataset.page) || 1);
        await viewNotifications(document.getElementById('view'));
        break;
      }
      case 'delete-notif': {
        const res = await api(`/notifications/${btn.dataset.id}`, { method: 'DELETE' });
        state.unread = res.unread;
        updateBell();
        toast('已删除该通知');
        await viewNotifications(document.getElementById('view'));
        break;
      }
      case 'print': {
        window.print();
        break;
      }
      case 'rm-skill': {
        const skills = state.user.skills.filter((s) => s !== btn.dataset.skill);
        const data = await api('/profile', { method: 'PATCH', body: { skills } });
        state.user = data.user;
        toast('技能已更新');
        await viewMe(document.getElementById('view'));
        break;
      }
      case 'toggle-avail': {
        const value = btn.dataset.value;
        const current = state.user.availability;
        const availability = current.includes(value)
          ? current.filter((a) => a !== value)
          : [...current, value];
        const data = await api('/profile', { method: 'PATCH', body: { availability } });
        state.user = data.user;
        await viewMe(document.getElementById('view'));
        break;
      }
      case 'add-shift': {
        const rows = document.getElementById('shift-rows');
        const div = document.createElement('div');
        div.innerHTML = shiftRowHtml(rows.children.length);
        rows.appendChild(div.firstElementChild);
        break;
      }
      case 'remove-shift': {
        const rows = document.getElementById('shift-rows');
        if (rows.children.length === 1) {
          toast('至少保留一个岗位', 'error');
          break;
        }
        btn.closest('.shift-row').remove();
        break;
      }
      default:
        break;
    }
  } catch (err) {
    toast(err.message, 'error');
  }
});

function formToObject(form) {
  const data = {};
  new FormData(form).forEach((value, key) => {
    data[key] = typeof value === 'string' ? value.trim() : value;
  });
  return data;
}

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  const payload = formToObject(form);
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;

  try {
    switch (kind) {
      case 'login': {
        const data = await api('/auth/login', { method: 'POST', body: payload });
        state.user = data.user;
        await refreshMe();
        await refreshNotifications();
        location.hash = landingFor(state.user.role);
        await render();
        toast(`欢迎回来，${state.user.name}`);
        break;
      }
      case 'register': {
        const data = await api('/auth/register', { method: 'POST', body: payload });
        state.user = data.user;
        await refreshMe();
        await refreshNotifications();
        location.hash = landingFor(state.user.role);
        await render();
        toast('账号已创建，先去完善技能和可用时间吧');
        break;
      }
      case 'filter': {
        state.filters.q = payload.q || '';
        state.filters.city = payload.city || '';
        await viewProjects(document.getElementById('view'));
        break;
      }
      case 'apply': {
        const picked = form.querySelector('input[name="shift"]:checked');
        if (!picked) throw new Error('请先选择一个岗位');
        await api('/applications', {
          method: 'POST',
          body: {
            projectId: Number(form.dataset.id),
            shiftId: Number(picked.value),
            message: payload.message || '',
          },
        });
        toast('报名已提交，等待组织方审核');
        await refreshMe();
        render();
        break;
      }
      case 'profile': {
        const data = await api('/profile', { method: 'PATCH', body: payload });
        state.user = data.user;
        toast('资料已保存');
        await viewMe(document.getElementById('view'));
        break;
      }
      case 'notify-settings': {
        const checked = form.querySelector('[name=notifyNewProjects]').checked;
        const data = await api('/profile', {
          method: 'PATCH',
          body: { notifyNewProjects: checked },
        });
        state.user = data.user;
        toast(checked ? '已开启新项目通知' : '已关闭新项目通知');
        await viewMe(document.getElementById('view'));
        break;
      }
      case 'add-skill': {
        const skill = (payload.skill || '').trim();
        if (!skill) throw new Error('请输入技能名称');
        if (state.user.skills.includes(skill)) throw new Error('该技能已存在');
        if (state.user.skills.length >= 12) throw new Error('技能最多添加 12 个');
        const data = await api('/profile', {
          method: 'PATCH',
          body: { skills: [...state.user.skills, skill] },
        });
        state.user = data.user;
        toast('技能已添加');
        await viewMe(document.getElementById('view'));
        break;
      }
      case 'feedback': {
        await api(`/applications/${form.dataset.id}/feedback`, {
          method: 'POST',
          body: { rating: Number(payload.rating), feedback: payload.feedback || '' },
        });
        toast('评价已提交，谢谢你的反馈');
        await viewMe(document.getElementById('view'));
        break;
      }
      case 'new-project': {
        const rows = [...document.querySelectorAll('#shift-rows .shift-row')];
        const shifts = rows.map((row) => ({
          name: row.querySelector('[name=shiftName]').value.trim(),
          startAt: row.querySelector('[name=shiftStart]').value,
          endAt: row.querySelector('[name=shiftEnd]').value,
          capacity: Number(row.querySelector('[name=shiftCapacity]').value),
        }));
        if (shifts.some((s) => !s.name || !s.startAt || !s.endAt)) {
          throw new Error('请完整填写每个岗位的名称与时间');
        }
        const { project } = await api('/projects', {
          method: 'POST',
          body: {
            title: payload.title,
            category: payload.category,
            city: payload.city,
            address: payload.address,
            startDate: payload.startDate,
            endDate: payload.endDate,
            description: payload.description,
            tags: (payload.tags || '').split(/[,，\s]+/).filter(Boolean),
            shifts,
          },
        });
        if (project.auditStatus === 'rejected') {
          toast(`AI 初审未通过：${project.aiNote}`, 'error');
        } else {
          toast(project.aiStatus === 'passed' ? 'AI 初审通过，已转人工审核' : '已提交，AI 初审建议人工复核');
        }
        location.hash = `/projects/${project.id}`;
        break;
      }
      case 'edit-project': {
        const id = Number(form.dataset.id);
        const rows = [...document.querySelectorAll('#shift-rows .shift-row')];
        const shifts = rows.map((row) => {
          const shiftId = row.querySelector('[name=shiftId]');
          return {
            ...(shiftId ? { id: Number(shiftId.value) } : {}),
            name: row.querySelector('[name=shiftName]').value.trim(),
            startAt: row.querySelector('[name=shiftStart]').value,
            endAt: row.querySelector('[name=shiftEnd]').value,
            capacity: Number(row.querySelector('[name=shiftCapacity]').value),
          };
        });
        if (shifts.length === 0) throw new Error('请至少保留一个服务岗位');
        if (shifts.some((s) => !s.name || !s.startAt || !s.endAt)) {
          throw new Error('请完整填写每个岗位的名称与时间');
        }

        const { project } = await api(`/projects/${id}`, {
          method: 'PATCH',
          body: {
            title: payload.title,
            category: payload.category,
            city: payload.city,
            address: payload.address,
            startDate: payload.startDate,
            endDate: payload.endDate,
            description: payload.description,
            tags: (payload.tags || '').split(/[,，\s]+/).filter(Boolean),
            shifts,
          },
        });
        if (project.auditStatus === 'rejected') {
          toast(`AI 初审未通过：${project.aiNote}`, 'error');
        } else {
          toast(project.aiStatus === 'passed' ? '修改已保存，AI 初审通过并转人工复审' : '修改已保存，等待人工复核');
        }
        location.hash = `/projects/${project.id}`;
        break;
      }
      default:
        break;
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

/* ---------------- 启动 ---------------- */

async function refreshMe() {
  const [me, meta] = await Promise.all([api('/auth/me'), api('/meta')]);
  state.user = me.user;
  state.stats = me.stats || {};
  state.meta = meta;
}

async function boot() {
  try {
    await refreshMe();
  } catch {
    state.user = null;
  }
  if (state.user) await refreshNotifications();
  if (!state.user && !location.hash) location.hash = '/login';
  render();
  window.addEventListener('hashchange', () => render());
  // 每 45 秒刷新一次未读角标，组织方审核后志愿者能及时看到
  setInterval(() => { refreshNotifications(); }, 45000);
}

boot();
