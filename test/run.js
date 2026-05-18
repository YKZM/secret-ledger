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
  assert.equal(o.b, 'p:q');
});

await test('行尾注释被剥离', () => {
  const o = parseYaml('a: 1  # 注释\nb: 2');
  assert.equal(o.a, 1);
  assert.equal(o.b, 2);
});

await test('块标量保留换行', () => {
  const o = parseYaml('notes: |\n  第一行\n  第二行\n');
  assert.equal(o.notes, '第一行\n第二行\n');
});

await test('round-trip 幂等', () => {
  const o = {
    v: 1, name: 'redis', tags: ['核心'], instances: { prod: { version: '7.2.5' } },
    notes: 'a\nb\n', flag: true, empty: null, list: [{ a: 1, b: 'x' }],
  };
  assert.deepEqual(parseYaml(stringify(o)), o);
});

// ---------------------------------------------------------------- .env

section('.env 解析');

await test('解析 key=value 与 export 前缀', () => {
  const { vars } = parseEnv('A=1\nexport B=2\n# 注释\nC="带 空格"\n');
  assert.equal(vars.length, 3);
  assert.equal(vars[0].key, 'A');
  assert.equal(vars[1].key, 'B');
  assert.equal(vars[2].value, '带 空格');
});

await test('识别 @secret: 引用', () => {
  const { vars } = parseEnv('REDIS_PASSWORD=@secret:REDIS_PASSWORD\n');
  assert.equal(vars[0].secretRef, 'REDIS_PASSWORD');
  assert.equal(secretRefOf('@secret:X'), 'X');
  assert.equal(secretRefOf('plain'), null);
});

await test('渲染时对特殊字符加引号', () => {
  const out = renderEnv([{ key: 'A', value: '有 空格' }]);
  assert.match(out, /A="有 空格"/);
});

await test('密钥名启发式', () => {
  assert.ok(looksSecret('REDIS_PASSWORD'));
  assert.ok(looksSecret('api_token'));
  assert.ok(!looksSecret('REDIS_HOST'));
});

// ---------------------------------------------------------------- 版本比较

section('版本比较');

await test('按数字段比较，7.10 > 7.9', () => {
  assert.ok(compareVersions('7.10.0', '7.9.0') > 0);
  assert.ok(compareVersions('8.0.1', '7.2.5') > 0);
  assert.equal(compareVersions('7.2.5', '7.2.5'), 0);
  assert.ok(compareVersions('1.9', '1.10') < 0);
});

// ---------------------------------------------------------------- 数据层

section('数据层');

await test('新建组件并写入环境变量', () => {
  const c = store.create('redis', { type: 'cache', tags: ['核心'] });
  assert.equal(c.slug, 'redis');
  c.writeEnv('prod', [
    { key: 'REDIS_HOST', value: '10.0.3.11' },
    { key: 'REDIS_PASSWORD', value: '@secret:REDIS_PASSWORD' },
  ]);
  store.setInstance(c.slug, 'prod', { version: '7.2.5' });
  const again = store.get('redis');
  assert.equal(again.envNames().length, 1);
  assert.equal(again.readEnv('prod').length, 2);
  assert.equal(again.instance('prod').version, '7.2.5');
});

await test('组件名非法字符转 slug', () => {
  const c = store.create('My Cache!');
  assert.equal(c.slug, 'My-Cache');
  store.remove(c.slug);
});

await test('同组件多环境是 1 组件 N 实例', () => {
  const c = store.get('redis');
  // dev 也引用同一个密钥 —— 这样「按真实值比较」才有意义
  c.writeEnv('dev', [
    { key: 'REDIS_HOST', value: '127.0.0.1' },
    { key: 'REDIS_PORT', value: '6380' },
    { key: 'REDIS_PASSWORD', value: '@secret:REDIS_PASSWORD' },
  ]);
  const list = store.list();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].envNames().sort(), ['dev', 'prod']);
});

