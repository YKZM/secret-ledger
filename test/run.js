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

await test('按名字模糊查找', () => {
  assert.ok(store.findByName('redi'));
  assert.equal(store.findByName('不存在的东西'), null);
});

await test('拿不准就不猜：短名字不会被认成别人', () => {
  // 之前 ensure 用的是「名字里含有就算」——
  // 于是新建一个叫 "st" 的组件，会被认成已经存在的 "redis"（名字里有 st），
  // 然后你就在改一个你压根没提过的组件。
  store.create('history');
  const c = store.ensure('st');
  assert.equal(c.slug, 'st', '"st" 不该被认成 "history"');
  store.remove(c.slug);
});

await test('拿不准就不猜：多个候选时宁可不复用', () => {
  store.create('cache-a');
  store.create('cache-b');
  const c = store.ensure('cache');
  assert.equal(c.slug, 'cache', '"cache" 有两个候选 → 不猜，自己建一个');
  store.remove(c.slug);
  store.remove('cache-a');
  store.remove('cache-b');
});

await test('原子写入不留临时文件', () => {
  const dir = store.get('redis').envsDir;
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp'));
  assert.equal(leftovers.length, 0);
});

// ---------------------------------------------------------------- 密钥后端

section('密钥后端');

await test('读取用户已有密钥文件', () => {
  assert.equal(secrets.get('REDIS_PASSWORD'), 's3cr3t-redis-pw');
  assert.equal(secrets.get('不存在'), undefined);
});

await test('嗅探 kv 格式', () => {
  const { format, data } = sniff('A=1\nB=2\n');
  assert.equal(format, 'kv');
  assert.deepEqual(data, { A: '1', B: '2' });
});

await test('嗅探 json 格式', () => {
  const { format, data } = sniff('{"A": "1"}');
  assert.equal(format, 'json');
  assert.deepEqual(data, { A: '1' });
});

await test('写回密钥文件', () => {
  secrets.set('NEW_KEY', 'new-value');
  assert.equal(secrets.get('NEW_KEY'), 'new-value');
  assert.match(fs.readFileSync(secretFile, 'utf8'), /NEW_KEY=new-value/);
});

await test('写密钥不动用户的文件：注释、顺序、别的键全保留', () => {
  const f = path.join(tmp, 'preserve.txt');
  fs.writeFileSync(f, '# 我的密钥文件\n# 第二个注释\nAAA=1\nBBB=2\n');
  const st = new SecretStore({ secretFile: f, secretFormat: 'kv' });
  st.set('BBB', '2-new');
  const text = fs.readFileSync(f, 'utf8');
  assert.match(text, /^# 我的密钥文件$/m, '注释必须留着');
  assert.match(text, /^# 第二个注释$/m, '第二行注释也必须留着');
  assert.ok(text.includes('AAA=1'), '别的键一个字节都不能动');
  assert.ok(text.includes('BBB=2-new'), '只有 BBB 那一行被改了');
  assert.ok(text.indexOf('AAA=1') < text.indexOf('BBB=2-new'), '顺序不能变');
  assert.ok(!text.includes('AAA=2-new'), '不能把值写到别的键上');
});

await test('新键追加到末尾，不重排已有的键', () => {
  const f = path.join(tmp, 'append.txt');
  fs.writeFileSync(f, '# 头\nBBB=2\nAAA=1\n');
  const st = new SecretStore({ secretFile: f, secretFormat: 'kv' });
  st.set('ZZZ', 'z');
  const text = fs.readFileSync(f, 'utf8');
  assert.ok(text.indexOf('BBB=2') < text.indexOf('AAA=1'), '已有键的相对顺序不能变');
  assert.ok(text.indexOf('AAA=1') < text.indexOf('ZZZ=z'), '新键追加到最后');
  assert.ok(text.startsWith('# 头'), '文件头不能动');
});

await test('plain 格式不会被改写成 kv 格式', () => {
  const f = path.join(tmp, 'plain.txt');
  fs.writeFileSync(f, 'first-secret\nsecond-secret\n');
  const st = new SecretStore({ secretFile: f, secretFormat: 'plain' });
  st.set('first-secret', 'rotated');
  const text = fs.readFileSync(f, 'utf8');
  assert.ok(!text.includes('='), '不能被改写成 kv 格式');
  assert.ok(text.includes('rotated'), '值要换成新的');
  assert.ok(text.includes('second-secret'), '别的行不能动');
});

await test('删一个键只删那一行', () => {
  const f = path.join(tmp, 'del.txt');
  fs.writeFileSync(f, '# 头\nAAA=1\nBBB=2\nCCC=3\n');
  const st = new SecretStore({ secretFile: f, secretFormat: 'kv' });
  assert.equal(st.delete('BBB'), true);
  const text = fs.readFileSync(f, 'utf8');
  assert.ok(!text.includes('BBB=2'), '这个键要没了');
  assert.ok(text.includes('AAA=1') && text.includes('CCC=3'), '别的行要留着');
  assert.ok(text.startsWith('# 头'), '注释要留着');
  assert.equal(st.delete('不存在'), false);
});

await test('不偷偷改用户文件的权限', () => {
  const f = path.join(tmp, 'mode.txt');
  fs.writeFileSync(f, 'A=1\n');
  fs.chmodSync(f, 0o640);
  const st = new SecretStore({ secretFile: f, secretFormat: 'kv' });
  st.set('B', '2');
  assert.equal(fs.statSync(f).mode & 0o777, 0o640, '权限不该被改');
  fs.chmodSync(f, 0o600);
});

await test('文件结构接口只给结构，不给任何值', () => {
  const s = secretStructure(path.join(tmp, 'preserve.txt'), 'kv');
  const kv = s.lines.find((l) => l.kind === 'kv');
  assert.ok(kv.key, 'kv 行要给键名');
  assert.equal(kv.mask, '••••••••');
  const raw = JSON.stringify(s);
  assert.ok(!raw.includes('2-new'), '结构里绝不能有值');
});

// ---------------------------------------------------------------- 审计

section('审计');

await test('指纹稳定且不含明文', () => {
  const fp = audit.fingerprint('s3cr3t-redis-pw');
  assert.equal(fp.length, 16);
  assert.equal(fp, audit.fingerprint('s3cr3t-redis-pw'));
  assert.notEqual(fp, audit.fingerprint('other'));
  assert.ok(!String(fp).includes('s3cr3t'));
});

await test('记录不含明文', () => {
  audit.record({ action: 'set', component: 'redis', env: 'prod', key: 'REDIS_PASSWORD',
    old: audit.fingerprint('old'), new: audit.fingerprint('s3cr3t-redis-pw') });
  const text = fs.readFileSync(audit.file, 'utf8');
  assert.ok(!text.includes('s3cr3t-redis-pw'));
});

// ---------------------------------------------------------------- API

section('HTTP API');

const { server, token } = createServer(ctx(), {
  publicDir: path.join(tmp, 'public'), port: 8787, auth: true,
});
const { port } = await listen(server, 8787, '127.0.0.1');
const BASE = `http://127.0.0.1:${port}`;

async function api(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-MW-Token': token,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text, headers: res.headers };
}

/** 裸 socket 请求 —— 用来测 Host 这类 fetch 改不了的请求头。 */
function rawRequest(raw) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(raw));
    let buf = '';
    sock.on('data', (d) => { buf += d.toString(); });
    sock.on('end', () => {
      const m = /^HTTP\/1\.1 (\d+)/.exec(buf);
      resolve({ status: m ? Number(m[1]) : 0, text: buf });
    });
    sock.on('error', reject);
  });
}

await test('无 token 一律 401', async () => {
  const res = await fetch(`${BASE}/api/components`);
  assert.equal(res.status, 401);
});

await test('Host 不在白名单被拒', async () => {
  // fetch 不允许改 Host 头（浏览器同款限制），必须走裸 socket 才测得到白名单
  const bad = await rawRequest(
    `GET /api/health HTTP/1.1\r\nHost: evil.example.com\r\nX-MW-Token: ${token}\r\nConnection: close\r\n\r\n`);
  assert.equal(bad.status, 421);
  // 对照组：合法 Host 必须通过，否则上面的 421 可能只是因为别的原因
  const good = await rawRequest(
    `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-MW-Token: ${token}\r\nConnection: close\r\n\r\n`);
  assert.equal(good.status, 200);
});

await test('GET /api/components 返回展平行', async () => {
  const { status, json } = await api('GET', '/api/components');
  assert.equal(status, 200);
  assert.equal(json.rows.length, 2);
  assert.equal(json.summary.components, 1);
});

await test('写操作：Origin 和 Host 对不上就被拒，对得上就放行', async () => {
  const body = JSON.stringify({ slug: '不存在的组件', env: 'prod' });
  const bad = await rawRequest(
    `POST /api/history/clear HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
    `Origin: http://evil.example.com\r\nX-MW-Token: ${token}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n\r\n${body}`);
  assert.equal(bad.status, 403, '别的站发过来的写操作必须拒');
  // 同源必须放行 —— 端口顺延过（请求 8791 实际听 8793）也不能被误杀
  const good = await rawRequest(
    `POST /api/history/clear HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
    `Origin: http://127.0.0.1:${port}\r\nX-MW-Token: ${token}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n\r\n${body}`);
  assert.equal(good.status, 200);
});

await test('列表响应不含任何密钥明文', async () => {
  const { text } = await api('GET', '/api/components');
  assert.ok(!text.includes('s3cr3t-redis-pw'));
  assert.ok(!text.includes('another-secret'));
});

await test('GET 环境变量：密钥只给引用名 + 掩码', async () => {
  const { json } = await api('GET', '/api/components/redis/envs/prod');
  const pwd = json.vars.find((v) => v.key === 'REDIS_PASSWORD');
  assert.equal(pwd.isSecret, true);
  assert.equal(pwd.value, null);
  assert.equal(pwd.secretRef, 'REDIS_PASSWORD');
  assert.equal(pwd.masked, '••••••••');
});

await test('搜索：变量与组件分组，值不含明文', async () => {
  const { json, text } = await api('GET', '/api/search?q=PASSWORD');
  assert.ok(json.vars.length >= 1);
  assert.ok(json.vars.some((v) => v.key === 'REDIS_PASSWORD'));
  assert.ok(!text.includes('s3cr3t-redis-pw'));
});

await test('搜索：按变量名而非值匹配', async () => {
  const { json } = await api('GET', '/api/search?q=REDIS_HOST');
  assert.ok(json.vars.some((v) => v.key === 'REDIS_HOST'));
});

await test('对比：差异标记正确', async () => {
  const { json } = await api('GET', '/api/diff?slug=redis&a=prod&b=dev');
  assert.equal(json.diffCount, 2);
  const host = json.rows.find((r) => r.key === 'REDIS_HOST');
  assert.equal(host.diff, true);
});

await test('对比：按真实值比较密钥', async () => {
  const { json } = await api('GET', '/api/diff?slug=redis&a=prod&b=dev&resolve=1');
  const pwd = json.rows.find((r) => r.key === 'REDIS_PASSWORD');
  assert.equal(pwd.diff, false); // 引用同一个密钥，真实值相同
});

await test('对比响应不含密钥明文', async () => {
  const { text } = await api('GET', '/api/diff?slug=redis&a=prod&b=dev&resolve=1');
  assert.ok(!text.includes('s3cr3t-redis-pw'));
});

await test('reveal 只返回请求的那一个 key', async () => {
  const { json } = await api('POST', '/api/secrets/reveal',
    { key: 'REDIS_PASSWORD' });
  assert.deepEqual(Object.keys(json.values), ['REDIS_PASSWORD']);
  assert.equal(json.values.REDIS_PASSWORD, 's3cr3t-redis-pw');
});

await test('reveal 一次最多 5 个', async () => {
  const { status } = await api('POST', '/api/secrets/reveal',
    { keys: ['a', 'b', 'c', 'd', 'e', 'f'] });
  assert.equal(status, 400);
});

await test('reveal 响应带 no-store', async () => {
  const res = await fetch(`${BASE}/api/secrets/reveal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MW-Token': token },
    body: JSON.stringify({ key: 'REDIS_PASSWORD' }),
  });
  assert.match(res.headers.get('cache-control') || '', /no-store/);
});

await test('API：密钥文件的行级结构只给结构不给值', async () => {
  const { status, json, text } = await api('GET', '/api/secrets/structure');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.ok(json.lines.length > 0);
  const kv = json.lines.find((l) => l.kind === 'kv');
  assert.ok(kv.key, 'kv 行要给键名');
  assert.equal(kv.mask, '••••••••');
  assert.ok(!text.includes('s3cr3t-redis-pw'), '结构里绝不能有明文');
  assert.ok(!text.includes('brand-new-pw'), '结构里绝不能有明文');
});

await test('API：改密钥不动用户文件里的注释和别的键', async () => {
  const before = fs.readFileSync(secretFile, 'utf8');
  assert.ok(before.includes('# 我的密钥文件'), '前提：文件里有注释');
  await api('PATCH', '/api/components/redis/envs/prod',
    { key: 'REDIS_PASSWORD', value: 'third-pw', secret: true });
  const after = fs.readFileSync(secretFile, 'utf8');
  assert.ok(after.includes('# 我的密钥文件'), '注释必须还在');
  assert.ok(after.includes('KAFKA_SASL_PASSWORD=another-secret'), '别的键必须还在');
  assert.ok(after.includes('REDIS_PASSWORD=third-pw'), '这一行要换成新值');
  assert.ok(!after.includes('REDIS_PASSWORD=brand-new-pw'), '旧值不能残留');
});

await test('PATCH 修改变量值', async () => {
  const { status } = await api('PATCH', '/api/components/redis/envs/prod',
    { key: 'REDIS_HOST', value: '10.0.9.9' });
  assert.equal(status, 200);
  const { json } = await api('GET', '/api/components/redis/envs/prod');
  assert.equal(json.vars.find((v) => v.key === 'REDIS_HOST').value, '10.0.9.9');
});

await test('PATCH 写密钥：值进密钥文件，env 只留引用', async () => {
  await api('PATCH', '/api/components/redis/envs/prod',
    { key: 'REDIS_PASSWORD', value: 'brand-new-pw', secret: true });
  const { json } = await api('GET', '/api/components/redis/envs/prod');
  const pwd = json.vars.find((v) => v.key === 'REDIS_PASSWORD');
  assert.equal(pwd.secretRef, 'REDIS_PASSWORD');
  assert.equal(pwd.value, null);
  assert.equal(secrets.get('REDIS_PASSWORD'), 'brand-new-pw');
});

await test('审计记录不含明文', async () => {
  const { json } = await api('GET', '/api/audit?limit=50');
  const text = JSON.stringify(json);
  assert.ok(!text.includes('brand-new-pw'));
  assert.ok(!text.includes('s3cr3t-redis-pw'));
});

await test('导出 .env 默认不含明文', async () => {
  const { json } = await api('POST', '/api/export', {
    items: [{ slug: 'redis', env: 'prod' }], format: 'env',
  });
  assert.match(json.content, /REDIS_PASSWORD=@secret:REDIS_PASSWORD/);
  assert.ok(!json.content.includes('brand-new-pw'));
});

await test('导出含明文需要显式开启', async () => {
  const { json } = await api('POST', '/api/export', {
    items: [{ slug: 'redis', env: 'prod' }], format: 'env', includeSecrets: true,
  });
  assert.match(json.content, /REDIS_PASSWORD=brand-new-pw/);
});

await test('导出 markdown 交接格式不写明文', async () => {
  const { json } = await api('POST', '/api/export', {
    items: [{ slug: 'redis', env: 'prod' }], format: 'markdown', includeSecrets: true,
  });
  assert.match(json.content, /见密钥文件/);
  assert.ok(!json.content.includes('brand-new-pw'));
});

await test('导入：解析预览识别疑似密钥', async () => {
  const { json } = await api('POST', '/api/import/parse', {
    files: [{ name: 'kafka-prod.env', content: 'KAFKA_BROKERS=10.0.0.1:9092\nKAFKA_SASL_PASSWORD=xyz\n' }],
  });
  const p = json.previews[0];
  assert.equal(p.suggestedComponent, 'kafka');
  assert.equal(p.suggestedEnv, 'prod');
  assert.deepEqual(p.secretKeys, ['KAFKA_SASL_PASSWORD']);
});

await test('导入：提交后密钥进密钥文件，env 只留引用', async () => {
  const { status } = await api('POST', '/api/import/commit', {
    items: [{
      component: 'kafka', env: 'prod', secretPolicy: 'store',
      vars: [{ key: 'KAFKA_BROKERS', value: '10.0.0.1:9092' },
             { key: 'KAFKA_SASL_PASSWORD', value: 'imported-secret' }],
    }],
  });
  assert.equal(status, 200);
  // 已有同名密钥但值不同 → 不覆盖旧值，另起一个名字，两个值都留着
  assert.equal(secrets.get('KAFKA_SASL_PASSWORD'), 'another-secret');
  assert.equal(secrets.get('KAFKA_SASL_PASSWORD_2'), 'imported-secret');
  const { json } = await api('GET', '/api/components/kafka/envs/prod');
  const pwd = json.vars.find((v) => v.key === 'KAFKA_SASL_PASSWORD');
  assert.equal(pwd.value, null);
  assert.equal(pwd.secretRef, 'KAFKA_SASL_PASSWORD_2');
});

await test('check：悬空密钥引用能被查出', async () => {
  const c = store.get('redis');
  c.writeEnv('broken', [{ key: 'X_PASSWORD', value: '@secret:NOPE_MISSING' }]);
  const found = [];
  for (const comp of store.list()) {
    for (const env of comp.envNames()) {
      for (const v of comp.readEnv(env)) {
        const ref = secretRefOf(v.value);
        if (ref && secrets.get(ref) === undefined) found.push(ref);
      }
    }
  }
  assert.ok(found.includes('NOPE_MISSING'));
});

// ---------------------------------------------------------------- 变更历史

section('变更历史');

await test('每次写入产生一个版本', async () => {
  await api('POST', '/api/components', { name: 'hist' });
  await api('PATCH', '/api/components/hist/envs/prod', { key: 'A_HOST', value: '10.0.0.1' });
  await api('PATCH', '/api/components/hist/envs/prod', { key: 'A_PORT', value: '6379' });
  const { json } = await api('GET', '/api/components/hist/envs/prod/versions');
  assert.equal(json.versions.length, 2);
  assert.equal(json.versions[0].id, 'v2');
  assert.equal(json.versions[0].summary, '加 A_PORT');
});

await test('版本里能看到上次的样子', async () => {
  const { json } = await api('GET', '/api/components/hist/envs/prod/versions/v1');
  assert.equal(json.vars.length, 1);
  assert.equal(json.vars[0].key, 'A_HOST');
});

await test('密码轮换在版本统计里看得出来', async () => {
  await api('PATCH', '/api/components/hist/envs/prod', { key: 'A_PASSWORD', value: 'pw-1', secret: true });
  await api('PATCH', '/api/components/hist/envs/prod', { key: 'A_PASSWORD', value: 'pw-2', secret: true });
  const { json } = await api('GET', '/api/components/hist/envs/prod/versions');
  const latest = json.versions[0];
  assert.equal(latest.secretChanged, 1);
  assert.equal(latest.changed, 1);
  assert.deepEqual(latest.keys, ['A_PASSWORD']);
});

await test('能查到上一次的密码是多少', async () => {
  const { json } = await api('POST', '/api/secrets/history/reveal',
    { slug: 'hist', env: 'prod', id: 'v3', key: 'A_PASSWORD' });
  assert.equal(json.value, 'pw-1');
});

await test('版本 diff 能看出密码变了，但响应不含明文', async () => {
  const { text, json } = await api('GET', '/api/components/hist/envs/prod/versions/diff?from=v3&to=v4');
  const row = json.rows.find((r) => r.key === 'A_PASSWORD');
  assert.equal(row.diff, true);
  assert.equal(row.isSecret, true);
  assert.equal(row.a, null);
  assert.equal(row.b, null);
  assert.ok(!text.includes('pw-1'));
  assert.ok(!text.includes('pw-2'));
});

await test('某一版自己改了什么：就地展开用的接口', async () => {
  const { status, json } = await api('GET', '/api/components/hist/envs/prod/versions/v4/diff');
  assert.equal(status, 200);
  assert.equal(json.prevId, 'v3');
  const row = json.rows.find((r) => r.key === 'A_PASSWORD');
  assert.equal(row.isSecret, true, '密码轮换要看得出来');
  assert.equal(row.diff, true);
  assert.equal(row.aRef, 'A_PASSWORD');
  assert.equal(row.bRef, 'A_PASSWORD', 'ref 名字没变，变的是值');
  assert.equal(row.a, null);
  assert.equal(row.b, null);
  assert.ok(!JSON.stringify(json).includes('pw-1'), '响应里绝不能有明文');
  assert.ok(!JSON.stringify(json).includes('pw-2'));
});

await test('第一版没有上一版 —— 全是新增', async () => {
  const { status, json } = await api('GET', '/api/components/hist/envs/prod/versions/v1/diff');
  assert.equal(status, 200);
  assert.equal(json.prevId, null);
  assert.equal(json.added, json.rows.length);
  assert.ok(json.rows.every((r) => r.inB && !r.inA));
});

await test('回滚：配置和密码一起退回去', async () => {
  const { json } = await api('POST', '/api/components/hist/envs/prod/rollback', { id: 'v3' });
  assert.equal(json.ok, true);
  const cur = await api('GET', '/api/components/hist/envs/prod');
  assert.equal(cur.json.vars.find((v) => v.key === 'A_PASSWORD').secretRef, 'A_PASSWORD');
  const rev = await api('POST', '/api/secrets/history/reveal',
    { slug: 'hist', env: 'prod', id: 'v3', key: 'A_PASSWORD' });
  assert.equal(rev.json.value, 'pw-1');
  // 回滚之后的历史仍然完整
  const list = await api('GET', '/api/components/hist/envs/prod/versions');
  assert.equal(list.json.versions[0].action, 'rollback');
});

await test('接管已有文件时先记下原样', async () => {
  const c = store.get('hist');
  fs.writeFileSync(c.envPath('adopt'), 'X=1\nY=2\n');
  await api('PATCH', '/api/components/hist/envs/adopt', { key: 'X', value: '9' });
  const { json } = await api('GET', '/api/components/hist/envs/adopt/versions');
  assert.equal(json.versions.length, 2);
  const first = await api('GET', '/api/components/hist/envs/adopt/versions/v1');
  assert.equal(first.json.vars.length, 2);
  assert.equal(first.json.vars.find((v) => v.key === 'X').value, '1');
});

await test('历史快照里没有密钥明文', async () => {
  const dir = path.join(root, '.mw', 'history', 'hist', 'prod');
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.env')) continue;
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!text.includes('pw-1'));
    assert.ok(!text.includes('pw-2'));
  }
});

await test('版本列表接口不含明文', async () => {
  const { text } = await api('GET', '/api/components/hist/envs/prod/versions');
  assert.ok(!text.includes('pw-1'));
  assert.ok(!text.includes('pw-2'));
});

await test('schema 版本线：记当前值也记历史', async () => {
  await api('PATCH', '/api/components/hist/envs/prod/schema', { schema: 'v12', note: '新增 order 表' });
  await api('PATCH', '/api/components/hist/envs/prod/schema', { schema: 'v13', note: '加索引' });
  const { json } = await api('GET', '/api/components/hist/envs/prod/schema');
  assert.equal(json.current.schema, 'v13');
  assert.equal(json.history.length, 2);
  assert.equal(json.history[0].to, 'v13');
  assert.equal(json.history[1].from, null);
});

await test('清空历史会连密码副本一起抹掉', async () => {
  await api('POST', '/api/history/clear', { slug: 'hist', env: 'prod' });
  const { json } = await api('GET', '/api/components/hist/envs/prod/versions');
  assert.equal(json.versions.length, 0);
  const secretDir = path.join(root, '.mw', 'secrets-history', 'hist', 'prod');
  assert.ok(!fs.existsSync(secretDir));
});

// ---------------------------------------------------------------- 凭据台账

// ---------------------------------------------------------------- 写入路径加固

section('写入路径加固：锁 · 原子写 · 索引坏了能救');

await test('先造一个有几版历史的组件', async () => {
  await api('POST', '/api/components', { name: 'lock' });
  await api('PATCH', '/api/components/lock/envs/prod', { key: 'L_HOST', value: '10.0.0.1' });
  await api('PATCH', '/api/components/lock/envs/prod', { key: 'L_PORT', value: '6379' });
  await api('PATCH', '/api/components/lock/envs/prod', { key: 'L_USER', value: 'app' });
  const dir = path.join(root, '.mw', 'history', 'lock', 'prod');
  assert.ok(fs.existsSync(path.join(dir, 'index.json')), '索引应该在这');
  assert.equal(history.diskVersions('lock', 'prod').length, 3, '磁盘上应该有三版快照');
});

await test('索引被截断时，要报出来而不是假装历史是空的', () => {
  const dir = path.join(root, '.mw', 'history', 'lock', 'prod');
  const file = path.join(dir, 'index.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, good.slice(0, 40)); // 模拟断电写了一半

  const idx = history.readIndex('lock', 'prod');
  assert.equal(idx.corrupt, true, '坏索引必须报出来');
  assert.equal(idx.versions.length, 3,
    `磁盘上的快照要补回来，实际 ${idx.versions.length}`);
  assert.ok(idx.versions.every((v) => v.recovered), '补回来的条目要标出来');

  fs.writeFileSync(file, good);
});

await test('索引坏了之后再写入，不能覆盖旧快照', () => {
  const dir = path.join(root, '.mw', 'history', 'lock', 'prod');
  const file = path.join(dir, 'index.json');
  const good = fs.readFileSync(file, 'utf8');
  const before = history.diskVersions('lock', 'prod').length;
  fs.writeFileSync(file, good.slice(0, 40));

  // 索引坏着的时候写一版 —— 版本号必须接着往下走
  const rec = history.record({
    slug: 'lock', env: 'prod', action: 'update', summary: '坏索引时写的一版',
    content: 'L_HOST=10.0.0.1\n', varsBefore: [], varsAfter: [],
  });
  assert.notEqual(rec.id, 'v1', '不能回到 v1 —— 那会覆盖掉旧快照');
  assert.equal(history.diskVersions('lock', 'prod').length, before + 1, '要新写一版，不是覆盖');

  fs.writeFileSync(file, good);
});

await test('磁盘上多出来的版本会被补回索引', () => {
  const dir = path.join(root, '.mw', 'history', 'lock', 'prod');
  const file = path.join(dir, 'index.json');
  const good = fs.readFileSync(file, 'utf8');
  // 模拟「快照写成功了、索引没写成功」
  fs.writeFileSync(path.join(dir, 'v99.env'), 'L_HOST=10.0.0.1\n');
  const idx = history.readIndex('lock', 'prod');
  assert.ok(idx.versions.some((v) => v.id === 'v99'), 'v99 要出现在索引里');
  assert.equal(history.nextId(idx, 'lock', 'prod'), 'v100', '下一个版本号要接着走');
  fs.unlinkSync(path.join(dir, 'v99.env'));
  fs.writeFileSync(file, good);
});

await test('锁被占着的时候，写入要明确报错而不是静默成功', () => {
  const lockDir = path.join(root, '.mw', 'locks', 'lock--prod');
  fs.mkdirSync(path.join(lockDir, '.mw-lock'), { recursive: true });
  try {
    let msg = '';
    try {
      withLockSync(lockDir, () => { throw new Error('不该走到这里'); }, 200);
    } catch (e) { msg = e.message; }
    assert.match(msg, /正在写|锁/, `要说得清是锁被占了，实际：${msg}`);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

await test('API：版本列表会报告索引健康度', async () => {
  const { json } = await api('GET', '/api/components/lock/envs/prod/versions');
  assert.ok(json.indexHealth, '要带健康度');
  assert.equal(json.indexHealth.corrupt, false);
  assert.ok(json.indexHealth.onDisk > 0);
});

// ---------------------------------------------------------------- 回滚沙盘

section('回滚沙盘：先看影响面，默认不动密码');

const RV = (key, value) => ({ key, value });

await test('回滚预览：列出哪些键会变、哪些密钥会被连带改掉', async () => {
  await api('POST', '/api/components', { name: 'rb' });
  // 三个环境共用同一个密钥引用
  for (const env of ['prod', 'dev', 'test']) {
    await api('PUT', `/api/components/rb/envs/${env}`, {
      vars: [RV('R_HOST', '10.0.0.1'), { key: 'R_PASSWORD', value: '@secret:RB_PW' }],
    });
  }
  // 先把密钥写进文件，再轮换一次 —— .env 那行不变，值变了
  await api('PATCH', '/api/components/rb/envs/prod', {
    key: 'R_PASSWORD', value: 'rb-pw-1', secret: true, secretRef: 'RB_PW',
  });
  await api('PATCH', '/api/components/rb/envs/prod', { key: 'R_HOST', value: '10.0.0.9' });
  await api('PATCH', '/api/components/rb/envs/prod', {
    key: 'R_PASSWORD', value: 'rotated-rb', secret: true, secretRef: 'RB_PW',
  });

  const { status, json, text } = await api('POST', '/api/components/rb/envs/prod/rollback/preview', { id: 'v2' });
  assert.equal(status, 200);
  assert.ok(json.changes.length >= 1);

  const pw = json.changes.find((c) => c.key === 'R_PASSWORD');
  assert.ok(pw, '密码那一行要在预览里 —— .env 没变，但全局的值变了');
  assert.equal(pw.isSecret, true);
  assert.equal(pw.toRef, 'RB_PW');
  assert.equal(pw.valueDiff, true, '要看出「值和那一版不一样」');
  assert.ok(pw.sharedEnvs.length >= 3, '共用这个密钥的环境都要列出来');
  assert.ok(json.affectedEnvs.includes('rb/dev'), 'dev 在影响面里');
  assert.ok(json.affectedEnvs.includes('rb/test'), 'test 在影响面里');
  assert.ok(!text.includes('rotated-rb'), '预览里绝不能有明文');
  assert.ok(!text.includes('rb-pw-1'), '预览里绝不能有明文');
});

await test('回滚默认不动密码：密钥文件一个字节都不改', async () => {
  const before = fs.readFileSync(secretFile, 'utf8');
  const { status, json } = await api('POST', '/api/components/rb/envs/prod/rollback', { id: 'v2' });
  assert.equal(status, 200);
  assert.equal(json.skipSecrets, true);
  const after = fs.readFileSync(secretFile, 'utf8');
  assert.equal(after, before, '默认回滚不该碰密钥文件');
});

await test('回滚只回滚配置时，环境变量回到旧值', async () => {
  const { json } = await api('GET', '/api/components/rb/envs/prod');
  const host = json.vars.find((v) => v.key === 'R_HOST');
  assert.equal(host.value, '10.0.0.1', '配置回到旧值了');
});

await test('回滚仍然记一版，历史不会断', async () => {
  const { json } = await api('GET', '/api/components/rb/envs/prod/versions');
  const latest = json.versions[0];
  assert.equal(latest.action, 'rollback');
  assert.ok(latest.summary.includes('v2'));
});

await test('显式说「连密码一起回滚」才会改密钥文件', async () => {
  const before = fs.readFileSync(secretFile, 'utf8');
  assert.ok(before.includes('RB_PW='), '前提：密钥文件里有这个键');
  const { status, json } = await api('POST', '/api/components/rb/envs/prod/rollback', {
    id: 'v2', skipSecrets: false,
  });
  assert.equal(status, 200);
  assert.equal(json.skipSecrets, false);
  assert.ok(json.affectedEnvs.length >= 3, '要报出被连带改掉的环境');
  const after = fs.readFileSync(secretFile, 'utf8');
  assert.ok(after !== before, '这次密钥文件应该被改了');
});

section('凭据台账');await test('记录连接条目：地址/账号进 env，密码进密钥文件', async () => {
  await api('POST', '/api/components', { name: 'cred' });
  const { status, json } = await api('POST', '/api/components/cred/envs/prod/entries', {
    label: '默认', scheme: 'redis', host: '10.0.3.11', port: '6379',
    user: 'app', password: 'cred-pw-1', notes: '主缓存',
  });
  assert.equal(status, 200);
  assert.equal(json.entry.host, 'CRED_HOST');
  assert.equal(json.entry.password, 'CRED_PASSWORD');
  const env = await api('GET', '/api/components/cred/envs/prod');
  const byKey = Object.fromEntries(env.json.vars.map((v) => [v.key, v]));
  assert.equal(byKey.CRED_HOST.value, '10.0.3.11');
  assert.equal(byKey.CRED_USER.value, 'app');
  assert.equal(byKey.CRED_PASSWORD.secretRef, 'CRED_PASSWORD');
  assert.equal(byKey.CRED_PASSWORD.value, null);
  assert.equal(secrets.get('CRED_PASSWORD'), 'cred-pw-1');
});

await test('凭据台账列出条目', async () => {
  const { json } = await api('GET', '/api/credentials');
  const it = json.items.find((x) => x.slug === 'cred' && x.label === '默认');
  assert.ok(it);
  assert.equal(it.env, 'prod');
  assert.equal(it.host.value, '10.0.3.11');
  assert.equal(it.port.value, '6379');
  assert.equal(it.user.value, 'app');
  assert.equal(it.password.isSecret, true);
  assert.equal(it.password.value, null);
});

await test('同一实例可以有多个账号', async () => {
  await api('POST', '/api/components/cred/envs/prod/entries', {
    label: 'root', scheme: 'redis', host: '10.0.3.11', port: '6379',
    user: 'root', password: 'cred-pw-root',
  });
  const { json } = await api('GET', '/api/credentials');
  const mine = json.items.filter((x) => x.slug === 'cred');
  assert.equal(mine.length, 2);
  const root = mine.find((x) => x.label === 'root');
  assert.equal(root.user.value, 'root');
  assert.equal(secrets.get(root.password.ref), 'cred-pw-root');
});

await test('密码复用检测：同值不同名要能查出来', async () => {
  await api('POST', '/api/components', { name: 'cred2' });
  await api('POST', '/api/components/cred2/envs/prod/entries', {
    label: 'default', host: '10.0.9.21', port: '3306',
    user: 'app', password: 'cred-pw-1',       // 与 cred 的密码相同
  });
  const { json } = await api('GET', '/api/secrets/reuse');
  const g = json.groups.find((x) => x.refs.includes('CRED_PASSWORD'));
  assert.ok(g, '应该检出复用');
  assert.ok(g.count >= 2);
  assert.ok(g.places.some((p) => p.slug === 'cred'));
  assert.ok(g.places.some((p) => p.slug === 'cred2'));
});

await test('复用检测响应不含明文', async () => {
  const { text } = await api('GET', '/api/secrets/reuse');
  assert.ok(!text.includes('cred-pw-1'));
  assert.ok(!text.includes('cred-pw-root'));
});

await test('改条目：地址跟着变，密码留空表示不改', async () => {
  await api('POST', '/api/components/cred/envs/prod/entries', {
    label: '默认', host: '10.0.5.22',
  });
  const env = await api('GET', '/api/components/cred/envs/prod');
  const byKey = Object.fromEntries(env.json.vars.map((v) => [v.key, v]));
  assert.equal(byKey.CRED_HOST.value, '10.0.5.22');
  assert.equal(secrets.get('CRED_PASSWORD'), 'cred-pw-1');   // 没传密码 → 不动
});

await test('删条目：默认保留变量', async () => {
  await api('DELETE', '/api/components/cred/envs/prod/entries/root', {});
  const { json } = await api('GET', '/api/credentials');
  assert.ok(!json.items.some((x) => x.label === 'root'));
  const env = await api('GET', '/api/components/cred/envs/prod');
  assert.ok(env.json.vars.some((v) => v.key === 'CRED_ROOT_USER'));
});

await test('删条目：可以连变量一起删', async () => {
  await api('POST', '/api/components/cred/envs/prod/entries', {
    label: 'tmp', host: '10.0.6.1',
  });
  await api('DELETE', '/api/components/cred/envs/prod/entries/tmp', { dropVars: true });
  const env = await api('GET', '/api/components/cred/envs/prod');
  assert.ok(!env.json.vars.some((v) => v.key === 'CRED_TMP_HOST'));
});

await test('新建组件走同一个接口', async () => {
  const { status, json } = await api('POST', '/api/components',
    { name: '新组件', type: 'cache', tags: ['核心'] });
  assert.equal(status, 200);
  assert.equal(json.name, '新组件');
  const list = await api('GET', '/api/components');
  assert.ok(list.json.components.some((c) => c.name === '新组件'));
});

await test('从 .env 导入来的非标准变量名要被认出来，不另造重复变量', async () => {
  const c = store.ensure('oddname');
  c.writeEnv('prod', [
    { key: 'ODD_ADDR', value: '10.7.7.7' },
    { key: 'ODD_PW', value: '@secret:ODD_PW' },
  ]);
  await api('POST', '/api/components/oddname/envs/prod/entries', {
    label: '默认', host: '10.7.7.7', port: '9999', user: 'svc',
  });
  const env = await api('GET', '/api/components/oddname/envs/prod');
  const keys = env.json.vars.map((v) => v.key);
  assert.ok(keys.includes('ODD_ADDR'), '应该复用 ODD_ADDR，而不是再造一个 ODDNAME_HOST');
  assert.ok(!keys.includes('ODDNAME_HOST'));
  const { json } = await api('GET', '/api/credentials');
  const it = json.items.find((x) => x.slug === 'oddname');
  assert.equal(it.host.value, '10.7.7.7');
  assert.equal(it.host.name, 'ODD_ADDR');
});

await test('密码可以选明文写进 env', async () => {
  await api('POST', '/api/components/oddname/envs/prod/entries', {
    label: '明文', host: '10.7.7.8', password: 'plain-pw', plainPassword: true,
  });
  const led = await api('GET', '/api/credentials');
  const it = led.json.items.find((x) => x.slug === 'oddname' && x.label === '明文');
  assert.ok(it, '台账里应该有条目');
  assert.equal(it.password.isSecret, false);
  assert.equal(it.password.value, 'plain-pw');
  const env = await api('GET', '/api/components/oddname/envs/prod');
  const pwd = env.json.vars.find((v) => v.key === it.password.name);
  assert.equal(pwd.value, 'plain-pw');
});

await test('同一实例多个账号：变量名不能互相覆盖', async () => {
  const c = store.ensure('multi');
  c.writeEnv('prod', [
    { key: 'MULTI_HOST', value: '10.8.8.8' },
    { key: 'MULTI_USER', value: 'root' },
  ]);
  // 第一个条目认领已有变量
  await api('POST', '/api/components/multi/envs/prod/entries', {
    label: 'root', host: '10.8.8.8', user: 'root', password: 'multi-root-pw',
  });
  // 第二个条目必须另起变量名
  await api('POST', '/api/components/multi/envs/prod/entries', {
    label: '只读', host: '10.8.8.8', user: 'ro', password: 'multi-ro-pw',
  });
  const led = await api('GET', '/api/credentials');
  const mine = led.json.items.filter((x) => x.slug === 'multi');
  assert.equal(mine.length, 2);
  const root = mine.find((x) => x.label === 'root');
  const ro = mine.find((x) => x.label === '只读');
  assert.equal(root.user.value, 'root', 'root 条目的用户名不能被覆盖');
  assert.equal(ro.user.value, 'ro');
  assert.notEqual(root.user.name, ro.user.name, '两个条目必须用不同的变量');
  const env = await api('GET', '/api/components/multi/envs/prod');
  const byKey = Object.fromEntries(env.json.vars.map((v) => [v.key, v.value]));
  assert.equal(byKey.MULTI_USER, 'root');
});

// ---------------------------------------------------------------- 跨环境增量补丁

section('跨环境增量补丁');

const V = (key, value) => ({ key, value });

await test('补丁只搬源环境这一版真正改过的键', () => {
  const base = [V('A', '1'), V('B', '2')];
  const theirs = [V('A', '9'), V('B', '2')];
  const ours = [V('A', '1'), V('B', '2')];
  const { changes, stats } = computePatch({ baseVars: base, theirsVars: theirs, oursVars: ours });
  assert.equal(changes.length, 1, '没被改的键不该进补丁');
  assert.equal(changes[0].key, 'A');
  assert.equal(changes[0].status, 'clean');
  assert.equal(changes[0].op, 'set');
  assert.equal(stats.clean, 1);
});

await test('目标自己改过同一个键 → 冲突', () => {
  const base = [V('A', '1')];
  const theirs = [V('A', '9')];
  const ours = [V('A', '5')];
  const { changes, stats } = computePatch({ baseVars: base, theirsVars: theirs, oursVars: ours });
  assert.equal(changes[0].status, 'conflict');
  assert.equal(stats.conflict, 1);
  assert.equal(changes[0].ours.value, '5');
  assert.equal(changes[0].theirs.value, '9');
});

await test('目标已经和源一样 → 不用动', () => {
  const { changes } = computePatch({
    baseVars: [V('A', '1')],
    theirsVars: [V('A', '9')],
    oursVars: [V('A', '9')],
  });
  assert.equal(changes[0].status, 'noop');
});

await test('源环境删掉一个键 → 补丁是删除', () => {
  const { changes } = computePatch({
    baseVars: [V('A', '1'), V('B', '2')],
    theirsVars: [V('A', '1')],
    oursVars: [V('A', '1'), V('B', '2')],
  });
  const del = changes.find((c) => c.key === 'B');
  assert.equal(del.op, 'delete');
  assert.equal(del.status, 'clean');
});

await test('密钥只比引用名：同一个 ref 背后换了密码，不进补丁', () => {
  // 用户的密钥文件是全局一份，值轮换本来就对所有环境生效
  const { changes } = computePatch({
    baseVars: [V('P', '@secret:PW')],
    theirsVars: [V('P', '@secret:PW')],   // ref 没变
    oursVars: [V('P', '@secret:PW')],
  });
  assert.equal(changes.length, 0, '同一个 ref 不该产生补丁');
});

await test('密钥换成了新 ref → 进补丁', () => {
  const { changes } = computePatch({
    baseVars: [V('P', '@secret:PW')],
    theirsVars: [V('P', '@secret:PW_2')],
    oursVars: [V('P', '@secret:PW')],
  });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, 'secret');
  assert.equal(changes[0].theirs.ref, 'PW_2');
});

await test('应用补丁后顺序不变、新键追加到末尾', () => {
  const ours = [V('A', '1'), V('B', '2')];
  const { changes } = computePatch({
    baseVars: [V('A', '1'), V('B', '2')],
    theirsVars: [V('A', '9'), V('B', '2'), V('C', '3')],
    oursVars: ours,
  });
  const { vars, applied } = applyPatch({ oursVars: ours, changes });
  assert.deepEqual(vars.map((v) => v.key), ['A', 'B', 'C']);
  assert.equal(vars[0].value, '9');
  assert.equal(vars[1].value, '2');
  assert.equal(vars[2].value, '3');
  assert.equal(applied.length, 2);
});

await test('冲突可以选保留目标的值', () => {
  const ours = [V('A', '5')];
  const { changes } = computePatch({
    baseVars: [V('A', '1')], theirsVars: [V('A', '9')], oursVars: ours,
  });
  const { vars, skipped } = applyPatch({ oursVars: ours, changes, resolutions: { A: 'ours' } });
  assert.equal(vars[0].value, '5');
  assert.equal(skipped.length, 1);
});

await test('API：默认区间是「上一版→最新版」，只搬最后一次改动', async () => {
  await api('POST', '/api/components', { name: 'patch' });
  await api('PUT', '/api/components/patch/envs/prod', {
    vars: [V('P_HOST', '10.0.0.1'), V('P_PASSWORD', '@secret:PATCH_PW')],
  });
  await api('PUT', '/api/components/patch/envs/dev', {
    vars: [V('P_HOST', '10.0.0.1'), V('P_PASSWORD', '@secret:PATCH_PW')],
  });
  await api('PATCH', '/api/components/patch/envs/prod', { key: 'P_HOST', value: '10.0.0.9' });
  await api('PATCH', '/api/components/patch/envs/prod', {
    key: 'P_PASSWORD', value: 'rotated-pw', secret: true, secretRef: 'PATCH_PW_2',
  });

  // 默认：v2 → v3，只包含最后一次改动
  const dflt = await api('POST', '/api/components/patch/envs/prod/patch/preview', { targetEnv: 'dev' });
  assert.equal(dflt.json.source.fromId, 'v2');
  assert.equal(dflt.json.source.toId, 'v3');
  assert.deepEqual(dflt.json.changes.map((c) => c.key), ['P_PASSWORD']);

  // 显式区间：v1 → v3，两次改动都进来
  const wide = await api('POST', '/api/components/patch/envs/prod/patch/preview', {
    targetEnv: 'dev', fromId: 'v1',
  });
  assert.equal(wide.json.source.fromId, 'v1');
  const keys = wide.json.changes.map((c) => c.key);
  assert.ok(keys.includes('P_HOST'));
  assert.ok(keys.includes('P_PASSWORD'));
});

await test('API：预览补丁，密钥只给引用名不给明文', async () => {
  const { status, json } = await api('POST', '/api/components/patch/envs/prod/patch/preview', {
    targetEnv: 'dev', fromId: 'v1',
  });
  assert.equal(status, 200);
  // 密钥这一条：只给 ref，不给值
  const pw = json.changes.find((c) => c.key === 'P_PASSWORD');
  assert.equal(pw.theirs.secret, true);
  assert.equal(pw.theirs.ref, 'PATCH_PW_2');
  assert.equal(pw.theirs.value, undefined);
  assert.ok(!JSON.stringify(json).includes('rotated-pw'), '响应里绝不能有密钥明文');
});

await test('API：目标自己改过 → 预览标成冲突', async () => {
  await api('PATCH', '/api/components/patch/envs/dev', { key: 'P_HOST', value: '127.0.0.1' });
  const { json } = await api('POST', '/api/components/patch/envs/prod/patch/preview', {
    targetEnv: 'dev', fromId: 'v1',
  });
  const host = json.changes.find((c) => c.key === 'P_HOST');
  assert.equal(host.status, 'conflict');
  assert.equal(json.stats.conflict, 1);
  const pw = json.changes.find((c) => c.key === 'P_PASSWORD');
  assert.equal(pw.status, 'clean', '目标没动过的应该能直接快进');
});

await test('API：冲突没拍板就不许应用', async () => {
  const { status, json } = await api('POST', '/api/components/patch/envs/prod/patch/apply', {
    targetEnv: 'dev', fromId: 'v1',
  });
  assert.equal(status, 409);
  assert.ok(json.details.conflicts.includes('P_HOST'));
  // 应用失败，目标不能被改
  const dev = await api('GET', '/api/components/patch/envs/dev');
  const host = dev.json.vars.find((v) => v.key === 'P_HOST');
  assert.equal(host.value, '127.0.0.1', '冲突没解决就不该动目标');
});

await test('API：拍板后应用，目标多一版历史', async () => {
  const before = await api('GET', '/api/components/patch/envs/dev/versions');
  const { status, json } = await api('POST', '/api/components/patch/envs/prod/patch/apply', {
    targetEnv: 'dev',
    fromId: 'v1',
    resolutions: { P_HOST: 'theirs' },
  });
  assert.equal(status, 200);
  assert.ok(json.version);

  const dev = await api('GET', '/api/components/patch/envs/dev');
  const byKey = Object.fromEntries(dev.json.vars.map((v) => [v.key, v]));
  assert.equal(byKey.P_HOST.value, '10.0.0.9', '应该用源环境的值');
  assert.equal(byKey.P_PASSWORD.secretRef, 'PATCH_PW_2', '密码引用应该跟着换');

  const after = await api('GET', '/api/components/patch/envs/dev/versions');
  assert.equal(after.json.versions.length, before.json.versions.length + 1,
    '打完补丁目标也要记一版，否则「dev 上次更新是什么样子」就没了');
});

await test('API：补丁落在目标环境的历史里，摘要写明来源', async () => {
  const { json } = await api('GET', '/api/components/patch/envs/dev/versions');
  const latest = json.versions[0];
  assert.equal(latest.action, 'patch');
  assert.ok(/patch/.test(latest.summary), `摘要应该写清来源: ${latest.summary}`);
});

// ---------------------------------------------------------------- 补丁扇出

section('补丁扇出：一次推到多个目标');

await test('扇出预览：一次算清每个目标各自会怎样', async () => {
  await api('POST', '/api/components', { name: 'fan' });
  await api('PUT', '/api/components/fan/envs/prod', {
    vars: [V('F_HOST', '10.0.0.1'), V('F_PORT', '6379')],
  });
  await api('PUT', '/api/components/fan/envs/dev', { vars: [V('F_HOST', '10.0.0.1'), V('F_PORT', '6379')] });
  await api('PUT', '/api/components/fan/envs/test', { vars: [V('F_HOST', '10.0.0.1'), V('F_PORT', '6380')] });
  // prod 改了端口
  await api('PATCH', '/api/components/fan/envs/prod', { key: 'F_PORT', value: '6390' });

  const { status, json } = await api('POST', '/api/components/fan/envs/prod/patch/fanout/preview', {
    targets: [{ slug: 'fan', env: 'dev' }, { slug: 'fan', env: 'test' }],
  });
  assert.equal(status, 200);
  assert.equal(json.rows.length, 1, '源这一版只改了一个键');
  assert.equal(json.rows[0].key, 'F_PORT');

  assert.equal(json.targets.length, 2);
  const dev = json.targets.find((t) => t.env === 'dev');
  const test = json.targets.find((t) => t.env === 'test');
  assert.equal(dev.cells.F_PORT.status, 'clean', 'dev 没动过这个键 → 干净');
  assert.equal(test.cells.F_PORT.status, 'conflict', 'test 自己也改过 → 冲突');
  assert.equal(test.stats.conflict, 1);
});

await test('扇出预览：目标可以是别的组件', async () => {
  await api('POST', '/api/components', { name: 'other' });
  await api('PUT', '/api/components/other/envs/dev', { vars: [V('F_PORT', '6380')] });
  const { json } = await api('POST', '/api/components/fan/envs/prod/patch/fanout/preview', {
    targets: [{ slug: 'other', env: 'dev' }],
  });
  assert.equal(json.targets.length, 1);
  assert.equal(json.targets[0].slug, 'other');
  assert.ok(json.targets[0].cells.F_PORT, '别的组件的目标也得算出格子');
});

await test('扇出预览：密钥只给引用名不给明文', async () => {
  await api('POST', '/api/components', { name: 'fansec' });
  await api('PUT', '/api/components/fansec/envs/prod', {
    vars: [V('S_PASSWORD', '@secret:FAN_PW')],
  });
  await api('PUT', '/api/components/fansec/envs/dev', {
    vars: [V('S_PASSWORD', '@secret:FAN_PW')],
  });
  await api('PATCH', '/api/components/fansec/envs/prod', {
    key: 'S_PASSWORD', value: 'fan-plaintext', secret: true, secretRef: 'FAN_PW_2',
  });
  const { json } = await api('POST', '/api/components/fansec/envs/prod/patch/fanout/preview', {
    targets: [{ slug: 'fansec', env: 'dev' }],
  });
  const cell = json.targets[0].cells.S_PASSWORD;
  assert.equal(cell.theirs.secret, true);
  assert.equal(cell.theirs.ref, 'FAN_PW_2');
  assert.equal(cell.theirs.value, undefined);
  assert.ok(!JSON.stringify(json).includes('fan-plaintext'), '扇出响应里绝不能有密钥明文');
});

await test('扇出应用：每个目标各记一版', async () => {
  const beforeDev = await api('GET', '/api/components/fan/envs/dev/versions');
  const beforeTest = await api('GET', '/api/components/fan/envs/test/versions');
  const { status, json } = await api('POST', '/api/components/fan/envs/prod/patch/fanout/apply', {
    targets: [{ slug: 'fan', env: 'dev' }, { slug: 'fan', env: 'test' }],
    resolutions: { 'fan::test': { F_PORT: 'theirs' } },
  });
  assert.equal(status, 200);
  assert.equal(json.okCount, 2);
  assert.equal(json.failCount, 0);

  const dev = await api('GET', '/api/components/fan/envs/dev');
  assert.equal(dev.json.vars.find((v) => v.key === 'F_PORT').value, '6390');
  const test = await api('GET', '/api/components/fan/envs/test');
  assert.equal(test.json.vars.find((v) => v.key === 'F_PORT').value, '6390');

  const afterDev = await api('GET', '/api/components/fan/envs/dev/versions');
  const afterTest = await api('GET', '/api/components/fan/envs/test/versions');
  assert.equal(afterDev.json.versions.length, beforeDev.json.versions.length + 1);
  assert.equal(afterTest.json.versions.length, beforeTest.json.versions.length + 1);
});

await test('扇出应用：批量处置一次解决所有冲突', async () => {
  await api('POST', '/api/components', { name: 'fanbulk' });
  await api('PUT', '/api/components/fanbulk/envs/prod', { vars: [V('B_HOST', '1.1.1.1')] });
  await api('PUT', '/api/components/fanbulk/envs/dev', { vars: [V('B_HOST', '2.2.2.2')] });
  await api('PATCH', '/api/components/fanbulk/envs/prod', { key: 'B_HOST', value: '9.9.9.9' });

  // 不给逐条处置 → 409，且一个目标都不许动
  const blocked = await api('POST', '/api/components/fanbulk/envs/prod/patch/fanout/apply', {
    targets: [{ slug: 'fanbulk', env: 'dev' }],
  });
  assert.equal(blocked.status, 409);
  const still = await api('GET', '/api/components/fanbulk/envs/dev');
  assert.equal(still.json.vars.find((v) => v.key === 'B_HOST').value, '2.2.2.2', '冲突没定就不该动');

  // 给一个批量处置 → 全部按它来
  const { status, json } = await api('POST', '/api/components/fanbulk/envs/prod/patch/fanout/apply', {
    targets: [{ slug: 'fanbulk', env: 'dev' }],
    defaultResolution: 'theirs',
  });
  assert.equal(status, 200);
  assert.equal(json.okCount, 1);
  const after = await api('GET', '/api/components/fanbulk/envs/dev');
  assert.equal(after.json.vars.find((v) => v.key === 'B_HOST').value, '9.9.9.9');
});

await test('扇出应用：某个目标坏了不该拖垮其它目标', async () => {
  const { status, json } = await api('POST', '/api/components/fan/envs/prod/patch/fanout/apply', {
    targets: [{ slug: 'fan', env: 'dev' }, { slug: '不存在的组件', env: 'dev' }],
    defaultResolution: 'theirs',
  });
  assert.equal(status, 200);
  assert.equal(json.okCount, 1);
  assert.equal(json.failCount, 1);
  assert.equal(json.results.find((r) => r.ok === false).slug, '不存在的组件');
  assert.ok(json.results.find((r) => r.ok === false).error, '失败要有原因');
});

await test('扇出：源环境自己不算目标', async () => {
  const { json } = await api('POST', '/api/components/fan/envs/prod/patch/fanout/preview', {
    targets: [{ slug: 'fan', env: 'prod' }, { slug: 'fan', env: 'dev' }],
  });
  assert.equal(json.targets.length, 1);
  assert.equal(json.targets[0].env, 'dev');
});

await test('扇出：跨组件只搬同名的键，不给别的组件塞新键', async () => {
  await api('POST', '/api/components', { name: 'foreign' });
  await api('PUT', '/api/components/foreign/envs/dev', { vars: [V('OTHER_ONLY', 'x')] });
  const { json } = await api('POST', '/api/components/fan/envs/prod/patch/fanout/preview', {
    targets: [{ slug: 'foreign', env: 'dev' }],
  });
  assert.ok(!json.targets[0].cells.F_PORT,
    'Redis 的键名不该出现在一个只有 OTHER_ONLY 的组件里');
  assert.equal(json.targets[0].stats.total, 0);
});

// ---------------------------------------------------------------- 差异台

section('差异台：跟基线比一比');

await test('三态状态：缺变量 / 值不同 / 同步，三者分得开', async () => {
  await api('POST', '/api/components', { name: 'st' });
  await api('PUT', '/api/components/st/envs/prod', {
    vars: [V('S_HOST', '10.0.0.1'), V('S_PORT', '6379'), V('S_PASS', '@secret:REDIS_PASSWORD')],
  });
  // dev 缺 S_PORT，值也不同，还多一个自己的键
  await api('PUT', '/api/components/st/envs/dev', {
    vars: [V('S_HOST', '127.0.0.1'), V('S_PASS', '@secret:REDIS_PASSWORD'), V('S_DEBUG', '1')],
  });
  // test 跟基线一模一样
  await api('PUT', '/api/components/st/envs/test', {
    vars: [V('S_HOST', '10.0.0.1'), V('S_PORT', '6379'), V('S_PASS', '@secret:REDIS_PASSWORD')],
  });
  // stage 键一个不缺，只是值不一样 —— 这是**正常**的，不该报警
  await api('PUT', '/api/components/st/envs/stage', {
    vars: [V('S_HOST', '10.0.0.9'), V('S_PORT', '6379'), V('S_PASS', '@secret:REDIS_PASSWORD')],
  });
  // 另一个组件，用来验密钥那一组
  await api('POST', '/api/components', { name: 'gapsec' });
  await api('PUT', '/api/components/gapsec/envs/prod', {
    vars: [V('G_PASSWORD', '@secret:REDIS_PASSWORD')],
  });
  await api('PUT', '/api/components/gapsec/envs/dev', { vars: [V('G_HOST', 'localhost')] });

  const { json } = await api('GET', '/api/components');
  const byKey = Object.fromEntries(json.rows.map((r) => [`${r.slug}::${r.env}`, r]));

  assert.equal(byKey['st::dev'].status, 'gap', 'dev 少了 S_PORT → 缺变量');
  assert.deepEqual(byKey['st::dev'].missing, ['S_PORT']);
  assert.deepEqual(byKey['st::dev'].extra, ['S_DEBUG']);
  assert.deepEqual(byKey['st::dev'].changed, ['S_HOST']);

  assert.equal(byKey['st::stage'].status, 'changed', '键都在只是值不同 → 值不同，不是漂移');
  assert.deepEqual(byKey['st::stage'].missing, []);
  assert.equal(byKey['st::test'].status, 'sync', 'test 和基线一模一样 → 同步');
  assert.equal(byKey['st::prod'].status, 'sync', '基线跟自己比也是同步');

  assert.equal(json.summary.gap, json.rows.filter((r) => r.status === 'gap').length);
  assert.equal(json.summary.changed, json.rows.filter((r) => r.status === 'changed').length);
  assert.ok(json.summary.gap >= 1 && json.summary.changed >= 1);
});

await test('三态状态：值不一样不算漂移 —— 那是常态', async () => {
  const { json } = await api('GET', '/api/components');
  const dev = json.rows.find((r) => r.slug === 'st' && r.env === 'dev');
  assert.ok(!('drift' in dev) || dev.status !== 'drift',
    '不能再有「漂移」这个状态 —— dev 的 HOST 本来就该跟 prod 不一样');
  assert.equal(json.summary.drift, json.summary.gap, 'drift 只是 gap 的别名');
});

await test('差异台：给出缺 / 不同 / 多三组清单', async () => {
  const { status, json } = await api('GET', '/api/components/st/envs/dev/diff');
  assert.equal(status, 200);
  assert.equal(json.baseEnv, 'prod');
  assert.equal(json.hasBaseline, true);
  assert.equal(json.missing.length, 1);
  assert.equal(json.missing[0].key, 'S_PORT');
  assert.equal(json.missing[0].value, '6379');
  assert.equal(json.changed.length, 1);
  assert.equal(json.changed[0].key, 'S_HOST');
  assert.equal(json.changed[0].value, '10.0.0.1');
  assert.equal(json.changed[0].mine.value, '127.0.0.1');
  assert.equal(json.extra.length, 1);
  assert.equal(json.extra[0].key, 'S_DEBUG');
});

await test('差异台：密钥只给引用名和掩码，不给明文', async () => {
  const { json } = await api('GET', '/api/components/gapsec/envs/dev/diff');
  const miss = json.missing.find((x) => x.key === 'G_PASSWORD');
  assert.equal(miss.isSecret, true);
  assert.equal(miss.secretRef, 'REDIS_PASSWORD');
  assert.equal(miss.value, null);
  assert.equal(miss.masked, '••••••••');
  assert.ok(!JSON.stringify(json).includes('s3cr3t-redis-pw'), '差异响应里绝不能有密钥明文');
});

await test('差异台：基线环境自己跟自己比没有差异', async () => {
  const { json } = await api('GET', '/api/components/st/envs/prod/diff');
  assert.equal(json.isBaseline, true);
  assert.equal(json.missing.length, 0);
  assert.equal(json.changed.length, 0);
  assert.equal(json.extra.length, 0);
});

await test('差异台：补齐 —— 缺的键一次补上，只留一版历史', async () => {
  const before = await api('GET', '/api/components/st/envs/dev/versions');
  const { status, json } = await api('POST', '/api/components/st/envs/dev/fill', {
    base: 'prod',
    add: [{ key: 'S_PORT', value: '6379' }],
    overwrite: ['S_HOST'],
    remove: ['S_DEBUG'],
  });
  assert.equal(status, 200);
  assert.equal(json.applied.length, 3);

  const after = await api('GET', '/api/components/st/envs/dev');
  const vars = Object.fromEntries(after.json.vars.map((v) => [v.key, v.value]));
  assert.equal(vars.S_PORT, '6379', '补的键写进去了');
  assert.equal(vars.S_HOST, '10.0.0.1', '用基线的值覆盖了');
  assert.equal(vars.S_DEBUG, undefined, '多出来的键删掉了');
  assert.equal(vars.S_PASS, null, '密钥还是引用，没被明文替换');
  assert.ok(after.json.vars.find((v) => v.key === 'S_PASS').isSecret);

  const versions = await api('GET', '/api/components/st/envs/dev/versions');
  assert.equal(versions.json.versions.length, before.json.versions.length + 1,
    '三处改动合成一版，不是三版');
});

await test('差异台：补齐之后状态从「缺变量」变成「同步」', async () => {
  const { json } = await api('GET', '/api/components');
  const dev = json.rows.find((r) => r.slug === 'st' && r.env === 'dev');
  assert.equal(dev.status, 'sync');
  assert.deepEqual(dev.missing, []);
  assert.deepEqual(dev.extra, []);
  assert.deepEqual(dev.changed, []);
});

await test('差异台：密钥补齐只送引用名，不写明文进清单', async () => {
  const { status } = await api('POST', '/api/components/gapsec/envs/dev/fill', {
    base: 'prod',
    add: [{ key: 'G_PASSWORD', ref: 'REDIS_PASSWORD' }],
  });
  assert.equal(status, 200);
  const after = await api('GET', '/api/components/gapsec/envs/dev');
  const p = after.json.vars.find((v) => v.key === 'G_PASSWORD');
  assert.equal(p.isSecret, true);
  assert.equal(p.secretRef, 'REDIS_PASSWORD');
  assert.equal(p.value, null);
});

await test('差异台：基线环境不能自己补自己', async () => {
  const { status } = await api('POST', '/api/components/st/envs/prod/fill', {
    base: 'prod', add: [{ key: 'X', value: '1' }],
  });
  assert.equal(status, 400);
});

// ---------------------------------------------------------------- 上游版本

section('上游版本');

await test('检查上游：没有镜像的实例不参与', async () => {
  await api('POST', '/api/components', { name: 'noimg' });
  await api('PUT', '/api/components/noimg/envs/prod', { vars: [V('X', '1')] });
  const { status, json } = await api('GET', '/api/versions/outdated');
  assert.equal(status, 200);
  assert.equal(json.rows.filter((r) => r.slug === 'noimg').length, 0,
    '没填镜像就查不了上游');
});

await test('检查上游：填了镜像的实例会给出结论（断网也不报错）', async () => {
  await api('PATCH', '/api/components/noimg', { image: 'redis:7.2.5' });
  await api('PATCH', '/api/components/noimg/envs/prod/instance', { version: '7.2.5' });
  const { status, json } = await api('GET', '/api/versions/outdated');
  assert.equal(status, 200);
  const row = json.rows.find((r) => r.slug === 'noimg');
  assert.ok(row, '填了镜像就应该有一行');
  assert.equal(row.current, '7.2.5');
  assert.equal(typeof row.outdated, 'boolean');
  // 断网时 latest 是 null、error 有值，但接口本身要正常返回
  if (!row.latest) assert.ok(row.error, '查不到上游要说明原因');
});

// ---------------------------------------------------------------- 密钥改名

section('密钥改名');

await test('改名：所有引用一起改，旧名字删掉', async () => {
  secrets.set('RN_OLD', 'rename-me');
  await api('POST', '/api/components', { name: 'rn' });
  await api('PUT', '/api/components/rn/envs/prod', {
    vars: [V('RN_PASSWORD', '@secret:RN_OLD')],
  });
  await api('PUT', '/api/components/rn/envs/dev', {
    vars: [V('RN_PASSWORD', '@secret:RN_OLD')],
  });

  const { status, json } = await api('POST', '/api/secrets/rename',
    { from: 'RN_OLD', to: 'RN_NEW' });
  assert.equal(status, 200);
  assert.equal(json.affected.length, 2, '两个环境都要改');

  // 密钥文件里旧名没了，新名在
  assert.equal(secrets.get('RN_OLD'), undefined, '旧名字应该被删掉');
  assert.equal(secrets.get('RN_NEW'), 'rename-me', '新名字的值要原样搬过去');

  // .env 里引用都换了
  for (const env of ['prod', 'dev']) {
    const { json: d } = await api('GET', `/api/components/rn/envs/${env}`);
    const row = d.vars.find((v) => v.key === 'RN_PASSWORD');
    assert.ok(row, `${env} 应该还有这个变量`);
    assert.equal(row.secretRef, 'RN_NEW', `${env} 的引用应该换成新名字`);
  }
});

await test('改名：每个改动的环境都记一版历史', async () => {
  const { json } = await api('GET', '/api/components/rn/envs/prod/versions');
  const last = json.versions[0];
  assert.equal(last.action, 'rename');
  assert.ok(last.summary.includes('RN_OLD') && last.summary.includes('RN_NEW'));
});

await test('改名：ref 名字变了，差异里要看得出来', async () => {
  // 值没变、名字变了 —— 只比值会漏掉这一种
  secrets.set('RN2_A', 'same-value');
  await api('POST', '/api/components', { name: 'rn2' });
  await api('PUT', '/api/components/rn2/envs/prod', { vars: [V('X_PASSWORD', '@secret:RN2_A')] });
  await api('POST', '/api/secrets/rename', { from: 'RN2_A', to: 'RN2_B' });

  const hist = await api('GET', '/api/components/rn2/envs/prod/versions');
  const first = hist.json.versions[hist.json.versions.length - 1];
  const { json: diff } = await api('GET',
    `/api/components/rn2/envs/prod/versions/diff?from=${first.id}&to=${hist.json.versions[0].id}`);
  const row = diff.rows.find((r) => r.key === 'X_PASSWORD');
  assert.ok(row, '差异里要有这个变量');
  assert.equal(row.diff, true, 'ref 名字变了要算改动');
});

await test('改名：新名字已存在时要拒绝', async () => {
  secrets.set('RN_DUP', 'a');
  secrets.set('RN_DUP2', 'b');
  const { status } = await api('POST', '/api/secrets/rename',
    { from: 'RN_DUP', to: 'RN_DUP2' });
  assert.equal(status, 409);
  assert.equal(secrets.get('RN_DUP'), 'a', '失败的改名不能动原值');
});

await test('改名：不存在的密钥要报错', async () => {
  const { status } = await api('POST', '/api/secrets/rename',
    { from: 'RN_NOPE', to: 'RN_WHATEVER' });
  assert.equal(status, 404);
});

await test('改名预览：列出受影响的引用', async () => {
  const { json } = await api('GET', '/api/secrets/rename/preview?from=RN_NEW');
  assert.ok(json.exists);
  assert.equal(json.count, 2);
  assert.ok(json.places.every((p) => p.key === 'RN_PASSWORD'));
});

// ---------------------------------------------------------------- 覆盖矩阵

section('覆盖矩阵');

await test('矩阵：按角色把变量归类', async () => {
  await api('POST', '/api/components', { name: 'mx' });
  await api('PUT', '/api/components/mx/envs/prod', {
    vars: [V('MX_HOST', '10.0.0.1'), V('MX_PORT', '3306'),
      V('MX_USER', 'root'), V('MX_PASSWORD', '@secret:MX_PW')],
  });
  const { json } = await api('GET', '/api/matrix');
  const comp = json.components.find((c) => c.slug === 'mx');
  assert.ok(comp, '矩阵里要有 mx');
  const cell = comp.cells.prod;
  assert.deepEqual(cell.roles.host, ['MX_HOST']);
  assert.deepEqual(cell.roles.port, ['MX_PORT']);
  assert.deepEqual(cell.roles.user, ['MX_USER']);
  assert.deepEqual(cell.roles.password, ['MX_PASSWORD']);
  assert.deepEqual(cell.gaps, [], '四样都齐了就没有缺口');
});

await test('矩阵：缺密码要算成缺口', async () => {
  await api('POST', '/api/components', { name: 'mxgap' });
  await api('PUT', '/api/components/mxgap/envs/prod', {
    vars: [V('MXGAP_HOST', '10.0.0.2'), V('MXGAP_USER', 'root')],
  });
  const { json } = await api('GET', '/api/matrix');
  const comp = json.components.find((c) => c.slug === 'mxgap');
  const cell = comp.cells.prod;
  assert.ok(cell.gaps.includes('password'), '缺密码要算缺口');
  assert.ok(!cell.gaps.includes('port'), '缺端口不算缺口（端口有默认值）');
  const gap = json.gaps.find((g) => g.slug === 'mxgap');
  assert.ok(gap, '缺口清单里要有它');
  assert.equal(gap.role, 'password');
});

await test('矩阵：后缀匹配，不把 HOST_COUNT / PASSWORD_POLICY 当成角色', async () => {
  await api('POST', '/api/components', { name: 'mxtrap' });
  await api('PUT', '/api/components/mxtrap/envs/prod', {
    vars: [V('HOST_COUNT', 'x'), V('PASSWORD_POLICY', 'y'), V('COMPASS_HOST', 'z')],
  });
  const { json } = await api('GET', '/api/matrix');
  const comp = json.components.find((c) => c.slug === 'mxtrap');
  const cell = comp.cells.prod;
  assert.ok(!cell.roles.host.includes('HOST_COUNT'), 'HOST 在前面，不算地址');
  assert.ok(!cell.roles.password.includes('PASSWORD_POLICY'), '策略不是密码');
  assert.ok(cell.roles.host.includes('COMPASS_HOST'), '以 _HOST 结尾就是地址变量');
});

await test('矩阵：响应里绝不含明文', async () => {
  secrets.set('MX_PW', 'matrix-plain-value');
  await api('POST', '/api/components', { name: 'mxsec' });
  await api('PUT', '/api/components/mxsec/envs/prod', {
    vars: [V('MXSEC_HOST', 'h'), V('MXSEC_PASSWORD', '@secret:MX_PW')],
  });
  const { json } = await api('GET', '/api/matrix');
  assert.ok(!JSON.stringify(json).includes('matrix-plain-value'), '矩阵不能带出密钥明文');
});

// ---------------------------------------------------------------- 时间轴

section('时间轴');

await test('时间轴：所有组件的版本摊成一条线', async () => {
  await api('POST', '/api/components', { name: 'tl' });
  await api('PUT', '/api/components/tl/envs/prod', { vars: [V('TL_HOST', '1.1.1.1')] });
  await api('PUT', '/api/components/tl/envs/prod', { vars: [V('TL_HOST', '2.2.2.2'), V('TL_PORT', '80')] });
  await api('POST', '/api/components', { name: 'tl2' });
  await api('PUT', '/api/components/tl2/envs/dev', { vars: [V('X', '1')] });

  const { status, json } = await api('GET', '/api/timeline');
  assert.equal(status, 200);
  assert.ok(json.lanes.length >= 2, '每个组件×环境一条泳道');
  const lane = json.lanes.find((l) => l.slug === 'tl' && l.env === 'prod');
  assert.ok(lane, '应该有 tl/prod 这条泳道');
  assert.equal(lane.versions.length, 2, 'tl/prod 记了两版');
  assert.ok(json.events.length >= 3, '事件流里有全部版本');
  // 事件必须按时间升序
  const times = json.events.map((e) => e.at);
  assert.deepEqual(times, [...times].sort(), '事件流要按时间排序');
});

await test('时间轴：某个时刻的仓库状态', async () => {
  const { json } = await api('GET', '/api/timeline');
  const lane = json.lanes.find((l) => l.slug === 'tl' && l.env === 'prod');
  const v1 = lane.versions[0];
  const v2 = lane.versions[lane.versions.length - 1];

  // 恰好在 v1 那一刻：应该是 v1
  const at1 = await api('GET', '/api/timeline/state?at=' + encodeURIComponent(v1.at));
  const s1 = at1.json.lanes.find((l) => l.slug === 'tl' && l.env === 'prod');
  assert.equal(s1.versionId, v1.id, '那一刻应该是第一版');

  // 晚于所有版本：应该是最后一版
  const at2 = await api('GET', '/api/timeline/state?at=' + encodeURIComponent('2099-01-01T00:00:00.000Z'));
  const s2 = at2.json.lanes.find((l) => l.slug === 'tl' && l.env === 'prod');
  assert.equal(s2.versionId, v2.id, '很久以后应该是最后一版');

  // 早于任何版本：那时候它还不存在
  const at0 = await api('GET', '/api/timeline/state?at=' + encodeURIComponent('2000-01-01T00:00:00.000Z'));
  const s0 = at0.json.lanes.find((l) => l.slug === 'tl' && l.env === 'prod');
  assert.equal(s0.versionId, null, '那时候还没有这个组件');
  assert.equal(s0.existed, false);
});

await test('时间轴：缺 at 参数要报错', async () => {
  const { status } = await api('GET', '/api/timeline/state');
  assert.equal(status, 400);
});

await test('时间轴：两个时刻之间的全仓库差异', async () => {
  await api('POST', '/api/components', { name: 'tld' });
  await api('PUT', '/api/components/tld/envs/prod', { vars: [V('TLD_HOST', '1.1.1.1')] });
  const hist = await api('GET', '/api/components/tld/envs/prod/versions');
  const v1 = hist.json.versions[hist.json.versions.length - 1];  // 最早的一版
  await api('PUT', '/api/components/tld/envs/prod',
    { vars: [V('TLD_HOST', '2.2.2.2'), V('TLD_USER', 'root')] });

  const { status, json } = await api('GET',
    `/api/timeline/diff?from=${encodeURIComponent(v1.at)}&to=${encodeURIComponent('2099-01-01T00:00:00.000Z')}`);
  assert.equal(status, 200);
  const lane = json.lanes.find((l) => l.slug === 'tld');
  assert.ok(lane, '差异里要有 tld 这条泳道');
  const host = lane.rows.find((r) => r.key === 'TLD_HOST');
  assert.equal(host.kind, 'change');
  assert.equal(host.from, '1.1.1.1');
  assert.equal(host.to, '2.2.2.2');
  const user = lane.rows.find((r) => r.key === 'TLD_USER');
  assert.equal(user.kind, 'add');
  assert.ok(json.totals.changed >= 1);
});

await test('时间轴：差异里绝不含明文', async () => {
  secrets.set('TLD_PW', 'tl-diff-plain-value');
  await api('POST', '/api/components', { name: 'tlds' });
  await api('PUT', '/api/components/tlds/envs/prod', {
    vars: [V('TLDS_PASSWORD', '@secret:TLD_PW')],
  });
  const hist = await api('GET', '/api/components/tlds/envs/prod/versions');
  const v1 = hist.json.versions[hist.json.versions.length - 1];
  const { json } = await api('GET',
    `/api/timeline/diff?from=${encodeURIComponent(v1.at)}&to=${encodeURIComponent('2099-01-01T00:00:00.000Z')}`);
  assert.ok(!JSON.stringify(json).includes('tl-diff-plain-value'), '差异不能带出密钥明文');
});

await test('时间轴：响应里绝不含明文', async () => {
  secrets.set('TLSEC_PW', 'super-secret-value');
  await api('POST', '/api/components', { name: 'tlsec' });
  await api('PUT', '/api/components/tlsec/envs/prod', {
    vars: [V('TLSEC_PASSWORD', '@secret:TLSEC_PW')],
  });
  const { json } = await api('GET', '/api/timeline');
  const raw = JSON.stringify(json);
  assert.ok(!raw.includes('super-secret-value'), '时间轴不能带出密钥明文');
});

// ---------------------------------------------------------------- 语义搜索

section('语义搜索');

await test('解析：意图词变成角色过滤', () => {
  // 光秃秃的「prod」要靠上下文才知道是环境名
  const q = parseQuery('所有 prod 的密码', { envs: ['prod', 'dev'] });
  assert.deepEqual(q.roles, ['password']);
  assert.deepEqual(q.fields.envs, ['prod']);
  assert.equal(q.terms.length, 0, '「所有」「的」应该被丢掉');
});

await test('解析：账号是 user 角色，MySQL 是自由词', () => {
  const q = parseQuery('所有 MySQL 账号');
  assert.deepEqual(q.roles, ['user']);
  assert.deepEqual(q.terms, ['mysql']);
});

await test('解析：显式字段 env:dev / type:db', () => {
  const q = parseQuery('env:dev type:db');
  assert.deepEqual(q.fields.envs, ['dev']);
  assert.deepEqual(q.fields.types, ['db']);
});

await test('解析：复用和悬空是修饰词', () => {
  assert.deepEqual(parseQuery('复用的密码').flags, ['reuse']);
  assert.deepEqual(parseQuery('悬空的密钥').flags, ['dangling']);
});

await test('角色判断：变量名扮演什么角色', () => {
  assert.equal(roleOfKey('REDIS_HOST'), 'host');
  assert.equal(roleOfKey('REDIS_PORT'), 'port');
  assert.equal(roleOfKey('MYSQL_USER'), 'user');
  assert.equal(roleOfKey('MYSQL_PASSWORD'), 'password');
  assert.equal(roleOfKey('REDIS_MAXMEMORY'), null);
});

await test('过滤：角色 + 自由词 同时生效', () => {
  const items = [
    { key: 'MYSQL_USER', component: 'mysql', env: 'prod', role: 'user' },
    { key: 'MYSQL_PASSWORD', component: 'mysql', env: 'prod', role: 'password' },
    { key: 'REDIS_USER', component: 'redis', env: 'prod', role: 'user' },
    { key: 'MYSQL_USER', component: 'mysql', env: 'dev', role: 'user' },
  ];
  const hits = applyQuery({
    query: parseQuery('MySQL 账号'),
    items,
  });
  assert.deepEqual(hits.map((h) => `${h.component}/${h.env}/${h.key}`), [
    'mysql/prod/MYSQL_USER', 'mysql/dev/MYSQL_USER',
  ]);
});

await test('解析：搜完整变量名时不能把它当成角色词', () => {
  // REDIS_PASSWORD 里含 password，但用户要的是这一个变量，不是「所有密码」
  const q = parseQuery('REDIS_PASSWORD');
  assert.deepEqual(q.roles, [], '完整变量名不该被当成角色');
  assert.deepEqual(q.terms, ['redis_password']);
  // 而单独一个 password 就是角色
  assert.deepEqual(parseQuery('password').roles, ['password']);
});

await test('过滤：修饰词真的在过滤（曾经写成内层 continue，等于没过滤）', () => {
  const items = [
    { key: 'A_PASSWORD', role: 'password' },
    { key: 'B_PASSWORD', role: 'password' },
  ];
  const hits = applyQuery({
    query: parseQuery('复用的密码'),
    items,
    flags: { reusedKeys: new Set(['A_PASSWORD']) },
  });
  assert.deepEqual(hits.map((h) => h.key), ['A_PASSWORD']);
});

await test('API：搜「所有 prod 的密码」只给 prod 的密码', async () => {
  await api('POST', '/api/components', { name: 'sem' });
  await api('PUT', '/api/components/sem/envs/prod', {
    vars: [V('SEM_HOST', '10.0.0.1'), V('SEM_USER', 'app'), V('SEM_PASSWORD', '@secret:SEM_PW')],
  });
  await api('PUT', '/api/components/sem/envs/dev', {
    vars: [V('SEM_HOST', '127.0.0.1'), V('SEM_USER', 'app'), V('SEM_PASSWORD', '@secret:SEM_PW')],
  });
  const { status, json } = await api('GET', '/api/search?q=' + encodeURIComponent('所有 prod 的密码'));
  assert.equal(status, 200);
  const keys = json.vars.map((v) => `${v.component}/${v.env}/${v.key}`);
  assert.ok(keys.includes('sem/prod/SEM_PASSWORD'));
  assert.ok(!keys.includes('sem/dev/SEM_PASSWORD'), 'dev 的不该混进来');
  assert.ok(!keys.some((k) => k.endsWith('SEM_HOST')), '地址不该混进来');
  assert.ok(!JSON.stringify(json).includes('SEM_PW_VALUE'), '不该有明文');
});

await test('API：搜「悬空的密钥」能找出引用了不存在的密钥', async () => {
  // 先把 SEM_PW 这个密钥真的建出来（这样它就不是悬空的）
  await api('PATCH', '/api/components/sem/envs/prod', {
    key: 'SEM_PASSWORD', value: 'real-pw', secret: true, secretRef: 'SEM_PW',
  });
  // 悬空引用只能靠「.env 里写了引用、但密钥文件里没有」造出来 ——
  // 走接口写密钥的话，接口会顺手把密钥建出来，那就不是悬空了。
  const compDir = path.join(config.storeDir, 'sem');
  fs.mkdirSync(path.join(compDir, 'envs'), { recursive: true });
  fs.writeFileSync(path.join(compDir, 'envs', 'prod.env'),
    'SEM_HOST=10.0.0.1\nSEM_PASSWORD=@secret:SEM_PW\nSEM_DANGLING_SECRET=@secret:NO_SUCH_SECRET\n');
  const { json } = await api('GET', '/api/search?q=' + encodeURIComponent('悬空的密钥'));
  const keys = json.vars.map((v) => v.key);
  assert.ok(keys.includes('SEM_DANGLING_SECRET'), `应该找到悬空引用，实际: ${keys.join(',')}`);
  assert.ok(!keys.includes('SEM_PASSWORD'), '正常的不该被当成悬空');
});

await test('API：搜「所有 MySQL 账号」按组件名过滤', async () => {
  await api('POST', '/api/components', { name: 'mysql' });
  await api('PUT', '/api/components/mysql/envs/prod', {
    vars: [V('MYSQL_USER', 'root'), V('MYSQL_PASSWORD', '@secret:MYSQL_PW')],
  });
  const { json } = await api('GET', '/api/search?q=' + encodeURIComponent('所有 MySQL 账号'));
  const keys = json.vars.map((v) => v.key);
  assert.ok(keys.includes('MYSQL_USER'));
  assert.ok(!keys.includes('SEM_USER'), '别的组件的账号不该混进来');
});

await test('API：搜完整变量名只给那一个变量', async () => {
  const { json } = await api('GET', '/api/search?q=' + encodeURIComponent('SEM_HOST'));
  const keys = json.vars.map((v) => v.key);
  assert.ok(keys.includes('SEM_HOST'));
  assert.ok(!keys.includes('SEM_PASSWORD'), '密码不该被拖进来');
  assert.ok(!keys.includes('SEM_USER'), '账号不该被拖进来');
});

// ---------------------------------------------------------------- 变量生命线

section('变量生命线：一个变量的出生、变化、消失');

/** 从生命线响应里挑一条泳道（组件 × 环境）。 */
function laneOf(json, slug, env) {
  return json.lanes.find((l) => l.slug === slug && l.env === env);
}

await test('生命线：先搭两个组件、三个环境', async () => {
  await api('POST', '/api/components', { name: 'llbase' });
  await api('PUT', '/api/components/llbase/envs/prod', {
    vars: [V('LLBASE_HOST', '10.0.0.1'), V('LLBASE_PORT', '8080')],
  });
  await api('PUT', '/api/components/llbase/envs/dev', {
    vars: [V('LLBASE_HOST', '127.0.0.1'), V('LLBASE_PORT', '8080')],
  });

  // 密钥变量：值进密钥后端，env 里只留引用
  secrets.set('LLROT_PW', 'llrot-pw-1');
  await api('POST', '/api/components', { name: 'llrot' });
  await api('PUT', '/api/components/llrot/envs/prod', {
    vars: [V('LLROT_HOST', '10.2.0.1'), { key: 'LLROT_PASSWORD', value: '@secret:LLROT_PW' }],
  });

  const { status, json } = await api('GET', '/api/components/llrot/envs/prod');
  assert.equal(status, 200);
  assert.equal(json.vars.find((v) => v.key === 'LLROT_PASSWORD').secretRef, 'LLROT_PW');
  assert.equal(secrets.get('LLROT_PW'), 'llrot-pw-1');
});

await test('生命线清单：变量名、出现在几个实例、是不是密钥', async () => {
  const { status, json } = await api('GET', '/api/lifeline/keys');
  assert.equal(status, 200);
  assert.ok(Array.isArray(json.keys));
  assert.equal(json.truncated, json.total > 300, '截断标记要跟总数对上');

  const byKey = Object.fromEntries(json.keys.map((k) => [k.key, k]));
  assert.ok(byKey.LLBASE_HOST, '清单里要有 LLBASE_HOST');
  assert.equal(byKey.LLBASE_HOST.instances, 2, 'prod + dev 两个实例');
  assert.equal(byKey.LLBASE_HOST.components, 1);
  assert.equal(byKey.LLBASE_HOST.envs, 2);
  assert.equal(byKey.LLBASE_HOST.secret, false, '明文变量不是密钥');

  assert.equal(byKey.LLROT_PASSWORD.instances, 1);
  assert.equal(byKey.LLROT_PASSWORD.components, 1);
  assert.equal(byKey.LLROT_PASSWORD.secret, true, '引用了密钥就算密钥变量');

  // 老组件也算进去 —— 清单是全仓库的
  assert.equal(byKey.REDIS_PASSWORD.instances, 2);
  assert.equal(byKey.REDIS_PASSWORD.secret, true);
});

await test('生命线清单：?q= 能按变量名过滤', async () => {
  const { status, json } = await api('GET', '/api/lifeline/keys?q=llbase');
  assert.equal(status, 200);
  assert.equal(json.total, 2);
  assert.deepEqual(json.keys.map((k) => k.key).sort(), ['LLBASE_HOST', 'LLBASE_PORT']);

  const one = await api('GET', '/api/lifeline/keys?q=LLBASE_HOST');
  assert.equal(one.json.total, 1);
  assert.equal(one.json.keys[0].key, 'LLBASE_HOST');

  const none = await api('GET', '/api/lifeline/keys?q=根本没有这个变量');
  assert.equal(none.json.total, 0);
  assert.deepEqual(none.json.keys, []);
});

await test('生命线：变量的出生是一条 add 事件，指向第一版', async () => {
  const { status, json } = await api('GET', '/api/lifeline/LLBASE_HOST');
  assert.equal(status, 200);
  assert.equal(json.key, 'LLBASE_HOST');

  const lane = laneOf(json, 'llbase', 'prod');
  assert.ok(lane, 'llbase/prod 这条泳道要在');
  assert.equal(lane.present, true);
  assert.equal(lane.isSecret, false);
  assert.equal(lane.value, '10.0.0.1');
  assert.equal(lane.slug, 'llbase');
  assert.equal(lane.env, 'prod');
  assert.equal(lane.versions, 1);
  assert.equal(lane.scanned, 1);
  assert.equal(lane.truncated, false);

  const add = lane.events.find((e) => e.op === 'add');
  assert.ok(add, '要有 add 事件，实际: ' + JSON.stringify(lane.events.map((e) => e.op)));
  assert.equal(add.version, 'v1', '出生就在第一版');
  assert.equal(add.live, false);
  assert.ok(add.at, '进了历史的事件要有时间');

  // 时间要跟版本列表里那一版对得上
  const vers = await api('GET', '/api/components/llbase/envs/prod/versions');
  const v1 = vers.json.versions.find((v) => v.id === 'v1');
  assert.ok(v1);
  assert.equal(add.at, v1.at);
  assert.equal(lane.firstSeen, v1.at);
});

await test('生命线：改值是一条 set 事件，from/to 是新旧明文', async () => {
  await api('PATCH', '/api/components/llbase/envs/prod', { key: 'LLBASE_HOST', value: '10.0.0.9' });

  const { json } = await api('GET', '/api/lifeline/LLBASE_HOST');
  const lane = laneOf(json, 'llbase', 'prod');
  const set = lane.events.find((e) => e.op === 'set');
  assert.ok(set, '要有 set 事件，实际: ' + JSON.stringify(lane.events.map((e) => e.op)));
  assert.equal(set.version, 'v2');
  assert.equal(set.live, false);
  assert.equal(set.from, '10.0.0.1');
  assert.equal(set.to, '10.0.0.9');
  assert.equal(set.isSecret, false);
  assert.equal(set.rotated, false, '明文改值不是轮换');
  assert.equal(set.fromRef, null);
  assert.equal(set.toRef, null);

  // 当前值也跟着变
  assert.equal(lane.value, '10.0.0.9');
  const vers = await api('GET', '/api/components/llbase/envs/prod/versions');
  const v2 = vers.json.versions.find((v) => v.id === 'v2');
  assert.equal(set.at, v2.at);
  assert.equal(lane.lastChange, v2.at);

  // 另一个实例没动过 → 它只有一条 add
  const dev = laneOf(json, 'llbase', 'dev');
  assert.deepEqual(dev.events.map((e) => e.op), ['add']);
  assert.equal(json.summary.changes, 1, '整个仓库里这个变量只改过一次');
  assert.equal(json.summary.rotations, 0);
});

await test('生命线：删掉变量是一条 del 事件', async () => {
  await api('DELETE', '/api/components/llbase/envs/dev/vars/LLBASE_PORT');

  const { json } = await api('GET', '/api/lifeline/LLBASE_PORT');
  const lane = laneOf(json, 'llbase', 'dev');
  assert.ok(lane);
  assert.equal(lane.present, false, '现在这个实例里已经没有了');
  assert.deepEqual(lane.events.map((e) => e.op), ['add', 'del'], '先出生，后消失');

  const del = lane.events[1];
  assert.equal(del.version, 'v2');
  assert.equal(del.live, false);
  assert.equal(del.from, '8080', '删之前那个值还在');
  assert.equal(del.to, null);
  assert.ok(del.at);
});

await test('生命线：删干净的变量，历史上还能看到 del', async () => {
  await api('POST', '/api/components', { name: 'lldel' });
  await api('PUT', '/api/components/lldel/envs/prod', { vars: [V('LLDEL_ONLY', 'x')] });
  await api('DELETE', '/api/components/lldel/envs/prod/vars/LLDEL_ONLY');

  const { status, json } = await api('GET', '/api/lifeline/LLDEL_ONLY');
  assert.equal(status, 200);
  const lane = laneOf(json, 'lldel', 'prod');
  assert.ok(lane);
  assert.equal(lane.present, false);
  assert.deepEqual(lane.events.map((e) => e.op), ['add', 'del']);
  assert.equal(lane.events[0].version, 'v1');
  assert.equal(lane.events[1].version, 'v2');

  // 清单里**仍然查得到**它 —— 只是标成「已删除」。
  // 「这个变量我以前配过，什么时候删的？」这个问题，
  // 得先能搜到名字才答得上来，所以清单不能只列现存的。
  const keys = await api('GET', '/api/lifeline/keys?q=LLDEL_ONLY');
  assert.equal(keys.json.total, 1);
  assert.equal(keys.json.keys[0].key, 'LLDEL_ONLY');
  assert.equal(keys.json.keys[0].instances, 0);
  assert.equal(keys.json.keys[0].gone, true);
});

await test('生命线：密码轮换是一条 rotate 事件（.env 那行没变，真实值变了）', async () => {
  // 先把密钥真的换成一个新值 —— .env 里那行一个字都没动
  secrets.set('LLROT_PW', 'llrot-pw-2');
  assert.equal(secrets.get('LLROT_PW'), 'llrot-pw-2');
  // 再改一次环境 → 记一版，secrets-history 里存下这一刻的密码
  await api('PATCH', '/api/components/llrot/envs/prod', { key: 'LLROT_HOST', value: '10.2.0.2' });

  const { status, json, text } = await api('GET', '/api/lifeline/LLROT_PASSWORD');
  assert.equal(status, 200);
  const lane = laneOf(json, 'llrot', 'prod');
  assert.ok(lane);
  assert.equal(lane.isSecret, true);
  assert.equal(lane.secretRef, 'LLROT_PW');
  assert.equal(lane.value, null, '密钥不给明文');
  assert.equal(lane.groupResolved, true, '这个密钥解算得出来');

  const rot = lane.events.find((e) => e.op === 'rotate');
  assert.ok(rot, '要有 rotate 事件，实际: ' + JSON.stringify(lane.events.map((e) => e.op)));
  assert.equal(rot.version, 'v2');
  assert.equal(rot.live, false);
  assert.equal(rot.rotated, true);
  assert.equal(rot.fromRef, 'LLROT_PW');
  assert.equal(rot.toRef, 'LLROT_PW', '引用名没变 —— 变的是它背后的真实密码');
  assert.equal(rot.from, null, '密钥不给明文');
  assert.equal(rot.to, null);
  assert.equal(rot.isSecret, true);
  assert.equal(json.summary.rotations, 1);
  assert.equal(json.summary.changes, 1);

  // 轮换的两个真实密码都不能出现在响应里
  assert.ok(!text.includes('llrot-pw-1'));
  assert.ok(!text.includes('llrot-pw-2'));
});

await test('生命线：同名变量在两个实例里值不同 → 分组号不同', async () => {
  await api('POST', '/api/components', { name: 'lldiv' });
  await api('PUT', '/api/components/lldiv/envs/prod', { vars: [V('LLDIV_VALUE', 'aaa')] });
  await api('PUT', '/api/components/lldiv/envs/dev', { vars: [V('LLDIV_VALUE', 'bbb')] });

  const { status, json } = await api('GET', '/api/lifeline/LLDIV_VALUE');
  assert.equal(status, 200);
  const rows = json.now.filter((r) => r.present);
  assert.equal(rows.length, 2, '这个变量只在两个实例里存在');
  const prod = rows.find((r) => r.slug === 'lldiv' && r.env === 'prod');
  const dev = rows.find((r) => r.slug === 'lldiv' && r.env === 'dev');
  assert.equal(prod.value, 'aaa');
  assert.equal(dev.value, 'bbb');
  assert.equal(typeof prod.group, 'number');
  assert.notEqual(prod.group, dev.group, '值不同 → 分组号必须不同');

  assert.equal(json.summary.groups, 2, '两个实例 = 两个值 = 两组');
  assert.equal(json.summary.present, 2);
  assert.equal(json.groups, 2);
  // 同一个组件的 dev 和 prod 值不一样是**正常**的 —— 不该报成冲突
  assert.equal(json.summary.divergent, false, 'dev 本来就该跟 prod 不一样');
  assert.deepEqual(json.summary.clashes, []);
});

await test('生命线：同一个环境里两个组件撞名且值不同 → 报成冲突', async () => {
  await api('POST', '/api/components', { name: 'llclash-a' });
  await api('PUT', '/api/components/llclash-a/envs/prod', { vars: [V('LLCLASH_VALUE', 'x')] });
  await api('POST', '/api/components', { name: 'llclash-b' });
  await api('PUT', '/api/components/llclash-b/envs/prod', { vars: [V('LLCLASH_VALUE', 'y')] });

  const { status, json } = await api('GET', '/api/lifeline/LLCLASH_VALUE');
  assert.equal(status, 200);
  const rows = json.now.filter((r) => r.present);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].group, rows[1].group, '同一个环境里值不同 → 分组号不同');

  assert.equal(json.summary.groups, 2);
  assert.equal(json.summary.divergent, true, '跨组件撞名要报出来');
  assert.equal(json.summary.clashes.length, 1);
  const clash = json.summary.clashes[0];
  assert.equal(clash.env, 'prod');
  assert.equal(clash.groups, 2);
  const slugs = clash.components.map((c) => c.slug).sort();
  assert.deepEqual(slugs, ['llclash-a', 'llclash-b']);
});

await test('生命线：只在部分实例里有的变量，别的实例标成缺失', async () => {
  const { json } = await api('GET', '/api/lifeline/LLBASE_PORT');
  const prod = json.now.find((r) => r.slug === 'llbase' && r.env === 'prod');
  const dev = json.now.find((r) => r.slug === 'llbase' && r.env === 'dev');
  assert.equal(prod.present, true);
  assert.equal(prod.value, '8080');
  assert.equal(dev.present, false, 'dev 里已经被删了');
  assert.equal(dev.value, null);
  assert.equal(dev.group, null);

  // 计数要跟 now 里的行数对得上
  assert.equal(json.summary.present, json.now.filter((r) => r.present).length);
  assert.equal(json.summary.absent, json.now.filter((r) => !r.present).length);
  assert.equal(json.summary.absent, json.summary.lanes - json.summary.present);
});

await test('生命线：查一个根本不存在的变量不会崩', async () => {
  const { status, json } = await api('GET', '/api/lifeline/NO_SUCH_VARIABLE_XYZ');
  assert.equal(status, 200);
  assert.equal(json.key, 'NO_SUCH_VARIABLE_XYZ');
  assert.ok(json.lanes.length > 0, '其它实例的泳道还是要给出来');
  assert.ok(json.lanes.every((l) => l.present === false));
  assert.ok(json.lanes.every((l) => l.events.length === 0));
  assert.equal(json.summary.present, 0);
  assert.equal(json.summary.events, 0);
  assert.equal(json.summary.changes, 0);
  assert.equal(json.summary.rotations, 0);
  assert.equal(json.summary.groups, 0);
  assert.equal(json.summary.divergent, false);
  assert.equal(json.now.filter((r) => r.present).length, 0);
});

await test('生命线：直接改磁盘上的 .env → live 事件（还没进历史）', async () => {
  await api('POST', '/api/components', { name: 'lllive' });
  await api('PUT', '/api/components/lllive/envs/prod', { vars: [V('LLLIVE_A', '1')] });

  // 绕过接口，直接改文件
  fs.writeFileSync(store.get('lllive').envPath('prod'), 'LLLIVE_A=9\nLLLIVE_B=2\n');

  const { json } = await api('GET', '/api/lifeline/LLLIVE_A');
  const lane = laneOf(json, 'lllive', 'prod');
  assert.ok(lane);
  const live = lane.events.find((e) => e.live);
  assert.ok(live, '要有 live 事件，实际: ' + JSON.stringify(lane.events));
  assert.equal(live.at, null, '还没进历史 → 没有时间');
  assert.equal(live.version, null);
  assert.equal(live.op, 'set');
  assert.equal(live.from, '1');
  assert.equal(live.to, '9');
  assert.equal(live.action, 'live');
  assert.equal(lane.value, '9', '当前值读的是磁盘上的');

  // 直接加出来的新变量 → live 的 add
  const born = await api('GET', '/api/lifeline/LLLIVE_B');
  const lane2 = laneOf(born.json, 'lllive', 'prod');
  const liveAdd = lane2.events.find((e) => e.live);
  assert.ok(liveAdd, '新加的变量也要有 live 事件');
  assert.equal(liveAdd.op, 'add');
  assert.equal(liveAdd.to, '2');
  assert.equal(liveAdd.at, null);
});

await test('生命线：响应里绝不含密钥明文', async () => {
  const list = await api('GET', '/api/lifeline/keys');
  assert.ok(!list.text.includes('s3cr3t-redis-pw'));
  assert.ok(!list.text.includes('another-secret'));

  for (const key of ['LLROT_PASSWORD', 'REDIS_PASSWORD', 'CRED_PASSWORD']) {
    const { text } = await api('GET', `/api/lifeline/${key}`);
    assert.ok(!text.includes('s3cr3t-redis-pw'), `${key} 响应里不能有密钥明文`);
    assert.ok(!text.includes('another-secret'), `${key} 响应里不能有密钥明文`);
    assert.ok(!text.includes('brand-new-pw'), `${key} 响应里不能有密钥明文`);
    assert.ok(!text.includes('llrot-pw-1'), `${key} 响应里不能有密钥明文`);
    assert.ok(!text.includes('llrot-pw-2'), `${key} 响应里不能有密钥明文`);
    assert.ok(!text.includes('cred-pw-1'), `${key} 响应里不能有密钥明文`);
  }
});


// ---------------------------------------------------------------- 变量矩阵

section('变量矩阵：所有变量 × 所有环境');

/**
 * 矩阵这一套最容易搞错的地方是**分母**。
 *
 * 朴素做法是「这个环境里存在几个组件」—— 那是错的：
 *   `MYSQL_HOST` 在 dev 只有 MySQL 有，Redis 压根不该有它。
 *   按朴素分母算，dev 那一格就是「一部分有」，整张矩阵全是黄格子。
 *
 * 正确的分母是「**这个变量的归属组件**」：
 *   归属组件 = 至少在某一个环境里有这个变量的组件。
 *   某个环境 E 的分母 = 归属组件里**恰好有 E 这个环境**的那些。
 *
 * 所以下面这组组件是精心摆的：
 *   vmown   (dev, prod)  —— 变量的主人
 *   vmother (prod)       —— 有 prod，但压根不归它管
 *   vmpair  (dev, prod)
 *   vmpair2 (dev, prod)
 *   vmsec   (dev, prod)
 *   vmstage (qa)         —— 独占一个谁都没有的环境
 */

/** 从矩阵响应里挑一行（一个变量）。 */
function matrixRow(json, key) {
  return json.rows.find((r) => r.key === key);
}

/** 造一个组件：名字 + 类型 + 各环境的变量表。 */
async function mkComp(name, type, envs) {
  const c = await api('POST', '/api/components', { name, type });
  assert.equal(c.status, 200);
  for (const [env, vars] of Object.entries(envs)) {
    const r = await api('PUT', `/api/components/${name}/envs/${env}`, { vars });
    assert.equal(r.status, 200, `${name}/${env} 写不进去`);
  }
}

await test('矩阵：搭几个组件 —— 变量归谁，决定了谁算缺口', async () => {
  secrets.set('VMM_PW', 'vmm-plain-pw-1');

  // 变量的主人：有 dev 和 prod，但只在 dev 上配了 VMM_DEVONLY
  await mkComp('vmown', 'db', {
    dev: [V('VMM_DEVONLY', '1'), V('VMM_BOTH', 'vm-both-plain'), V('VMM_PAIR', '100')],
    prod: [V('VMM_BOTH', 'vm-both-plain')],
  });

  // 有 prod，但没有 dev —— 它不归 VMM_DEVONLY 管
  await mkComp('vmother', 'cache', {
    prod: [V('VMM_BOTH', 'vm-both-plain'), V('VMM_ONLY', 'vm-only-plain')],
  });

  // 两个组件在 dev/prod 上都有 VMM_SHARED，但值各不相同
  await mkComp('vmpair', 'db', {
    dev: [V('VMM_PAIR', '200'), { key: 'VMM_SECRET', value: '@secret:VMM_PW' }, V('VMM_SHARED', 'pair-dev')],
    prod: [V('VMM_PAIR', '300'), V('VMM_SHARED', 'pair-prod')],
  });
  await mkComp('vmpair2', 'db', {
    dev: [V('VMM_PAIR', '400'), V('VMM_SHARED', 'pair2-dev')],
    prod: [V('VMM_PAIR', '500'), V('VMM_SHARED', 'pair2-prod')],
  });

  // 密钥
  await mkComp('vmsec', 'mq', {
    dev: [{ key: 'VMM_SECRET', value: '@secret:VMM_PW' }, { key: 'VMM_SECSHARED', value: '@secret:VMM_PW' }],
    prod: [{ key: 'VMM_SECSHARED', value: '@secret:VMM_PW' }],
  });

  // 独占一个别人都没有的环境
  await mkComp('vmstage', 'web', {
    qa: [V('VMM_STAGEONLY', 'vm-stage-plain')],
  });

  // 「到处都齐、但同时有缺口」的变量 ——
  // 只有这种变量才能把 summary.everywhere 的两种算法区分开：
  //   gaps === 0 && envs === 全部环境数   vs   envs === 全部环境数
  // vmall2 在**每一个**环境里都配了 VMM_EVERYWHERE（所以它到处都出现），
  // vmpart2 有 dev/prod —— 但只在 dev 配了 VMM_EVERYWHERE，
  // 所以它在 prod 上是**真缺口**（它既然是归属组件，就归它管）。
  const base = await api('GET', '/api/varmatrix');
  await mkComp('vmall2', 'web', Object.fromEntries(
    base.json.envs.map((e) => [e, [V('VMM_EVERYWHERE', 'vm-everywhere-plain')]])));
  await mkComp('vmpart2', 'web', {
    dev: [V('VMP2_MARK', 'vm-part2-plain'), V('VMM_EVERYWHERE', 'vm-everywhere-plain')],
    prod: [V('VMP2_MARK', 'vm-part2-plain')],
  });

  const { status, json } = await api('GET', '/api/varmatrix');
  assert.equal(status, 200);
  const own = json.components.find((c) => c.slug === 'vmown');
  const other = json.components.find((c) => c.slug === 'vmother');
  assert.deepEqual(own.envs, ['dev', 'prod']);
  assert.deepEqual(other.envs, ['prod'], 'vmother 压根没有 dev');
  assert.equal(own.type, 'db');
  assert.equal(other.name, 'vmother');
});

await test('矩阵：分母只算归属组件 —— 不归它管的组件不算缺口', async () => {
  const { json } = await api('GET', '/api/varmatrix');
  const row = matrixRow(json, 'VMM_DEVONLY');
  assert.ok(row, '要有 VMM_DEVONLY 这一行');

  // 归属组件只有 vmown —— vmother 压根不归它管
  assert.equal(row.components, 1);
  assert.deepEqual(row.envList, ['dev']);

  // dev：配了，不是缺口
  assert.equal(row.cells.dev.relevant, 1);
  assert.equal(row.cells.dev.present, 1);
  assert.deepEqual(row.cells.dev.missing, []);

  // prod：vmown 有 prod 却没配 → 这是真缺口
  assert.equal(row.cells.prod.relevant, 1, '分母里只有归属组件 vmown');
  assert.equal(row.cells.prod.present, 0);
  assert.equal(row.cells.prod.missing.length, 1);
  assert.equal(row.cells.prod.missing[0].slug, 'vmown');
  assert.equal(row.cells.prod.missing[0].name, 'vmown');

  // vmother 有 prod —— 但它不是 VMM_DEVONLY 的归属组件，不该被算成缺口
  assert.ok(!row.cells.prod.missing.some((m) => m.slug === 'vmother'),
    '不归它管的组件不算缺口');

  assert.equal(row.gaps, 1, '整个变量只有一个缺口');
  assert.equal(row.denom, 2, 'dev + prod 两个格子进分母');
});

await test('矩阵：真缺口 —— 组件有这个环境却没配这个变量', async () => {
  const { json } = await api('GET', '/api/varmatrix');

  const devonly = matrixRow(json, 'VMM_DEVONLY');
  assert.equal(devonly.cells.dev.present, 1, 'dev 上配了');
  assert.equal(devonly.cells.dev.missing.length, 0, 'dev 上没缺口');
  assert.equal(devonly.cells.prod.present, 0, 'prod 上没配');
  assert.equal(devonly.cells.prod.missing.length, 1, 'prod 上缺一个');
  assert.equal(devonly.gaps, 1);

  // VMM_PAIR：dev 上三个组件都有，prod 上 vmown 没配 → 缺一个
  const pair = matrixRow(json, 'VMM_PAIR');
  assert.equal(pair.cells.dev.relevant, 3);
  assert.equal(pair.cells.dev.present, 3);
  assert.deepEqual(pair.cells.dev.missing, []);
  assert.equal(pair.cells.prod.relevant, 3);
  assert.equal(pair.cells.prod.present, 2);
  assert.equal(pair.cells.prod.missing.length, 1);
  assert.equal(pair.cells.prod.missing[0].slug, 'vmown');
  assert.equal(pair.gaps, 1);
  assert.equal(pair.denom, 6);
  assert.equal(pair.instances, 5);
  assert.equal(pair.components, 3);
  assert.deepEqual(pair.envList, ['dev', 'prod']);
});

await test('矩阵：分母为零的格子不是缺口，是「—」', async () => {
  const { json } = await api('GET', '/api/varmatrix');

  // VMM_ONLY 只在 vmother/prod —— vmother 没有 dev，dev 这一格分母是 0
  const only = matrixRow(json, 'VMM_ONLY');
  assert.equal(only.cells.dev.relevant, 0);
  assert.equal(only.cells.dev.present, 0);
  assert.deepEqual(only.cells.dev.missing, [], '没有归属组件 → 这一格不是缺口');

  // vmown 没有 qa 环境
  const devonly = matrixRow(json, 'VMM_DEVONLY');
  assert.equal(devonly.cells.qa.relevant, 0);
  assert.equal(devonly.cells.qa.present, 0);
  assert.deepEqual(devonly.cells.qa.missing, []);

  // 通则：缺口数就是分母减已配数，分母为零的格子一定不是缺口
  for (const row of json.rows) {
    for (const env of json.envs) {
      const cell = row.cells[env];
      assert.equal(cell.missing.length, cell.relevant - cell.present,
        `${row.key}/${env} 的缺口数对不上`);
      if (cell.relevant === 0) {
        assert.equal(cell.present, 0, `${row.key}/${env} 分母为零却有值`);
        assert.deepEqual(cell.missing, [], `${row.key}/${env} 分母为零却报了缺口`);
      }
    }
    assert.equal(row.gaps, json.envs.reduce((n, e) => n + row.cells[e].missing.length, 0),
      `${row.key} 的 gaps 对不上`);
    assert.equal(row.denom, json.envs.reduce((n, e) => n + row.cells[e].relevant, 0),
      `${row.key} 的 denom 对不上`);
  }
});

await test('矩阵：跨组件同名不同值不算缺口', async () => {
  const { json } = await api('GET', '/api/varmatrix');
  const row = matrixRow(json, 'VMM_SHARED');
  assert.ok(row, '要有 VMM_SHARED 这一行');

  // 两个组件在 dev/prod 上都配了 —— 谁也不欠谁
  assert.equal(row.cells.dev.relevant, 2);
  assert.equal(row.cells.dev.present, 2);
  assert.deepEqual(row.cells.dev.missing, []);
  assert.equal(row.cells.prod.relevant, 2);
  assert.equal(row.cells.prod.present, 2);
  assert.deepEqual(row.cells.prod.missing, []);

  assert.equal(row.gaps, 0, '值不同是分歧，不是缺口');
  assert.equal(row.denom, 4);
  assert.equal(row.instances, 4);
  assert.equal(row.components, 2);
  assert.equal(row.envs, 2);
  assert.deepEqual(row.envList, ['dev', 'prod']);

  // 值确实各不相同 —— 分歧留给 /api/lifeline 的 clashes 去报
  const values = row.cells.dev.items.map((i) => i.value).concat(row.cells.prod.items.map((i) => i.value));
  assert.equal(new Set(values).size, 4, '四个值各不相同');
});

await test('矩阵：值分组号 —— 同值同号，不同值不同号', async () => {
  const { json } = await api('GET', '/api/varmatrix');

  // 同一个值（vm-both-plain）在三处 → 同一个分组号
  const both = matrixRow(json, 'VMM_BOTH');
  const bothItems = both.cells.dev.items.concat(both.cells.prod.items);
  assert.equal(bothItems.length, 3);
  assert.ok(bothItems.every((i) => i.value === 'vm-both-plain'));
  assert.equal(bothItems[0].group, bothItems[1].group, '同一个值 → 同一个分组号');
  assert.equal(bothItems[1].group, bothItems[2].group);

  // 四个不同的值 → 四个不同的分组号
  const shared = matrixRow(json, 'VMM_SHARED');
  const sharedItems = shared.cells.dev.items.concat(shared.cells.prod.items);
  const groups = new Set(sharedItems.map((i) => i.group));
  assert.equal(groups.size, 4, '四个不同的值 → 四个分组号');
});

await test('矩阵：密钥只给引用名，明文照给', async () => {
  const { json } = await api('GET', '/api/varmatrix');

  const sec = matrixRow(json, 'VMM_SECRET');
  assert.equal(sec.secret, true, '这一行涉及密钥');
  const items = sec.cells.dev.items;
  assert.equal(items.length, 2);
  for (const it of items) {
    assert.equal(it.isSecret, true);
    assert.equal(it.secretRef, 'VMM_PW');
    assert.equal(it.value, null, '密钥不给值');
    assert.equal(typeof it.group, 'number');
  }
  // 同一个密钥 → 同一个分组号（按解算后的真实值比）
  assert.equal(items[0].group, items[1].group);

  const plain = matrixRow(json, 'VMM_BOTH');
  assert.equal(plain.secret, false, '明文变量不是密钥');
  assert.equal(plain.cells.dev.items[0].value, 'vm-both-plain', '明文照给值');
  assert.equal(plain.cells.dev.items[0].secretRef, null);
  assert.equal(plain.cells.dev.items[0].isSecret, false);
});

await test('矩阵：行按缺口数降序排', async () => {
  const { json } = await api('GET', '/api/varmatrix');
  const mine = json.rows.filter((r) => r.key.startsWith('VMM_'));
  assert.equal(mine.length, 9, '我造了九个变量');

  for (let i = 1; i < mine.length; i++) {
    const a = mine[i - 1];
    const b = mine[i];
    const ok = a.gaps > b.gaps
      || (a.gaps === b.gaps && a.envs < b.envs)
      || (a.gaps === b.gaps && a.envs === b.envs && a.key.localeCompare(b.key) <= 0);
    assert.ok(ok, `排序不对：${a.key}(缺口${a.gaps},${a.envs}个环境) 排在 ` +
      `${b.key}(缺口${b.gaps},${b.envs}个环境) 前面`);
  }

  // 缺口最多的排最前
  assert.equal(mine[0].key, 'VMM_SECRET');
  assert.equal(mine[0].gaps, 2);
});

await test('矩阵：summary 的计数跟行对得上', async () => {
  const { json } = await api('GET', '/api/varmatrix');
  assert.equal(json.summary.vars, json.rows.length);
  assert.equal(json.summary.envs, json.envs.length);
  assert.equal(json.summary.components, json.components.length);
  assert.equal(json.summary.withGaps, json.rows.filter((r) => r.gaps > 0).length);
  assert.equal(json.summary.onlyOneEnv, json.rows.filter((r) => r.envs === 1).length);
  assert.equal(json.summary.everywhere,
    json.rows.filter((r) => r.gaps === 0 && r.envs === json.envs.length).length);
  assert.equal(json.summary.secrets, json.rows.filter((r) => r.secret).length);

  // 只在一个环境出现、但同时有缺口的变量，也算进 onlyOneEnv
  const devonly = matrixRow(json, 'VMM_DEVONLY');
  assert.equal(devonly.envs, 1);
  assert.ok(devonly.gaps > 0, '前提：它既只在一个环境出现，又有缺口');
  assert.ok(json.summary.onlyOneEnv >= 1);
  assert.ok(json.summary.withGaps >= 1);

  // 「到处都齐」= 每个环境都有、而且**一个缺口都没有**。
  // VMM_EVERYWHERE 出现在每一个环境里，但 vmpart2 在 dev/prod 上缺它 ——
  // 所以它不算「到处都齐」。
  const every = matrixRow(json, 'VMM_EVERYWHERE');
  assert.ok(every, '要有 VMM_EVERYWHERE 这一行');
  assert.equal(every.envs, json.envs.length, '前提：它在每一个环境里都出现');
  assert.ok(every.gaps > 0, '前提：它同时有缺口');
  const everywhere = json.rows.filter((r) => r.gaps === 0 && r.envs === json.envs.length);
  assert.ok(!everywhere.some((r) => r.key === 'VMM_EVERYWHERE'),
    '有缺口的变量不算「到处都齐」');
  assert.equal(json.summary.everywhere, everywhere.length);
});

await test('矩阵：响应里绝不含密钥明文', async () => {
  const { text } = await api('GET', '/api/varmatrix');
  // 我自己造的密钥
  assert.ok(!text.includes('vmm-plain-pw-1'));
  // 仓库里现存的密钥值（当下真实存在的那几个）
  assert.ok(!text.includes('brand-new-pw'), 'REDIS_PASSWORD 的明文不能出现');
  assert.ok(!text.includes('another-secret'), 'KAFKA_SASL_PASSWORD 的明文不能出现');
  assert.ok(!text.includes('cred-pw-1'), 'CRED_PASSWORD 的明文不能出现');
  assert.ok(!text.includes('llrot-pw-2'), 'LLROT_PW 的明文不能出现');
});

// ---------------------------------------------------------------- 自上次以来

section('自上次以来：我上次看到哪儿了');

/** 打卡点文件在哪。 */
const seenFile = path.join(root, '.mw', 'seen.json');

/** 睡一会儿 —— 保证两个打卡点落在不同的毫秒上。 */
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 把工作副本跟最后一版对齐。
 *
 * 「自上次以来」的起点是**最后一版快照**，不是打卡那一刻的工作副本。
 * 所以工作副本比最后一版脏的实例，打完卡也会被算成「变了」——
 * 哪怕那个脏是在打卡**之前**就有的。
 *
 * 别的用例正好留了不少这种痕迹（绕过接口直接改了磁盘上的 .env、
 * 密钥在版本之外被换过）。为了让这一节测的是「打卡之后变了没有」，
 * 而不是「仓库历史上脏不脏」，先把它们对齐。
 */
function syncWorkCopies() {
  let n = 0;
  for (const c of store.list()) {
    for (const env of c.envNames()) {
      const vars = c.readEnv(env);
      history.record({
        slug: c.slug, env,
        action: 'sync',
        summary: '对齐工作副本',
        content: fs.readFileSync(c.envPath(env), 'utf8'),
        varsBefore: vars,
        varsAfter: vars,
      });
      n += 1;
    }
  }
  return n;
}

await test('自上次以来：先搭两个组件', async () => {
  secrets.set('SEEN_PW', 'seen-pw-1');
  assert.equal(secrets.get('SEEN_PW'), 'seen-pw-1');

  const mk = async (name, type, envs) => {
    const c = await api('POST', '/api/components', { name, type });
    assert.equal(c.status, 200);
    for (const [env, vars] of Object.entries(envs)) {
      const r = await api('PUT', `/api/components/${name}/envs/${env}`, { vars });
      assert.equal(r.status, 200, `${name}/${env} 写不进去`);
    }
  };
  await mk('sn1', 'db', {
    prod: [V('SN_A', '1'), V('SN_B', '2'), { key: 'SN_PW', value: '@secret:SEEN_PW' }],
    dev: [V('SN_A', '1')],
  });
  await mk('sn2', 'cache', {
    prod: [V('SN_C', '3')],
  });
});

await test('自上次以来：没打过卡 —— 谁都不参与', async () => {
  seen.clear();
  const { status, json } = await api('GET', '/api/seen');
  assert.equal(status, 200);
  assert.equal(json.at, null, '没打过卡就没有全局时间');
  assert.deepEqual(json.lanes, {}, '没有任何逐实例的打卡点');
  assert.deepEqual(json.diff.lanes, [], '没打卡点就没有「自上次以来」');
  assert.deepEqual(json.totals, { lanes: 0, added: 0, removed: 0, changed: 0, secretChanged: 0 });
  assert.equal(json.diff.globalAt, null);
  assert.ok(json.diff.at, 'diff 也要给一个「现在」的时间');
});

await test('自上次以来：全局打卡 —— 此刻就是起点，diff 是空的', async () => {
  const fixed = syncWorkCopies();
  assert.ok(fixed > 10, '要对齐的实例不少，实际: ' + fixed);

  seen.clear();
  const { status, json } = await api('POST', '/api/seen', {});
  assert.equal(status, 200);
  assert.equal(typeof json.at, 'string');
  assert.ok(json.at, '全局打卡要记下时间');
  assert.deepEqual(json.lanes, {}, '全局打卡不产生逐实例的打卡点');
  assert.deepEqual(json.diff.lanes, [], '刚打上卡，此刻就是起点');
  assert.equal(json.totals.lanes, 0);

  const again = await api('GET', '/api/seen');
  assert.deepEqual(again.json.diff.lanes, [], '再取一次还是空的');
  assert.equal(again.json.at, json.at, '全局打卡时间不变');
});

await test('自上次以来：打卡之后改了 —— 这一条要出现在 diff 里', async () => {
  const r = await api('PATCH', '/api/components/sn1/envs/prod', { key: 'SN_A', value: '9' });
  assert.equal(r.status, 200);

  const { json } = await api('GET', '/api/seen');
  const lane = json.diff.lanes.find((l) => l.slug === 'sn1' && l.env === 'prod');
  assert.ok(lane, '改过的实例要出现在 diff 里，实际: ' +
    JSON.stringify(json.diff.lanes.map((l) => l.laneKey)));
  assert.equal(lane.laneKey, 'sn1::prod');
  assert.equal(lane.name, 'sn1');
  assert.equal(lane.env, 'prod');
  assert.equal(lane.marked, false, '它没有自己的打卡点，用的是全局的');
  assert.equal(lane.since, json.at, '起点就是全局打卡时间');

  // 版本号要从版本列表上对 —— 不能写死（前面整理工作副本时又记了一版）
  const vers = await api('GET', '/api/components/sn1/envs/prod/versions');
  const ids = vers.json.versions.map((v) => v.id);          // 新的在前
  assert.equal(lane.toId, ids[0], '「现在」是最新的一版');
  assert.equal(lane.fromId, ids[1], '起点是打卡那一刻的那一版');
  assert.equal(lane.at, vers.json.versions[0].at, '这一条的时间就是最新版的时间');

  const row = lane.rows.find((r) => r.key === 'SN_A');
  assert.ok(row, '要有 SN_A 这一行');
  assert.equal(row.kind, 'change');
  assert.equal(row.from, '1');
  assert.equal(row.to, '9');
  assert.equal(row.secret, false);

  assert.equal(json.totals.lanes, 1);
  assert.equal(json.totals.changed, 1);
  assert.equal(json.totals.added, 0);
  assert.equal(json.totals.removed, 0);
  assert.equal(json.totals.secretChanged, 0);
});

await test('自上次以来：打卡之后没改 —— 这一条不该出现', async () => {
  const { json } = await api('GET', '/api/seen');
  assert.equal(json.diff.lanes.length, 1, '只有 sn1/prod 变了');
  assert.equal(json.diff.lanes.find((l) => l.slug === 'sn2'), undefined,
    'sn2 打卡之后没动过 → 不该出现');
  assert.equal(json.diff.lanes.find((l) => l.slug === 'sn1' && l.env === 'dev'), undefined,
    'sn1/dev 打卡之后没动过 → 不该出现');
});

await test('自上次以来：逐实例打卡只管它自己，别的实例不参与', async () => {
  seen.clear();
  const mark = await api('POST', '/api/seen', { slug: 'sn1', env: 'prod' });
  assert.equal(mark.status, 200);
  assert.equal(mark.json.at, null, '单实例打卡不动全局时间');
  assert.deepEqual(Object.keys(mark.json.lanes), ['sn1::prod']);
  const vers = await api('GET', '/api/components/sn1/envs/prod/versions');
  assert.equal(mark.json.lanes['sn1::prod'].versionId, vers.json.versions[0].id,
    '打卡点记下当时那一版的版本号');
  assert.deepEqual(mark.json.diff.lanes, [], '刚打上卡，此刻就是起点');

  // 改一个没打卡的实例 —— 它既没自己的打卡点，也没有全局打卡点
  const r = await api('PATCH', '/api/components/sn2/envs/prod', { key: 'SN_C', value: '77' });
  assert.equal(r.status, 200);

  const { json } = await api('GET', '/api/seen');
  assert.equal(json.diff.lanes.find((l) => l.slug === 'sn2'), undefined,
    '没打过卡、又没有全局打卡 → 不参与');
  assert.equal(json.diff.lanes.find((l) => l.slug === 'sn1'), undefined,
    'sn1/prod 打了卡之后没改 → 不该出现');
  assert.equal(json.totals.lanes, 0);
  assert.equal(json.at, null, '没有全局打卡');
});

await test('自上次以来：逐实例打卡优先于全局打卡', async () => {
  seen.clear();
  // 先把 sn2 拨到一个已知的值，这样「起点」是确定的
  await api('PATCH', '/api/components/sn2/envs/prod', { key: 'SN_C', value: '30' });

  await api('POST', '/api/seen', {});                                  // 全局打卡
  await tick(5);
  await api('POST', '/api/seen', { slug: 'sn1', env: 'prod' });       // 单实例打卡

  await api('PATCH', '/api/components/sn1/envs/prod', { key: 'SN_B', value: '22' });
  await api('PATCH', '/api/components/sn2/envs/prod', { key: 'SN_C', value: '31' });

  const { json } = await api('GET', '/api/seen');
  const one = json.diff.lanes.find((l) => l.slug === 'sn1' && l.env === 'prod');
  const two = json.diff.lanes.find((l) => l.slug === 'sn2' && l.env === 'prod');
  assert.ok(one, 'sn1/prod 改了，要出现');
  assert.ok(two, 'sn2/prod 改了，要出现');

  assert.equal(one.marked, true, 'sn1 用的是自己的打卡点');
  assert.equal(two.marked, false, 'sn2 回退到全局打卡点');
  assert.equal(one.since, json.lanes['sn1::prod'].at, '起点是它自己的打卡时间');
  assert.equal(two.since, json.at, '起点是全局打卡时间');
  assert.notEqual(one.since, two.since, '两个打卡点不是一个时间');

  assert.equal(one.rows.length, 1);
  assert.equal(one.rows[0].key, 'SN_B');
  assert.equal(one.rows[0].kind, 'change');
  assert.equal(one.rows[0].from, '2');
  assert.equal(one.rows[0].to, '22');

  assert.equal(two.rows.length, 1);
  assert.equal(two.rows[0].key, 'SN_C');
  assert.equal(two.rows[0].kind, 'change');
  assert.equal(two.rows[0].from, '30');
  assert.equal(two.rows[0].to, '31');

  assert.equal(json.totals.lanes, 2);
  assert.equal(json.totals.changed, 2);
});

await test('自上次以来：密钥行给的是 @secret: 引用，不给明文', async () => {
  seen.clear();
  await api('POST', '/api/seen', {});

  // 换掉密码背后的真实值 —— .env 里那行一个字都没动
  secrets.set('SEEN_PW', 'seen-pw-2');
  const r = await api('PATCH', '/api/components/sn1/envs/prod', { key: 'SN_B', value: '33' });
  assert.equal(r.status, 200);

  const { json, text } = await api('GET', '/api/seen');
  const lane = json.diff.lanes.find((l) => l.slug === 'sn1' && l.env === 'prod');
  assert.ok(lane, '密码轮换要算成一次变化，实际: ' +
    JSON.stringify(json.diff.lanes.map((l) => l.laneKey)));

  const row = lane.rows.find((r) => r.key === 'SN_PW');
  assert.ok(row, '要有 SN_PW 这一行，实际: ' + JSON.stringify(lane.rows.map((r) => r.key)));
  assert.equal(row.kind, 'change');
  assert.equal(row.from, '@secret:SEEN_PW', '给的是原始引用，不是明文');
  assert.equal(row.to, '@secret:SEEN_PW');
  assert.equal(row.secret, true);

  const plain = lane.rows.find((r) => r.key === 'SN_B');
  assert.equal(plain.kind, 'change');
  assert.equal(plain.from, '22');
  assert.equal(plain.to, '33');
  assert.equal(plain.secret, false);

  assert.equal(json.totals.secretChanged, 1, '只有一次密码轮换');
  assert.equal(json.totals.changed, 2);

  // 明文一次都不许漏
  assert.ok(!text.includes('seen-pw-1'));
  assert.ok(!text.includes('seen-pw-2'));
});

await test('自上次以来：删掉一个变量 —— 是一条 del', async () => {
  seen.clear();
  await api('PATCH', '/api/components/sn2/envs/prod', { key: 'SN_C', value: '40' });
  await api('POST', '/api/seen', {});

  const r = await api('DELETE', '/api/components/sn2/envs/prod/vars/SN_C');
  assert.equal(r.status, 200);

  const { json } = await api('GET', '/api/seen');
  const lane = json.diff.lanes.find((l) => l.slug === 'sn2' && l.env === 'prod');
  assert.ok(lane, '删过变量的实例要出现在 diff 里');
  assert.equal(lane.rows.length, 1);
  assert.equal(lane.rows[0].key, 'SN_C');
  assert.equal(lane.rows[0].kind, 'del');
  assert.equal(lane.rows[0].from, '40');
  assert.equal(lane.rows[0].to, null);

  assert.equal(json.totals.lanes, 1);
  assert.equal(json.totals.removed, 1);
  assert.equal(json.totals.added, 0);
  assert.equal(json.totals.changed, 0);
});

await test('自上次以来：绕过接口直接改磁盘上的 .env，也要算进去', async () => {
  seen.clear();
  await api('POST', '/api/seen', {});

  // 绕过接口，直接改文件
  fs.writeFileSync(store.get('sn1').envPath('dev'), 'SN_A=42\nSN_NEW=7\n');

  const { json } = await api('GET', '/api/seen');
  const lane = json.diff.lanes.find((l) => l.slug === 'sn1' && l.env === 'dev');
  assert.ok(lane, '直接改磁盘上的也要算进去，实际: ' +
    JSON.stringify(json.diff.lanes.map((l) => l.laneKey)));

  assert.equal(lane.rows.length, 2);
  const changed = lane.rows.find((r) => r.key === 'SN_A');
  assert.equal(changed.kind, 'change');
  assert.equal(changed.from, '1');
  assert.equal(changed.to, '42');

  const added = lane.rows.find((r) => r.key === 'SN_NEW');
  assert.equal(added.kind, 'add');
  assert.equal(added.from, null);
  assert.equal(added.to, '7');

  assert.equal(json.totals.lanes, 1);
  assert.equal(json.totals.added, 1);
  assert.equal(json.totals.changed, 1);
  assert.equal(json.totals.removed, 0);
});

await test('自上次以来：打卡点文件里只有时间戳和版本号，没有任何配置内容', async () => {
  seen.clear();
  await api('POST', '/api/seen', { slug: 'sn1', env: 'prod' });

  assert.ok(fs.existsSync(seenFile), '打卡点要落盘');
  const raw = fs.readFileSync(seenFile, 'utf8');
  const data = JSON.parse(raw);
  assert.deepEqual(Object.keys(data).sort(), ['at', 'lanes']);
  assert.equal(data.at, null, '单实例打卡不动全局时间');

  const lane = data.lanes['sn1::prod'];
  assert.ok(lane, '要记下这个实例的打卡点');
  assert.deepEqual(Object.keys(lane).sort(), ['at', 'versionId']);
  assert.equal(typeof lane.at, 'string');
  assert.equal(typeof lane.versionId, 'string');

  // 一个配置内容都不许有
  assert.ok(!raw.includes('SN_A'));
  assert.ok(!raw.includes('SN_B'));
  assert.ok(!raw.includes('SN_C'));
  assert.ok(!raw.includes('seen-pw-1'));
  assert.ok(!raw.includes('seen-pw-2'));

  // 打卡点不该让别人读到
  assert.equal((fs.statSync(seenFile).mode & 0o777), 0o600);
});

await test('自上次以来：响应里绝不含密钥明文', async () => {
  const { text } = await api('GET', '/api/seen');
  assert.ok(!text.includes('seen-pw-1'));
  assert.ok(!text.includes('seen-pw-2'));
});

// ---------------------------------------------------------------- 拓扑

section('拓扑');

/** 在拓扑用例里造组件。 */
async function mkTopo(name, type, envs) {
  const c = await api('POST', '/api/components', { name, type });
  assert.equal(c.status, 200);
  for (const [env, vars] of Object.entries(envs)) {
    const r = await api('PUT', `/api/components/${name}/envs/${env}`, { vars });
    assert.equal(r.status, 200, `${name}/${env} 写不进去`);
  }
}

await test('拓扑：连接串里的地址能连上组件的地址', async () => {
  await mkTopo('tpsrv', 'cache', {
    prod: [V('TPSRV_HOST', '10.77.0.5'), V('TPSRV_PORT', '6380')],
  });
  await mkTopo('tpapp', 'app', {
    prod: [V('TPAPP_URL', 'redis://10.77.0.5:6380/0')],
  });

  const { status, json } = await api('GET', '/api/topology');
  assert.equal(status, 200);
  const edge = json.edges.find((e) =>
    e.consumer.slug === 'tpapp' && e.provider.slug === 'tpsrv' && e.kind === 'host');
  assert.ok(edge, 'app 的连接串应该连上 srv 的地址');
  assert.equal(edge.confidence, 'strong');
  assert.equal(edge.consumer.env, 'prod');
  assert.equal(edge.provider.env, 'prod');

  const portEdge = json.edges.find((e) => e.kind === 'port' && e.consumer.slug === 'tpapp');
  assert.ok(portEdge, '端口也该对上');
  assert.equal(portEdge.provider.key, 'TPSRV_PORT');
});

await test('拓扑：同环境才认用户名和库名 —— 不同环境不乱连', async () => {
  await mkTopo('tpuser', 'db', {
    prod: [V('TPUSER_HOST', '10.78.0.5'), V('TPUSER_PORT', '3311'), V('TPUSER_USER', 'tpappuser')],
    dev: [V('TPUSER_HOST', '10.78.9.5'), V('TPUSER_PORT', '3311'), V('TPUSER_USER', 'tpappuser')],
  });
  await mkTopo('tpuser2', 'app', {
    prod: [V('TPUSER2_URL', 'mysql://tpappuser@10.78.0.5:3311/shop')],
  });

  const { json } = await api('GET', '/api/topology');
  const userEdge = json.edges.find((e) =>
    e.consumer.slug === 'tpuser2' && e.provider.slug === 'tpuser' && e.kind === 'user');
  assert.ok(userEdge, '用户名该连上');
  assert.equal(userEdge.provider.env, 'prod', '必须连同环境那个，不是 dev 的');

  // 同名不同环境不该各连一条
  const userEdges = json.edges.filter((e) =>
    e.consumer.slug === 'tpuser2' && e.provider.slug === 'tpuser' && e.kind === 'user');
  assert.equal(userEdges.length, 1, '不能连出两条');
});

await test('拓扑：地址在好几个组件都有时，说不好指向谁就不连', async () => {
  await mkTopo('tpdup', 'cache', {
    prod: [V('TPDUP_HOST', '10.79.0.5')],
  });
  await mkTopo('tpdup2', 'db', {
    prod: [V('TPDUP2_HOST', '10.79.0.5')],
  });
  await mkTopo('tpdup3', 'app', {
    prod: [V('TPDUP3_URL', 'redis://10.79.0.5:6379/0')],
  });

  const { json } = await api('GET', '/api/topology');
  const hostEdges = json.edges.filter((e) => e.consumer.slug === 'tpdup3' && e.kind === 'host');
  assert.equal(hostEdges.length, 0, '地址撞车就不该连');

  const amb = json.ambiguous.find((a) => a.consumer.slug === 'tpdup3');
  assert.ok(amb, '但得记下来「说不准」');
  assert.equal(amb.host, '10.79.0.5');
  assert.ok(amb.candidates.length >= 2);
});

await test('拓扑：连接串里的密钥明文要报出来', async () => {
  secrets.set('TP_PW', 'tp-plain-pw-xyz');
  await mkTopo('tpsec', 'cache', {
    prod: [V('TPSEC_HOST', '10.80.0.5'), { key: 'TPSEC_PASSWORD', value: '@secret:TP_PW' }],
  });
  await mkTopo('tpsec2', 'app', {
    prod: [V('TPSEC2_URL', 'redis://:tp-plain-pw-xyz@10.80.0.5:6379/0')],
  });

  const { json } = await api('GET', '/api/topology');
  const w = json.warnings.find((x) => x.slug === 'tpsec2');
  assert.ok(w, '密钥明文塞进连接串要报出来');
  assert.equal(w.key, 'TPSEC2_URL');
  assert.equal(w.secretRef, 'TP_PW');
  assert.equal(w.providerSlug, 'tpsec');

  // 凭据关系：连的是同一个服务，那它的密码你也得拿着
  const cred = json.edges.find((e) =>
    e.consumer.slug === 'tpsec2' && e.provider.slug === 'tpsec' && e.kind === 'credential');
  assert.ok(cred, '应该有凭据关系');
  assert.equal(cred.provider.key, 'TPSEC_PASSWORD');
});

await test('拓扑：影响面 —— 改这个值谁会跟着断', async () => {
  await mkTopo('tpimp', 'cache', {
    prod: [V('TPIMP_HOST', '10.81.0.5'), V('TPIMP_PORT', '6379'),
      V('TPIMP_UNUSED', 'tpimp-unused-plain'),
      { key: 'TPIMP_PASSWORD', value: '@secret:TP_PW' }],
  });
  await mkTopo('tpimp2', 'app', {
    prod: [V('TPIMP2_URL', 'redis://10.81.0.5:6379/0')],
  });

  const { status, json } = await api('GET', '/api/topology/impact?slug=tpimp&key=TPIMP_PASSWORD&env=prod');
  assert.equal(status, 200);
  assert.ok(json.direct.length >= 1, '应该有人直接依赖它');
  assert.ok(json.direct.some((d) => d.slug === 'tpimp2'));
  assert.ok(json.instances.some((i) => i.slug === 'tpimp2' && i.env === 'prod'));

  // 端口也在连接串里写着（:6379）—— 改了它，连接串也得跟着改
  const port = await api('GET', '/api/topology/impact?slug=tpimp&key=TPIMP_PORT&env=prod');
  assert.equal(port.status, 200);
  assert.ok(port.json.direct.some((d) => d.slug === 'tpimp2'),
    '端口写死在连接串里，改了它连接串就失效了');

  // 没人引用的变量 → 影响面是空的，不是报错
  const none = await api('GET', '/api/topology/impact?slug=tpimp&key=TPIMP_UNUSED&env=prod');
  assert.equal(none.status, 200);
  assert.equal(none.json.direct.length, 0);
  assert.equal(none.json.transitive.length, 0);
});

await test('拓扑：响应里绝不含密钥明文', async () => {
  const { text } = await api('GET', '/api/topology');
  assert.ok(!text.includes('tp-plain-pw-xyz'), '拓扑不能带出密钥明文');
  assert.ok(!text.includes('s3cr3t-redis-pw'));

  const imp = await api('GET', '/api/topology/impact?slug=tpsec&key=TPSEC_PASSWORD');
  assert.ok(!imp.text.includes('tp-plain-pw-xyz'));
});

await test('拓扑：连接串不能反过来当提供方', async () => {
  // srv 的地址也出现在 app 的连接串里 ——
  // 但 app 是**消费方**，不能因此变成 srv 的依赖
  const { json } = await api('GET', '/api/topology');
  const backwards = json.edges.find((e) =>
    e.consumer.slug === 'tpsrv' && e.provider.slug === 'tpapp');
  assert.ok(!backwards, '方向不能反');
});

// ---------------------------------------------------------------- 密钥世系

section('密钥世系');

await test('世系：改名之后能看出新名字是从哪个旧名字来的', async () => {
  secrets.set('LIN_OLD', 'lin-old-pw-1');
  await mkTopo('lincomp', 'db', {
    prod: [{ key: 'LIN_PASSWORD', value: '@secret:LIN_OLD' }],
  });

  const ren = await api('POST', '/api/secrets/rename', { from: 'LIN_OLD', to: 'LIN_NEW' });
  assert.equal(ren.status, 200);

  const { status, json } = await api('GET', '/api/lineage?name=LIN_NEW');
  assert.equal(status, 200);
  const one = json.lineages.find((l) => l.name === 'LIN_NEW');
  assert.ok(one, '要有 LIN_NEW 这一条');
  assert.equal(one.ancestors.length, 1);
  assert.equal(one.ancestors[0].name, 'LIN_OLD', '祖先是旧名字');
  assert.equal(one.alive, true, '新名字正在被用');
  assert.equal(one.dangling, false, '新名字不是悬空的');
  assert.ok(one.current.instances >= 1);
});

await test('世系：旧名字改走了却还有人引用 → 悬空', async () => {
  // 手动造一个「漏改」：直接改磁盘上的 .env，绕过改名的全量修正
  secrets.set('LIN_DANGLE', 'lin-dangle-pw');
  await mkTopo('lindangle', 'db', {
    prod: [{ key: 'LIN_DANGLE_PASSWORD', value: '@secret:LIN_DANGLE' }],
  });
  const ren = await api('POST', '/api/secrets/rename', { from: 'LIN_DANGLE', to: 'LIN_DANGLE2' });
  assert.equal(ren.status, 200);

  // 把引用改回旧名字 —— 模拟漏改
  const comp = store.get('lindangle');
  const vars = comp.readEnv('prod');
  const tampered = vars.map((v) => v.key === 'LIN_DANGLE_PASSWORD'
    ? { key: v.key, value: '@secret:LIN_DANGLE' } : v);
  comp.writeEnv('prod', tampered);

  const { json } = await api('GET', '/api/lineage?name=LIN_DANGLE');
  const one = json.lineages.find((l) => l.name === 'LIN_DANGLE');
  assert.ok(one, '要有 LIN_DANGLE 这一条');
  assert.equal(one.dangling, true, '旧名还被人引用着 → 悬空');
  assert.equal(one.descendants.length, 1);
  assert.equal(one.descendants[0].name, 'LIN_DANGLE2');
});

await test('世系：响应里绝不含密钥明文', async () => {
  const { text } = await api('GET', '/api/lineage');
  assert.ok(!text.includes('lin-old-pw-1'));
  assert.ok(!text.includes('lin-dangle-pw'));
  assert.ok(!text.includes('s3cr3t-redis-pw'));
});

// ---------------------------------------------------------------- 落差矩阵

section('落差矩阵');

await test('落差：键的落差和值的落差要分开算', async () => {
  await mkTopo('dfta', 'db', {
    prod: [V('DFTA_HOST', '10.90.0.1'), V('DFTA_ONLY', 'x'), V('DFTA_SAME', 'same-val')],
    dev: [V('DFTA_HOST', '10.90.9.1'), V('DFTA_SAME', 'same-val')],
  });

  const { status, json } = await api('GET', '/api/drift/diff?a=prod&b=dev');
  assert.equal(status, 200);
  const c = json.components.find((x) => x.slug === 'dfta');
  assert.ok(c, '要有 dfta 这个组件');
  // 键不一样：DFTA_ONLY 只在 prod
  assert.deepEqual(c.onlyA, ['DFTA_ONLY']);
  assert.deepEqual(c.onlyB, []);
  // 值不一样：DFTA_HOST 两边都在，值不同
  assert.deepEqual(c.changed, ['DFTA_HOST']);
  // DFTA_SAME 两边值一样 —— 不该报
  assert.ok(!c.changed.includes('DFTA_SAME'));
});

await test('落差：每一对环境都比，不只是跟基线比', async () => {
  const { status, json } = await api('GET', '/api/drift');
  assert.equal(status, 200);
  const envs = json.envs;
  assert.ok(envs.length >= 2, '至少两个环境');
  // 所有两两组合都要有
  assert.equal(json.pairs.length, (envs.length * (envs.length - 1)) / 2);
  // 每一对都能查到
  for (const p of json.pairs) {
    const key = `${p.a}|${p.b}`;
    assert.ok(json.cells[key], `${key} 要有格子`);
  }
  // 跟基线的落差单独拎出来
  if (json.baselineEnv && envs.includes(json.baselineEnv)) {
    for (const e of envs) {
      if (e === json.baselineEnv) continue;
      assert.ok(json.vsBaseline[e], `${e} 跟基线的落差要有`);
    }
  }
});

await test('落差：两个环境共用同一个密钥 —— 轮换密码会波及两边', async () => {
  secrets.set('DFT_PW', 'drift-pw-aaa');
  await mkTopo('dftsec', 'db', {
    prod: [{ key: 'DFTSEC_PASSWORD', value: '@secret:DFT_PW' }],
    dev: [{ key: 'DFTSEC_PASSWORD', value: '@secret:DFT_PW' }],
  });

  const { status, json } = await api('GET', '/api/drift/diff?a=prod&b=dev');
  assert.equal(status, 200);
  const c = json.components.find((x) => x.slug === 'dftsec');
  assert.ok(c, '共用密钥的组件要出现');
  // 同一个 ref、同一份值 —— 不算「值不同」
  assert.deepEqual(c.changed, [], '两边同一个密钥同一个值，不算变了');
  // 但它是**共用**的 —— 轮换密码会同时波及 prod 和 dev
  assert.deepEqual(c.sharedSecret, ['DFTSEC_PASSWORD']);
  assert.ok(json.totals.sharedSecret >= 1, '共用密钥要算进总数');
});

await test('落差：响应里绝不含密钥明文', async () => {
  const { text } = await api('GET', '/api/drift');
  assert.ok(!text.includes('drift-pw-aaa'));
  assert.ok(!text.includes('drift-pw-bbb'));
  assert.ok(!text.includes('s3cr3t-redis-pw'));

  const d = await api('GET', '/api/drift/diff?a=prod&b=dev');
  assert.ok(!d.text.includes('drift-pw-bbb'));
});

// ---------------------------------------------------------------- 密钥影响面

section('密钥影响面');

await test('影响面：抄进连接串的密码会被认出来', async () => {
  secrets.set('IMP_PW', 'imp-plain-pw-1');
  await mkTopo('impcomp', 'cache', {
    prod: [V('IMPCOMP_HOST', '10.95.0.1'), { key: 'IMPCOMP_PASSWORD', value: '@secret:IMP_PW' }],
  });
  await mkTopo('impapp', 'app', {
    prod: [V('IMPAPP_URL', 'redis://:imp-plain-pw-1@10.95.0.1:6379/0')],
  });

  const { status, json } = await api('GET', '/api/secret-impact?ref=IMP_PW');
  assert.equal(status, 200);
  assert.equal(json.exists, true);
  assert.ok(json.referenced.length >= 1, '正常引用要算进去');
  assert.equal(json.embeddedNow.length, 1, '抄进连接串的当前密码要认出来');
  assert.equal(json.embeddedNow[0].slug, 'impapp');
  assert.equal(json.embeddedNow[0].key, 'IMPAPP_URL');
  assert.equal(json.embeddedOld.length, 0, '还没轮换，不算旧值');
});

await test('影响面：密码轮换后，抄进去的那处变成「已失效」', async () => {
  // 先记一版（旧密码）—— 密钥历史靠这个落盘
  await api('PUT', '/api/components/impcomp/envs/prod', {
    vars: [V('IMPCOMP_HOST', '10.95.0.1'), { key: 'IMPCOMP_PASSWORD', value: '@secret:IMP_PW' }],
  });

  // 用户在自己文件里轮换了密码
  secrets.set('IMP_PW', 'imp-plain-pw-2');

  // 再记一版（新密码）
  await api('PUT', '/api/components/impcomp/envs/prod', {
    vars: [V('IMPCOMP_HOST', '10.95.0.2'), { key: 'IMPCOMP_PASSWORD', value: '@secret:IMP_PW' }],
  });

  const { json } = await api('GET', '/api/secret-impact?ref=IMP_PW');
  assert.ok(json.rotations >= 1, '该认得出轮换过');
  assert.equal(json.embeddedNow.length, 0, '旧密码不该再算「当前」');
  assert.equal(json.embeddedOld.length, 1, '旧密码要算「已失效」');
  assert.equal(json.embeddedOld[0].key, 'IMPAPP_URL');
  assert.equal(json.summary.actionNeeded, 1);
});

await test('影响面：响应里绝不含密钥明文', async () => {
  const { text } = await api('GET', '/api/secret-impact');
  assert.ok(!text.includes('imp-plain-pw-1'));
  assert.ok(!text.includes('imp-plain-pw-2'));
  assert.ok(!text.includes('s3cr3t-redis-pw'));
});

server.close();

// ---------------------------------------------------------------- 汇总

console.log(`\n${'─'.repeat(50)}`);
console.log(`通过 ${passed} / 失败 ${failed}`);
if (failed) {
  console.log('\n失败详情:');
  for (const f of failures) {
    console.log(`\n  ${f.name}`);
    console.log(f.error.stack.split('\n').slice(0, 4).map((l) => '    ' + l).join('\n'));
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
