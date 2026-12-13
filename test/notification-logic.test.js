'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PAGE_SIZE,
  sortNotifications,
  notifSignature,
  markReadLocally,
  pageChanged,
  paginate,
} = require('../public/notification-logic.js');

// id 越大时间越新，方便断言顺序
function make(id, opts = {}) {
  return {
    id,
    read: Boolean(opts.read),
    title: `通知 ${id}`,
    createdAt: opts.createdAt || new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString(),
  };
}

function makeMany(count) {
  return Array.from({ length: count }, (_, i) => make(count - i));
}

/* ---------------- 排序 ---------------- */

test('未读置顶：已读条目时间更新也排在未读之后', () => {
  const items = [
    make(1, { read: true, createdAt: '2026-01-01T10:00:00.000Z' }),
    make(2, { createdAt: '2026-01-01T09:00:00.000Z' }),
  ];
  assert.deepEqual(sortNotifications(items).map((n) => n.id), [2, 1]);
});

test('同一已读状态下按时间倒序，同时间按 id 倒序兜底', () => {
  const items = [
    make(3, { createdAt: '2026-01-01T09:00:00.000Z' }),
    make(1, { createdAt: '2026-01-01T10:00:00.000Z' }),
    make(2, { createdAt: '2026-01-01T10:00:00.000Z' }),
  ];
  assert.deepEqual(sortNotifications(items).map((n) => n.id), [2, 1, 3]);
});

test('排序不修改入参数组', () => {
  const items = [make(1, { read: true }), make(2), make(3)];
  const before = items.map((n) => n.id);
  sortNotifications(items);
  assert.deepEqual(items.map((n) => n.id), before);
});

test('createdAt 非法时按 0 处理，不影响其余条目排序', () => {
  const items = [
    make(1, { createdAt: '不是时间' }),
    make(2, { createdAt: '2026-01-01T09:00:00.000Z' }),
  ];
  assert.deepEqual(sortNotifications(items).map((n) => n.id), [2, 1]);
});

/* ---------------- 签名比对 ---------------- */

test('签名同时反映顺序与已读状态', () => {
  assert.equal(notifSignature([make(1), make(2)]), '1:0,2:0');
  assert.equal(notifSignature([make(2), make(1)]), '2:0,1:0');
  assert.notEqual(notifSignature([make(1)]), notifSignature([make(1, { read: true })]));
});

test('pageChanged：内容完全一致时返回 false', () => {
  const items = makeMany(8);
  assert.equal(
    pageChanged(
      { notifications: items, total: 8, unread: 8 },
      { notifications: items, total: 8, unread: 8 },
    ),
    false,
  );
});

test('pageChanged：仅未读数变化也要重绘（页头文案依赖它）', () => {
  const items = makeMany(8);
  assert.equal(
    pageChanged(
      { notifications: items, total: 8, unread: 7 },
      { notifications: items, total: 8, unread: 8 },
    ),
    true,
  );
});

test('pageChanged：服务端返回为空时保守判定为需要重绘', () => {
  assert.equal(pageChanged(null, { notifications: [], total: 0, unread: 0 }), true);
});

/* ---------------- 本地标记已读 ---------------- */

test('未读筛选下：点击后该条移除，总数与页数同步修正', () => {
  const state = {
    notifications: makeMany(8),
    total: 9,
    totalPages: 2,
    filter: 'unread',
  };
  const next = markReadLocally(state, 8);

  assert.equal(next.notifications.length, 7);
  assert.equal(next.total, 8);
  assert.equal(next.totalPages, 1);
  assert.ok(!next.notifications.some((n) => n.id === 8));
});

test('全部筛选下：点击后沉到已读区末尾，条数与总数不变', () => {
  const state = {
    notifications: makeMany(4),
    total: 10,
    totalPages: 2,
    filter: 'all',
  };
  const next = markReadLocally(state, 3);

  assert.equal(next.notifications.length, 4);
  assert.equal(next.total, 10);
  assert.equal(next.totalPages, 2);
  assert.deepEqual(next.notifications.map((n) => n.id), [4, 2, 1, 3]);
  assert.equal(next.notifications.at(-1).read, true);
});

test('本地标记已读不修改传入的 state 与其中的对象', () => {
  const list = makeMany(3);
  const state = { notifications: list, total: 3, totalPages: 1, filter: 'all' };
  markReadLocally(state, 3);

  assert.equal(state.notifications.length, 3);
  assert.deepEqual(state.notifications.map((n) => n.read), [false, false, false]);
});

/* ---------------- 跨页对齐（核心回归） ---------------- */

test('跨页对齐：第 1 页首条标记已读后，本地页必须判定为需要重新对齐', () => {
  const all = makeMany(13); // 13 条未读，8 条一页共 2 页
  const page1 = paginate(sortNotifications(all), 1);
  assert.deepEqual(page1.items.map((n) => n.id), [13, 12, 11, 10, 9, 8, 7, 6]);

  const clicked = page1.items[0]; // id 13，本地点击后沉底

  // 本地乐观更新：仍然停留在第 1 页，条数不变
  const local = markReadLocally(
    { notifications: page1.items, total: 13, totalPages: 2, filter: 'all' },
    clicked.id,
  );
  assert.equal(local.notifications.length, PAGE_SIZE);
  assert.equal(local.notifications.at(-1).id, 13);

  // 服务端在标记已读后重新分页：13 号掉出第 1 页，第 9 条被拉上来
  const afterAll = all.map((n) => (n.id === clicked.id ? { ...n, read: true } : n));
  const serverPage1 = paginate(sortNotifications(afterAll), 1);
  assert.deepEqual(serverPage1.items.map((n) => n.id), [12, 11, 10, 9, 8, 7, 6, 5]);

  // 这正是本地重排覆盖不到的跨页边界，必须回服务端对齐
  assert.equal(
    pageChanged(
      { notifications: serverPage1.items, total: 13, unread: 12 },
      { notifications: local.notifications, total: local.total, unread: 13 },
    ),
    true,
  );

  // 对齐之后两边应当完全一致
  assert.equal(
    pageChanged(
      { notifications: serverPage1.items, total: 13, unread: 12 },
      { notifications: serverPage1.items, total: 13, unread: 12 },
    ),
    false,
  );
});

test('跨页对齐：最后一页不足一页时，条目沉底仍留在原页', () => {
  const all = makeMany(10);
  const page2 = paginate(sortNotifications(all), 2);
  assert.deepEqual(page2.items.map((n) => n.id), [2, 1]);

  const local = markReadLocally(
    { notifications: page2.items, total: 10, totalPages: 2, filter: 'all' },
    2,
  );

  const afterAll = all.map((n) => (n.id === 2 ? { ...n, read: true } : n));
  const serverPage2 = paginate(sortNotifications(afterAll), 2);

  assert.deepEqual(serverPage2.items.map((n) => n.id), [1, 2]);
  assert.equal(
    pageChanged(
      { notifications: serverPage2.items, total: 10, unread: 9 },
      { notifications: local.notifications, total: local.total, unread: 10 },
    ),
    true,
  );
});

test('跨页对齐：未读筛选下点完整页最后一条，页码回退到仍有数据的页', () => {
  const state = {
    notifications: [make(9)],
    total: 9,
    totalPages: 2,
    filter: 'unread',
  };
  const local = markReadLocally(state, 9);

  assert.equal(local.total, 8);
  assert.equal(local.totalPages, 1);
  assert.equal(local.notifications.length, 0);

  const serverPage1 = paginate(makeMany(8), 1);
  assert.equal(serverPage1.totalPages, 1);
  assert.equal(serverPage1.items.length, 8);
});

/* ---------------- 分页推演 ---------------- */

test('paginate：页码越界收敛到最后一页', () => {
  const list = makeMany(13);
  const result = paginate(sortNotifications(list), 99);
  assert.equal(result.page, 2);
  assert.equal(result.items.length, 5);
});

test('paginate：空列表也返回 1 页', () => {
  const result = paginate([], 1);
  assert.equal(result.page, 1);
  assert.equal(result.totalPages, 1);
  assert.deepEqual(result.items, []);
});

test('PAGE_SIZE 与前端请求保持一致（8 条一页）', () => {
  assert.equal(PAGE_SIZE, 8);
});

/* ---------------- 追加的边界用例 ---------------- */

test('markReadLocally：传入不存在的 id，未读筛选下总数不得被扣', () => {
  const state = {
    notifications: makeMany(3),
    total: 9,
    totalPages: 2,
    filter: 'unread',
  };
  const next = markReadLocally(state, 999);

  assert.equal(next.notifications.length, 3);
  assert.equal(next.total, 9);
  assert.equal(next.totalPages, 2);
});

test('markReadLocally：不存在的 id 在全部筛选下也不影响总数与顺序', () => {
  const state = {
    notifications: makeMany(3),
    total: 5,
    totalPages: 1,
    filter: 'all',
  };
  const next = markReadLocally(state, 999);

  assert.equal(next.total, 5);
  assert.deepEqual(next.notifications.map((n) => n.id), [3, 2, 1]);
});

test('markReadLocally：未读筛选下总数减到 0 时页数仍为 1', () => {
  const state = {
    notifications: [make(1)],
    total: 1,
    totalPages: 1,
    filter: 'unread',
  };
  const next = markReadLocally(state, 1);

  assert.equal(next.notifications.length, 0);
  assert.equal(next.total, 0);
  assert.equal(next.totalPages, 1);
});

test('paginate：条目数正好是页大小的整数倍时，最后一页是满页', () => {
  const result = paginate(makeMany(16), 2);
  assert.equal(result.totalPages, 2);
  assert.equal(result.items.length, PAGE_SIZE);
  assert.equal(result.page, 2);
});

test('paginate：pageSize 小于 1 时按 1 条处理', () => {
  const result = paginate(makeMany(3), 2, 0);
  assert.equal(result.totalPages, 3);
  assert.equal(result.items.length, 1);
  assert.equal(result.page, 2);
});

test('paginate：页码为 0 或负数时回落到第 1 页', () => {
  const list = makeMany(10);
  assert.equal(paginate(list, 0).page, 1);
  assert.equal(paginate(list, -5).page, 1);
});

test('sortNotifications：空数组与单条元素不报错', () => {
  assert.deepEqual(sortNotifications([]), []);
  assert.deepEqual(sortNotifications([make(1)]).map((n) => n.id), [1]);
});

test('pageChanged：条目相同但顺序不同也要判定为变化', () => {
  const a = makeMany(3);
  const b = [a[2], a[1], a[0]];
  assert.equal(
    pageChanged(
      { notifications: a, total: 3, unread: 3 },
      { notifications: b, total: 3, unread: 3 },
    ),
    true,
  );
});
