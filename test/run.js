/**
 * mw 测试套件（零依赖，node test/run.js）
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

import { Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { SecretStore, parseKv, sniff, secretStructure } from '../src/secrets.js';
import { withLockSync } from '../src/store.js';
import { Audit } from '../src/audit.js';
import { History } from '../src/history.js';
import { createServer, listen } from '../src/server.js';
import { parseEnv, renderEnv, secretRefOf, looksSecret } from '../src/env.js';
import { compareVersions, diffVars } from '../src/model.js';
import { computePatch, applyPatch } from '../src/patch.js';
import { parseQuery, applyQuery, roleOfKey } from '../src/query.js';
import { parse as parseYaml, stringify } from '../src/yaml.js';
import { Seen } from '../src/seen.js';

let passed = 0;
let failed = 0;
const failures = [];

/**
 * 注意：必须 await 异步用例。
 * 之前这里没 await，异步用例返回的 Promise 变成未处理拒绝，
 * try/catch 抓不到 —— 结果 43 个用例「全绿」，其实一个断言都没跑。
 */
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- 准备

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-test-'));
const secretFile = path.join(tmp, 'secrets.txt');
fs.writeFileSync(secretFile,
  '# 我的密钥文件\nREDIS_PASSWORD=s3cr3t-redis-pw\nKAFKA_SASL_PASSWORD=another-secret\n');

const root = path.join(tmp, 'store');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'mw.yaml'),
  `store_dir: components\nsecret:\n  file: ${secretFile}\n  format: kv\n`);

const config = new Config(root);
const store = new Store(config.storeDir);
const secrets = new SecretStore(config);
const audit = new Audit(root);
const history = new History(root, secrets);
const seen = new Seen(root);

function ctx() {
  return { root, config, store, secrets, audit, history, seen, version: 'test' };
}

// ---------------------------------------------------------------- YAML

section('YAML 子集');

await test('解析嵌套映射 / 列表 / 标量', () => {
  const o = parseYaml([
    '# 注释',
    'v: 1',
    'name: redis',
    'tags: [a, b]',
    'instances:',
    '  prod:',
    '    version: 7.2.5',
    'list:',
    '  - name: x',
    '    color: red',
  ].join('\n'));
  assert.equal(o.v, 1);
  assert.equal(o.name, 'redis');
  assert.deepEqual(o.tags, ['a', 'b']);
  assert.equal(o.instances.prod.version, '7.2.5');
  assert.equal(o.list[0].name, 'x');
  assert.equal(o.list[0].color, 'red');
});

await test('引号内保留 # 与冒号', () => {
  const o = parseYaml('a: "x # y"\nb: "p:q"');
  assert.equal(o.a, 'x # y');
