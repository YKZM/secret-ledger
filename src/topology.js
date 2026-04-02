/**
 * 实例拓扑：谁连着谁。
 *
 * ## 为什么要有这个
 *
 * 用户手上是一堆中间件的地址、用户名、密码。工具能回答的是
 * 「redis 的 prod 地址是多少」——**查得到**。
 * 但他真正会卡住的问题是另一种形状：
 *
 *     「我这个应用连的到底是哪个 redis？」
 *     「改了 redis 的密码，会不会有别的服务跟着断？」
 *     「这个连接串里的密码，是不是跟 redis 那份是同一个？」
 *
 * 这些问题问的是**关系**，不是**条目**。
 * 而关系在文件里是**隐的** —— 一份 `.env` 里写着
 * `GATEWAY_REDIS_URL=redis://10.0.3.11:6379/0`，
 * 它跟另一个文件里的 `REDIS_HOST=10.0.3.11` **没有任何字面的联系**，
 * 但它们指的是同一个东西。
 *
 * 组件表、变量矩阵、覆盖矩阵 —— 全是**表**。
 * 表能表达「谁有什么」，表达不了「谁依赖谁」。
 * 这里换一种图形：**节点是组件，边是真实的连接关系**。
 *
 * ## 边是怎么找出来的（不是猜的）
 *
 * 唯一可靠的信号是**连接串本身**。先把值**解析**成端点，
 * 再拿端点的字段去跟别的变量**精确比对**：
 *
 *     GATEWAY_REDIS_URL = "redis://10.0.3.11:6379/0"
 *              ↓ 解析
 *         host=10.0.3.11  port=6379  db=0
 *              ↓ 精确比对
 *     REDIS_HOST = "10.0.3.11"   ✓
 *     REDIS_PORT = "6379"       ✓
 *
 * ### 为什么不能偷懒用「子串包含」
 *
 * 第一版就是拿子串包含当边的，结果一屏假边：
 *
 *   · `MYSQL_PORT=3306` 出现在 `mysql://…:3306` 里 —— 对
 *   · `REDIS_PORT=6379` 也出现在 `mysql://…:3306` 里？不对，但
 *     `REDIS_PORT` 和 `MYSQL_PORT` 在不同组件里**值一样**时照样连上
 *   · `MYSQL_USER=root` 出现在 `mysql://root@…` 里 —— 到处是 root
 *   · `127.0.0.1` 同时是 MySQL 的和 Redis 的 dev 地址 → 连错人
 *
 * 一屏假边 = 这个功能直接作废。所以宁可慢一点，也要**解析 + 精确比对**。
 *
 * ### 三条判定
 *
 * 1. **地址 + 端口对得上** → 强边（同一个服务，几乎没跑）
 * 2. **只有地址对得上** → 弱边；而且这个地址在仓库里**只属于一个组件**才认，
 *    否则就是「说不好指向谁」（`127.0.0.1`）→ 记进 `ambiguous`，不连
 * 3. **同一个服务上的凭据** → 独立的边类型（`credential`）：
 *    连的是同一个服务，那它的密码你换了，它八成也要跟着改
 *
 * ### 安全约束
 *
 * 全部比对在**服务端**做。响应里只有**结构**
 * （谁的哪个键依赖了谁的哪个键），**没有任何明文** —— 包括密钥的值。
 * 「这个连接串里嵌了 redis 的密码」这种结论会报出来，
 * 但报出来的是**引用名**，不是密码。
 */

import { secretRefOf } from './env.js';

/** 端口这种纯数字单独出现时，是个变量；混在地址里，就是地址的一部分。 */
const MIN_HOST_LEN = 3;/** 太常见的库名 —— `/app` `/test` 这种路径段，别拿来连边。 */
const GENERIC_DB = new Set(['app', 'apps', 'test', 'testing', 'dev', 'prod', 'local', 'default', 'db', 'data', 'main', 'public', 'www', 'v1', 'v2']);

/**
 * 拆 host[:port]。IPv6 的方括号要单独处理。
 */
function splitHostPort(s) {
  if (!s) return { host: null, port: null };
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close < 0) return { host: s, port: null };
    const tail = s.slice(close + 1);
    const m = /^:(\d+)$/.exec(tail);
    return { host: s.slice(0, close + 1), port: m ? m[1] : null };
  }
  const colon = s.lastIndexOf(':');
  if (colon >= 0 && /^\d+$/.test(s.slice(colon + 1))) {
    return { host: s.slice(0, colon), port: s.slice(colon + 1) };
  }
  return { host: s, port: null };
}

/**
 * 把一个值解析成「端点」。
 *
 * 能解析出来的：
 *   `redis://10.0.3.11:6379/0`   → scheme=redis host=10.0.3.11 port=6379 db=0
 *   `mysql://root:pw@h:3306/db`  → 还带 user / password
 *   `10.0.3.11:6379`             → 裸端点
 *   `10.0.3.11`                  → 裸主机
 *
 * @returns {{scheme:string|null, host:string|null, port:string|null,
 *            user:string|null, password:string|null, db:string|null, isUrl:boolean}|null}
 */
export function parseEndpoint(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v) return null;

  const m = /^([a-zA-Z][a-zA-Z0-9+.\-]*):\/\/(.*)$/.exec(v);
  if (m) {
    const scheme = m[1].toLowerCase();
    let rest = m[2];
    let db = null;
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      const tail = rest.slice(slash + 1).split(/[?#]/)[0];
      rest = rest.slice(0, slash);
      if (tail) db = decodeURIComponent(tail);
    }
    let user = null;
    let password = null;
    const at = rest.lastIndexOf('@');
    if (at >= 0) {
      const userinfo = rest.slice(0, at);
      rest = rest.slice(at + 1);
      const colon = userinfo.indexOf(':');
      if (colon >= 0) {
        user = userinfo.slice(0, colon) || null;
        password = userinfo.slice(colon + 1) || null;
      } else {
        user = userinfo || null;
      }
    }
    const hp = splitHostPort(rest);
    if (!hp.host) return null;
    return { scheme, host: hp.host, port: hp.port, user, password, db, isUrl: true };
  }

  // 裸端点 / 裸主机
  if (/^\[[0-9A-Fa-f:]+\](:\d+)?$/.test(v) || /^[a-zA-Z0-9]([a-zA-Z0-9.\-_]*[a-zA-Z0-9])?$/.test(v)) {
    const hp = splitHostPort(v);
    if (!hp.host || /^\d+$/.test(hp.host)) return null;   // 纯数字是端口，不是主机
    return { scheme: null, host: hp.host, port: hp.port, user: null, password: null, db: null, isUrl: false };
  }
  return null;
}

/** 裸主机能不能当「消费方」？ */
function bareHostUsable(host) {
  if (!host || host.length < MIN_HOST_LEN) return false;
  if (host === 'localhost') return true;
  return host.includes('.') || host.startsWith('[');
}

/** 边在图里的分量。 */
export const EDGE_KINDS = {
  host: '地址',
  port: '端口',
  user: '用户名',
  db: '库名',
  credential: '凭据',
};

/** 取密钥后端的当前值 —— 拿不到就返回 undefined，不报错。 */
function makeResolver(secrets) {
  if (!secrets) return () => undefined;
  return (ref) => {
    try { return secrets.get(ref); } catch { return undefined; }
  };
}

/** 一条边的两端都带上，方便前端直接画。 */
function refOf(node) {
  return {
    slug: node.slug, name: node.name, env: node.env, key: node.key,
    type: node.type || '', secret: node.secret, secretRef: node.secretRef,
  };
}

/**
 * 建拓扑。
 *
 * @param {object} ctx { store, secrets }
 */
export function buildTopology(ctx) {
  const { store } = ctx;
  const resolve = makeResolver(ctx.secrets);

  // ── 1. 摊开所有「实例里的变量」，顺带解析端点 ────────────────
  /** @type {Map<string, object>} nodeId -> node */
  const nodeMap = new Map();

  for (const c of store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const ref = secretRefOf(v.value);
        const resolved = ref ? resolve(ref) : v.value;
        const value = typeof resolved === 'string' ? resolved : null;
        const node = {
          id: `${c.slug}::${env}::${v.key}`,
          slug: c.slug, name: c.name, env, key: v.key,
          type: c.type || '',
          secret: Boolean(ref),
          secretRef: ref || null,
          value: ref ? null : v.value,
          resolved: value,
          endpoint: parseEndpoint(value),
          // 「这个变量明文里装着密钥」—— 待会儿才算，这里先占位
          valueHidden: false,
        };
        nodeMap.set(node.id, node);
      }
    }
  }
  const nodes = [...nodeMap.values()];

  /** 值 -> 拥有这个值的节点们（精确比对用）。 */
  const byValue = new Map();
  for (const n of nodes) {
    if (typeof n.resolved !== 'string' || !n.resolved) continue;
    if (!byValue.has(n.resolved)) byValue.set(n.resolved, []);
    byValue.get(n.resolved).push(n);
  }

  // ── 1b. 标出「明文里装着密钥」的变量 ──────────────────────────
  //   WORKER_QUEUE_URL = "redis://:明文密码@host:6379/1"
  // 这个变量自己不是密钥，但它**带着**密钥。
  // 它的值绝不能进响应。
  for (const n of nodes) {
    if (n.secret) { n.valueHidden = true; continue; }
    const e = n.endpoint;
    if (!e || !e.password) continue;
    // 密码跟某个密钥的**真实值**一模一样 → 它就是那个密钥的明文
    for (const cand of byValue.get(e.password) || []) {
      if (cand.secret) { n.valueHidden = true; break; }
    }
  }

  // ── 2. 找边 ──────────────────────────────────────────────────
  const edges = [];
  const ambiguous = [];
  const seenEdge = new Set();

  const addEdge = (consumer, provider, kind, confidence) => {
    if (!provider || provider.id === consumer.id) return;
    const ekey = `${consumer.id}|${provider.id}|${kind}`;
    if (seenEdge.has(ekey)) return;
    seenEdge.add(ekey);
    edges.push({
      consumer: refOf(consumer),
      provider: refOf(provider),
      kind,
      confidence,
      sameComponent: consumer.slug === provider.slug,
    });
  };

  for (const consumer of nodes) {
    const e = consumer.endpoint;
    if (!e || !e.host) continue;
    // 裸主机当消费方得太保守：localhost / 127.0.0.1 到处都是
    if (!e.isUrl && !bareHostUsable(e.host)) continue;

    // ── 地址命中 ───────────────────────────────────────────────
    // **只认「裸地址」当提供方**。连接串自己也含 host，
    // 但连接串是**消费方**，让它当提供方会把方向搞反
    // （「MySQL 的地址依赖了网关的 URL」—— 听着就荒谬）。
    const owners = nodes.filter((n) =>
      n.endpoint && n.endpoint.host === e.host && !n.endpoint.isUrl);
    const ownerComps = new Set(owners.map((o) => o.slug));
    /** @type {object[]} */
    const hostHits = owners.filter((o) => o.id !== consumer.id);
    if (!hostHits.length) continue;

    // ── 端口命中（纯端口变量） ──────────────────────────────────
    const portHits = e.port ? (byValue.get(e.port) || []) : [];

    // 说不好指向谁 —— 同一个地址好几个组件都在用
    const markAmbiguous = () => {
      if (ambiguous.some((a) => a.consumerKey === `${consumer.slug}::${consumer.env}::${consumer.key}`)) return;
      ambiguous.push({
        consumer: refOf(consumer),
        host: e.host,
        candidates: owners.map((o) => ({ slug: o.slug, name: o.name, env: o.env, key: o.key })),
      });
    };

    for (const hp of hostHits) {
      // 同一个组件、**同一个环境**里的端口 → 强证据
      const sameEnvPort = portHits.filter((p) => p.slug === hp.slug && p.env === hp.env);
      const sameCompPort = portHits.filter((p) => p.slug === hp.slug);

      let confidence;
      if (sameEnvPort.length) confidence = 'strong';
      else if (sameCompPort.length) confidence = 'medium';
      else if (ownerComps.size === 1) confidence = 'weak';
      else {
        markAmbiguous();
        continue;
      }

      addEdge(consumer, hp, 'host', confidence);

      // 端口：优先同环境的
      if (sameEnvPort.length) {
        for (const pp of sameEnvPort) addEdge(consumer, pp, 'port', 'strong');
      } else if (sameCompPort.length) {
        for (const pp of sameCompPort) addEdge(consumer, pp, 'port', 'medium');
      }

      // 用户名 / 库名：只在**同一个组件、同一个环境**里认 ——
      // 不然 `root` 这种值到处连；同环境才说得清是哪一个实例的用户名
      if (confidence === 'strong') {
        if (e.user) {
          for (const up of byValue.get(e.user) || []) {
            if (up.slug === hp.slug && up.env === hp.env) addEdge(consumer, up, 'user', 'strong');
          }
        }
        if (e.db && !GENERIC_DB.has(e.db.toLowerCase())) {
          for (const dp of byValue.get(e.db) || []) {
            if (dp.slug === hp.slug && dp.env === hp.env) addEdge(consumer, dp, 'db', 'strong');
          }
        }
      }
    }

    // ── 凭据：连的是同一个服务，它的密码你换了，消费方八成也要跟着改 ──
    // 「weak」的地址边也算 —— 那个意思是「这个地址全仓库只有这一个组件用」，
    // 说的仍然是同一个服务。
    const myId = `${consumer.slug}::${consumer.env}::${consumer.key}`;
    const strongTargets = edges
      .filter((ed) => ed.kind === 'host' && ed.confidence !== 'medium'
        && `${ed.consumer.slug}::${ed.consumer.env}::${ed.consumer.key}` === myId)
      .map((ed) => ed.provider);
    for (const t of strongTargets) {
      for (const cand of nodes) {
        if (cand.secret && cand.slug === t.slug && cand.env === t.env) {
          addEdge(consumer, cand, 'credential', 'strong');
        }
      }
    }
  }

  // ── 3. 警告：密钥明文嵌在连接串里 ────────────────────────────
  const warnings = [];
  const warnSeen = new Set();
  for (const consumer of nodes) {
    const e = consumer.endpoint;
    if (!e || !e.password) continue;
    for (const cand of byValue.get(e.password) || []) {
      if (!cand.secret) continue;
      const k = `${consumer.id}::${cand.secretRef}`;
      if (warnSeen.has(k)) continue;
      warnSeen.add(k);
      warnings.push({
        type: 'secret-embedded',
        slug: consumer.slug, name: consumer.name,
        env: consumer.env, key: consumer.key,
        secretRef: cand.secretRef,
        providerSlug: cand.slug, providerName: cand.name,
        providerKey: cand.key, providerEnv: cand.env,
      });
    }
  }

  // ── 4. 组件级图（给布局用） ─────────────────────────────────
  const compMap = new Map();
  const touchComp = (slug) => {
    if (!compMap.has(slug)) {
      const c = store.get(slug);
      compMap.set(slug, {
        slug, name: c ? c.name : slug, type: c ? (c.type || '') : '',
        envs: c ? c.envNames() : [],
        out: 0, in: 0,
      });
    }
    return compMap.get(slug);
  };
  for (const c of store.list()) touchComp(c.slug);

  const compEdges = new Map();
  for (const e of edges) {
    const k = `${e.consumer.slug}->${e.provider.slug}`;
    if (!compEdges.has(k)) {
      compEdges.set(k, {
        from: e.consumer.slug, to: e.provider.slug,
        fromName: e.consumer.name, toName: e.provider.name,
        count: 0, kinds: {}, samples: [],
      });
    }
    const ce = compEdges.get(k);
    ce.count += 1;
    ce.kinds[e.kind] = (ce.kinds[e.kind] || 0) + 1;
    if (ce.samples.length < 8) {
      ce.samples.push({
        consumerKey: e.consumer.key, consumerEnv: e.consumer.env,
        providerKey: e.provider.key, providerEnv: e.provider.env,
        kind: e.kind, confidence: e.confidence,
      });
    }
    if (e.sameComponent) continue;
    touchComp(e.consumer.slug).out += 1;
    touchComp(e.provider.slug).in += 1;
  }

  // ── 5. 分层：被依赖的在下，靠上的依赖它 ──────────────────────
  const layers = computeLayers([...compMap.keys()], compEdges);

  const components = [...compMap.values()].map((c) => ({
    ...c,
    layer: layers.get(c.slug) ?? 0,
    role: c.out && c.in ? 'both' : c.out ? 'consumer' : c.in ? 'provider' : 'isolated',
  }));

  return {
    nodes: nodes.map((n) => ({
      id: n.id, slug: n.slug, name: n.name, env: n.env, key: n.key,
      type: n.type, secret: n.secret, secretRef: n.secretRef,
      // **值可能带出密钥明文** —— 比如
      //   WORKER_QUEUE_URL = "redis://:明文密码@10.0.3.11:6379/1"
      // 这个变量本身不是密钥，但它**装着**密钥。
      // 拓扑回答的是「谁连着谁」，不需要值本身 ——
      // 而值一旦进了响应，就等于开了一个新的明文出口。
      // 所以：值里含密钥 → 一个字都不给。
      value: n.valueHidden ? null : n.value,
      valueHidden: Boolean(n.valueHidden),
    })),
    edges,
    components,
    compEdges: [...compEdges.values()],
    warnings,
    ambiguous,
    summary: {
      components: compMap.size,
      variables: nodes.length,
      edges: edges.length,
      links: compEdges.size,
      warnings: warnings.length,
      ambiguous: ambiguous.length,
    },
  };
}

/**
 * 分层：被依赖的在下（layer 0），依赖别人的在上。
 * 有环（互相引用）时断开那条边，别让层数炸掉。
 */
function computeLayers(slugs, compEdges) {
  /** @type {Map<string, string[]>} consumer -> providers */
  const deps = new Map();
  for (const e of compEdges.values()) {
    if (e.from === e.to) continue;
    if (!deps.has(e.from)) deps.set(e.from, []);
    deps.get(e.from).push(e.to);
  }
  const layer = new Map();
  const state = new Map(); // 0 未访问 1 在栈上 2 完成

  const visit = (n) => {
    if (state.get(n) === 2) return layer.get(n) ?? 0;
    if (state.get(n) === 1) return 0; // 环 —— 这条边不参与分层
    state.set(n, 1);
    let best = 0;
    for (const p of deps.get(n) || []) best = Math.max(best, visit(p) + 1);
    state.set(n, 2);
    layer.set(n, best);
    return best;
  };

  for (const s of slugs) visit(s);
  return layer;
}

/**
 * 影响面：改了这个变量的值，谁会跟着断。
 *
 * 边是「消费方 → 提供方」。所以提供方的爆炸半径 =
 * 所有**传递地**依赖它的消费方。
 *
 * @param {object} ctx { store, secrets }
 * @param {string} slug 提供方组件
 * @param {string} key  提供方变量名
 * @param {string} [env] 只看某一个实例；不给就所有实例都算
 */
export function blastRadius(ctx, slug, key, env) {
  const topo = buildTopology(ctx);
  const providers = topo.nodes.filter(
    (n) => n.slug === slug && n.key === key && (!env || n.env === env),
  );
  if (!providers.length) {
    return { slug, key, env: env || null, direct: [], transitive: [], instances: [], providers: [] };
  }

  // 反向索引：providerId -> 直接依赖它的消费方
  const consumersOf = new Map();
  for (const e of topo.edges) {
    const pid = `${e.provider.slug}::${e.provider.env}::${e.provider.key}`;
    const cid = `${e.consumer.slug}::${e.consumer.env}::${e.consumer.key}`;
    if (!consumersOf.has(pid)) consumersOf.set(pid, []);
    consumersOf.get(pid).push(cid);
  }

  const providerIds = new Set(providers.map((p) => p.id));
  const direct = new Set();
  const transitive = new Set();
  const seen = new Set(providerIds);

  let frontier = [...providerIds];
  for (const pid of frontier) {
    for (const cid of consumersOf.get(pid) || []) {
      if (seen.has(cid)) continue;
      direct.add(cid);
      seen.add(cid);
    }
  }
  frontier = [...direct];
  while (frontier.length) {
    const next = [];
    for (const cid of frontier) {
      for (const nid of consumersOf.get(cid) || []) {
        if (seen.has(nid)) continue;
        seen.add(nid);
        transitive.add(nid);
        next.push(nid);
      }
    }
    frontier = next;
  }

  const byId = new Map(topo.nodes.map((n) => [n.id, n]));
  const toRef = (id) => {
    const n = byId.get(id);
    if (!n) return null;
    return { slug: n.slug, name: n.name, env: n.env, key: n.key, secret: n.secret };
  };

  const instances = new Map();
  for (const id of [...direct, ...transitive]) {
    const n = toRef(id);
    if (!n) continue;
    const k = `${n.slug}::${n.env}`;
    if (!instances.has(k)) instances.set(k, { slug: n.slug, name: n.name, env: n.env });
  }

  return {
    slug, key, env: env || null,
    providers: providers.map((p) => ({ slug: p.slug, name: p.name, env: p.env, key: p.key })),
    direct: [...direct].map(toRef).filter(Boolean),
    transitive: [...transitive].map(toRef).filter(Boolean),
    instances: [...instances.values()],
  };
}
