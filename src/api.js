/**
 * HTTP API。
 *
 * 约定：
 *   - 明文密钥只从 POST /api/secrets/reveal 单次逐项返回
 *   - 列表/详情/diff/搜索接口只返回引用名 + 掩码
 *   - 所有含密钥的响应带 Cache-Control: no-store
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseEnv, renderEnv, dumpEnv, secretRefOf, looksSecret } from './env.js';
import { diffVars, compareVersions, instanceStatus, summarize } from './model.js';
import { computePatch, applyPatch, describePatch, describeOne, RESOLUTIONS } from './patch.js';
import { buildTimeline, stateAt, dayBuckets, diffMoments, diffSince } from './timeline.js';
import { collectKeys, buildLifeline, snapshot, buildVarMatrix } from './lifeline.js';
import { buildTopology, blastRadius } from './topology.js';
import { buildLineage } from './lineage.js';
import { analyzeSecret, analyzeAllSecrets } from './rotate.js';
import { buildDriftMatrix, diffEnvs } from './drift.js';
import { parseQuery, applyQuery, roleOfKey, describeQuery } from './query.js';
import { writeAtomic, withLockSync } from './store.js';

const MAX_REVEAL = 5;

// ---------------------------------------------------------------- 工具

function maskOf() { return '••••••••'; }

/** 把变量表转成前端可用的形状（密钥不带明文）。 */
function shapeVars(vars) {
  return vars.map((v) => {
    const ref = secretRefOf(v.value);
    if (ref) {
      return {
        key: v.key,
        value: null,
        secretRef: ref,
        isSecret: true,
        masked: maskOf(),
      };
    }
    return {
      key: v.key,
      value: v.value,
      secretRef: null,
      isSecret: false,
      masked: null,
    };
  });
}

function shapeSecret(vars) {
  return vars.map((v) => {
    const ref = secretRefOf(v.value);
    if (!ref) return { key: v.key, value: v.value, secretRef: null, isSecret: false };
    return { key: v.key, value: null, secretRef: ref, isSecret: true, masked: maskOf() };
  });
}

/**
 * 改一个环境的变量 —— **唯一入口**。
 *
 * 顺序不能乱：
 *   1. 接管一个已存在的文件时，先把原样记成第一个版本，
 *      否则「改之前长什么样」就永远丢了
 *   2. 写密钥
 *   3. 写 .env
 *   4. 记版本（版本里顺带记下这次变化过的密钥的新值）
 */
function commitEnv(ctx, { slug, env, vars, action, summary, secretWrites = [] }) {
  const { store, secrets, history } = ctx;
  const c = store.get(slug);
  if (!c) throw new HttpError(404, '组件不存在');

  // 跨进程互斥。
  // 写一版要「读索引 → 算版本号 → 写 .env → 写索引」四步，中间不能有别人插进来 ——
  // 两个进程同时写同一个环境会算出同一个 vN，互相覆盖。
  const lockDir = path.join(ctx.root, '.mw', 'locks', `${slug}--${env}`);
  return withLockSync(lockDir, () => {
    const before = c.readEnv(env);
    const existed = fs.existsSync(c.envPath(env));

    if (existed && history.list(slug, env).length === 0) {
      const orig = fs.readFileSync(c.envPath(env), 'utf8');
      history.record({
        slug,
        env,
        action: 'adopt',
        summary: '接管已有文件',
        content: orig,
        varsBefore: [],
        varsAfter: parseEnv(orig).vars,
      });
    }

    for (const w of secretWrites) secrets.set(w.ref, w.value);

    const content = renderEnv(vars, `${c.name} / ${env}`);
    writeAtomic(c.envPath(env), content);
