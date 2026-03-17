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
    return {
      slug: lane.slug,
      name: lane.name,
      env: lane.env,
      type: lane.type,
      versionId: hit ? hit.id : null,
      at: hit ? hit.at : null,
      summary: hit ? hit.summary : '',
      changed: hit ? hit.changed : 0,
      added: hit ? hit.added : 0,
      removed: hit ? hit.removed : 0,
      secretChanged: hit ? hit.secretChanged : 0,
      existed: Boolean(hit),
    };
  });
}

/**
 * 把时间轴切成「日」格子 —— 给界面画刻度用。
 * 返回每个有事件的日期。
 */
export function dayBuckets(events) {
  const days = new Map();
  for (const e of events) {
    const d = String(e.at).slice(0, 10);
    if (!days.has(d)) days.set(d, []);
    days.get(d).push(e);
  }
  return [...days.entries()].map(([day, list]) => ({ day, count: list.length, events: list }));
}

/**
 * 两个时刻之间，整个仓库变了什么。
 *
 * 这是「上周三到现在改了什么」的答案 —— 范围是**全仓库**，不是单个组件。
 * 单个组件的对比有（模块 10），但「上周三整体动了什么」只能靠这个。
 *
 * 密钥按**真实值**比 —— 轮换密码时 .env 里那行没变，
 * 只按引用比会显示「什么都没变」，而密码其实已经换了。
 * 和版本 diff 是同一个道理。
 *
 * **返回里绝不含明文**：密钥只给引用名和掩码。
 */
export function diffMoments(ctx, fromAt, toAt) {
  const { history } = ctx;
  const tl = buildTimeline(ctx);

  const versionAt = (lane, at) => {
    let hit = null;
    for (const v of lane.versions) {
      if (String(v.at) <= String(at)) hit = v; else break;
    }
    return hit;
  };

  const lanes = [];
  const totals = { lanes: 0, added: 0, removed: 0, changed: 0, secretChanged: 0 };

  for (const lane of tl.lanes) {
    const vFrom = versionAt(lane, fromAt);
    const vTo = versionAt(lane, toAt);
    if (!vTo) continue;             // toAt 的时候这个实例还不存在
    if (vFrom && vFrom.id === vTo.id) continue;   // 这段时间它没动过

    const snap = (v) => (v ? history.read(lane.slug, lane.env, v.id) : null);
    const sFrom = snap(vFrom);
    const sTo = snap(vTo);
    if (!sTo) continue;

    // 比较用**解算后的真实值**（密码轮换要看得出来），
    // 但**返回用原始的 @secret:REF** —— 响应里绝不能出现明文。
    const fromReal = history.effectiveVars(lane.slug, lane.env,
      vFrom ? vFrom.id : null, sFrom ? sFrom.vars : []);
    const toReal = history.effectiveVars(lane.slug, lane.env, vTo.id, sTo.vars);
    const fromRaw = new Map((sFrom ? sFrom.vars : []).map((v) => [v.key, v.value]));
    const toRaw = new Map(sTo.vars.map((v) => [v.key, v.value]));

    const fromMap = new Map(fromReal.map((v) => [v.key, v.value]));
    const toMap = new Map(toReal.map((v) => [v.key, v.value]));
    const rows = [];

    for (const [key, cur] of toMap) {
      const prev = fromMap.get(key);
      if (!prev) {
        rows.push({ key, kind: 'add', from: null, to: toRaw.get(key), secret: isSecretish(toRaw.get(key)) });
        totals.added++;
        continue;
      }
      if (String(prev) === String(cur)) continue;
      rows.push({ key, kind: 'change', from: fromRaw.get(key), to: toRaw.get(key), secret: isSecretish(toRaw.get(key)) });
      totals.changed++;
      if (isSecretish(toRaw.get(key))) totals.secretChanged++;
    }
    for (const [key, prev] of fromMap) {
      if (toMap.has(key)) continue;
      rows.push({ key, kind: 'del', from: fromRaw.get(key), to: null, secret: isSecretish(fromRaw.get(key)) });
      totals.removed++;
    }

    if (!rows.length) continue;
