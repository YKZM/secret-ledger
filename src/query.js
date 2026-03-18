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
