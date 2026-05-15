#!/usr/bin/env node
/**
 * mw —— 中间件清单 / 环境变量 / 密钥 管理工具
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { SecretStore, mask } from '../src/secrets.js';
import { Audit } from '../src/audit.js';
import { History } from '../src/history.js';
import { Seen } from '../src/seen.js';
import { commitEnv, buildRows } from '../src/api.js';
import { computePatch, applyPatch } from '../src/patch.js';
import { parseQuery, applyQuery, roleOfKey, describeQuery } from '../src/query.js';
import { buildTimeline } from '../src/timeline.js';
import { seedDemo, clearDemo } from '../src/demo.js';
import { buildTopology } from '../src/topology.js';
import { buildLineage } from '../src/lineage.js';
import { buildDriftMatrix } from '../src/drift.js';
import { analyzeSecret, analyzeAllSecrets } from '../src/rotate.js';
import { createServer, listen } from '../src/server.js';
import { diffVars, compareVersions } from '../src/model.js';
import { secretRefOf, looksSecret, dumpEnv } from '../src/env.js';
import { parse as parseYaml } from '../src/yaml.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const VERSION = '0.1.0';

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out.flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else if (a.startsWith('-') && a.length > 1) {
      const k = a.slice(1);
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function findRoot(flag) {
  if (flag) return path.resolve(flag);
  if (process.env.MW_ROOT) return path.resolve(process.env.MW_ROOT);
  let cur = process.cwd();
  while (true) {
    if (fs.existsSync(path.join(cur, 'mw.yaml'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

function makeCtx(root) {
  const config = new Config(root);
  const store = new Store(config.storeDir);
  const secrets = new SecretStore(config);
  const audit = new Audit(root);
  const history = new History(root, secrets);
  const seen = new Seen(root);
  return { root, config, store, secrets, audit, history, seen, version: VERSION };
}

// ---------------------------------------------------------------- 命令

const commands = {};

commands.init = (args, ctx) => {
  ctx.config.ensure();
  console.log(`已初始化存储目录: ${ctx.config.storeDir}`);
  console.log(`配置文件: ${ctx.config.path}`);
  if (!ctx.config.secretFile) {
    console.log('\n提示：在 mw.yaml 里配置 secret.file 指向你现有的密钥文件');
  }
};

commands.ui = async (args, ctx) => {
  ctx.config.ensure();
  ctx.audit.ensure();
  const port = Number(args.flags.port) || 8787;
  const host = args.flags.host || '127.0.0.1';
  const noAuth = Boolean(args.flags['no-auth']);
  const publicDir = path.join(PKG_ROOT, 'public');

  const { server, token } = createServer(ctx, { publicDir, port, auth: !noAuth });
  const { port: actualPort } = await listen(server, port, host);

  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/` +
    (token ? `?t=${token}` : '');

  console.log('\n  mw 中间件管理');
  console.log(`  存储目录  ${ctx.config.storeDir}`);
  console.log(`  密钥后端  ${ctx.secrets.describe()}`);
  console.log(`\n  →  ${url}\n`);
  console.log('  Ctrl-C 停止\n');

  if (!args.flags['no-browser']) openBrowser(url);

  const shutdown = () => {
    console.log('\n正在停止…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  /*
   * 未捕获的异常**不许**把服务带走。
   *
   * 一个请求处理到一半炸了（比如某个组件的 .env 格式不对），
   * 整台服务就断 —— 用户正在用，页面突然全白。
   * 所以这里兜住，打日志，继续跑。
   */
  process.on('uncaughtException', (e) => {
    console.error('[mw] 未捕获异常（服务继续运行）:', e && e.stack ? e.stack : e);
  });
  process.on('unhandledRejection', (e) => {
    console.error('[mw] 未处理的 Promise 拒绝（服务继续运行）:', e && e.stack ? e.stack : e);
  });
};

commands.list = (args, ctx) => {
  const comps = ctx.store.list();
  if (!comps.length) {
    console.log('还没有任何组件。用 `mw ui` 在浏览器里导入，或 `mw import` 从文件导入。');
    return;
  }
  const rows = [];
  for (const c of comps) {
    for (const env of c.envNames()) {
      const inst = c.instance(env);
      rows.push([c.name, env, inst.version || '-', c.type || '-',
        (c.tags || []).join(','), String(c.readEnv(env).length)]);
    }
  }
  if (args.flags.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  const widths = [0, 1, 2, 3, 4, 5].map((i) =>
    Math.max(...rows.map((r) => dispWidth(r[i]))));
  console.log(
    ['组件', '环境', '版本', '类型', '标签', '变量数']
      .map((h, i) => pad(h, widths[i])).join('  '));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) {
    console.log(r.map((c, i) => pad(c, widths[i])).join('  '));
  }
  console.log(`\n共 ${comps.length} 个组件 / ${rows.length} 条实例记录`);
};

commands.show = (args, ctx) => {
  const c = ctx.store.findByName(args._[0]);
  if (!c) { console.error(`找不到组件: ${args._[0]}`); process.exitCode = 1; return; }
  const env = args._[1] || defaultEnv(ctx, c);
  if (!env) { console.error('没有环境变量文件'); process.exitCode = 1; return; }
  console.log(`\n${c.name} / ${env}`);
  for (const v of c.readEnv(env)) {
    const ref = secretRefOf(v.value);
    let shown = v.value;
    if (ref) {
      const real = args.flags.reveal ? ctx.secrets.get(ref) : undefined;
      shown = real !== undefined ? real : mask();
    }
    console.log(`  ${v.key.padEnd(36)} = ${shown}`);
  }
  if (!args.flags.reveal) console.log('\n（密钥已脱敏，加 --reveal 显示明文）');
};

commands.get = (args, ctx) => {
  const c = ctx.store.findByName(args._[0]);
  if (!c) { console.error(`找不到组件: ${args._[0]}`); process.exitCode = 1; return; }
  const env = args._[1];
  const key = args._[2];
  const vars = c.readEnv(env);
  const hit = vars.find((v) => v.key === key);
  if (!hit) { console.error('没有这个变量'); process.exitCode = 1; return; }
  const ref = secretRefOf(hit.value);
  const value = ref ? ctx.secrets.get(ref) ?? hit.value : hit.value;
  if (args.flags.copy) {
    const res = spawnSync('pbcopy', [], { input: value, encoding: 'utf8' });
    console.log(res.status === 0 ? '已复制到剪贴板。' : value);
  } else {
    console.log(value);
  }
};

commands.diff = (args, ctx) => {
  const c = ctx.store.findByName(args._[0]);
  if (!c) { console.error(`找不到组件: ${args._[0]}`); process.exitCode = 1; return; }
  const [a, b] = args._.slice(1);
  const rows = diffVars(c.readEnv(a), c.readEnv(b));
  console.log(`\n${c.name}: ${a} vs ${b}\n`);
  console.log('  ' + '变量'.padEnd(34) + a.padEnd(20) + b);
  console.log('  ' + '-'.repeat(70));
  let n = 0;
  for (const r of rows) {
    if (!r.diff) continue;
    n++;
    const sa = r.a === null ? '—' : (secretRefOf(r.a) ? mask() : r.a);
    const sb = r.b === null ? '—' : (secretRefOf(r.b) ? mask() : r.b);
    console.log('  ' + r.key.padEnd(34) + String(sa).padEnd(20) + sb);
  }
  console.log(n ? `\n共 ${n} 处差异` : '\n完全一致');
};

/**
 * 凭据台账：一行一条连接（地址 / 用户 / 密码状态）。
 */
commands.creds = (args, ctx) => {
  const rows = [];
  for (const c of ctx.store.list()) {
    for (const env of c.envNames()) {
      const vars = new Map(c.readEnv(env).map((v) => [v.key, v]));
      const pick = (name) => {
        if (!name) return { value: '—', isSecret: false };
        const v = vars.get(name);
        if (!v) return { value: '缺变量', isSecret: false };
        const ref = secretRefOf(v.value);
        return ref ? { value: mask(), isSecret: true } : { value: v.value, isSecret: false };
      };
      for (const e of c.instance(env).entries || []) {
        rows.push({
          comp: c.name, env, label: e.label,
          addr: `${pick(e.host).value}:${pick(e.port).value}`,
          user: pick(e.user).value,
          pwd: pick(e.password),
        });
      }
    }
  }
  if (!rows.length) { console.log('还没有记录任何连接。'); return; }
  console.log('\n' + pad('组件', 16) + pad('环境', 9) + pad('条目', 12)
    + pad('地址', 24) + pad('用户', 14) + '密码');
  console.log('-'.repeat(80));
  for (const r of rows) {
    console.log(pad(r.comp, 16) + pad(r.env, 9) + pad(r.label, 12)
      + pad(r.addr, 24) + pad(r.user, 14) + r.pwd.value);
  }
  console.log(`\n共 ${rows.length} 条连接`);
};

/**
 * 变更历史：这个（组件 × 环境）的每一版。
 */
commands.history = (args, ctx) => {
  const c = ctx.store.findByName(args._[0]);
  if (!c) { console.error(`找不到组件: ${args._[0]}`); process.exitCode = 1; return; }
  const env = args.flags.env || defaultEnv(ctx, c);
  const versions = ctx.history.list(c.slug, env);
  if (!versions.length) { console.log(`${c.name}/${env} 还没有历史记录。`); return; }
  console.log(`\n${c.name} / ${env}\n`);
  for (const v of versions) {
    const d = [];
    if (v.added) d.push(`+${v.added}`);
    if (v.removed) d.push(`-${v.removed}`);
    if (v.changed) d.push(`~${v.changed}`);
    const when = (v.at || '').slice(5, 16).replace('T', ' ');
    console.log('  ' + pad(v.id, 5) + pad(when, 18) + pad(v.summary || v.action, 26)
      + d.join(' ') + (v.secretChanged ? '  🔑' : ''));
  }
  console.log(`\n共 ${versions.length} 版`);
  if (args.flags.show) {
    const v = ctx.history.resolveAt(c.slug, env, args.flags.show);
    if (!v) { console.error(`没有版本 ${args.flags.show}`); process.exitCode = 1; return; }
    console.log(`\n--- ${args.flags.show} ---\n`);
    for (const item of v) {
      // 历史里的密钥存的是「当时那一刻的值」，解算出来才是真正的旧密码。
      const shown = item.secretRef
        ? (args.flags.reveal ? item.value : mask())
        : item.value;
      console.log('  ' + pad(item.key, 34) + shown);
    }
    if (v.some((i) => i.secretRef) && !args.flags.reveal) {
      console.log('\n（密钥已脱敏，加 --reveal 显示明文）');
    }
  }
};

/**
 * 跨环境增量补丁：把源环境的某次变更搬到目标环境。
 *
 * 默认只预览；要真写回去加 --apply。
 */
commands.patch = (args, ctx) => {
  const c = ctx.store.findByName(args._[0]);
  if (!c) { console.error(`找不到组件: ${args._[0]}`); process.exitCode = 1; return; }
  const sourceEnv = args.flags['from-env'] || args.flags.source || defaultEnv(ctx, c);
  const targetEnv = args.flags['to-env'] || args.flags.target;
  if (!targetEnv) { console.error('用法: mw patch <组件> --to-env <目标环境> [--from v1 --to v3 --apply]'); process.exitCode = 1; return; }

  const versions = ctx.history.list(c.slug, sourceEnv);
  if (!versions.length) { console.log(`${c.name}/${sourceEnv} 还没有历史版本。`); return; }
  const to = args.flags.to ? versions.find((v) => v.id === args.flags.to) : versions[0];
  if (!to) { console.error(`没有版本 ${args.flags.to}`); process.exitCode = 1; return; }
  let from = null;
  if (args.flags.from) {
    from = versions.find((v) => v.id === args.flags.from);
    if (!from) { console.error(`没有版本 ${args.flags.from}`); process.exitCode = 1; return; }
  } else {
    const pos = versions.findIndex((v) => v.id === to.id);
    from = pos >= 0 && pos + 1 < versions.length ? versions[pos + 1] : null;
  }

  const baseVars = from ? ctx.history.read(c.slug, sourceEnv, from.id).vars : [];
  const theirsVars = ctx.history.read(c.slug, sourceEnv, to.id).vars;
  const target = ctx.store.get(c.slug);
  const oursVars = target.readEnv(targetEnv);

  const { changes, stats } = computePatch({ baseVars, theirsVars, oursVars });
  console.log(`\n${c.name}: ${sourceEnv} ${from ? from.id : '空'} → ${to.id}  ⇒  ${targetEnv}\n`);
  if (!changes.length) { console.log('这个区间没有改动。'); return; }

  const width = Math.max(...changes.map((x) => x.key.length));
  for (const ch of changes) {
    const mark = ch.status === 'clean' ? ' ' : ch.status === 'conflict' ? '!' : '=';
    const theirs = ch.op === 'delete' ? '(删除)' : (ch.theirs.ref ? `@secret:${ch.theirs.ref}` : ch.theirs.value);
    console.log(`  ${mark} ${ch.key.padEnd(width)}  ${ch.status.padEnd(9)} ${theirs}`);
    if (ch.status === 'conflict') {
      console.log(`      ${' '.repeat(width)}  冲突：${ch.reason}`);
    }
    if (ch.warn) console.log(`      ${' '.repeat(width)}  ⚠ ${ch.warn}`);
  }
  console.log(`\n共 ${stats.total} 项：可直接应用 ${stats.clean}，冲突 ${stats.conflict}，已相同 ${stats.noop}`);
  if (stats.conflict) {
    console.log('冲突必须逐条决定：--resolve KEY=theirs|ours|skip');
  }

  if (!args.flags.apply) {
    console.log('\n（只是预览，加 --apply 才会写回去）');
    return;
  }
  if (stats.conflict && !args.flags.resolve) {
    console.error('\n还有冲突没决定，先用 --resolve 指定处置方式');
    process.exitCode = 1;
    return;
  }

  const resolutions = {};
  for (const r of String(args.flags.resolve || '').split(',').filter(Boolean)) {
    const [k, v] = r.split('=');
    if (k && v) resolutions[k.trim()] = v.trim();
  }
  const { vars, applied, skipped } = applyPatch({ oursVars, changes, resolutions });
  const { rec } = commitEnv(ctx, {
    slug: c.slug,
    env: targetEnv,
    vars,
    action: 'patch',
    summary: `从 ${c.slug}/${sourceEnv} ${from ? from.id : '空'}→${to.id} 打补丁`,
  });
  console.log(`\n已应用 ${applied.length} 项，跳过 ${skipped.length} 项 → ${targetEnv} 记为 ${rec.id}`);
};

/**
 * 搜索：既能搜变量名，也能说人话。
 *   mw search REDIS_HOST          → 精确的变量名
 *   mw search 所有 prod 的密码     → 按意图找
 */
commands.search = (args, ctx) => {
  const q = args._.join(' ');
  if (!q) { console.error('用法: mw search <关键词>'); process.exitCode = 1; return; }
  const { comps } = buildRows(ctx);
  const items = [];
  for (const c of comps) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const ref = secretRefOf(v.value);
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
          role: roleOfKey(v.key),
        });
      }
    }
  }
  const query = parseQuery(q, {
    envs: [...new Set(comps.flatMap((c) => c.envNames()))],
    types: [...new Set(comps.map((c) => c.type).filter(Boolean))],
    tags: [...new Set(comps.flatMap((c) => c.tags || []))],
  });
  const hits = applyQuery({ query, items });
  if (!hits.length) {
    console.log(`没有匹配 “${q}” 的内容。`);
    return;
  }
  console.log(`\n理解成：${describeQuery(query)} —— 命中 ${hits.length} 项\n`);
  const width = Math.max(...hits.map((h) => h.key.length));
  for (const h of hits.slice(0, 60)) {
    const shown = h.isSecret ? mask() : h.value;
    console.log('  ' + pad(h.key, width) + '  ' + pad(`${h.component}/${h.env}`, 24) + shown);
  }
  if (hits.length > 60) console.log(`\n… 还有 ${hits.length - 60} 项`);
};

/**
 * 时间轴：所有组件、所有环境的改动，按时间摊成一条线。
 *
 *   mw timeline            看全部
 *   mw timeline redis      只看一个组件
 *   mw timeline --since 7d 只看最近 7 天
 */
/**
 * 给密钥改名 —— 所有引用它的地方一起改。
 *
 *   mw rename-secret REDIS_PASSWORD REDIS_PASSWORD_2
 *   mw rename-secret REDIS_PASSWORD REDIS_PASSWORD_2 --dry-run
 */
commands['rename-secret'] = (args, ctx) => {
  const from = args._[0];
  const to = args._[1];
  if (!from || !to) {
    console.error('用法: mw rename-secret <旧名字> <新名字> [--dry-run]');
    process.exitCode = 1;
    return;
  }
  // 先看影响面
  const places = [];
  for (const c of ctx.store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        if (secretRefOf(v.value) === from) {
          places.push({ name: c.name, env, key: v.key });
        }
      }
    }
  }
  if (!places.length) {
    console.log(`没有任何地方引用 ${from}。`);
    return;
  }
  console.log(`\n${from} 被 ${places.length} 个地方引用：`);
  for (const p of places) {
    console.log('  ' + pad(`${p.name}/${p.env}`, 26) + p.key);
  }
  if (args.flags['dry-run']) {
    console.log('\n（--dry-run，没动任何东西）\n');
    return;
  }
  const value = ctx.secrets.get(from);
  if (value === undefined) {
    console.error(`密钥不存在: ${from}`);
    process.exitCode = 1;
    return;
  }
  if (ctx.secrets.get(to) !== undefined) {
    console.error(`密钥已存在: ${to}（换个名字，或者先处理掉旧的）`);
    process.exitCode = 1;
    return;
  }
  ctx.secrets.set(to, value);
  for (const c of ctx.store.list()) {
    for (const env of c.envNames()) {
      const vars = c.readEnv(env);
      if (!vars.some((v) => secretRefOf(v.value) === from)) continue;
      const next = vars.map((v) => (secretRefOf(v.value) === from
        ? { key: v.key, value: `@secret:${to}` }
        : v));
      commitEnv(ctx, {
        slug: c.slug, env, vars: next, action: 'rename',
        summary: `密钥 ${from} 改名为 ${to}`,
      });
    }
  }
  ctx.secrets.delete(from);
  console.log(`\n改好了：${from} → ${to}（${places.length} 个引用一并更新）\n`);
};

commands.timeline = (args, ctx) => {
  const tl = buildTimeline(ctx);
  const filter = (args._[0] || '').toLowerCase();
  const since = args.flags.since ? String(args.flags.since) : '';
  const days = since ? parseInt(since.replace(/[^\d]/g, ''), 10) : 0;
  const cutoff = days ? Date.now() - days * 86400000 : 0;

  let events = tl.events;
  if (filter) {
    events = events.filter((e) =>
      e.name.toLowerCase().includes(filter) ||
      e.slug.toLowerCase().includes(filter) ||
      e.env.toLowerCase().includes(filter));
  }
  if (cutoff) events = events.filter((e) => Date.parse(e.at) >= cutoff);

  if (!events.length) {
    console.log('这段时间没有改动记录。');
    return;
  }

  console.log(`\n共 ${events.length} 次改动` +
    (filter ? `（过滤: ${filter}）` : '') + '\n');
  for (const e of events.slice().reverse()) {
    const when = String(e.at).slice(0, 16).replace('T', ' ');
    const diff = [
      e.added ? `+${e.added}` : '',
      e.removed ? `-${e.removed}` : '',
      e.changed ? `~${e.changed}` : '',
      e.secretChanged ? '🔑' : '',
    ].filter(Boolean).join(' ');
    console.log('  ' + pad(when, 17) + '  ' + pad(`${e.name}/${e.env}`, 22) +
      pad(e.id, 5) + pad(e.summary || e.action, 24) + diff);
  }
  console.log('');
};

/**
 * 拓扑 —— 谁连着谁。
 *
 * 命令行上没有图形，所以这里用**缩进树**表示层次：
 * 上游（被依赖的）在左边，消费方在右边缩进。
 */
commands.topo = (args, ctx) => {
  const t = buildTopology(ctx);
  const filter = (args._[0] || '').toLowerCase();

  console.log('\n依赖关系（左边是被依赖的）\n');
  if (!t.compEdges.length) {
    console.log('  没有发现依赖关系 —— 仓库里都是裸地址，没有连接串。');
    console.log('');
    return;
  }

  const byTo = new Map();
  for (const e of t.compEdges) {
    if (!byTo.has(e.to)) byTo.set(e.to, []);
    byTo.get(e.to).push(e);
  }
  // 根 = **没人依赖它**的那些（最上游）；往下走的是「谁依赖它」
  const consumed = new Set(t.compEdges.map((e) => e.from));
  const roots = t.components.filter((c) => !consumed.has(c.slug));
  const printed = new Set();
  const walk = (c, depth, path) => {
    // 用**路径**去重，不是用 slug —— app-gateway 既依赖 MySQL 又依赖 Redis，
    // 它该在两个分支下各出现一次
    const key = path.join('>');
    if (printed.has(key)) return;
    printed.add(key);
    // 谁依赖了 c
    const consumers = t.compEdges.filter((e) => e.to === c.slug);
    const kinds = consumers.length
      ? [...new Set(consumers.flatMap((e) => Object.keys(e.kinds)))]
        .map((k) => TOPO_KIND_CN[k] || k).join('、')
      : '';
    console.log('  ' + '  '.repeat(depth) + (depth ? '└ ' : '') +
      pad(c.name, 18) + (kinds ? `  被谁连：${kinds}` : ''));
    for (const e of consumers) {
      const target = t.components.find((x) => x.slug === e.from);
      if (target) walk(target, depth + 1, [...path, target.slug]);
    }
  };
  for (const r of roots.sort((a, b) => a.layer - b.layer)) walk(r, 0, [r.slug]);

  if (t.warnings.length) {
    console.log('\n⚠ 密钥明文写进了连接串');
    for (const w of t.warnings) {
      console.log(`  ${w.name}/${w.env} 的 ${w.key} 里带着 ${w.providerName} 的 ${w.secretRef}`);
    }
    console.log('');
  }
  if (t.ambiguous.length) {
    console.log(`\n${t.ambiguous.length} 处说不好指向谁（同一个地址好几个组件都在用）：`);
    for (const a of t.ambiguous.slice(0, 5)) {
      console.log(`  ${a.consumer.slug}/${a.consumer.env} 的 ${a.consumer.key} → ${a.host}` +
        `（候选：${[...new Set(a.candidates.map((c) => c.name))].join('、')}）`);
    }
    console.log('');
  }
};

/**
 * 密钥世系 —— 一个密钥名的家谱。
 *
 * 改名是跨文件的手术，做完很容易忘了「新名字是从哪个旧名字来的」。
 * 这里把那条链摆出来，顺带指出哪些旧名字还悬着。
 */
commands.lineage = (args, ctx) => {
  const name = args._[0] || null;
  const d = buildLineage(ctx, name);
  if (!d.lineages.length) {
    console.log('\n没有改名记录 —— 密钥世系是改名的历史，没有改名就没有世系。\n');
    return;
  }
  console.log('\n密钥世系\n');
  for (const l of d.lineages) {
    const chain = [...l.ancestors.map((a) => a.name), l.name, ...l.descendants.map((x) => x.name)];
    const flag = l.dangling ? '  ← 旧名还悬着' : l.alive ? '' : '  （已不用）';
    console.log('  ' + chain.join(' → ') + flag);
    const places = l.current.places || [];
    if (places.length) {
      console.log('    现在用在：' + places.map((p) => `${p.name}/${p.env}`).join('、'));
    }
  }
  console.log('');
};

/**
 * 落差矩阵 —— 环境两两之间的差距。
 *
 * 命令行上没有图形，所以这里按落差从大到小列出来。
 */
commands.drift = (args, ctx) => {
  const d = buildDriftMatrix(ctx);
  if (d.envs.length < 2) {
    console.log('\n只有一个环境，落差无从谈起。\n');
    return;
  }
  console.log('\n环境落差（从大到小）\n');
  for (const p of d.pairs) {
    const bar = '█'.repeat(Math.min(30, p.drop)) || '';
    console.log('  ' + pad(`${p.a} ↔ ${p.b}`, 22) + pad(`${p.drop} 个键不一样`, 18) +
      pad(`值不同 ${p.changed}`, 14) + bar);
  }
  if (d.baselineEnv) {
    console.log(`\n跟基线 ${d.baselineEnv} 比：`);
    for (const e of d.envs) {
      if (e === d.baselineEnv) continue;
      const v = d.vsBaseline[e] || { drop: 0, changed: 0 };
      console.log('  ' + pad(`${d.baselineEnv} ↔ ${e}`, 22) + pad(`${v.drop} 个键不一样`, 18) +
        pad(`值不同 ${v.changed}`, 14));
    }
  }
  console.log('');
};

/**
 * 密钥影响面：改一个密钥，会波及哪些地方。
 *
 * 正常引用（`@secret:REF`）会自动跟着变 ——
 * 但**抄进连接串的密码**不会，而且没人会提醒你。
 */
commands.impact = (args, ctx) => {
  const ref = args._[0] || null;
  const d = ref ? analyzeSecret(ctx, ref) : analyzeAllSecrets(ctx);
  const list = ref ? [d] : d.secrets;
  const stale = list.filter((s) => s.embeddedOld.length);
  const frag = list.filter((s) => s.embeddedNow.length && !s.embeddedOld.length);

  if (!stale.length && !frag.length) {
    console.log('\n没有发现问题 —— 所有密码都是正常引用，改了会自动跟着变。\n');
    return;
  }
  console.log('');
  for (const s of stale) {
    console.log(`⚠ ${s.ref} 的旧密码还被人抄在这些地方（密钥已轮换，它们连不上了）：`);
    for (const p of s.embeddedOld) {
      console.log(`    ${p.name}/${p.env}  ${p.key}`);
    }
    console.log('');
  }
  for (const s of frag) {
    console.log(`· ${s.ref} 的密码被抄进了这些值里（现在能用，但密钥轮换时不会跟着变）：`);
    for (const p of s.embeddedNow) {
      console.log(`    ${p.name}/${p.env}  ${p.key}`);
    }
    console.log('');
  }
};

commands.check = (args, ctx) => {
  let problems = 0;
  for (const c of ctx.store.list()) {
    if (!c.envNames().length) {
      console.log(`  [!] ${c.name} 没有环境变量文件`);
      problems++;
    }
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const ref = secretRefOf(v.value);
        if (ref && ctx.secrets.get(ref) === undefined) {
          console.log(`  [!] ${c.name}/{${env}} 的 ${v.key} 指向的密钥 ${ref} 不存在`);
          problems++;
        }
      }
    }
  }
  console.log(problems ? `\n发现 ${problems} 个问题` : '一切正常。');
  if (problems) process.exitCode = 1;
};

commands.render = (args, ctx) => {
  const c = ctx.store.findByName(args._[0]);
  if (!c) { console.error(`找不到组件: ${args._[0]}`); process.exitCode = 1; return; }
  const envs = args._[1] ? [args._[1]] : c.envNames();
  const outDir = args.flags.out || process.cwd();
  for (const env of envs) {
    const vars = c.readEnv(env).map((v) => {
      const ref = secretRefOf(v.value);
      if (!ref) return { key: v.key, value: v.value };
      const real = args.flags.secrets ? ctx.secrets.get(ref) : undefined;
      return { key: v.key, value: real !== undefined ? real : `@secret:${ref}` };
    });
    const content = dumpEnv(vars);
    if (args.flags.stdout) {
      console.log(content);
    } else {
      const file = path.join(outDir, `${c.slug}.${env}.env`);
      fs.writeFileSync(file, content, { mode: 0o600 });
      console.log(`已写出 ${file}`);
    }
  }
};

commands.import = async (args, ctx) => {
  const files = args._;
  if (!files.length) { console.error('用法: mw import <file...>'); process.exitCode = 1; return; }
  const { parseEnv } = await import('../src/env.js');
  for (const file of files) {
    const name = path.basename(file);
    const content = fs.readFileSync(file, 'utf8');
    const { vars } = parseEnv(content);
    const compName = args.flags.component ||
      name.replace(/\.env(\.|$)/i, '').replace(/[-_.]?(prod|dev|test|staging)$/i, '') || name;
    const env = args.flags.env || 'prod';
    // 文件名推出来的名字，多半和已有组件对不上。
    // 完全一样就复用；对不上但**只有一个**组件以它开头，也认（redis.env → 「redis 主库」）；
    // 再不然就老老实实新建一个 —— 绝不把配置写进一个你没提过的组件。
    const exact = ctx.store.list().find((x) =>
      x.name.toLowerCase() === compName.toLowerCase() ||
      x.slug.toLowerCase() === compName.toLowerCase());
    const fuzzy = exact ? null : ctx.store.findFuzzy(compName);
    const c = fuzzy || ctx.store.ensure(compName);
    if (fuzzy) console.log(`↻ "${compName}" 近似命中已有组件《${fuzzy.name}》，导入到它里面`);
    const existing = c.readEnv(env);
    const merged = [...existing];
    const secretWrites = [];
    for (const v of vars) {
      const idx = merged.findIndex((x) => x.key === v.key);
      let value = v.value;
      if (looksSecret(v.key) && args.flags.secrets) {
        const ref = v.key;
        secretWrites.push({ ref, value });
        value = `@secret:${ref}`;
      }
      const entry = { key: v.key, value, raw: '', secretRef: secretRefOf(value) };
      if (idx >= 0) merged[idx] = entry; else merged.push(entry);
    }
    commitEnv(ctx, {
      slug: c.slug,
      env,
      vars: merged,
      action: 'import',
      summary: `命令行导入 ${name}`,
      secretWrites,
    });
    console.log(`已导入 ${name} → ${c.name}/${env}（${vars.length} 个变量）`);
  }
};

/**
 * 示例数据。
 *
 * 铺在**另一个目录**里 —— 真实清单一个字节都不碰。
 * 想试用：`mw demo` 然后 `mw ui --root .mw/demo`。
 */
commands.demo = (args, ctx) => {
  // 注意：这里用 --dir，不是全局的 --root。
  // --root 是「真实清单在哪」，demo 得另开一个地方，不能混。
  const demoRoot = args.flags.dir
    ? path.resolve(String(args.flags.dir))
    : path.join(ctx.root, '.mw', 'demo');
  if (args.flags.clear) {
    const removed = clearDemo(demoRoot);
    console.log(`已清掉示例数据：${removed.length ? removed.join('、') : '（本来就没有）'}`);
    console.log(`目录：${demoRoot}`);
    return;
  }
  const res = seedDemo(demoRoot);
  console.log('已铺好一份示例清单：');
  console.log(`  组件：${res.components.join('、')}`);
  console.log(`  密钥：${res.secrets.join('、')}（都是假的）`);
  console.log('');
  console.log(`  试用：  mw ui --root ${res.root}`);
  console.log(`  清理：  mw demo --clear --dir ${res.root}`);
  console.log('');
  console.log('你的真实清单在另一个目录，没动过。');
};

// ---------------------------------------------------------------- 工具

/**
 * 组件没指定环境时的默认环境。
 * 用基线环境（默认 prod），而不是字母序第一个 —— 否则 redis 会落到 dev 上。
 */
function defaultEnv(ctx, c) {
  const envs = c.envNames();
  if (!envs.length) return null;
  const baseline = ctx.config.baselineEnv;
  return envs.includes(baseline) ? baseline : envs[0];
}

function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += /[⺀-鿿＀-￯]/.test(ch) ? 2 : 1;
  return w;
}

/** 边的种类 —— 命令行版的中文名（跟前端保持一致）。 */
const TOPO_KIND_CN = {
  host: '地址', port: '端口', user: '用户名', db: '库名', credential: '凭据',
};

function pad(s, w) {
  const str = String(s);
  return str + ' '.repeat(Math.max(0, w - dispWidth(str)));
}

function openBrowser(url) {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return;
  let cmd = null;
  if (process.platform === 'darwin') cmd = ['open', url];
  else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    cmd = ['xdg-open', url];
  }
  if (!cmd) return;
  try {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: 'ignore', detached: true });
    child.unref();
  } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------- 入口

const HELP = `
mw —— 中间件清单 / 环境变量 / 密钥 管理工具

用法:
  mw ui [选项]              启动本地 Web 界面（推荐）
  mw init                   初始化存储目录
  mw list                   列出所有组件与环境
  mw show <组件> [环境]     查看变量（--reveal 显示密钥明文）
  mw get <组件> <环境> <变量>  取一个值（--copy 复制到剪贴板）
  mw diff <组件> <A> <B>    对比两个环境
  mw creds                 凭据台账（所有连接：地址 / 用户 / 密码状态）
  mw history <组件>        变更历史（--env 环境 --show 版本号 看某一版）
  mw patch <组件> --to-env <环境>
                         跨环境增量补丁（--from v1 --to v3 --apply --resolve KEY=theirs）
  mw search <关键词>        搜索（支持「所有 prod 的密码」这种说法）
  mw timeline [组件]       全局改动时间线（--since 7d 只看最近）
  mw topo                  拓扑：谁连着谁（依赖关系 + 密钥外泄警告）
  mw lineage [密钥名]      密钥世系：这个名字是从哪儿来的
  mw drift                  落差矩阵：环境两两之间差多远
  mw impact [密钥名]        密钥影响面：改这个密码会波及哪些地方
  mw rename-secret <旧> <新>
                         给密钥改名，所有引用它的地方一起改（--dry-run 先看影响）
  mw check                  一致性检查（悬空密钥引用等）
  mw render <组件> [环境]   渲染 .env（--out 目录 --secrets 含明文 --stdout）
  mw import <文件...>       导入 .env（--component 名称 --env 环境 --secrets 存到密钥文件）
  mw demo                   铺一份示例清单（--dir 位置 --clear 清掉）
                         试用：mw ui --root .mw/demo

全局选项:
  --root <目录>             指定存储根目录（默认向上查找 mw.yaml）

ui 选项:
  --port <端口>             默认 8787，被占用时自动顺延
  --host <地址>             默认 127.0.0.1；远程请用 SSH 隧道
  --no-browser              不自动打开浏览器
  --no-auth                 关闭 token 校验（仅限本机调试）
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._.shift();
  if (!cmd || cmd === 'help' || args.flags.help) {
    console.log(HELP);
    return;
  }
  const fn = commands[cmd];
  if (!fn) {
    console.error(`未知命令: ${cmd}`);
    console.log(HELP);
    process.exitCode = 1;
    return;
  }
  const root = findRoot(args.flags.root);
  const ctx = makeCtx(root);
  await fn(args, ctx);
}

main().catch((e) => {
  console.error('错误:', e.message);
  process.exitCode = 1;
});
