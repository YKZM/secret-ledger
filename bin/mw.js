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

