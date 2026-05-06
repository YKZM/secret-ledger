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
      if (hit) { out[r.role].push(v.key); break; }
    }
  }
  return out;
}

/**
 * 覆盖矩阵：组件 × 环境，一眼看出哪些格子是空的。
 *
 * 这是「存得下（广度）」那一半的兑现点。
 * 表格是按行看的 —— 你得自己一行行扫，才能发现「test 环境压根没记密码」。
 * 矩阵是按格子看的 —— 缺口自己会跳出来。
 */
function buildMatrix(ctx) {
  const { config, store } = ctx;
  const baselineEnv = config.baselineEnv;
  const envs = [];
  const components = [];

  for (const c of store.list()) {
    const row = {
      slug: c.slug,
      name: c.name,
      type: c.type || '',
      tags: c.tags || [],
      cells: {},
    };
    for (const env of c.envNames()) {
      if (!envs.includes(env)) envs.push(env);
      const vars = c.readEnv(env);
      const roles = classifyRoles(vars);
      const inst = c.instance(env);
      const baselineVars = env === baselineEnv ? vars
        : (c.envNames().includes(baselineEnv) ? c.readEnv(baselineEnv) : null);
      const st = instanceStatus(vars, baselineVars, Boolean(baselineVars));

      // 缺了什么 —— 只看「该有的角色」
      const present = [];
      const missing = [];
      for (const r of MATRIX_ROLES) {
        if (roles[r.role].length) present.push(r.role);
        else missing.push(r.role);
      }
      // 端口常有默认值，缺端口不算「没记全」—— 真正的缺口是地址/账号/密码
      const gaps = missing.filter((r) => r !== 'port');
      // 一个地址都没有的，多半是这个环境压根没配
      const nothing = vars.length === 0;

      row.cells[env] = {
        env,
        varCount: vars.length,
        secretCount: vars.filter((v) => secretRefOf(v.value)).length,
        roles,
        present,
        missing,
        gaps,
        entries: (inst.entries || []).length,
        version: inst.version || '',
        status: nothing ? 'empty' : st.state,
        driftCount: st.driftCount,
        missing: st.missing,
        extra: st.extra,
        changed: st.changed,
        outdated: false,
        // 覆盖度 0..1 —— 界面上拿来上色
        coverage: present.length / MATRIX_ROLES.length,
      };
    }
    components.push(row);
  }

  // 环境顺序：配置里的顺序在前，其余按字母序
  const configured = config.envs.map((e) => e.name);
  envs.sort((a, b) => {
    const ia = configured.indexOf(a); const ib = configured.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });

  // 缺口清单 —— 矩阵的价值全在这
  const gaps = [];
  for (const c of components) {
    for (const env of envs) {
      const cell = c.cells[env];
      if (!cell || cell.varCount === 0) continue;
      // 只有「该有地址却没有账号/密码」才算缺口 ——
      // 一个纯配置项组件没有密码是正常的，不是缺口
      if (!cell.roles.host.length) continue;
      for (const role of cell.gaps) {
        gaps.push({
          slug: c.slug, name: c.name, env, role,
          label: { user: '用户名', password: '密码', host: '地址', port: '端口' }[role],
        });
      }
    }
  }

  const summary = { cells: 0, full: 0, partial: 0, empty: 0 };
  for (const c of components) {
    for (const env of envs) {
      const cell = c.cells[env];
      if (!cell) continue;
      summary.cells++;
      if (!cell.varCount) summary.empty++;
      else if (cell.gaps.length === 0) summary.full++;
      else summary.partial++;
    }
  }

  return { envs, components, gaps, summary };
}

// ---------------------------------------------------------------- 搜索

/**
 * 找出「同一个密钥值被用在多个地方」的情况。
 *
 * 按明文值分组（值只在内存里用，不落盘也不返回），
 * 指纹由 audit 算 —— 界面上看到的是指纹，不是值。
 */
function collectReuse(ctx) {
  const { store, secrets, audit } = ctx;
  const byValue = new Map();
  for (const c of store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const ref = secretRefOf(v.value);
        if (!ref) continue;
        const real = secrets.get(ref);
        if (real === undefined || real === '') continue;
        if (!byValue.has(real)) byValue.set(real, { refs: new Set(), places: [] });
        const g = byValue.get(real);
        g.refs.add(ref);
        g.places.push({ slug: c.slug, name: c.name, env, key: v.key, ref });
      }
    }
  }
  const groups = [];
  for (const [value, g] of byValue) {
    if (g.places.length < 2 && g.refs.size < 2) continue;
    groups.push({
      fingerprint: audit.fingerprint(value),
      refs: [...g.refs].sort(),
      count: g.places.length,
      places: g.places,
    });
  }
  groups.sort((a, b) => b.count - a.count || a.fingerprint.localeCompare(b.fingerprint));
  return groups;
}

function searchAll(ctx, q) {
  const query = String(q || '').trim().toLowerCase();
  const { comps } = buildRows(ctx);
  const out = { vars: [], components: [] };
  if (!query) return out;

  for (const c of comps) {
    const hay = [c.name, c.slug, c.type, ...(c.tags || []), ...(c.aliases || [])]
      .filter(Boolean).join(' ').toLowerCase();
    if (hay.includes(query)) {
      out.components.push({
        ...shapeComponent(c),
        envs: c.envNames(),
      });
    }
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        if (!v.key.toLowerCase().includes(query)) continue;
        const ref = secretRefOf(v.value);
        out.vars.push({
          key: v.key,
          component: c.name,
          slug: c.slug,
          env,
          value: ref ? null : v.value,
          secretRef: ref,
          isSecret: Boolean(ref),
          masked: ref ? maskOf() : null,
        });
      }
    }
  }
  // 变量命中优先
  out.vars.sort((a, b) => {
    const ai = a.key.toLowerCase().indexOf(query);
    const bi = b.key.toLowerCase().indexOf(query);
    return ai - bi;
  });
  out.vars = out.vars.slice(0, 50);
  out.components = out.components.slice(0, 20);
  return out;
}

/**
 * 语义搜索：按「意图」找，而不是按字符串找。
 *
 * 「所有 prod 的密码」「所有 MySQL 账号」「哪些密码复用了」
 * —— 这些话一个都不是变量名的子串，普通搜索搜不出来。
 */
function semanticSearch(ctx, q) {
  const { comps } = buildRows(ctx);
  const { secrets } = ctx;

  // 把「光秃秃的词」认出来：环境名、类型名、标签名。
  // 有了这个，「所有 prod 的密码」里的 prod 才知道是环境。
  const envSet = new Set();
  const typeSet = new Set();
  const tagSet = new Set();
  for (const c of comps) {
    for (const e of c.envNames()) envSet.add(e);
    if (c.type) typeSet.add(c.type);
    for (const t of c.tags || []) tagSet.add(t);
  }
  const query = parseQuery(q, {
    envs: [...envSet], types: [...typeSet], tags: [...tagSet],
  });

  // 先算出「密码被复用的」和「引用了不存在的密钥」这两组标记
  const reusedKeys = new Set();
  const danglingKeys = new Set();
  for (const g of collectReuse(ctx)) {
    for (const p of g.places) reusedKeys.add(p.key);
  }

  const items = [];
  for (const c of comps) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const ref = secretRefOf(v.value);
        if (ref && secrets.get(ref) === undefined) danglingKeys.add(v.key);
        items.push({
          key: v.key,
          component: c.name,
          slug: c.slug,
          env,
          type: c.type || '',
          tags: c.tags || [],
          value: ref ? null : v.value,
          secretRef: ref,
          isSecret: Boolean(ref),
          masked: ref ? maskOf() : null,
          role: roleOfKey(v.key),
        });
      }
    }
  }

  const hits = applyQuery({ query, items, flags: { reusedKeys, danglingKeys } });

  // 角色命中排前面，其次是自由词命中位置靠前的
  const terms = query.terms;
  hits.sort((a, b) => {
    const ar = a.role && query.roles.includes(a.role) ? 0 : 1;
    const br = b.role && query.roles.includes(b.role) ? 0 : 1;
    if (ar !== br) return ar - br;
    if (terms.length) {
      const ai = Math.min(...terms.map((t) => a.key.toLowerCase().indexOf(t)));
      const bi = Math.min(...terms.map((t) => b.key.toLowerCase().indexOf(t)));
      const a2 = ai < 0 ? 999 : ai;
      const b2 = bi < 0 ? 999 : bi;
      if (a2 !== b2) return a2 - b2;
    }
    return a.key.localeCompare(b.key);
  });

  // 顺带把命中的组件也列出来
  const compNames = new Set(hits.map((h) => h.slug));
  const components = comps
    .filter((c) => compNames.has(c.slug))
    .map((c) => ({ ...shapeComponent(c), envs: c.envNames() }));

  return {
    vars: hits.slice(0, 80),
    components: components.slice(0, 20),
    intent: describeQuery(query),
    query: {
      roles: query.roles,
      flags: query.flags,
      fields: query.fields,
      terms: query.terms,
    },
    reusedCount: reusedKeys.size,
    danglingCount: danglingKeys.size,
  };
}

// ---------------------------------------------------------------- 导出

function buildExport(ctx, items, format, includeSecrets) {
  const { store, secrets } = ctx;
  const resolved = [];
  for (const it of items) {
    const c = store.get(it.slug);
    if (!c) continue;
    const vars = c.readEnv(it.env).map((v) => {
      const ref = secretRefOf(v.value);
      if (!ref) return { key: v.key, value: v.value, ref: null };
      if (includeSecrets) {
        const real = secrets.get(ref);
        return { key: v.key, value: real !== undefined ? real : `@secret:${ref}`, ref };
      }
      return { key: v.key, value: `@secret:${ref}`, ref };
    });
    resolved.push({ component: c, env: it.env, vars });
  }

  switch (format) {
    case 'env': {
      const parts = [];
      for (const r of resolved) {
        parts.push(`# ===== ${r.component.name} / ${r.env} =====`);
        parts.push(dumpEnv(r.vars).trimEnd());
      }
      return {
        filename: 'envs.txt',
        content: parts.join('\n') + '\n',
      };
    }
    case 'compose': {
      const lines = ['services:'];
      for (const r of resolved) {
        lines.push(`  ${slugifyName(r.component.name)}-${r.env}:`);
        const inst = r.component.instance(r.env);
        if (inst.image) lines.push(`    image: ${inst.image}`);
        if (inst.ports && inst.ports.length) {
          lines.push('    ports:');
          for (const p of inst.ports) lines.push(`      - "${p}"`);
        }
        if (r.vars.length) {
          lines.push('    environment:');
          for (const v of r.vars) {
            lines.push(`      ${v.key}: "${String(v.value).replace(/"/g, '\\"')}"`);
          }
        }
      }
      return { filename: 'docker-compose.yml', content: lines.join('\n') + '\n' };
    }
    case 'json': {
      const out = {};
      for (const r of resolved) {
        const key = `${r.component.name}::${r.env}`;
        out[key] = {
          component: shapeComponent(r.component),
          env: r.env,
          vars: Object.fromEntries(r.vars.map((v) => [v.key, v.value])),
        };
      }
      return {
        filename: 'manifest.json',
        content: JSON.stringify(out, null, 2) + '\n',
      };
    }
    case 'markdown': {
      const lines = ['# 中间件配置清单', ''];
      for (const r of resolved) {
        lines.push(`## ${r.component.name} / ${r.env}`, '');
        lines.push('| 变量 | 值 |');
        lines.push('| --- | --- |');
        for (const v of r.vars) {
          // 交接格式**永远不写明文**，哪怕开了 includeSecrets —— 密钥只标位置
          const shown = v.ref ? `见密钥文件 \`${v.ref}\`` : v.value;
          lines.push(`| \`${v.key}\` | ${shown} |`);
        }
        lines.push('');
      }
      return { filename: 'manifest.md', content: lines.join('\n') };
    }
    default:
      throw new HttpError(400, `未知格式: ${format}`);
  }
}

function slugifyName(s) {
  return String(s).trim().replace(/\s+/g, '-').replace(/[^\w一-龥.-]/g, '');
}

/**
 * 连接条目的变量名前缀。
 * 「redis / 默认」→ REDIS；「mysql / root」→ MYSQL_ROOT；中文标签退化成编号。
 */
function makeVarPrefix(slug, label, taken) {
  const base = slugifyName(slug).replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'CONN';
  const suffix = String(label || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  let p = suffix ? `${base}_${suffix}` : base;
  if (taken.has(p)) {
    let n = 2;
    while (taken.has(`${p}_${n}`)) n += 1;
    p = `${p}_${n}`;
  }
  return p;
}

/** 从条目已绑定的变量名反推前缀。 */
function prefixOfEntry(e) {
  if (e.varPrefix) return e.varPrefix;
  const h = e.host || e.user || e.password || e.port;
  if (!h) return '';
  return String(h).replace(/_(HOST|PORT|USER|USERNAME|PASSWORD)$/i, '');
}

/** 猜「哪个变量扮演什么角色」用的关键词。 */
const ROLE_HINT = {
  HOST: ['HOST', 'ADDR', 'ADDRESS', 'ENDPOINT', 'SERVER', 'BROKER', 'URL', 'URI'],
  PORT: ['PORT'],
  USER: ['USER', 'USERNAME', 'ACCOUNT', 'LOGIN'],
  PASSWORD: ['PASSWORD', 'PASSWD', 'PWD'],
};

/** 条目的四个角色。 */
const ENTRY_ROLES = [['host', 'HOST'], ['port', 'PORT'], ['user', 'USER'], ['password', 'PASSWORD']];

/** 前缀冲突时加编号：MYSQL → MYSQL_2 → MYSQL_3 */
function bumpPrefix(p) {
  const m = /^(.*)_(\d+)$/.exec(p);
  if (m) return `${m[1]}_${Number(m[2]) + 1}`;
  return `${p}_2`;
}

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details || null;
  }
}

// ---------------------------------------------------------------- 路由

const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:([A-Za-z_]+)/g, (_, k) => {
    keys.push(k);
    return '([^/]+)';
  }) + '$');
  routes.push({ method, rx, keys, handler });
}

export function createApi(ctx) {
  const { config, store, secrets, audit, history } = ctx;

  // ---------------------------------------------------------- 基础

  route('GET', '/api/health', async () => ({
    data: { ok: true, version: ctx.version },
  }));

  route('GET', '/api/config', async () => ({
    data: {
      envs: config.envs,
      baselineEnv: config.baselineEnv,
      storeDir: config.storeDir,
      secretInfo: secrets.info(),
      secretConfigured: secrets.backends.length > 0,
    },
  }));

  // ---------------------------------------------------------- 组件

  route('GET', '/api/components', async () => {
    const { rows, comps } = buildRows(ctx);
    return {
      data: {
        rows,
        summary: summarize(rows),
        components: comps.map((c) => shapeComponent(c)),
      },
    };
  });

  route('POST', '/api/components', async ({ body }) => {
    if (!body.name) throw new HttpError(400, '缺少 name');
    const c = store.ensure(body.name, body);
    audit.record({ action: 'create', component: c.name });
    return { data: shapeComponent(c) };
  });

  route('GET', '/api/components/:slug', async ({ params }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const { comps } = buildRows(ctx);
    const baselineEnv = config.baselineEnv;
    const baselineVars = c.envNames().includes(baselineEnv)
      ? c.readEnv(baselineEnv) : null;
    const envs = c.envNames().map((env) => {
      const vars = c.readEnv(env);
      const inst = c.instance(env);
      const st = instanceStatus(vars, baselineVars, Boolean(baselineVars));
      return {
        env,
        version: inst.version,
        image: inst.image,
        ports: inst.ports,
        notes: inst.notes,
        updatedAt: inst.updatedAt,
        varCount: vars.length,
        secretCount: vars.filter((v) => secretRefOf(v.value)).length,
        status: st.state,
        driftCount: st.driftCount,
        missing: st.missing,
        extra: st.extra,
        changed: st.changed,
      };
    });
    return { data: { ...shapeComponent(c), envs } };
  });

  route('PATCH', '/api/components/:slug', async ({ params, body }) => {
    const c = store.updateMeta(params.slug, body);
    if (!c) throw new HttpError(404, '组件不存在');
    audit.record({ action: 'update', component: c.name });
    return { data: shapeComponent(c) };
  });

  route('DELETE', '/api/components/:slug', async ({ params }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    store.remove(c.slug);
    audit.record({ action: 'delete', component: c.name });
    return { data: { ok: true } };
  });

  // ---------------------------------------------------------- 环境变量

  route('GET', '/api/components/:slug/envs/:env', async ({ params }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const vars = c.readEnv(params.env);
    if (!vars.length && !c.envNames().includes(params.env)) {
      throw new HttpError(404, '环境不存在');
    }
    return {
      data: {
        component: c.name,
        slug: c.slug,
        env: params.env,
        vars: shapeVars(vars),
        instance: c.instance(params.env),
      },
    };
  });

  route('PUT', '/api/components/:slug/envs/:env', async ({ params, body }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const vars = (body.vars || []).map((v) => ({
      key: v.key,
      value: v.value,
      raw: `${v.key}=${v.value}`,
      secretRef: secretRefOf(v.value),
    }));
    const { rec } = commitEnv(ctx, {
      slug: params.slug,
      env: params.env,
      vars,
      action: 'replace',
      summary: `整表替换 ${vars.length} 个变量`,
    });
    store.setInstance(params.slug, params.env, {});
    audit.record({
      action: 'replace',
      component: c.name,
      env: params.env,
      detail: `${vars.length} 个变量`,
    });
    return { data: { ok: true, count: vars.length, version: rec.id } };
  });

  route('PATCH', '/api/components/:slug/envs/:env', async ({ params, body }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const key = body.key;
    if (!key) throw new HttpError(400, '缺少 key');
    let value = body.value;
    const secretWrites = [];
    if (body.secret) {
      const ref = body.secretRef || key;
      secretWrites.push({ ref, value });
      value = `@secret:${ref}`;
    }
    const vars = c.readEnv(params.env).slice();
    const idx = vars.findIndex((v) => v.key === key);
    const existed = idx >= 0;
    const item = { key, value, raw: `${key}=${value}`, secretRef: secretRefOf(value) };
    if (existed) vars[idx] = item; else vars.push(item);
    const { rec } = commitEnv(ctx, {
      slug: params.slug,
      env: params.env,
      vars,
      action: existed ? 'set' : 'add',
      summary: existed ? `改 ${key}` : `加 ${key}`,
      secretWrites,
    });
    audit.record({
      action: existed ? 'set' : 'add',
      component: c.name,
      env: params.env,
      key,
      old: audit.fingerprint(existed ? vars[idx].value : undefined),
      new: audit.fingerprint(value),
    });
    return { data: { ok: true, value, version: rec.id } };
  });

  route('DELETE', '/api/components/:slug/envs/:env/vars/:key', async ({ params }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const prev = c.readEnv(params.env).find((v) => v.key === params.key);
    const vars = c.readEnv(params.env).filter((v) => v.key !== params.key);
    const { rec } = commitEnv(ctx, {
      slug: params.slug,
      env: params.env,
      vars,
      action: 'unset',
      summary: `删 ${params.key}`,
    });
    audit.record({
      action: 'unset',
      component: c.name,
      env: params.env,
      key: params.key,
      old: audit.fingerprint(prev ? prev.value : undefined),
    });
    return { data: { ok: true, version: rec.id } };
  });

  route('PATCH', '/api/components/:slug/envs/:env/instance', async ({ params, body }) => {
    const c = store.setInstance(params.slug, params.env, body);
    if (!c) throw new HttpError(404, '组件不存在');
    audit.record({
      action: 'version',
      component: c.name,
      env: params.env,
      detail: body.version || '',
    });
    return { data: { ok: true } };
  });

  // ---------------------------------------------------------- 变更历史

  route('GET', '/api/components/:slug/envs/:env/versions', async ({ params }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const live = fs.existsSync(c.envPath(params.env))
      ? fs.readFileSync(c.envPath(params.env), 'utf8')
      : '';
    const index = history.readIndex(params.slug, params.env);
    return {
      data: {
        versions: history.list(params.slug, params.env),
        current: {
          varCount: c.readEnv(params.env).length,
          externallyModified: history.externalDrift(params.slug, params.env, live),
        },
        // 索引健康度：索引坏了但快照还在，就得让人看见
        indexHealth: {
          corrupt: Boolean(index.corrupt),
          error: index.error || null,
          recovered: (index.versions || []).filter((v) => v.recovered).length,
          onDisk: history.diskVersions(params.slug, params.env).length,
        },
      },
    };
  });

  // 注意：diff 必须排在 :id 前面，否则 "diff" 会被当成版本号
  route('GET', '/api/components/:slug/envs/:env/versions/diff', async ({ params, query }) => {
    const { from, to } = query;
    if (!from || !to) throw new HttpError(400, '缺少 from / to');
    const out = history.diff(params.slug, params.env, from, to);
    if (!out) throw new HttpError(404, '版本不存在');
    return { data: { from, to, rows: out.rows, diffCount: out.diffCount } };
  });

  route('GET', '/api/components/:slug/envs/:env/versions/:id', async ({ params }) => {
    const v = history.read(params.slug, params.env, params.id);
    if (!v) throw new HttpError(404, '版本不存在');
    return {
      data: {
        id: v.id,
        at: v.meta ? v.meta.at : null,
        action: v.meta ? v.meta.action : null,
        summary: v.meta ? v.meta.summary : '',
        vars: shapeVars(v.vars),
      },
    };
  });

  /**
   * 某一版**自己**改了什么 —— 跟它上一版比。
   *
   * 历史列表里点一条就能就地展开，不用跳到别处。
   * 第一版没有上一版，那它就是「全都是新增」。
   *
   * 密钥在服务端解算：回传的是「值变了 / 没变」和 ref 名字，**不回传明文**。
   */
  route('GET', '/api/components/:slug/envs/:env/versions/:id/diff', async ({ params }) => {
    const versions = history.list(params.slug, params.env);
    const i = versions.findIndex((v) => v.id === params.id);
    if (i < 0) throw new HttpError(404, '版本不存在');
    const prev = versions[i + 1] || null;      // list 是倒序的：新的在前
    const cur = history.read(params.slug, params.env, params.id);
    if (!cur) throw new HttpError(404, '版本不存在');

    let rows;
    if (prev) {
      const d = history.diff(params.slug, params.env, prev.id, params.id);
      rows = d ? d.rows : [];
    } else {
      // 第一版：所有键都是新增
      rows = cur.vars.map((v) => {
        const ref = secretRefOf(v.value);
        return {
          key: v.key,
          a: null,
          b: ref ? null : v.value,
          aRef: null,
          bRef: ref,
          inA: false,
          inB: true,
          isSecret: Boolean(ref),
          diff: true,
        };
      });
    }
    const added = rows.filter((r) => !r.inA && r.inB).length;
    const removed = rows.filter((r) => r.inA && !r.inB).length;
    const changed = rows.filter((r) => r.inA && r.inB && r.diff).length;
    return {
      data: {
        id: params.id,
        prevId: prev ? prev.id : null,
        rows: rows.filter((r) => r.diff),
        added,
        removed,
        changed,
      },
    };
  });

  /**
   * 回滚沙盘：先看影响面，再落盘。
   *
   * 为什么必须这样：密钥文件是**全局一份**。
   * `@secret:REDIS_PASSWORD` 被 prod/dev/test 共同引用 ——
   * 你在 prod 点一下回滚，旧密码就写回密钥文件，
   * dev 和 test 正在用的密码**一起被改了**，而且没有任何提示。
   *
   * 所以默认**只回滚配置、不回滚密码**；要连密码一起回滚，
   * 得明确说「要」，并且看得见会波及哪些环境。
   */
  route('POST', '/api/components/:slug/envs/:env/rollback/preview', async ({ params, body }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const v = history.read(params.slug, params.env, body.id);
    if (!v) throw new HttpError(404, '版本不存在');

    const cur = c.readEnv(params.env);
    const curByKey = new Map(cur.map((x) => [x.key, x]));

    // 一个 ref 被哪些 (组件, 环境) 引用 —— 回滚它就会连带改掉这些地方
    const refUse = new Map();
    for (const comp of store.list()) {
      for (const env of comp.envNames()) {
        for (const x of comp.readEnv(env)) {
          const ref = secretRefOf(x.value);
          if (!ref) continue;
          if (!refUse.has(ref)) refUse.set(ref, []);
          refUse.get(ref).push({ slug: comp.slug, name: comp.name, env, key: x.key });
        }
      }
    }
    const usesOf = (ref) => (refUse.get(ref) || []).map((s) => ({
      slug: s.slug, name: s.name, env: s.env, key: s.key,
    }));

    const changes = [];
    for (const item of v.vars) {
      const now = curByKey.get(item.key) || null;
      const ref = secretRefOf(item.value);
      const nowRef = now ? secretRefOf(now.value) : null;
      const envDiff = !(now && now.value === item.value && nowRef === ref);

      // 密钥的值住在**全局文件**里 —— .env 那行一个字没变，值也可能已经轮换过了。
      // 这正是回滚最危险的地方：回滚它 = 悄悄改掉所有在用这个密钥的环境。
      let valueDiff = false;
      if (ref) {
        const histVal = history.secretAt(params.slug, params.env, body.id, ref);
        const curVal = secrets.get(ref);
        valueDiff = histVal !== undefined && histVal !== null
          && curVal !== undefined && curVal !== histVal;
      }

      if (!envDiff && !valueDiff) continue;
      changes.push({
        key: item.key,
        from: now ? (nowRef ? null : now.value) : null,
        fromRef: nowRef,
        to: ref ? null : item.value,
        toRef: ref,
        isSecret: Boolean(ref),
        valueDiff,
        // 这个密钥当前被谁引用（回滚它就会连带改掉这些环境）
        sharedEnvs: ref ? usesOf(ref) : [],
        // 那一版引用的密钥名已经不存在了 —— 回滚它只会造出一个悬空引用
        dangling: Boolean(ref) && secrets.get(ref) === undefined,
      });
    }

    // 当前有、那一版没有的键 = 回滚会被删掉
    const vKeys = new Set(v.vars.map((x) => x.key));
    for (const now of cur) {
      if (vKeys.has(now.key)) continue;
      const ref = secretRefOf(now.value);
      changes.push({
        key: now.key,
        from: ref ? null : now.value,
        fromRef: ref,
        to: null,
        toRef: null,
        isSecret: Boolean(ref),
        sharedEnvs: ref ? usesOf(ref) : [],
        removing: true,
      });
    }

    const secretChanges = changes.filter((x) => x.isSecret);
    const affected = [...new Set(secretChanges.flatMap((x) => x.sharedEnvs.map((s) => `${s.slug}/${s.env}`)))];
    return {
      data: {
        version: body.id,
        changes,
        secretChanges: secretChanges.length,
        affectedEnvs: affected,
      },
    };
  });

  route('POST', '/api/components/:slug/envs/:env/rollback', async ({ params, body }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const v = history.read(params.slug, params.env, body.id);
    if (!v) throw new HttpError(404, '版本不存在');

    // 默认**只回滚配置**。密码是全局共享的，要不要一起退回去得用户明说。
    const skipSecrets = body.skipSecrets !== false;

    const secretWrites = [];
    const affected = new Set();
    const kept = [];

    const vars = [];
    for (const item of v.vars) {
      const ref = secretRefOf(item.value);
      if (!ref) { vars.push(item); continue; }

      if (skipSecrets) {
        // 不动密钥文件。只回滚配置 —— 但那一版引用的密钥名要是已经不存在了，
        // 写回去只会造出一个悬空引用，那就保留现在的。
        if (secrets.get(ref) === undefined) {
          const cur = c.readEnv(params.env).find((x) => x.key === item.key);
          if (cur) { vars.push(cur); kept.push(item.key); }
          continue;
        }
        vars.push(item);
        continue;
      }

      // 连密码一起回滚：把历史里的值写回密钥文件（**全局生效**）
      const val = history.secretAt(params.slug, params.env, body.id, ref);
      if (val !== undefined && val !== null && secrets.get(ref) !== val) {
        secretWrites.push({ ref, value: val });
        // 谁在用这个密钥 —— 都会被连带改掉
        for (const comp of store.list()) {
          for (const env of comp.envNames()) {
            if (comp.readEnv(env).some((x) => secretRefOf(x.value) === ref)) {
              affected.add(`${comp.slug}/${env}`);
            }
          }
        }
      }
      vars.push(item);
    }

    const { rec } = commitEnv(ctx, {
      slug: params.slug,
      env: params.env,
      vars,
      action: 'rollback',
      summary: `回滚到 ${body.id}`,
      secretWrites,
    });
    audit.record({
      action: 'rollback',
      component: c.name,
      env: params.env,
      detail: body.id,
    });
    return {
      data: {
        ok: true,
        version: rec.id,
        skipSecrets,
        affectedEnvs: [...affected],
        keptKeys: kept,
        secretWrites: secretWrites.length,
      },
    };
  });

  // ---------------------------------------------------------- 与基线的差异台

  /**
   * 某个环境相对基线环境的三组差异。
   *
   * 总览表格上那个胶囊点开就是这张表：
   *   missing 基线有、它没有   → 真问题，该补
   *   changed 键都在、值不一样 → 正常（dev 的 HOST 本来就该和 prod 不同）
   *   extra   它多出来的       → 只是记下来，不报警
   *
   * 密钥只回引用名和掩码，明文一个字都不往外送。
   */
  route('GET', '/api/components/:slug/envs/:env/diff', async ({ params, query }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const envs = c.envNames();
    const baseEnv = String(query.base || config.baselineEnv);
    const hasBase = envs.includes(baseEnv);
    const isBase = params.env === baseEnv;

    const baseVars = hasBase ? c.readEnv(baseEnv) : [];
    const vars = c.readEnv(params.env);

    const one = (v) => {
      const ref = secretRefOf(v.value);
      return ref
        ? { key: v.key, value: null, secretRef: ref, isSecret: true, masked: maskOf() }
        : { key: v.key, value: v.value, secretRef: null, isSecret: false, masked: null };
    };

    const baseMap = new Map(baseVars.map((v) => [v.key, v]));
    const mineMap = new Map(vars.map((v) => [v.key, v]));

    const missing = [];
    const changed = [];
    const extra = [];
    for (const [k, b] of baseMap) {
      const m = mineMap.get(k);
      if (!m) { missing.push(one(b)); continue; }
      if (m.value !== b.value) changed.push({ ...one(b), mine: one(m) });
    }
    for (const [k, m] of mineMap) {
      if (!baseMap.has(k)) extra.push(one(m));
    }

    return {
      data: {
        slug: params.slug,
        name: c.name,
        env: params.env,
        baseEnv,
        hasBaseline: hasBase && !isBase,
        isBaseline: isBase,
        missing,
        changed,
        extra,
      },
    };
  });

  /**
   * 按差异台的待办批量写入 —— **一版搞定**，不是改一个存一次。
   *
   * add       新键（值可以给明文，也可以给 ref —— 密钥走引用，明文不进清单）
   * overwrite 把某个键改回基线的值
   * remove    删掉它多出来的键
   */
  route('POST', '/api/components/:slug/envs/:env/fill', async ({ params, body }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const envs = c.envNames();
    const baseEnv = String(body.base || config.baselineEnv);
    if (!envs.includes(baseEnv)) throw new HttpError(400, `基线环境 ${baseEnv} 不存在`);
    if (params.env === baseEnv) throw new HttpError(400, '基线环境不能自己补自己');

    const baseVars = c.readEnv(baseEnv);
    const baseMap = new Map(baseVars.map((v) => [v.key, v]));
    let vars = c.readEnv(params.env).slice();

    const applied = [];
    const skipped = [];

    const put = (key, value) => {
      const idx = vars.findIndex((v) => v.key === key);
      const item = { key, value, raw: `${key}=${value}`, secretRef: secretRefOf(value) };
      if (idx >= 0) vars[idx] = item; else vars.push(item);
    };

    for (const a of body.add || []) {
      if (!a || !a.key) continue;
      // 密钥只认引用 —— 明文永远只留在用户自己那个文件里
      const value = a.ref ? `@secret:${a.ref}` : String(a.value ?? '');
      put(a.key, value);
      applied.push({ key: a.key, op: 'add', secret: Boolean(a.ref) });
    }
    for (const key of body.overwrite || []) {
      const b = baseMap.get(key);
      if (!b) { skipped.push({ key, why: '基线里没这个键' }); continue; }
      put(key, b.value);
      applied.push({ key, op: 'overwrite', secret: Boolean(secretRefOf(b.value)) });
    }
    for (const key of body.remove || []) {
      const before = vars.length;
      vars = vars.filter((v) => v.key !== key);
      if (vars.length === before) { skipped.push({ key, why: '本来就没有' }); continue; }
      applied.push({ key, op: 'remove' });
    }

    if (!applied.length) throw new HttpError(400, '没有要写的改动');

    const { rec } = commitEnv(ctx, {
      slug: params.slug,
      env: params.env,
      vars,
      action: 'fill',
      summary: `补齐 ${applied.length} 处（对基线 ${baseEnv}）`,
    });
    audit.record({
      action: 'fill',
      component: c.name,
      env: params.env,
      detail: applied.map((a) => `${a.op}:${a.key}`).join(', '),
    });
    return { data: { ok: true, version: rec.id, applied, skipped } };
  });

  // ---------------------------------------------------------- 体检

  /**
   * 全仓库体检报告。
   *
   * 把散在各处的问题（悬空引用、孤儿密钥、密码复用、没记全、漂移）
   * 收到一张纸上 —— 否则你得自己知道去哪儿找。
   *
   * 每条问题都带**能点一下就去修**的落点，不做「只读报告」那种没用的事。
   */
  route('GET', '/api/doctor', async () => {
    const issues = [];
    const secretData = secrets.list();
    const refs = new Map();          // ref → 用在哪
    const reuseGroups = [];

    for (const c of store.list()) {
      const envs = c.envNames();
      for (const env of envs) {
        const vars = c.readEnv(env);
        for (const v of vars) {
          const ref = secretRefOf(v.value);
          if (!ref) continue;
          if (!refs.has(ref)) refs.set(ref, []);
          refs.get(ref).push({ slug: c.slug, name: c.name, env, key: v.key });
        }
      }
    }

    // 1. 悬空引用：@secret:X 但 X 不在密钥文件里
    for (const [ref, places] of refs) {
      if (secretData[ref] !== undefined) continue;
      issues.push({
        id: `dangling:${ref}`,
        severity: 'high',
        kind: 'dangling',
        title: `密钥 ${ref} 不存在`,
        detail: `${places.length} 个变量指向它，但密钥文件里没有这一条`,
        where: places,
      });
    }

    // 2. 孤儿密钥：文件里有，但没有任何地方引用
    const orphans = Object.keys(secretData).filter((k) => !refs.has(k));
    if (orphans.length) {
      issues.push({
        id: 'orphan',
        severity: 'low',
        kind: 'orphan',
        title: `${orphans.length} 个密钥没人用`,
        detail: `密钥文件里有，但没有任何变量引用：${orphans.join('、')}`,
        where: [],
        keys: orphans,
      });
    }

    // 3. 密码复用
    for (const g of collectReuse(ctx)) {
      issues.push({
        id: `reuse:${g.fingerprint}`,
        severity: g.count > 2 ? 'mid' : 'low',
        kind: 'reuse',
        title: `同一个密码用在 ${g.count} 个地方`,
        detail: `轮换密码时这些地方要一起改：${g.places.map((p) => `${p.name}/${p.env}`).join('、')}`,
        where: g.places.map((p) => ({ slug: p.slug, name: p.name, env: p.env })),
        fingerprint: g.fingerprint,
        refs: g.refs,
      });
    }

    // 4. 没记全：矩阵里的缺口
    const matrix = buildMatrix(ctx);
    const gapMap = new Map();
    for (const g of matrix.gaps) {
      const k = `${g.slug}::${g.env}`;
      if (!gapMap.has(k)) gapMap.set(k, { slug: g.slug, name: g.name, env: g.env, roles: [] });
      gapMap.get(k).roles.push(g.role);
    }
    for (const g of gapMap.values()) {
      const label = { user: '用户名', password: '密码', host: '地址', port: '端口' };
      issues.push({
        id: `gap:${g.slug}::${g.env}`,
        severity: g.roles.includes('password') ? 'mid' : 'low',
        kind: 'gap',
        title: `${g.name} / ${g.env} 缺${g.roles.map((r) => label[r]).join('、')}`,
        detail: '记全了才连得上 —— 缺哪一项一目了然',
        where: [{ slug: g.slug, name: g.name, env: g.env }],
        roles: g.roles,
      });
    }

    // 5. 缺变量：基线有的键它没有 —— 这是真问题，值得报
    for (const row of buildRows(ctx).rows) {
      if (row.status !== 'gap') continue;
      issues.push({
        id: `gap:${row.slug}::${row.env}`,
        severity: 'mid',
        kind: 'gap',
        title: `${row.name} / ${row.env} 少了 ${row.missing.length} 个变量`,
        detail: row.missing.join('、'),
        where: [{ slug: row.slug, name: row.name, env: row.env }],
      });
    }

    // 6. 空环境：文件在但一个变量都没有
    for (const row of buildRows(ctx).rows) {
      if (row.varCount !== 0) continue;
      issues.push({
        id: `empty:${row.slug}::${row.env}`,
        severity: 'low',
        kind: 'empty',
        title: `${row.name} / ${row.env} 是空的`,
        detail: '这个环境还没有任何变量',
        where: [{ slug: row.slug, name: row.name, env: row.env }],
      });
    }

    const order = { high: 0, mid: 1, low: 2 };
    issues.sort((a, b) => order[a.severity] - order[b.severity]);
    const summary = {
      high: issues.filter((i) => i.severity === 'high').length,
      mid: issues.filter((i) => i.severity === 'mid').length,
      low: issues.filter((i) => i.severity === 'low').length,
      total: issues.length,
    };
    return { data: { issues, summary } };
  });

  // ---------------------------------------------------------- 覆盖矩阵

  /**
   * 组件 × 环境 的覆盖矩阵。
   * 表格是按行看的，矩阵是按格子看的 —— 缺口自己会跳出来。
   */
  route('GET', '/api/matrix', async () => {
    const m = buildMatrix(ctx);
    return { data: m };
  });

  // ---------------------------------------------------------- 落差矩阵

  /**
   * 环境 × 环境：每一对环境差多远。
   *
   * 别的视图都只跟基线比。这里每一对都比 ——
   * 「test 和 dev 哪个更接近 prod」这种问题，
   * 只看基线是答不出来的。
   */
  route('GET', '/api/drift', async () => {
    const d = buildDriftMatrix(ctx);
    return { data: d };
  });

  /**
   * 两个环境的落差明细：哪个键在这边有、那边没有。
   */
  route('GET', '/api/drift/diff', async ({ query }) => {
    const a = String(query.a || '').trim();
    const b = String(query.b || '').trim();
    if (!a || !b) throw new HttpError(400, '缺少 a 或 b');
    if (a === b) throw new HttpError(400, '两个环境一样');
    return { data: diffEnvs(ctx, a, b) };
  });

  // ---------------------------------------------------------- 时间轴 / 时间机器

  /**
   * 全局时间轴：所有组件、所有环境的版本，按时间摊开。
   *
   * 抽屉里的历史是「一个组件一条线」，这里把所有的线并排放 ——
   * 回答的是「上周改了什么」这种**按时间切**的问题。
   */
  route('GET', '/api/timeline', async ({ query }) => {
    const tl = buildTimeline(ctx);
    const days = dayBuckets(tl.events);
    return {
      data: {
        lanes: tl.lanes,
        events: tl.events,
        days,
        from: tl.from,
        to: tl.to,
        // 只回统计，不回内容 —— 时间轴本身不需要明文
        stats: {
          lanes: tl.lanes.length,
          events: tl.events.length,
          days: days.length,
        },
        slug: query.slug || null,
      },
    };
  });

  /**
   * 时间机器：给一个时刻，问「那一刻整个仓库长什么样」。
   *
   * 返回的是每个泳道当时的版本号 —— 不含变量内容，
   * 要看某一版的具体内容再单独取（版本接口本身就是只读 + 解算后比差异）。
   */
  route('GET', '/api/timeline/state', async ({ query }) => {
    const at = query.at;
    if (!at) throw new HttpError(400, '缺少 at');
    const tl = buildTimeline(ctx);
    const lanes = stateAt(tl, at);
    // 那一时刻之前发生过的所有事件 —— 事件流的「截至此刻」
    const upto = tl.events.filter((e) => String(e.at) <= String(at));
    return {
      data: {
        at,
        lanes,
        count: lanes.filter((l) => l.existed).length,
        changedCount: lanes.filter((l) => l.existed && (l.changed || l.added || l.removed)).length,
        events: upto.slice(-60).reverse(),
        eventTotal: upto.length,
      },
    };
  });

  /**
   * 全局时间对比：两个时刻之间，整个仓库变了什么。
   *
   * 范围是**全仓库**，不是单个组件 —— 「上周三到现在改了什么」只能靠这个。
   */
  route('GET', '/api/timeline/diff', async ({ query }) => {
    const { from, to } = query;
    if (!from || !to) throw new HttpError(400, '缺少 from / to');
    const out = diffMoments(ctx, from, to);
    return { data: out };
  });

  // ---------------------------------------------------------- 自上次以来

  /**
   * 「我上次看到哪儿了」。
   *
   * 时间机器要你自己想起是上周三；这里工具替你记着 ——
   * 打卡点存在 `.mw/seen.json`（只有时间戳和版本号，没有任何配置内容）。
   *
   * 逐实例打卡才是准的：你很可能是「昨天看了 redis，今天看了 mysql」，
   * 用一个全局时间会把一边算错。没打过卡的实例回退到全局打卡点；
   * 连全局也没有 → 它不参与（「一直如此」不是「变了」）。
   */
  route('GET', '/api/seen', async () => {
    const marks = ctx.seen ? ctx.seen.read() : { at: null, lanes: {} };
    const diff = diffSince(ctx, marks.lanes, marks.at);
    return {
      data: {
        at: marks.at,
        lanes: marks.lanes,
        diff,
        totals: diff.totals,
      },
    };
  });

  /** 打卡。给了 slug+env 就只记这一个实例，否则记全局。 */
  route('POST', '/api/seen', async ({ body }) => {
    if (!ctx.seen) throw new HttpError(500, '打卡功能不可用');
    const at = new Date().toISOString();
    if (body.slug && body.env) {
      const c = store.get(body.slug);
      if (!c) throw new HttpError(404, '组件不存在');
      const versions = history.list(body.slug, body.env);
      ctx.seen.markLane(body.slug, body.env, at, versions.length ? versions[0].id : null);
      audit.record({ action: 'seen', component: c.name, env: body.env });
    } else {
      ctx.seen.markAll(at);
      audit.record({ action: 'seen' });
    }
    const marks = ctx.seen.read();
    const diff = diffSince(ctx, marks.lanes, marks.at);
    return {
      data: { at: marks.at, lanes: marks.lanes, diff, totals: diff.totals },
    };
  });

  // ---------------------------------------------------------- 变量生命线

  /**
   * 有哪些变量可以选。
   *
   * 生命线的入口需要一张清单 —— 否则用户得先知道变量名才敢用。
   */
  route('GET', '/api/lifeline/keys', async ({ query }) => {
    const all = collectKeys(ctx);
    const q = String(query.q || '').trim().toLowerCase();
    const keys = q ? all.filter((k) => k.key.toLowerCase().includes(q)) : all;
    return {
      data: {
        keys: keys.slice(0, 300),
        total: keys.length,
        truncated: keys.length > 300,
      },
    };
  });

  /**
   * 一个变量的生命线。
   *
   * 两个视角：
   *   lanes  —— 每个实例上，这个变量的出生 / 变化 / 消失
   *   now    —— 这个变量在各个实例里**现在**长什么样（谁有谁没有、谁值不同）
   *
   * 密钥只给引用名。「两个实例的密码是不是同一个」在服务端比完，
   * 只回一个分组号 —— 既不漏信息，也不外泄明文。
   */
  route('GET', '/api/lifeline/:key', async ({ params }) => {
    const key = String(params.key || '').trim();
    if (!key) throw new HttpError(400, '缺少 key');
    const life = buildLifeline(ctx, key);
    const now = snapshot(ctx, key);
    return {
      data: {
        key,
        lanes: life.lanes,
        events: life.events,
        summary: life.summary,
        now: now.rows,
        groups: now.groups,
      },
    };
  });

  /**
   * 变量矩阵：变量 × 环境。
   *
   * 生命线是「一个变量看遍所有环境」；矩阵是「所有变量一眼看遍所有环境」。
   * 分母是「这个环境里**存在的**组件数」—— 一个组件压根没有 staging，
   * 那它不算「staging 缺这个变量」。
   */
  route('GET', '/api/varmatrix', async () => {
    const m = buildVarMatrix(ctx);
    return { data: m };
  });

  // ---------------------------------------------------------- 实例拓扑

  /**
   * 谁连着谁。
   *
   * 边不是配置出来的，是**从值里读出来的** ——
   * 一个变量的值字面包含了另一个变量的值，就有一条「依赖」。
   *
   * 全部比较在服务端做，响应里只有**结构**（谁的哪个键依赖了谁的哪个键），
   * 没有任何明文。
   */
  route('GET', '/api/topology', async () => {
    const t = buildTopology(ctx);
    return { data: t };
  });

  /**
   * 影响面：改了这个值，谁会跟着断。
   *
   * 「改 redis 的密码之前，先看看有谁在用它」——
   * 这是拓扑唯一真正有用的时刻。
   */
  route('GET', '/api/topology/impact', async ({ query }) => {
    const slug = String(query.slug || '').trim();
    const key = String(query.key || '').trim();
    if (!slug || !key) throw new HttpError(400, '缺少 slug 或 key');
    const env = query.env ? String(query.env).trim() : null;
    const impact = blastRadius(ctx, slug, key, env);
    return { data: impact };
  });

  // ---------------------------------------------------------- 密钥世系

  /**
   * 一个密钥名的家谱。
   *
   * 改名是跨文件的手术 —— 这份世系回答的是
   * 「这个名字是从哪儿来的、中间转过几手、现在谁还在用旧名」。
   */
  route('GET', '/api/lineage', async ({ query }) => {
    const name = query.name ? String(query.name).trim() : null;
    return { data: buildLineage(ctx, name) };
  });

  // ---------------------------------------------------------- 密钥影响面

  /**
   * 改一个密钥，会波及哪些地方。
   *
   * 密钥文件是所有环境共享的一份 —— 正常引用（`@secret:REF`）会自动跟着变。
   * 但**抄进连接串的密码**不会跟着变，而且没人会提醒你。
   * 这里把那种地方揪出来。
   */
  route('GET', '/api/secret-impact', async ({ query }) => {
    const ref = query.ref ? String(query.ref).trim() : null;
    if (ref) return { data: analyzeSecret(ctx, ref) };
    return { data: analyzeAllSecrets(ctx) };
  });

  // ---------------------------------------------------------- 跨环境增量补丁

  /**
   * 解析补丁的源版本。
   * list() 返回新的在前，所以「上一版」在 to 的下一个位置。
   */
  function resolveSourceVersions(slug, env, fromId, toId) {
    const versions = history.list(slug, env);
    if (!versions.length) throw new HttpError(400, '源环境还没有历史版本');
    const to = toId ? versions.find((v) => v.id === toId) : versions[0];
    if (!to) throw new HttpError(404, `版本不存在: ${toId}`);
    let from = null;
    if (fromId) {
      from = versions.find((v) => v.id === fromId);
      if (!from) throw new HttpError(404, `版本不存在: ${fromId}`);
    } else {
      const pos = versions.findIndex((v) => v.id === to.id);
      from = pos >= 0 && pos + 1 < versions.length ? versions[pos + 1] : null;
    }
    const theirs = history.read(slug, env, to.id);
    const base = from ? history.read(slug, env, from.id) : null;
    if (!theirs) throw new HttpError(404, '版本不存在');
    return {
      fromId: from ? from.id : null,
      toId: to.id,
      baseVars: base ? base.vars : [],
      theirsVars: theirs.vars,
    };
  }

  /** 补丁里会不会引用到不存在的密钥（悬空 ref）。 */
  function danglingRefs(changes) {
    const out = [];
    for (const c of changes) {
      const ref = c.theirs && c.theirs.ref;
      if (ref && secrets.get(ref) === undefined && !out.includes(ref)) out.push(ref);
    }
    return out;
  }

  route('POST', '/api/components/:slug/envs/:env/patch/preview', async ({ params, body }) => {
    const targetSlug = body.targetSlug || params.slug;
    const targetEnv = body.targetEnv;
    if (!targetEnv) throw new HttpError(400, '缺少 targetEnv');
    const tc = store.get(targetSlug);
    if (!tc) throw new HttpError(404, '目标组件不存在');
    const src = resolveSourceVersions(params.slug, params.env, body.fromId, body.toId);
    const ours = tc.readEnv(targetEnv);
    const { changes, stats } = computePatch({
      baseVars: src.baseVars,
      theirsVars: src.theirsVars,
      oursVars: ours,
    });
    return {
      data: {
        source: {
          slug: params.slug,
          env: params.env,
          fromId: src.fromId,
          toId: src.toId,
        },
        target: { slug: targetSlug, env: targetEnv },
        changes: describePatch(changes, { mask: maskOf }),
        stats,
        danglingSecrets: danglingRefs(changes),
      },
    };
  });

  route('POST', '/api/components/:slug/envs/:env/patch/apply', async ({ params, body }) => {
    const targetSlug = body.targetSlug || params.slug;
    const targetEnv = body.targetEnv;
    if (!targetEnv) throw new HttpError(400, '缺少 targetEnv');
    const tc = store.get(targetSlug);
    if (!tc) throw new HttpError(404, '目标组件不存在');
    const src = resolveSourceVersions(params.slug, params.env, body.fromId, body.toId);
    const ours = tc.readEnv(targetEnv);
    const { changes, stats } = computePatch({
      baseVars: src.baseVars,
      theirsVars: src.theirsVars,
      oursVars: ours,
    });

    // 冲突必须有人拍板，不给它默认值
    const resolutions = body.resolutions || {};
    const unresolved = changes.filter(
      (c) => c.status === 'conflict' && !resolutions[c.key],
    );
    if (unresolved.length) {
      throw new HttpError(409, `还有 ${unresolved.length} 处冲突没决定怎么处理`, {
        conflicts: unresolved.map((c) => c.key),
      });
    }

    const { vars, applied, skipped } = applyPatch({
      oursVars: ours,
      changes,
      resolutions,
    });

    // 打完补丁也要记一版 —— 这样「dev 上次更新是什么样子」同样查得到
    const { rec } = commitEnv(ctx, {
      slug: targetSlug,
      env: targetEnv,
      vars,
      action: 'patch',
      summary: `从 ${params.slug}/${params.env} ${src.fromId || '空'}→${src.toId} 打补丁`,
    });
    audit.record({
      action: 'patch',
      component: tc.name,
      env: targetEnv,
      detail: `${params.slug}/${params.env} ${src.toId}`,
    });
    return {
      data: {
        ok: true,
        version: rec.id,
        applied,
        skipped,
        stats,
      },
    };
  });

  // ---------------------------------------------------------- 跨环境增量补丁（扇出）

  /**
   * 扇出：把同一段改动推到**多个**目标环境，一次算清楚每个目标会怎样。
   *
   * 真实的活是「prod 改完了，dev/test/staging 都要跟上」。
   * 一个一个来，每次都要重看一遍冲突 —— 而且每个目标的冲突点还不一样。
   * 扇出把它摊成一张表：行是改动的键，列是目标环境，格子是冲突。
   *
   * 目标可以是**别的组件**的环境 —— 「Redis 的地址改了，Nginx 里写死的
   * 那条 upstream 也得跟着改」是同一类活。
   */
  function normalizeTargets(raw, source) {
    const list = Array.isArray(raw) ? raw : [];
    const out = [];
    for (const t of list) {
      const slug = typeof t === 'string' ? t : t && t.slug;
      const env = typeof t === 'string' ? null : t && t.env;
      if (!slug || !env) continue;
      if (slug === source.slug && env === source.env) continue; // 源环境自己不算目标
      if (out.some((x) => x.slug === slug && x.env === env)) continue;
      out.push({ slug, env });
    }
    return out;
  }

  /** 源这一版真正改过的键。 */
  function sourceChangedRows(src) {
    // 把 ours 假装成 theirs：所有改动都会算成 noop，但列表正好就是「改动过的键」。
    return computePatch({
      baseVars: src.baseVars,
      theirsVars: src.theirsVars,
      oursVars: src.theirsVars,
    }).changes;
  }

  route('POST', '/api/components/:slug/envs/:env/patch/fanout/preview', async ({ params, body }) => {
    const src = resolveSourceVersions(params.slug, params.env, body.fromId, body.toId);
    const targets = normalizeTargets(body.targets, { slug: params.slug, env: params.env });

    const rows = sourceChangedRows(src).map((c) => ({
      key: c.key,
      op: c.op,
      kind: c.kind,
      warn: c.warn,
      base: describeOne(c.base, maskOf),
      theirs: describeOne(c.theirs, maskOf),
    }));

    const out = [];
    for (const t of targets) {
      const tc = store.get(t.slug);
      if (!tc) {
        // 目标坏了不该拖垮其它目标 —— 标出来，让用户自己拿掉
        out.push({ slug: t.slug, env: t.env, name: t.slug, error: '目标组件不存在', stats: {}, cells: {} });
        continue;
      }
      const ours = tc.readEnv(t.env);
      // 跨组件只搬同名的键 —— 「Redis 改了密码」不该给 MySQL 塞一个 REDIS_PASSWORD
      const onlyKeys = t.slug === params.slug ? null : new Set(ours.map((v) => v.key));
      const { changes, stats } = computePatch({
        baseVars: src.baseVars,
        theirsVars: src.theirsVars,
        oursVars: ours,
        onlyKeys,
      });
      const described = describePatch(changes, { mask: maskOf });
      const cells = {};
      for (const c of described) {
        cells[c.key] = {
          status: c.status,
          reason: c.reason,
          op: c.op,
          warn: c.warn,
          ours: c.ours,
          theirs: c.theirs,
        };
      }
      out.push({ slug: t.slug, env: t.env, name: tc.name, stats, cells });
    }

    return {
      data: {
        source: { slug: params.slug, env: params.env, fromId: src.fromId, toId: src.toId },
        rows,
        targets: out,
        danglingSecrets: danglingRefs(sourceChangedRows(src)),
      },
    };
  });

  route('POST', '/api/components/:slug/envs/:env/patch/fanout/apply', async ({ params, body }) => {
    const src = resolveSourceVersions(params.slug, params.env, body.fromId, body.toId);
    const targets = normalizeTargets(body.targets, { slug: params.slug, env: params.env });
    if (!targets.length) throw new HttpError(400, '没有目标环境');

    const dflt = body.defaultResolution || null;
    if (dflt && !RESOLUTIONS.includes(dflt)) {
      throw new HttpError(400, `未知的默认处置方式: ${dflt}`);
    }

    // 两段式：先全部算一遍、全部验一遍，再一个一个写。
    // 不然推到第三个环境炸了，前两个已经写回去了。
    //
    // 但「硬错误」是**隔离**的：某个目标组件不存在、某个目标写不进去，
    // 不该拖垮其它目标 —— 汇总里写清楚就行。
    // 「冲突没拍板」不隔离：那是用户还没决定，不是失败。
    const plans = [];
    for (const t of targets) {
      const tc = store.get(t.slug);
      if (!tc) {
        plans.push({ target: t, error: '目标组件不存在' });
        continue;
      }
      try {
        const ours = tc.readEnv(t.env);
        const onlyKeys = t.slug === params.slug ? null : new Set(ours.map((v) => v.key));
        const { changes, stats } = computePatch({
          baseVars: src.baseVars,
          theirsVars: src.theirsVars,
          oursVars: ours,
          onlyKeys,
        });
        const perTarget = (body.resolutions && body.resolutions[`${t.slug}::${t.env}`]) || {};
        const resolutions = {};
        const unresolved = [];
        for (const c of changes) {
          if (c.status !== 'conflict') continue;
          const r = perTarget[c.key] || dflt;
          if (!r) { unresolved.push(c.key); continue; }
          if (!RESOLUTIONS.includes(r)) throw new HttpError(400, `未知的处置方式: ${r}`);
          resolutions[c.key] = r;
        }
        plans.push({ target: t, name: tc.name, ours, changes, stats, resolutions, unresolved });
      } catch (e) {
        plans.push({ target: t, error: e.message || '算不了这个目标' });
      }
    }

    const totalUnresolved = plans.reduce((n, p) => n + (p.unresolved ? p.unresolved.length : 0), 0);
    if (totalUnresolved) {
      throw new HttpError(409, `还有 ${totalUnresolved} 处冲突没决定怎么处理`, {
        conflicts: plans.flatMap((p) => (p.unresolved || []).map((k) => `${p.target.slug}/${p.target.env}:${k}`)),
      });
    }

    const results = [];
    for (const p of plans) {
      if (p.error) {
        results.push({ slug: p.target.slug, env: p.target.env, ok: false, error: p.error });
        continue;
      }
      try {
        const { vars, applied, skipped } = applyPatch({
          oursVars: p.ours,
          changes: p.changes,
          resolutions: p.resolutions,
        });
        const { rec } = commitEnv(ctx, {
          slug: p.target.slug,
          env: p.target.env,
          vars,
          action: 'patch',
          summary: `从 ${params.slug}/${params.env} ${src.fromId || '空'}→${src.toId} 打补丁`,
        });
        audit.record({
          action: 'patch',
          component: p.name,
          env: p.target.env,
          detail: `${params.slug}/${params.env} ${src.toId}`,
        });
        results.push({
          slug: p.target.slug,
          env: p.target.env,
          ok: true,
          version: rec.id,
          applied: applied.length,
          skipped: skipped.length,
        });
      } catch (e) {
        results.push({ slug: p.target.slug, env: p.target.env, ok: false, error: e.message || '写不进去' });
      }
    }

    return {
      data: {
        ok: results.every((r) => r.ok),
        results,
        okCount: results.filter((r) => r.ok).length,
        failCount: results.filter((r) => !r.ok).length,
      },
    };
  });

  // ---------------------------------------------------------- schema 版本线

  route('GET', '/api/components/:slug/envs/:env/schema', async ({ params }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const inst = c.instance(params.env);
    const historyList = c.schemaHistory(params.env).slice().reverse();
    return {
      data: {
        current: {
          schema: inst.schema,
          note: inst.schemaNote,
          at: historyList.length ? historyList[0].at : null,
        },
        history: historyList,
      },
    };
  });

  route('PATCH', '/api/components/:slug/envs/:env/schema', async ({ params, body }) => {
    const c = store.setSchema(params.slug, params.env, {
      schema: body.schema,
      note: body.note,
    });
    if (!c) throw new HttpError(404, '组件不存在');
    audit.record({
      action: 'schema',
      component: c.name,
      env: params.env,
      detail: body.schema || '',
    });
    return { data: { ok: true } };
  });

  // ---------------------------------------------------------- 凭据台账

  route('GET', '/api/credentials', async () => {
    const items = [];
    for (const c of store.list()) {
      for (const env of c.envNames()) {
        const inst = c.instance(env);
        const vars = new Map(c.readEnv(env).map((v) => [v.key, v]));
        const pick = (name) => {
          if (!name) return { name: '', value: null, ref: null, isSecret: false, missing: false };
          const v = vars.get(name);
          if (!v) return { name, value: null, ref: null, isSecret: false, missing: true };
          const ref = secretRefOf(v.value);
          return { name, value: ref ? null : v.value, ref, isSecret: Boolean(ref), missing: false };
        };
        for (const e of inst.entries || []) {
          items.push({
            slug: c.slug,
            name: c.name,
            env,
            label: e.label,
            scheme: e.scheme || '',
            notes: e.notes || '',
            varPrefix: e.varPrefix || '',
            host: pick(e.host),
            port: pick(e.port),
            user: pick(e.user),
            password: pick(e.password),
          });
        }
      }
    }
    return { data: { items } };
  });

  /**
   * 新建 / 修改一条连接条目。
   *
   * 条目本身不存值 —— 它声明「哪个变量扮演什么角色」，
   * 值仍然落在 .env 里（密码落密钥文件，env 里只留 @secret:KEY）。
   */
  route('POST', '/api/components/:slug/envs/:env/entries', async ({ params, body }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const label = String(body.label || '默认').trim() || '默认';
    const inst = c.instance(params.env);
    const entries = [...(inst.entries || [])];
    const idx = entries.findIndex((e) => e.label === label);
    const old = idx >= 0 ? entries[idx] : null;

    const bound = new Set(entries.filter((e) => e !== old)
      .flatMap((e) => [e.host, e.port, e.user, e.password]).filter(Boolean));
    const taken = new Set(entries.filter((e) => e !== old)
      .map((e) => e.varPrefix || prefixOfEntry(e)).filter(Boolean));

    const vars = c.readEnv(params.env).slice();
    const envKeys = new Set(vars.map((v) => v.key));
    const isFirst = entries.filter((e) => e !== old).length === 0;

    // 变量名前缀：条目名推出来的；冲突了就加编号
    let prefix = (old && old.varPrefix) || makeVarPrefix(c.slug, label, taken);
    for (let guard = 0; guard < 50; guard++) {
      const expected = ENTRY_ROLES.map(([, sfx]) => `${prefix}_${sfx}`);
      // 已被别的条目绑定 → 冲突；不是第一个条目时，env 里已有同名 → 也冲突
      const clash = expected.some((n) => bound.has(n) || (!isFirst && envKeys.has(n)));
      if (!clash) break;
      prefix = bumpPrefix(prefix);
    }

    const next = {
      label,
      varPrefix: prefix,
      scheme: body.scheme !== undefined ? body.scheme : (old ? old.scheme : ''),
      notes: body.notes !== undefined ? body.notes : (old ? old.notes : ''),
      host: old ? old.host : '',
      port: old ? old.port : '',
      user: old ? old.user : '',
      password: old ? old.password : '',
    };

    const secretWrites = [];
    const roles = [
      ['host', 'HOST', body.host],
      ['port', 'PORT', body.port],
      ['user', 'USER', body.user],
      ['password', 'PASSWORD', body.password],
    ];
    for (const [role, suffix, raw] of roles) {
      if (raw === undefined || raw === null) continue;   // 没传这个字段 = 不动它
      const value = String(raw);
      // 变量名：优先用条目已绑定的；否则按前缀生成；
      // 若 env 里已经有同名变量（多半是从 .env 导入的），直接复用它，不造重复
      let name = next[role];
      if (!name) {
        const expected = `${prefix}_${suffix}`;
        if (envKeys.has(expected) && !bound.has(expected)) {
          name = expected;
        } else if (isFirst) {
          // 从 .env 导入来的变量名往往不是标准命名（REDIS_ADDR 而不是 REDIS_HOST）。
          // 只有**第一个**条目、且候选唯一时才认领，否则宁可新造一个也不乱指。
          const hint = ROLE_HINT[suffix] || [];
          const cand = vars.filter((v) => !bound.has(v.key)
            && hint.some((h) => v.key.toUpperCase().includes(h)));
          name = cand.length === 1 ? cand[0].key : expected;
        } else {
          name = expected;
        }
      }
      if (!value) {
        const i = vars.findIndex((v) => v.key === name);
        if (i >= 0) vars.splice(i, 1);
        next[role] = '';
        continue;
      }
      next[role] = name;
      const isSecret = suffix === 'PASSWORD'
        ? !body.plainPassword
        : looksSecret(name);
      let stored = value;
      if (isSecret) {
        secretWrites.push({ ref: name, value });
        stored = `@secret:${name}`;
      }
      const i = vars.findIndex((v) => v.key === name);
      const item = { key: name, value: stored, raw: `${name}=${stored}`, secretRef: secretRefOf(stored) };
      if (i >= 0) vars[i] = item; else vars.push(item);
    }

    if (idx >= 0) entries[idx] = next; else entries.push(next);

    const { rec } = commitEnv(ctx, {
      slug: params.slug,
      env: params.env,
      vars,
      action: 'entry',
      summary: `${old ? '改' : '加'}连接条目「${label}」`,
      secretWrites,
    });
    store.setEntries(params.slug, params.env, entries);
    audit.record({
      action: old ? 'entry-update' : 'entry-create',
      component: c.name,
      env: params.env,
      detail: label,
    });
    return { data: { ok: true, entry: next, version: rec.id } };
  });

  route('DELETE', '/api/components/:slug/envs/:env/entries/:label', async ({ params, body }) => {
    const c = store.get(params.slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const inst = c.instance(params.env);
    const entries = [...(inst.entries || [])];
    const target = entries.find((e) => e.label === params.label);
    if (!target) throw new HttpError(404, '条目不存在');
    let vars = c.readEnv(params.env);
    if (body && body.dropVars) {
      const names = new Set([target.host, target.port, target.user, target.password].filter(Boolean));
      vars = vars.filter((v) => !names.has(v.key));
      const { rec } = commitEnv(ctx, {
        slug: params.slug,
        env: params.env,
        vars,
        action: 'entry',
        summary: `删连接条目「${target.label}」及其变量`,
      });
      store.setEntries(params.slug, params.env, entries.filter((e) => e.label !== target.label));
      audit.record({ action: 'entry-delete', component: c.name, env: params.env, detail: target.label });
      return { data: { ok: true, version: rec.id } };
    }
    store.setEntries(params.slug, params.env, entries.filter((e) => e.label !== target.label));
    audit.record({ action: 'entry-delete', component: c.name, env: params.env, detail: target.label });
    return { data: { ok: true } };
  });

  /**
   * 密码复用检测：同一个密码值被几个地方用着。
   * 只回传 HMAC 指纹和位置，不回传明文。
   */
  route('GET', '/api/secrets/reuse', async () => {
    return { data: { groups: collectReuse(ctx) } };
  });

  // ---------------------------------------------------------- 对比

  route('GET', '/api/diff', async ({ query }) => {
    const { slug, a, b, resolve } = query;
    const c = store.get(slug);
    if (!c) throw new HttpError(404, '组件不存在');
    const va = c.readEnv(a);
    const vb = c.readEnv(b);
    const doResolve = resolve === '1' || resolve === 'true';
    const rows = diffVars(va, vb, doResolve, (ref) => secrets.get(ref));
    return {
      data: {
        component: c.name,
        slug: c.slug,
        a,
        b,
        rows: rows.map((r) => ({
          key: r.key,
          a: r.isSecret ? null : r.a,
          b: r.isSecret ? null : r.b,
          aRef: r.a && String(r.a).startsWith('@secret:') ? r.a.slice(8) : null,
          bRef: r.b && String(r.b).startsWith('@secret:') ? r.b.slice(8) : null,
          inA: r.inA,
          inB: r.inB,
          isSecret: r.isSecret,
          diff: r.diff,
        })),
        diffCount: rows.filter((r) => r.diff).length,
      },
    };
  });

  // ---------------------------------------------------------- 搜索

  route('GET', '/api/search', async ({ query }) => {
    const q = query.q || '';
    // mode=semantic 走意图解析；默认两种都跑，语义没结果时退回子串
    const semantic = query.mode === 'semantic';
    if (!semantic) {
      const out = semanticSearch(ctx, q);
      const plain = searchAll(ctx, q);
      // 子串搜到但语义没覆盖到的，补进来
      const seen = new Set(out.vars.map((v) => `${v.slug}::${v.env}::${v.key}`));
      for (const v of plain.vars) {
        if (!seen.has(`${v.slug}::${v.env}::${v.key}`)) out.vars.push(v);
      }
      if (!out.vars.length && plain.components.length) out.components = plain.components;
      out.vars = out.vars.slice(0, 80);
      out.mode = 'hybrid';
      return { data: out };
    }
    return { data: { ...semanticSearch(ctx, q), mode: 'semantic' } };
  });

  // ---------------------------------------------------------- 密钥

  route('POST', '/api/secrets/reveal', async ({ body }) => {
    const keys = body.keys
      ? (Array.isArray(body.keys) ? body.keys : [body.keys])
      : (body.key ? [body.key] : []);
    if (!keys.length) throw new HttpError(400, '缺少 key');
    if (keys.length > MAX_REVEAL) {
      throw new HttpError(400, `一次最多揭示 ${MAX_REVEAL} 个`);
    }
    const values = {};
    for (const k of keys) {
      const v = secrets.get(k);
      if (v !== undefined) values[k] = v;
    }
    audit.record({
      action: 'reveal',
      component: body.component || null,
      env: body.env || null,
      key: keys.join(','),
    });
    return { data: { values }, noStore: true };
  });

  route('POST', '/api/secrets/copy', async ({ body }) => {
    const v = secrets.get(body.key);
    if (v === undefined) throw new HttpError(404, '密钥不存在');
    const copied = await copyToClipboard(v);
    audit.record({
      action: 'copy',
      component: body.component || null,
      env: body.env || null,
      key: body.key,
    });
    return { data: { ok: copied, value: copied ? undefined : v } };
  });

  /**
   * 密钥文件的行级结构。
   *
   * 让用户看得见自己的文件长什么样 —— 注释还在不在、键的顺序变没变。
   * 只回传结构，**不回传任何值**（连注释的正文都不回）。
   */
  route('GET', '/api/secrets/structure', async () => {
    return { data: secrets.structure() };
  });

  route('GET', '/api/secrets', async () => {
    const data = secrets.list();
    // 每个密钥被哪些变量引用 —— 直接扫 .env，
    // 因为很多组件压根没建过「连接条目」，只看条目会以为没人用。
    const usage = new Map();
    for (const c of store.list()) {
      for (const env of c.envNames()) {
        for (const v of c.readEnv(env)) {
          const ref = secretRefOf(v.value);
          if (!ref) continue;
          if (!usage.has(ref)) usage.set(ref, []);
          usage.get(ref).push({ slug: c.slug, name: c.name, env, key: v.key });
        }
      }
    }
    return {
      data: {
        items: Object.keys(data).sort().map((k) => ({
          key: k,
          masked: maskOf(),
          places: usage.get(k) || [],
          count: (usage.get(k) || []).length,
        })),
        // 文件里有、但组件里没引用的密钥，也要列出来 —— 那是「孤儿」
        orphans: Object.keys(data).filter((k) => !usage.has(k)),
      },
    };
  });

  /**
   * 给密钥改名 —— 并且**所有引用它的地方一起改**。
   *
   * 为什么这是个真需求：
   *   密钥文件是**一份**，所有环境共享。
   *   所以「换个名字」不是改一个地方，是改所有引用它的地方 ——
   *   这正是 DESIGN 里说的「唯一真正需要跨环境搬的变更」。
   *
   * 顺序很重要（先加后删，中间不留悬空）：
   *   1. 先把值写到新名字下 —— 此刻新旧并存，引用不会断
   *   2. 再把所有 `@secret:旧名` 改成 `@secret:新名`，每个环境记一版
   *   3. 最后删掉旧名字 —— 留着就是个「两处同值」的秘密
   */
  route('POST', '/api/secrets/rename', async ({ body }) => {
    const from = String(body.from || '').trim();
    const to = String(body.to || '').trim();
    if (!from || !to) throw new HttpError(400, '缺少 from / to');
    if (from === to) throw new HttpError(400, '新旧名字一样');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(to)) {
      throw new HttpError(400, '新名字只能用字母、数字、下划线，且不能以数字开头');
    }
    const value = secrets.get(from);
    if (value === undefined) throw new HttpError(404, `密钥不存在: ${from}`);
    if (secrets.get(to) !== undefined && !body.overwrite) {
      throw new HttpError(409, `密钥已存在: ${to}`, { key: to });
    }

    // 1. 新名字先落地
    secrets.set(to, value);

    // 2. 所有引用旧名字的地方改过来
    const affected = [];
    for (const c of store.list()) {
      for (const env of c.envNames()) {
        const vars = c.readEnv(env);
        const hits = vars.filter((v) => secretRefOf(v.value) === from);
        if (!hits.length) continue;
        const next = vars.map((v) => {
          if (secretRefOf(v.value) !== from) return v;
          return { key: v.key, value: `@secret:${to}`, raw: `${v.key}=@secret:${to}` };
        });
        commitEnv(ctx, {
          slug: c.slug,
          env,
          vars: next,
          action: 'rename',
          summary: `密钥 ${from} 改名为 ${to}`,
        });
        audit.record({
          action: 'rename',
          component: c.name,
          env,
          detail: `${from} → ${to}`,
        });
        affected.push({ slug: c.slug, name: c.name, env, keys: hits.map((v) => v.key) });
      }
    }

    // 3. 旧名字删掉
    secrets.delete(from);

    return { data: { ok: true, from, to, affected } };
  });

  /** 预览一次改名会影响哪些地方 —— 改之前先看清楚。 */
  route('GET', '/api/secrets/rename/preview', async ({ query }) => {
    const from = String(query.from || '').trim();
    if (!from) throw new HttpError(400, '缺少 from');
    const places = [];
    for (const c of store.list()) {
      for (const env of c.envNames()) {
        for (const v of c.readEnv(env)) {
          if (secretRefOf(v.value) !== from) continue;
          places.push({ slug: c.slug, name: c.name, env, key: v.key });
        }
      }
    }
    return {
      data: {
        from,
        exists: secrets.get(from) !== undefined,
        places,
        count: places.length,
      },
    };
  });

  /**
   * 揭示**某个历史版本**里的密钥值 —— 「上次那个密码是多少」。
   * 明文只在这一个响应里出现，且带 no-store。
   */
  route('POST', '/api/secrets/history/reveal', async ({ body }) => {
    const { slug, env, id, key } = body;
    if (!slug || !env || !id || !key) throw new HttpError(400, '缺少参数');
    const val = history.secretAt(slug, env, id, key);
    if (val === undefined || val === null) throw new HttpError(404, '该版本没有这个密钥');
    audit.record({
      action: 'reveal-history',
      component: slug,
      env,
      key,
      detail: id,
    });
    return { data: { value: val }, noStore: true };
  });

  // ---------------------------------------------------------- 历史管理

  route('GET', '/api/history/stats', async () => {
    return { data: history.stats() };
  });

  route('POST', '/api/history/clear', async ({ body }) => {
    if (body.slug && body.env) {
      history.clear(body.slug, body.env);
      audit.record({ action: 'clear-history', component: body.slug, env: body.env });
    } else {
      history.clearAll();
      audit.record({ action: 'clear-history', detail: '全部' });
    }
    return { data: { ok: true } };
  });

  // ---------------------------------------------------------- 导入

  route('POST', '/api/import/parse', async ({ body }) => {
    const files = body.files || [];
    const previews = files.map((f) => {
      const { vars } = parseEnv(f.content);
      const seen = new Set();
      const dups = [];
      for (const v of vars) {
        if (seen.has(v.key)) dups.push(v.key);
        seen.add(v.key);
      }
      return {
        name: f.name,
        suggestedComponent: f.name
          .replace(/\.env(\.|$)/i, '')
          .replace(/[-_.]?(prod|dev|test|staging|uat|pre|prod\d*)$/i, '')
          .replace(/[-_.]+$/, '') || f.name,
        suggestedEnv: guessEnv(f.name),
        varCount: vars.length,
        secretKeys: vars.filter((v) => looksSecret(v.key)).map((v) => v.key),
        duplicateKeys: dups,
        vars: shapeSecret(vars),
      };
    });
    return { data: { previews } };
  });

  route('POST', '/api/import/commit', async ({ body }) => {
    const items = body.items || [];
    const created = [];
    for (const item of items) {
      const c = store.ensure(item.component, { type: item.type || '' });
      const existing = c.readEnv(item.env);
      const vars = [...existing];
      const policy = item.secretPolicy || 'store';
      const refMap = {};
      const secretWrites = [];
      for (const v of item.vars || []) {
        const isSecret = looksSecret(v.key);
        let value = v.value;
        if (isSecret && policy === 'store') {
          let ref = v.key;
          const existingSecret = secrets.get(ref);
          if (existingSecret !== undefined && existingSecret !== v.value) {
            // 已有同名密钥且值不同 —— 不覆盖，另起一个名字（两个值都留着）
            let n = 2;
            let candidate = `${v.key}_${n}`;
            while (secrets.get(candidate) !== undefined) {
              n += 1;
              candidate = `${v.key}_${n}`;
            }
            ref = candidate;
          }
          secretWrites.push({ ref, value: v.value });
          value = `@secret:${ref}`;
          refMap[v.key] = ref;
        } else if (isSecret && policy === 'skip') {
          continue;
        }
        const idx = vars.findIndex((x) => x.key === v.key);
        const entry = { key: v.key, value, raw: `${v.key}=${value}`, secretRef: secretRefOf(value) };
        if (idx >= 0) vars[idx] = entry; else vars.push(entry);
      }
      const { rec } = commitEnv(ctx, {
        slug: c.slug,
        env: item.env,
        vars,
        action: 'import',
        summary: `导入 ${(item.vars || []).length} 个变量`,
        secretWrites,
      });
      if (!c.envNames().includes(item.env)) {
        store.setInstance(c.slug, item.env, { version: item.version || null });
      }
      audit.record({
        action: 'import',
        component: c.name,
        env: item.env,
        detail: `${(item.vars || []).length} 个变量`,
      });
      created.push({ component: c.name, slug: c.slug, env: item.env, refMap, version: rec.id });
    }
    return { data: { created } };
  });

  // ---------------------------------------------------------- 导出

  route('POST', '/api/export', async ({ body }) => {
    const items = body.items || [];
    const format = body.format || 'env';
    const includeSecrets = Boolean(body.includeSecrets);
    if (includeSecrets && items.length) {
      audit.record({
        action: 'export',
        detail: `${items.length} 项 / ${format} / 含明文`,
      });
    }
    const out = buildExport(ctx, items, format, includeSecrets);
    if (body.writeTo) {
      const target = path.resolve(body.writeTo);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeAtomic(target, out.content, 0o600);
      return { data: { ...out, written: target } };
    }
    return { data: out };
  });

  // ---------------------------------------------------------- 审计

  route('GET', '/api/audit', async ({ query }) => {
    return {
      data: {
        items: audit.list(
          Number(query.limit) || 200,
          { component: query.component, action: query.action },
        ),
      },
    };
  });

  route('POST', '/api/audit/clear', async () => {
    audit.clear();
    return { data: { ok: true } };
  });

  // ---------------------------------------------------------- 版本

  const versionCache = new Map();

  /**
   * 查一个镜像仓库的最新版本。缓存 1 小时。
   * 拆出来是为了单查和批量查共用同一份逻辑和缓存。
   */
  async function upstreamLatest(repo) {
    const cached = versionCache.get(repo);
    if (cached && Date.now() - cached.at < 3600_000) return cached.data;
    let data = { repo, latest: null, error: null, checkedAt: new Date().toISOString() };
    try {
      const url = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=25&ordering=last_updated`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const json = await res.json();
        const tags = (json.results || [])
          .map((t) => t.name)
          .filter((t) => /^\d+(\.\d+)*$/.test(t));
        tags.sort(compareVersions);
        data.latest = tags.length ? tags[tags.length - 1] : null;
        data.tags = tags.slice(-10).reverse();
      } else {
        data.error = `HTTP ${res.status}`;
      }
    } catch (e) {
      data.error = e.name === 'AbortError' ? '超时' : '网络错误';
    }
    versionCache.set(repo, { at: Date.now(), data });
    return data;
  }

  route('GET', '/api/versions/check', async ({ query }) => {
    const image = String(query.image || '').trim();
    if (!image) throw new HttpError(400, '缺少 image');
    const repo = image.split(':')[0];
    const data = await upstreamLatest(repo);
    return { data };
  });

  /**
   * 批量检查所有带镜像的实例 —— 手动触发，不在打开总览时偷偷联网。
   * 返回每个实例「当前版本 vs 上游最新」，落后一个就标 outdated: true。
   */
  route('GET', '/api/versions/outdated', async () => {
    const rows = [];
    for (const c of store.list()) {
      for (const env of c.envNames()) {
        const inst = c.instance(env);
        const image = inst.image || c.image;
        const current = inst.version;
        if (!image || !current) continue;
        const repo = image.split(':')[0];
        const data = await upstreamLatest(repo);
        rows.push({
          slug: c.slug,
          env,
          image,
          current,
          latest: data.latest,
          error: data.error,
          outdated: Boolean(data.latest && compareVersions(current, data.latest) < 0),
        });
      }
    }
    return { data: { rows, checkedAt: new Date().toISOString() } };
  });

  // ---------------------------------------------------------- 调度

  return async function handle(req, res, url, body) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.rx.exec(url.pathname);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      const query = Object.fromEntries(url.searchParams.entries());
      const result = await r.handler({ params, query, body, req });
      return result;
    }
    throw new HttpError(404, '接口不存在');
  };
}

function guessEnv(filename) {
  const m = /[-_.](prod|production|dev|develop|test|staging|stage|uat|pre|qa)(?:\d*)?(?:\.env)?$/i
    .exec(filename);
  if (!m) return 'prod';
  const raw = m[1].toLowerCase();
  if (raw.startsWith('prod')) return 'prod';
  if (raw.startsWith('dev')) return 'dev';
  if (raw.startsWith('test')) return 'test';
  if (raw.startsWith('stag') || raw.startsWith('stage')) return 'staging';
  return raw;
}

/** 复制到系统剪贴板。返回是否成功。 */
async function copyToClipboard(text) {
  const { spawn } = await import('node:child_process');
  const candidates = process.platform === 'darwin'
    ? [['pbcopy']]
    : [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']];
  for (const cmd of candidates) {
    const ok = await new Promise((resolve) => {
      const child = spawn(cmd[0], cmd.slice(1), { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
      child.stdin.end(text);
    });
    if (ok) return true;
  }
  return false;
}

export { HttpError, commitEnv };
