/**
 * 时间轴：把所有组件、所有环境的版本，按时间摊成一条线。
 *
 * 为什么要有这个：
 *   抽屉里的历史是**一格一格**看的 —— 你得先知道是哪个组件、哪个环境，
 *   才能去看它的时间线。但用户真正的问题常常是：
 *
 *     「上周三到底改了什么？」
 *     「redis 是什么时候从 dev 升到 prod 的？」
 *     「现在这个密码，跟上次比变没变？」
 *
 *   这些问题的形状是**时间**，不是**组件**。
 *   所以这里提供两个视角：
 *     · 泳道（lane）—— 一个组件×环境一条轨道，版本是轨道上的点
 *     · 事件（event）—— 所有版本摊平成一条全局事件流
 *
 * 「时间机器」—— 把游标拖到某个时刻，问「那一刻整个仓库长什么样」。
 * 这是列表和卡片都答不了的问题：列表按行切，卡片按块切，
 * 只有时间轴能按**横轴**切。
 */

/**
 * 收集时间轴数据。
 *
 * @param {object} ctx  { store, history }
 * @returns {object} { lanes, events, from, to }
 */
export function buildTimeline(ctx) {
  const { store, history } = ctx;
  const lanes = [];
  const events = [];

  for (const c of store.list()) {
    for (const env of c.envNames()) {
      const index = history.readIndex(c.slug, env);
      const versions = (index.versions || [])
        .map((v) => ({
          id: v.id,
          at: v.at,
          action: v.action || 'update',
          summary: v.summary || '',
          added: v.added || 0,
          removed: v.removed || 0,
          changed: v.changed || 0,
          secretChanged: v.secretChanged || 0,
        }))
        .sort((a, b) => String(a.at).localeCompare(String(b.at)));

      const lane = {
        slug: c.slug,
        name: c.name,
        env,
        type: c.type || '',
        tags: c.tags || [],
        versions,
      };
      lanes.push(lane);

      for (const v of versions) {
        events.push({
          ...v,
          slug: c.slug,
          name: c.name,
          env,
          type: lane.type,
          tags: lane.tags,
          laneKey: `${c.slug}::${env}`,
        });
      }
    }
  }

  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));

  // 时间轴的右端是「现在」—— 即便最后一个版本是三个月前的，
  // 也要让游标能拖到现在，否则「最近什么都没变」这件事看不出来。
  const now = new Date().toISOString();
  const from = events.length ? events[0].at : now;
  const to = now;

  return { lanes, events, from, to };
}

/**
 * 某个时刻，每个泳道处于哪一版。
 *
 * 规则很简单：**取 at <= 时刻 的最后一版**。
 * 一版都没有的泳道说明那时候它还不存在（versionId = null）。
 *
 * @param {object} timeline buildTimeline 的结果
 * @param {string} at ISO 时间
 */
export function stateAt(timeline, at) {
  const t = String(at || '');
  return timeline.lanes.map((lane) => {
    let hit = null;
    for (const v of lane.versions) {
      if (String(v.at) <= t) hit = v;
      else break; // versions 已按时间升序
    }
