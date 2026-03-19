/**
 * 查询语言：把「所有 prod 的密码」这种话，变成能执行的过滤条件。
 *
 * 为什么要有这个：
 *   用户脑子里的检索是**意图**，不是**字符串**。
 *   「所有密码」「所有 MySQL 账号」「prod 的地址」「哪些密码复用了」
 *   —— 这些都不是变量名的子串，普通的子串搜索一个都搜不出来。
 *
 * 语法（都能混着写）：
 *   所有 prod 的密码            → 角色=password, 环境=prod
 *   MySQL 账号                   → 自由词=mysql, 角色=user
 *   redis host                  → 自由词=redis, 角色=host
 *   env:dev type:db             → 显式字段
 *   复用了密码                   → 复用分组
 *   悬空 密钥                    → 引用了不存在的密钥
 *
 * 零依赖：一个分词器 + 一张角色词表。
 */

/**
 * 角色词表 —— 关键词 → 这个键扮演什么角色。
 *
 * `exact` 的词必须**整个词相等**才算；`loose` 的词可以包在词里。
 *
 * 为什么要分开：
 *   搜 `REDIS_PASSWORD` 的人要的是**这一个变量**，不是「所有密码」。
 *   如果用「包含就算」，PASSWORD 会被当成角色词，结果搜出一堆别的密码。
 *   而中文没有空格，「所有密码」是一个整词，只能用「包含」。
 */
const ROLE_WORDS = [
  {
    role: 'password',
    exact: ['pwd', 'pass', 'password', 'passwd', 'secret', 'credential', 'token'],
    loose: ['密码', '口令', '密钥', '凭据'],
  },
  {
    role: 'user',
    exact: ['user', 'username', 'account', 'login'],
    loose: ['用户', '用户名', '账号', '帐号'],
  },
  {
    role: 'host',
    exact: ['host', 'addr', 'address', 'endpoint', 'server', 'broker', 'url', 'uri'],
    loose: ['地址', '主机'],
  },
  {
    role: 'port',
    exact: ['port'],
    loose: ['端口'],
  },
];

/** 修饰词 —— 表示附加的过滤意图。同样分 exact / loose。 */
const MODIFIER_WORDS = [
  { flag: 'reuse', exact: ['reuse', 'reused', 'shared'], loose: ['复用', '重用', '重复'] },
  { flag: 'dangling', exact: ['dangling', 'missing', 'broken'], loose: ['悬空', '缺失'] },
  { flag: 'orphan', exact: ['orphan', 'unused'], loose: ['孤立', '没人用'] },
];

/** 没有信息量的词 —— 直接丢掉。 */
const STOPWORDS = new Set([
  '所有', '全部', '全部的', '那些', '这些', '一些', '每个', '各个',
  '给我', '找出', '找出所有', '找', '查', '查看', '看看', '列出', '列一下',
  '有', '有哪些', '什么', '哪些', '是', '的', '了', '吗', '呢', '啊',
  'the', 'all', 'every', 'show', 'list', 'find', 'me', 'my', 'of', 'for',
  'with', 'that', 'this', 'any',
]);

/** 显式字段前缀。 */
const FIELD_PREFIXES = ['env', 'comp', 'component', 'type', 'tag', 'role', 'envs'];

/**
 * 分词。中文没有空格，所以要同时按空格切和按标点切。
 * 英文/数字连写的词保持完整。
 */
export function tokenize(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  return s
    .split(/[\s,，、;；/\\|]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * 解析查询。
 *
 * @param {string} text
 * @param {object} known 已知的环境名 / 类型 / 标签，用来识别「光秃秃的词」
 *                       比如「所有 prod 的密码」里的 prod 就是一个环境名。
 * @returns {{roles: string[], fields: object, terms: string[], flags: string[], raw: string}}
 */
export function parseQuery(text, known = {}) {
  const raw = String(text || '').trim();
  const roles = [];
  const flags = [];
  const fields = { envs: [], comps: [], types: [], tags: [] };
  const terms = [];

  const envs = (known.envs || []).map((x) => String(x).toLowerCase());
  const types = (known.types || []).map((x) => String(x).toLowerCase());
  const tags = (known.tags || []).map((x) => String(x).toLowerCase());

  for (const token of tokenize(raw)) {
    const lower = token.toLowerCase();

    // 显式字段：env:prod
    const colon = lower.indexOf(':');
    if (colon > 0) {
      const key = lower.slice(0, colon);
      const val = lower.slice(colon + 1);
      if (FIELD_PREFIXES.includes(key) && val) {
        const vals = val.split(',').map((x) => x.trim()).filter(Boolean);
        if (key === 'role') roles.push(...vals);
        else if (key === 'env' || key === 'envs') fields.envs.push(...vals);
        else if (key === 'comp' || key === 'component') fields.comps.push(...vals);
        else if (key === 'type') fields.types.push(...vals);
        else if (key === 'tag') fields.tags.push(...vals);
        continue;
      }
    }

    // 角色词和修饰词**互不排斥** ——
    // 「复用的密码」既有角色(password)也有修饰(reuse)，两个都要认出来。
    let matched = false;
    for (const r of ROLE_WORDS) {
      const hit = r.exact.includes(lower) || r.loose.some((w) => lower.includes(w));
      if (hit) { roles.push(r.role); matched = true; break; }
    }
    for (const m of MODIFIER_WORDS) {
      const hit = m.exact.includes(lower) || m.loose.some((w) => lower.includes(w));
      if (hit) { flags.push(m.flag); matched = true; break; }
    }
    if (matched) continue;

    // 光秃秃的环境名 / 类型名 / 标签名
    if (envs.includes(lower)) { fields.envs.push(lower); continue; }
    if (types.includes(lower)) { fields.types.push(lower); continue; }
    if (tags.includes(lower)) { fields.tags.push(lower); continue; }

    if (STOPWORDS.has(lower)) continue;
    terms.push(lower);
  }

  // 空的字段数组不如没有这个键 —— 后面的过滤逻辑要能区分「没这个条件」
  for (const k of Object.keys(fields)) {
    if (!fields[k].length) delete fields[k];
  }

  return {
    raw,
    roles: [...new Set(roles)],
    flags: [...new Set(flags)],
    fields,
    terms,
  };
}

/**
 * 判断一个变量名扮演什么角色。
 * 用后缀猜，和导入时的启发式同一套逻辑。
 */
export function roleOfKey(key) {
  const k = String(key || '').toLowerCase();
  if (/(password|passwd|pwd|secret|token|credential|private_key|access_key|api_key|_key)$/.test(k)
      || /(^|_)(password|passwd|pwd|secret|token|key)($|_)/.test(k)) return 'password';
  if (/(host|addr|address|endpoint|server|broker|url|uri)$/.test(k)) return 'host';
  if (/port$/.test(k)) return 'port';
  if (/(user|username|account|login)$/.test(k)) return 'user';
  return null;
}

/**
 * 把解析结果套到一批候选上。
 *
 * @param {object} p
 * @param {object} p.query  parseQuery 的结果
 * @param {Array}  p.items  候选，形状 { key, component, slug, env, type, tags, isSecret, ... }
 * @param {object} p.flags  额外标记，例如 { reusedKeys: Set, danglingKeys: Set }
 */
export function applyQuery({ query, items, flags = {} }) {
  const { roles, fields, terms, flags: wantFlags } = query;
  const reusedKeys = flags.reusedKeys || new Set();
  const danglingKeys = flags.danglingKeys || new Set();

  const out = [];
  for (const it of items) {
    // 角色过滤。
    // 「悬空」「复用」是**引用本身有问题**，跟这个键扮演什么角色无关 ——
    // 一个悬空的 @secret:DB_URL 该被找出来，即使它看起来像个地址。
    const problemOnly = wantFlags.includes('reuse') || wantFlags.includes('dangling');
    if (roles.length && !problemOnly) {
      const r = it.role || roleOfKey(it.key);
      if (!roles.includes(r)) continue;
    }
    // 字段过滤
    if (fields.envs && fields.envs.length) {
      if (!fields.envs.includes(String(it.env || '').toLowerCase())) continue;
    }
    if (fields.types && fields.types.length) {
      if (!fields.types.includes(String(it.type || '').toLowerCase())) continue;
    }
    if (fields.tags && fields.tags.length) {
      const tags = (it.tags || []).map((t) => String(t).toLowerCase());
      if (!fields.tags.some((t) => tags.includes(t))) continue;
    }
    if (fields.comps && fields.comps.length) {
      const c = `${it.component || ''} ${it.slug || ''}`.toLowerCase();
      if (!fields.comps.some((x) => c.includes(x))) continue;
    }
    // 修饰过滤。
    // 注意：这里的 continue 必须作用在「这一项」上 ——
    // 写在遍历 flags 的内层循环里等于没过滤。
    if (wantFlags.includes('reuse') && !reusedKeys.has(it.key)) continue;
    if (wantFlags.includes('dangling') && !danglingKeys.has(it.key)) continue;
    // 自由词
    if (terms.length) {
      const hay = [
        it.key, it.component, it.slug, it.env, it.type,
        ...(it.tags || []),
      ].filter(Boolean).join(' ').toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;
    }
    out.push(it);
  }
  return out;
}

/** 人类可读的「我在找什么」—— 用于界面顶部回显。 */
export function describeQuery(query) {
  const bits = [];
  if (query.roles.length) {
    const names = { password: '密码', user: '账号', host: '地址', port: '端口' };
    bits.push(query.roles.map((r) => names[r] || r).join('/'));
  }
  if (query.fields.envs) bits.push(`环境 ${query.fields.envs.join('/')}`);
  if (query.fields.types) bits.push(`类型 ${query.fields.types.join('/')}`);
  if (query.fields.tags) bits.push(`标签 ${query.fields.tags.join('/')}`);
  if (query.flags.includes('reuse')) bits.push('复用了的');
  if (query.flags.includes('dangling')) bits.push('悬空的');
  if (query.terms.length) bits.push(query.terms.join(' '));
  return bits.join(' · ') || query.raw;
}
