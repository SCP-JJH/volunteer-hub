/**
 * 消息中心的纯逻辑：排序、签名比对、本地标记已读、分页推演。
 * 同一份代码同时供浏览器（window.NotificationLogic）和 Node 单元测试使用，
 * 避免测试里再维护一份"和线上不完全一样"的实现。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NotificationLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PAGE_SIZE = 8;

  function timeOf(item) {
    const t = Date.parse(item.createdAt);
    return Number.isNaN(t) ? 0 : t;
  }

  // 与服务端 ORDER BY 保持一致：未读在前，组内按时间倒序，同时间按 id 倒序
  function sortNotifications(list) {
    return [...list].sort((a, b) => {
      if (Boolean(a.read) !== Boolean(b.read)) return a.read ? 1 : -1;
      return (timeOf(b) - timeOf(a)) || (b.id - a.id);
    });
  }

  // 只关心"这一页有哪些条目、各自是否已读"，用于判断要不要重绘
  function notifSignature(list) {
    return list.map((n) => `${n.id}:${n.read ? 1 : 0}`).join(',');
  }

  /**
   * 本地标记已读的结果。
   * - 未读筛选下：该条直接消失，总数和页数一起减
   * - 全部筛选下：沉到已读区，当前页条数不变
   * 返回新对象，不修改传入的 state。
   */
  function markReadLocally(state, id) {
    const list = state.notifications || [];
    const total = state.total || 0;

    if (state.filter === 'unread') {
      const notifications = list.filter((n) => n.id !== id);
      // 只有真的移除了才扣总数，避免传入不存在的 id 时把计数扣错
      const removed = list.length - notifications.length;
      const nextTotal = Math.max(0, total - removed);
      return {
        notifications,
        total: nextTotal,
        totalPages: Math.max(1, Math.ceil(nextTotal / PAGE_SIZE)),
      };
    }

    const notifications = sortNotifications(
      list.map((n) => (n.id === id ? { ...n, read: true } : n)),
    );
    return {
      notifications,
      total,
      totalPages: state.totalPages || 1,
    };
  }

  /**
   * 服务端返回的这一页和本地渲染的是否已经不一致。
   * 只要条目序列、已读状态、总数、未读数任一不同，就需要重新对齐。
   */
  function pageChanged(server, local) {
    if (!server || !local) return true;
    return notifSignature(server.notifications || []) !== notifSignature(local.notifications || [])
      || (server.total || 0) !== (local.total || 0)
      || (server.unread || 0) !== (local.unread || 0);
  }

  // 推演服务端分页行为，供测试构造"标记已读之后服务端会返回什么"
  function paginate(list, page, pageSize = PAGE_SIZE) {
    const size = Math.max(1, pageSize);
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / size));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const start = (safePage - 1) * size;
    return {
      items: list.slice(start, start + size),
      page: safePage,
      total,
      totalPages,
    };
  }

  return {
    PAGE_SIZE,
    sortNotifications,
    notifSignature,
    markReadLocally,
    pageChanged,
    paginate,
  };
});
