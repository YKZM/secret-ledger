/**
 * 领域模型：版本比较、差异计算、状态判定。
 */

import { secretRefOf } from './env.js';

/** 比较两个版本号：按数字段逐段比，7.10 > 7.9。 */
export function compareVersions(a, b) {
  const pa = String(a ?? '').split(/[.\-+]/);
  const pb = String(b ?? '').split(/[.\-+]/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = parseInt(pa[i], 10);
    const nb = parseInt(pb[i], 10);
    const aNum = Number.isFinite(na);
    const bNum = Number.isFinite(nb);
    if (aNum && bNum) {
      if (na !== nb) return na - nb;
    } else {
      const sa = pa[i] ?? '';
      const sb = pb[i] ?? '';
      if (sa !== sb) return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * 计算两个环境的变量差异。
 * @param {Array} varsA
 * @param {Array} varsB
 * @param {boolean} resolveSecrets 是否按解析后的真实值比较密钥
 * @param {(ref:string)=>string|undefined} resolve
 */
export function diffVars(varsA, varsB, resolveSecrets = false, resolve = () => undefined) {
  const mapA = new Map(varsA.map((v) => [v.key, v]));
  const mapB = new Map(varsB.map((v) => [v.key, v]));
  const keys = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
  const rows = [];
  for (const key of keys) {
    const a = mapA.get(key);
    const b = mapB.get(key);
    let va = a ? a.value : null;
    let vb = b ? b.value : null;
    let same;
    if (resolveSecrets) {
      const ra = a ? secretRefOf(a.value) : null;
      const rb = b ? secretRefOf(b.value) : null;
      if (ra) va = resolve(ra) ?? va;
      if (rb) vb = resolve(rb) ?? vb;
      // 值一样**还不够** —— ref 名字变了也是变了（改名 / 换引用）
      same = va === vb && ra === rb;
    } else {
      same = va === vb;
    }
    rows.push({
      key,
      a: va,
      b: vb,
      inA: Boolean(a),
      inB: Boolean(b),
      isSecret: Boolean(a ? secretRefOf(a.value) : null) ||
                 Boolean(b ? secretRefOf(b.value) : null),
      diff: !same,
    });
  }
  return rows;
}

/** 统计两个环境的差异条数（按引用名比较，用于状态徽章）。 */
export function diffCount(varsA, varsB) {
  const rows = diffVars(varsA, varsB, false);
  return rows.filter((r) => r.diff).length;
}

/**
 * 计算某环境相对基线环境的状态。
 *
 * 为什么要三态而不是「一样 / 不一样」两态：
 *   dev 的 HOST **本来就该**和 prod 不一样 —— 这是正常的。
 *   原来的算法把「值不一样」一律算成漂移，于是**每个环境永远挂红**，
 *   真正的问题（dev 缺了 prod 有的键）被噪音淹没。
 *
 * 三态：
 *   gap     基线有的键它没有   → 真问题，该补
 *   changed 键都在，值不一样   → 正常，不报警
 *   sync    基线的键它都有     → 齐了
 *
 * 多出来的键（dev 特有的配置）不算问题，只作为信息记下来。
 *
 * @returns {{state:'ok'|'sync'|'gap'|'changed'|'empty', driftCount:number,
 *            missing:string[], extra:string[], changed:string[]}}
 */
export function instanceStatus(vars, baselineVars, hasBaseline) {
  const empty = { state: 'empty', driftCount: 0, missing: [], extra: [], changed: [] };
  if (!vars || !vars.length) return empty;
  if (!hasBaseline || !baselineVars) {
    return { state: 'ok', driftCount: 0, missing: [], extra: [], changed: [] };
  }
  const base = new Map(baselineVars.map((v) => [v.key, v]));
  const mine = new Map(vars.map((v) => [v.key, v]));

  const missing = [...base.keys()].filter((k) => !mine.has(k)).sort();
  const extra = [...mine.keys()].filter((k) => !base.has(k)).sort();
  const changed = [...mine.keys()].filter((k) => {
    if (!base.has(k)) return false;
    const a = mine.get(k);
    const b = base.get(k);
    return a.value !== b.value;
  }).sort();

  const state = missing.length ? 'gap' : changed.length ? 'changed' : 'sync';
  return { state, driftCount: changed.length, missing, extra, changed };
}

/** 汇总统计。 */
export function summarize(instances) {
  const out = {
    components: new Set(),
    instances: 0,
    gap: 0,
    changed: 0,
    empty: 0,
    outdated: 0,
    envs: new Set(),
  };
  for (const it of instances) {
    out.components.add(it.slug || it.component);
    out.instances += 1;
    out.envs.add(it.env);
    if (it.status === 'gap') out.gap += 1;
    if (it.status === 'changed') out.changed += 1;
    if (it.status === 'empty') out.empty += 1;
    if (it.outdated) out.outdated += 1;
  }
  return {
    components: out.components.size,
    instances: out.instances,
    gap: out.gap,
    changed: out.changed,
    empty: out.empty,
    drift: out.gap,
    missing: out.empty,
    outdated: out.outdated,
    envs: out.envs.size,
  };
}
