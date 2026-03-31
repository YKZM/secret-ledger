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
