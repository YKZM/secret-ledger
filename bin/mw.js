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
