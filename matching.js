'use strict';

// 志愿者 — 公益项目 匹配度算法
// 四个维度加权：技能契合 45 分 / 地域可达 20 分 / 时间可用 20 分 / 历史偏好 15 分

const WEIGHTS = { skill: 45, city: 20, time: 20, interest: 15 };

function normalize(text) {
  return String(text || '').trim().toLowerCase();
}

// 把岗位时间换算成志愿者填写的「可用时段」口径
function slotLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const weekend = d.getDay() === 0 || d.getDay() === 6;
  const hour = d.getHours();
  const part = hour < 18 ? '白天' : '晚间';
  return `${weekend ? '周末' : '工作日'}${part}`;
}

function slotMatches(need, available) {
  const a = normalize(available);
  if (a.includes('全天')) {
    return normalize(need).startsWith(a.replace('全天', '')) || a === '全天';
  }
  return normalize(need) === a;
}

function skillHits(userSkills, projectTags) {
  const skills = userSkills.map(normalize).filter(Boolean);
  return projectTags.filter((tag) => {
    const t = normalize(tag);
    return skills.some((s) => t.includes(s) || s.includes(t));
  });
}

/**
 * @param {object} user 志愿者（含 skills / availability / city）
 * @param {object} project 项目（含 tags / city / category）
 * @param {object[]} shifts 该项目的岗位
 * @param {string[]} preferredCategories 该志愿者历史报名过的分类
 */
function scoreProject(user, project, shifts, preferredCategories = []) {
  const reasons = [];
  const detail = {};

  // 1. 技能契合
  const tags = project.tags || [];
  const hits = skillHits(user.skills || [], tags);
  const skillBase = Math.min(3, Math.max(tags.length, 1));
  const skillRatio = Math.min(1, hits.length / skillBase);
  detail.skill = Math.round(skillRatio * WEIGHTS.skill);
  if (hits.length) {
    reasons.push(`技能对口：${hits.join('、')}`);
  } else if (tags.length) {
    reasons.push('暂无直接对口的技能标签，可作通用岗参与');
  }

  // 2. 地域可达
  const userCity = normalize(user.city);
  const projectCity = normalize(project.city);
  if (userCity && projectCity && userCity === projectCity) {
    detail.city = WEIGHTS.city;
    reasons.push(`同城项目（${project.city}），通勤可控`);
  } else if (projectCity.includes('线上') || normalize(project.address).includes('线上')) {
    detail.city = WEIGHTS.city - 2;
    reasons.push('线上可参与，不受地域限制');
  } else if (!userCity) {
    detail.city = Math.round(WEIGHTS.city * 0.4);
    reasons.push('未填写所在城市，建议补充后提高推荐精度');
  } else {
    detail.city = 0;
    reasons.push(`跨城参与（${project.city}），需自行安排交通`);
  }

  // 3. 时间可用
  const available = user.availability || [];
  const needSlots = [...new Set(shifts.map((s) => slotLabel(s.start_at)).filter(Boolean))];
  const timeHits = needSlots.filter((slot) => available.some((a) => slotMatches(slot, a)));
  if (needSlots.length === 0) {
    detail.time = Math.round(WEIGHTS.time * 0.5);
    reasons.push('项目未公布具体排班，可联系主办方确认');
  } else if (timeHits.length) {
    detail.time = Math.round((timeHits.length / needSlots.length) * WEIGHTS.time);
    reasons.push(`时段吻合：${timeHits.join('、')}`);
  } else if (available.length) {
    detail.time = 0;
    reasons.push(`排班为 ${needSlots.join('、')}，与你的可用时间不重叠`);
  } else {
    detail.time = Math.round(WEIGHTS.time * 0.4);
    reasons.push('未填写可用时段，建议补充后提高推荐精度');
  }

  // 4. 历史偏好
  const pref = preferredCategories.map(normalize);
  if (pref.includes(normalize(project.category))) {
    detail.interest = WEIGHTS.interest;
    reasons.push(`与你参与过的「${project.category}」类项目一致`);
  } else {
    detail.interest = Math.round(WEIGHTS.interest * 0.4);
  }

  const score = detail.skill + detail.city + detail.time + detail.interest;

  return {
    score,
    label: score >= 75 ? '高度匹配' : score >= 50 ? '较为匹配' : '可尝试',
    detail,
    reasons,
  };
}

module.exports = { scoreProject, slotLabel, WEIGHTS };
