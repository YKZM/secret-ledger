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

    const rec = history.record({
      slug,
      env,
      action,
      summary,
      content,
      varsBefore: before,
      varsAfter: vars,
    });
    return { comp: c, rec };
  });
}

/** 展平所有组件的所有环境实例。 */
export function buildRows(ctx) {
  const { config, store } = ctx;
  const baselineEnv = config.baselineEnv;
  const comps = store.list();
  const rows = [];
  for (const c of comps) {
    const envs = c.envNames();
    const baselineVars = envs.includes(baselineEnv) ? c.readEnv(baselineEnv) : null;
    for (const env of envs) {
      const vars = c.readEnv(env);
      const inst = c.instance(env);
      const st = instanceStatus(vars, baselineVars, Boolean(baselineVars));
      rows.push({
        slug: c.slug,
        name: c.name,
        env,
        type: c.type,
        tags: c.tags,
        version: inst.version,
        image: inst.image,
        updatedAt: inst.updatedAt,
        varCount: vars.length,
        secretCount: vars.filter((v) => secretRefOf(v.value)).length,
        status: st.state,
        driftCount: st.driftCount,
        missing: st.missing,
        extra: st.extra,
        changed: st.changed,
        outdated: false,
      });
    }
  }
  return { rows, comps };
}

function shapeComponent(c) {
  return {
    slug: c.slug,
    name: c.name,
    type: c.type,
    tags: c.tags,
    aliases: c.aliases,
    image: c.meta.image || '',
    ports: c.meta.ports || [],
    notes: c.meta.notes || '',
    owner: c.meta.owner || 'local',
    createdAt: c.meta.created_at || null,
    updatedAt: c.meta.updated_at || null,
  };
}

// ---------------------------------------------------------------- 覆盖矩阵

/**
 * 矩阵单元格里，某个角色由哪个变量承担。
 *
 * 为什么要自己扫一遍，而不是直接用「连接条目」？
 * 因为很多组件是直接导入 .env 的，从来没建过连接条目 ——
 * 只看条目的话，矩阵会一片空白，而用户明明记着地址和账号。
 * 扫变量名才准：**你记下来了什么，矩阵就显示什么**。
 *
 * 规则是**后缀匹配**，不是「整词包含」：
 *   REDIS_HOST     → host     ✓（以 _HOST 结尾）
 *   HOST_COUNT     → 不是 host（HOST 在前面）
 *   PASSWORD_POLICY→ 不是密码（这是策略，不是密码）
 *   COMPASS_HOST   → 是 host   （以 _HOST 结尾，它就是个地址变量）
 */
const MATRIX_ROLES = [
  { role: 'host', words: ['HOST', 'ADDR', 'ADDRESS', 'ENDPOINT', 'SERVER', 'BROKER', 'URL', 'URI'] },
  { role: 'port', words: ['PORT'] },
  { role: 'user', words: ['USER', 'USERNAME', 'ACCOUNT', 'LOGIN'] },
  { role: 'password', words: ['PASSWORD', 'PASSWD', 'PWD', 'SECRET', 'TOKEN', 'CREDENTIAL'] },
];

/**
 * 把一个环境的变量表按角色归类。
 * 返回 { host: [变量名…], port: […], user: […], password: […] }
 */
function classifyRoles(vars) {
  const out = { host: [], port: [], user: [], password: [] };
  for (const v of vars) {
    const key = String(v.key || '').toUpperCase();
    for (const r of MATRIX_ROLES) {
      const hit = r.words.some((w) =>
        key === w || key.endsWith('_' + w) || key.endsWith('_' + w + 'S'));
