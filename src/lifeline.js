/**
 * 变量生命线：把**一个变量**摊成一条线。
 *
 * 为什么要有这个：
 *   组件视图回答的是「redis 的 dev 环境长什么样」——
 *   但用户真正卡住的时候，问的其实是**变量**：
 *
 *     「REDIS_PASSWORD 是什么时候第一次出现的？」
 *     「这个变量只在 prod 有，dev/test 都没有 —— 什么时候加的？」
 *     「我上个月改的那个端口，是在这几个实例里改的吗？」
 *     「同名变量在几个中间件里指向的其实是不同的东西？」
 *
 *   这些问题的形状是**变量**，不是组件，也不是环境。
 *   组件抽屉要一层层点进去，时间轴要一条条扫过去 ——
 *   都在赌「你已经知道该看哪儿」。
 *
 * 这里做两个正交的视角：
 *   · **并排**（广度）—— 这个变量在所有实例里现在长什么样，哪些缺、哪些值不同
 *   · **生命线**（时间）—— 每个实例上这个变量的出生、变化、消失
 *
 * 安全约束（和别处一致）：
 *   响应里**绝不含密钥明文**。密钥只给引用名 + 掩码；
 *   「两个实例的密码是不是同一个」这种比较在**服务端**做完，
 *   只回一个分组号（1 / 2 / 3…）—— 不回哈希，也不回明文。
 */

import fs from 'node:fs';
import { secretRefOf } from './env.js';

/** 每个实例最多回看多少版 —— 防止历史攒了几千版时页面卡死。 */
const MAX_VERSIONS = 200;

/** 版本号里的数字（v12 → 12）。 */
function versionNum(id) {
  const n = parseInt(String(id || '').replace(/^v/, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

/** 取密钥后端的当前值 —— 拿不到就返回 undefined，不报错。 */
function makeResolver(secrets) {
  if (!secrets) return () => undefined;
  return (ref) => {
    try { return secrets.get(ref); } catch { return undefined; }
  };
}

/**
 * 仓库里出现过的所有变量名。
 *
 * 生命线的入口需要一个「有哪些变量可选」的清单。
 *
 * **连已经删光的变量也要在清单里** —— 「这个变量我以前配过，
 * 什么时候删的？」这个问题，只有查得到名字才答得上来。
 * 历史键从版本索引的 `keys` 里收（不用去翻快照，很便宜）。
 */
export function collectKeys(ctx) {
  const { store, history } = ctx;
  const map = new Map();
  const touch = (key) => {
    if (!map.has(key)) {
      map.set(key, { key, instances: 0, components: new Set(), envs: new Set(), secret: false, gone: false });
    }
    return map.get(key);
  };

  for (const c of store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const it = touch(v.key);
        it.instances += 1;
        it.components.add(c.slug);
        it.envs.add(env);
        if (secretRefOf(v.value)) it.secret = true;
      }
    }
  }

  // 历史里出现过、现在没了的变量
  if (history) {
    for (const c of store.list()) {
      for (const env of c.envNames()) {
        let index;
        try { index = history.readIndex(c.slug, env); } catch { continue; }
        for (const v of index.versions || []) {
          for (const key of v.keys || []) {
            const it = touch(key);
            if (it.instances === 0) it.gone = true;
          }
        }
      }
    }
  }

  return [...map.values()]
    .map((k) => ({
      key: k.key,
      instances: k.instances,
      components: k.components.size,
      envs: k.envs.size,
      secret: k.secret,
      gone: k.instances === 0,
    }))
    .sort((a, b) => b.instances - a.instances || a.key.localeCompare(b.key));
}

/**
 * 某个变量在某个实例的「某个时刻」是什么样。
 *
 * @returns {{present:boolean, raw:string|null, ref:string|null, resolved:string|undefined}}
 */
function stateAt(ctx, slug, env, vars, key) {
  const item = vars ? vars.find((v) => v.key === key) : null;
  if (!item) return { present: false, raw: null, ref: null, resolved: undefined };
  const ref = secretRefOf(item.value);
  return { present: true, raw: item.value, ref, resolved: undefined };
}

/** 两个时刻的状态之间发生了什么。 */
function transition(prev, next) {
  if (!prev.present && next.present) return 'add';
  if (prev.present && !next.present) return 'del';
  if (prev.present && next.present) {
    if (prev.raw !== next.raw) return 'set';
    // .env 里那行没变，但密码被轮换过 —— ref 名一样，真实值不一样。
    // 不看真实值的话，「密码换了」这件事在历史里根本看不见。
    if (prev.ref && next.ref && prev.ref === next.ref) {
      const a = prev.resolved;
      const b = next.resolved;
      if (a !== undefined && b !== undefined && a !== b) return 'rotate';
      if ((a === undefined) !== (b === undefined)) return 'rotate';
    }
    return null;
  }
  return null;
}

/**
 * 建一条变量生命线。
 *
 * @param {object} ctx { store, history, secrets }
 * @param {string} key 变量名
 */
export function buildLifeline(ctx, key) {
  const { store, history } = ctx;
  const resolve = makeResolver(ctx.secrets);
  const lanes = [];
  const allEvents = [];

  // 值分组：同一个号 = 同一个值。号码只在本次响应里有意义。
  const groups = new Map();
  let groupSeq = 0;
  const groupOf = (gkey) => {
    if (!groups.has(gkey)) groups.set(gkey, (groupSeq += 1));
    return groups.get(gkey);
  };

  for (const c of store.list()) {
    for (const env of c.envNames()) {
      const curVars = c.readEnv(env);
      const curState = stateAt(ctx, c.slug, env, curVars, key);
      const curRef = curState.ref;

      // 当前值属于哪一组（密钥用**解算后的真实值**比，明文用字面值比）
      let group = null;
      if (curState.present) {
        const gkey = curRef
          ? `s:${resolve(curRef) ?? `ref:${curRef}`}`
          : `p:${curState.raw}`;
        group = groupOf(gkey);
      }

      const index = history.readIndex(c.slug, env);
      const versions = [...(index.versions || [])]
        .sort((a, b) => versionNum(a.id) - versionNum(b.id));
      const total = versions.length;
      const scanned = versions.slice(-MAX_VERSIONS);
      const truncated = total > scanned.length;

      const events = [];
      let prev = null;

      for (const v of scanned) {
        const snap = history.read(c.slug, env, v.id);
        const st = stateAt(ctx, c.slug, env, snap ? snap.vars : [], key);
        // 解算这一版时刻这个 ref 的真实值（用于识别密码轮换）
        if (st.ref) {
          st.resolved = history.secretAt(c.slug, env, v.id, st.ref);
        }
        if (!prev) {
          if (st.present) {
            events.push(mkEvent(v, 'add', null, st, c.slug, env));
          }
        } else {
          const op = transition(prev, st);
          if (op) events.push(mkEvent(v, op, prev, st, c.slug, env));
        }
        prev = st;
      }

      // 当前工作副本可能比最后一版新（有人直接改了 .env，或者改了还没入库）
      if (prev) {
        const live = { ...curState, resolved: curRef ? resolve(curRef) : undefined };
        const op = transition(prev, live);
        if (op) {
          events.push({
            at: null,
            version: null,
            op,
            live: true,
            slug: c.slug,
            env,
            from: shapeValue(prev),
            to: shapeValue(live),
            fromRef: prev.ref,
            toRef: live.ref,
            isSecret: Boolean(prev.ref || live.ref),
            rotated: op === 'rotate',
            summary: '当前工作副本（还没进历史）',
            action: 'live',
          });
        }
      }

      const firstEvent = events.find((e) => e.op === 'add') || events[0] || null;
      const lastEvent = events.length ? events[events.length - 1] : null;

      // 邻近变量：同一个前缀的兄弟键（REDIS_PASSWORD → REDIS_HOST / REDIS_PORT）
      const prefix = String(key).includes('_')
        ? String(key).slice(0, String(key).lastIndexOf('_') + 1)
        : '';
      const siblings = prefix
        ? curVars.filter((v) => v.key !== key && v.key.startsWith(prefix))
          .slice(0, 8)
          .map((v) => ({ key: v.key, isSecret: Boolean(secretRefOf(v.value)) }))
        : [];

      const lane = {
        slug: c.slug,
        name: c.name,
        env,
        type: c.type || '',
        present: curState.present,
        isSecret: Boolean(curRef),
        secretRef: curRef,
        value: curState.present && !curRef ? curState.raw : null,
        group,
        groupResolved: curRef ? resolve(curRef) !== undefined : null,
        siblings,
        versions: total,
        scanned: scanned.length,
        truncated,
        firstSeen: firstEvent ? firstEvent.at : null,
        lastChange: lastEvent ? (lastEvent.at || 'live') : null,
        events,
      };
      lanes.push(lane);
      for (const e of events) {
        if (!e.at) continue;             // 「还没进历史」的事件没有时间
        allEvents.push({ ...e, slug: c.slug, name: c.name, env, laneKey: `${c.slug}::${env}` });
      }
    }
  }

  allEvents.sort((a, b) => String(b.at).localeCompare(String(a.at)));

  const present = lanes.filter((l) => l.present);
  const absent = lanes.filter((l) => !l.present);
  const withEvents = lanes.filter((l) => l.events.length);
  const valueGroups = new Set(present.map((l) => l.group));

  // 「同名不同值」：**同一个环境里，不同组件**上的同一个变量，值不一样。
  //
  // 为什么不把「同一组件 dev 和 prod 值不同」也算进去：
  //   那是**正常**的 —— dev 就该连 127.0.0.1。报出来就成了天天响的狼来了。
  // 真正可疑的是同一个环境里的**跨组件**撞名：
  //   `mysql::prod` 的 MYSQL_HOST 和 `backup::prod` 的 MYSQL_HOST 不一样，
  //   多半是复制粘贴完忘了改。
  const byEnv = new Map();
  for (const l of present) {
    if (!byEnv.has(l.env)) byEnv.set(l.env, []);
    byEnv.get(l.env).push(l);
  }
  const clashes = [];
  for (const [env, list] of byEnv) {
    const gs = new Set(list.map((l) => l.group));
    if (gs.size > 1) {
      clashes.push({
        env,
        groups: gs.size,
        components: list.map((l) => ({
          slug: l.slug, name: l.name, group: l.group,
        })),
      });
    }
  }
  clashes.sort((a, b) => a.env.localeCompare(b.env));

  const summary = {
    lanes: lanes.length,
    present: present.length,
