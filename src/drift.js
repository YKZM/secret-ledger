/**
 * 落差矩阵：环境 × 环境。
 *
 * ## 为什么要有这个
 *
 * 现有的每一个视图，问的都是「**跟基线比**」：
 *
 *   · 覆盖矩阵：组件 × 环境，比基线
 *   · 差异台：这个实例，比基线
 *   · 变量矩阵：变量 × 环境，比「归属组件」
 *
 * 基线（默认 prod）是个很方便的东西，但真实情况常常不是「谁比谁」，
 * 而是**「这几套环境各自偏到什么程度」**：
 *
 *   · dev 和 staging 已经差得很远了 —— 但它们都跟 prod 比，
 *     所以 prod 看起来是唯一的标准，而 staging 的偏移被藏起来了
 *   · 「test 和 dev 哪个更接近 prod？」—— 这**没法问**
 *   · 有四个环境的时候，「谁跟谁」是个四乘四的关系，
 *     只比基线等于只看了一列
 *
 * 这里换一种问法：**每一个环境跟每一个环境**都比一遍。
 *
 * ```
 *          dev      prod     test     staging
 *   dev     —        12       9        15
 *   prod    12       —        14       3
 *   test     9      14       —        16
 *   staging 15       3      16       —
 * ```
 *
 * 一眼能看出：**staging 离 prod 只差 3，离 test 差 16** ——
 * staging 其实是 prod 的克隆，只是名字不同。而 test 跟谁都差得远，
 * 它是另一个物种。
 *
 * ## 落差不全是问题
 *
 * 这里有个必须守住的区分（跟三态状态一个道理）：
 *
 *   · **键不一样**（一边有、一边没有）→ 值得管
 *   · **值不一样**（都有，但值不同）→ 通常正常
 *
 * dev 的 `REDIS_HOST` 跟 prod 不一样，那是**应该**的。
 * 所以矩阵的主指标是**键的落差**，值不同只是附注 ——
 * 把它算进主指标，矩阵会永远一片黄，没人再看。
 *
 * 方向也要分清：`dev → prod` 和 `prod → dev` 不是一回事 ——
 * 后者才有「prod 缺了 dev 有的键」的含义。
 * 矩阵的格子是对称的（落差大小跟顺序无关），
 * **方向在点开之后才给**。
 *
 * 安全约束：跟别处一样，只给**键名**，不给值。
 * 密钥的「值不同」在这里只说「不同」，不说差多少。
 */

import { secretRefOf } from './env.js';

/** 值不一样时，密钥算不算「不同」。 */
function sameValue(a, b, resolve) {
  const ra = secretRefOf(a);
  const rb = secretRefOf(b);
  if (ra && rb) {
    // 两个都是密钥：按**解算后的真实值**比
    // （密码轮换了但 ref 名没变 —— 那也是变了）
    const va = resolve(ra);
    const vb = resolve(rb);
    if (va === undefined || vb === undefined) return ra === rb;
    return va === vb;
  }
  if (ra || rb) return false;   // 一边是密钥一边不是 → 肯定不同
  return a === b;
}

/**
 * 两个环境的落差。
 *
 * @param {object} ctx { store, secrets }
 * @param {string} envA
 * @param {string} envB
 */
export function diffEnvs(ctx, envA, envB) {
  const { store } = ctx;
  const resolve = (ref) => {
    if (!ctx.secrets) return undefined;
    try { return ctx.secrets.get(ref); } catch { return undefined; }
  };

  const comps = store.list();
  const perComponent = [];
  const aKeys = new Set();
  const bKeys = new Set();

  for (const c of comps) {
    const av = c.envNames().includes(envA) ? c.readEnv(envA) : null;
    const bv = c.envNames().includes(envB) ? c.readEnv(envB) : null;
    if (!av && !bv) continue;

    const am = new Map((av || []).map((v) => [v.key, v]));
    const bm = new Map((bv || []).map((v) => [v.key, v]));

    const onlyA = [];
