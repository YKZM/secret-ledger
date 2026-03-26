/**
 * 密钥世系：一个密钥名是怎么演化成今天这个样的。
 *
 * ## 为什么要有这个
 *
 * 密钥改名是个**跨文件的手术**。`REDIS_PASSWORD` 改成 `REDIS_PASSWORD_2`，
 * 得改所有引用它的地方，改完旧名删掉。
 *
 * 但工具做这件事的时候，只知道「现在」：
 *
 *   · 旧名还在哪个文件里被引用着？
 *   · 新名是从哪个旧名改来的？
 *   · 中间转过几手？
 *   · 谁还在用旧名，谁已经不用了？
 *
 * 改名本身记在审计里（`.mw/audit.jsonl`），但审计是**流水**，
 * 是给「谁在什么时候动了什么」看的，不是给「这个密钥的血缘」看的。
 *
 * 这里做一份**世系**：从一个密钥名出发，顺着改名记录往回追，
 * 拼出它的家谱。顺带回答：
 *
 *   · 这个名字的每个版本，在**哪些实例**里被用过？
 *   · 它最后一次被使用是什么时候？
 *   · 有没有哪个旧名还**悬着**（还有引用没改干净）？
 *
 * ## 数据从哪来
 *
 * 两个来源，都是**已有的**东西，不新增存储：
 *
 *   1. **审计日志** —— 改名动作记在那儿（`action: 'rename'`）
 *   2. **当前清单** —— 谁还在引用哪个名字
 *   3. **版本历史** —— 每个版本的 `.env` 里出现过哪些 ref
 *
 * 三者凑起来，才是一条完整的世系：
 * 从审计里知道「谁变成了谁」，从历史里知道「每个名字活过多久」，
 * 从当前清单里知道「现在还有谁在用」。
 *
 * 安全约束跟别处一样：**只给引用名，不给值**。
 * 世系回答的是「这个名字的来龙去脉」，值不是它的一部分。
 */

import { secretRefOf } from './env.js';

/** 审计里改名动作的字段名 —— 不同版本可能叫法不一样，都认。 */
function readRenamePairs(entry) {
  const pairs = [];
  const push = (a, b) => {
    if (a && b && a !== b) pairs.push({ from: a, to: b });
  };
  push(entry.from, entry.new);
  push(entry.old, entry.new);
  push(entry.oldRef, entry.newRef);
  push(entry.fromRef, entry.toRef);
  push(entry.detail && entry.detail.from, entry.detail && entry.detail.to);
  // 改名的审计记录里 detail 是一句话：「旧名 → 新名」
  if (typeof entry.detail === 'string') {
    const m = /^(\S+)\s*→\s*(\S+)$/.exec(entry.detail.trim());
    if (m) push(m[1], m[2]);
  }
  return pairs;
}

/**
 * 建一份密钥世系。
 *
 * @param {object} ctx { store, history, audit, secrets }
 * @param {string} [name] 只看这一个密钥；不给就列全部有名有姓的
 */
export function buildLineage(ctx, name) {
  const { store, history, audit } = ctx;

  // ── 1. 审计里的改名记录 ──────────────────────────────────────
  /** @type {Map<string, {from:string,to:string,at:string,actor:string}[]>} */
  const renames = new Map();
  const entries = (audit && typeof audit.list === 'function') ? audit.list(2000) : [];
  for (const e of entries) {
    if (e.action !== 'rename' && e.action !== 'rename-secret') continue;
    for (const p of readRenamePairs(e)) {
      if (!renames.has(p.to)) renames.set(p.to, []);
      renames.get(p.to).push({
        from: p.from, to: p.to,
        at: e.at || e.ts || null,
        actor: e.actor || 'local',
        component: e.component || null,
        env: e.env || null,
      });
    }
  }

  // ── 2. 当前清单里，谁在用哪个 ref ────────────────────────────
  /** @type {Map<string, {slug:string,name:string,env:string,key:string}[]>} */
  const users = new Map();
  for (const c of store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const ref = secretRefOf(v.value);
        if (!ref) continue;
        if (!users.has(ref)) users.set(ref, []);
        users.get(ref).push({ slug: c.slug, name: c.name, env, key: v.key });
      }
