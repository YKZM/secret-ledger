/**
 * 跨环境增量补丁：把一个环境的某次变更，安全地搬到另一个环境。
 *
 * 场景：
 *   「prod 上我把 REDIS_HOST 改成了新地址，顺手把密码也换了。
 *     dev 上还是老的 —— 能不能把这次改动推过去？」
 *
 * 这是一个**三方合并**：
 *
 *   base   源环境在变更「之前」的那一版
 *   theirs 源环境在变更「之后」的那一版
 *   ours   目标环境当前的状态
 *
 * 源环境这一版没动过的键不进补丁。动过的键分三种情况：
 *
 *   clean    目标还停在 base 上 → 直接快进
 *   noop     目标已经和 theirs 一样 → 不用动
 *   conflict 目标自己也改过同一个键，且和 theirs 不一样 → 要人来定
 *
 * ── 密钥怎么处理（这里有个容易想错的地方）──
 *
 * 用户的密钥文件是**一份**，所有环境共享同一份。所以密钥的「值」是全局的：
 * 源环境把 `REDIS_PASSWORD` 背后的值轮换了，其它引用同一个 ref 的环境
 * **立刻就变了**，不需要、也不应该打补丁 —— 打了反而是给同一份密钥写两份。
 *
 * 真正需要跨环境搬的是 **ref 名字变了**：
 *   prod:  REDIS_PASSWORD=@secret:REDIS_PASSWORD
 *          →  REDIS_PASSWORD=@secret:REDIS_PASSWORD_2
 * 这种情况下 dev 需要跟着指到 `REDIS_PASSWORD_2`，这才是一条真正的补丁。
 *
 * 所以比较密钥时**只看 ref 名字，不看解算后的值**。
 */

import { secretRefOf, looksSecret } from './env.js';

/**
 * 把一个变量压成「可比形态」。
 * 密钥 → S:REF（只比引用名）；普通值 → P:value。
 */
export function sigOf(item) {
  if (!item) return null;
  const ref = secretRefOf(item.value);
  if (ref) return `S:${ref}`;
  return `P:${item.value}`;
}

/** 冲突的处置方式。 */
export const RESOLUTIONS = ['theirs', 'ours', 'skip'];

/**
 * 算出补丁。
 *
 * @param {object} p
 * @param {Array} p.baseVars   源环境变更前
 * @param {Array} p.theirsVars 源环境变更后
 * @param {Array} p.oursVars   目标环境当前
 * @param {Set}   p.onlyKeys   只算这些键（跨组件时用）
 * @returns {{changes: Array, stats: object}}
 */
export function computePatch({ baseVars = [], theirsVars = [], oursVars = [], onlyKeys = null }) {
  const base = new Map(baseVars.map((v) => [v.key, v]));
  const theirs = new Map(theirsVars.map((v) => [v.key, v]));
  const ours = new Map(oursVars.map((v) => [v.key, v]));

  const keys = [...new Set([...base.keys(), ...theirs.keys(), ...ours.keys()])].sort();
  const changes = [];

  for (const key of keys) {
    // 跨组件时只搬同名的键 —— 不能把 Redis 的键名塞进 MySQL 里
    if (onlyKeys && !onlyKeys.has(key)) continue;

    const b = base.get(key) || null;
    const t = theirs.get(key) || null;
    const o = ours.get(key) || null;
    const sb = sigOf(b);
    const st = sigOf(t);
    const so = sigOf(o);

    // 源环境这一版没动这个键 → 不进补丁
    if (st === sb) continue;

    // 源环境删掉了这个键
    const op = st === null ? 'delete' : 'set';

    let status;
    let reason;
    if (so === st) {
      status = 'noop';
      reason = '目标已经和源环境一样';
    } else if (so === sb) {
      status = 'clean';
      reason = op === 'delete' ? '目标还没动过，可以直接删' : '目标还没动过，可以直接改';
    } else {
      status = 'conflict';
      reason = op === 'delete'
        ? '目标环境自己也改过这个键'
        : '目标环境自己也改过这个键，两边不一样';
    }

    const kind = (t && secretRefOf(t.value)) ? 'secret'
