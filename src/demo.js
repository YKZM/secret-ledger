/**
 * 示例数据（demo）。
 *
 * ## 为什么要单独造一份
 *
 * 这个工具的存储目录就是用户的**真实**清单 —— 往里塞示例组件，
 * 等于往他冰箱里放别人的菜。他第一次打开看到一堆假组件，
 * 得先自己动手删干净，那是很糟的第一印象。
 *
 * 所以示例数据住在**另一个目录**里（默认 `.mw/demo/`），
 * 用 `--root` 指过去就能开一份干净的试用环境，
 * 真实清单一个字节都不碰。
 *
 * ## 示例数据要能演示什么
 *
 * 不是随便编几个组件 —— 它得把工具的**看家本事**都露出来：
 *
 *   · Redis / MySQL —— 中间件本身，用户最熟悉的形状
 *   · app-gateway / worker —— **引用方**：它们的连接串里
 *     写着 redis 的地址和端口 → 拓扑图上就有真正的依赖边
 *   · 一个变量只在 dev 有、prod/test 缺（REDIS_TIMEOUT）
 *   · 一个变量只在 prod 有（MYSQL_DATABASE）
 *   · 一个组件压根没有某个环境（MySQL 没有 test）
 *   · 两个组件共用同一个密钥引用（REDIS_PASSWORD）
 *   · 一个**明文密码塞进连接串**的安全问题（worker 的 QUEUE_URL）
 */

import fs from 'node:fs';
import path from 'node:path';
import { stringify as stringifyYaml } from './yaml.js';
import { renderEnv } from './env.js';

/** 示例里的密钥 —— 全是假的，但**格式**跟真的一样。 */
const DEMO_SECRETS = {
  REDIS_PASSWORD: 'demo-redis-pw-8f2a',
  MYSQL_PASSWORD: 'demo-mysql-pw-4c71',
  GATEWAY_TOKEN: 'demo-gw-token-91bd',
};

/**
 * 示例组件。
 *
 * vars 用对象写，顺序即 `.env` 里的行序。
 */
const DEMO_COMPONENTS = [
  {
    slug: 'Redis',
    name: 'Redis',
    type: 'cache',
    tags: ['中间件', '缓存'],
    aliases: ['redis'],
    envs: {
      dev: {
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: '6379',
        REDIS_USER: 'app',
        REDIS_PASSWORD: '@secret:REDIS_PASSWORD',
        REDIS_MAXMEMORY: '2gb',
        REDIS_TIMEOUT: '30',
      },
      prod: {
        REDIS_HOST: '10.0.3.11',
        REDIS_PORT: '6379',
        REDIS_USER: 'app',
        REDIS_PASSWORD: '@secret:REDIS_PASSWORD',
        REDIS_MAXMEMORY: '8gb',
      },
      test: {
        REDIS_HOST: '10.0.3.12',
        REDIS_PORT: '6379',
        REDIS_USER: 'app',
        REDIS_PASSWORD: '@secret:REDIS_PASSWORD',
        REDIS_MAXMEMORY: '512mb',
      },
    },
  },
  {
    slug: 'MySQL',
    name: 'MySQL',
    type: 'db',
    tags: ['中间件', '数据库'],
    aliases: ['mysql', 'mariadb'],
    envs: {
      dev: {
        MYSQL_HOST: '127.0.0.1',
        MYSQL_PORT: '3306',
        MYSQL_USER: 'root',
        MYSQL_PASSWORD: '@secret:MYSQL_PASSWORD',
      },
      prod: {
        MYSQL_HOST: '10.0.4.21',
        MYSQL_PORT: '3306',
        MYSQL_USER: 'root',
        MYSQL_PASSWORD: '@secret:MYSQL_PASSWORD',
        MYSQL_DATABASE: 'orders',
      },
    },
  },
  {
    slug: 'app-gateway',
    name: 'app-gateway',
    type: 'app',
    tags: ['应用', '网关'],
    aliases: ['gateway', 'gw'],
    envs: {
      dev: {
        GATEWAY_PORT: '8080',
        GATEWAY_TOKEN: '@secret:GATEWAY_TOKEN',
        GATEWAY_REDIS_URL: 'redis://127.0.0.1:6379/0',
        GATEWAY_MYSQL_URL: 'mysql://root@127.0.0.1:3306',
      },
      prod: {
        GATEWAY_PORT: '8080',
        GATEWAY_TOKEN: '@secret:GATEWAY_TOKEN',
        GATEWAY_REDIS_URL: 'redis://10.0.3.11:6379/0',
        GATEWAY_MYSQL_URL: 'mysql://root@10.0.4.21:3306/orders',
      },
    },
  },
  {
    slug: 'worker',
    name: 'worker',
    type: 'app',
    tags: ['应用', '异步'],
    aliases: ['async', 'queue'],
    envs: {
      dev: {
        WORKER_CONCURRENCY: '2',
        WORKER_QUEUE_URL: 'redis://127.0.0.1:6379/1',
      },
      prod: {
        WORKER_CONCURRENCY: '16',
        // 故意把密码写进连接串 —— 拓扑会把它标成「密钥明文嵌在变量里」
        WORKER_QUEUE_URL: 'redis://:demo-redis-pw-8f2a@10.0.3.11:6379/1',
      },
    },
  },
];

/** 示例环境的定义（顺序 = 界面上的列序）。 */
const DEMO_ENVS = [
  { name: 'prod', color: 'red' },
  { name: 'dev', color: 'green' },
  { name: 'test', color: 'yellow' },
];

/**
 * 在指定目录里铺一份示例清单。
 *
 * 目录结构跟真实的一模一样 —— 同样的 `mw.yaml`、同样的
 * `components/<slug>/component.yaml`、同样的 `envs/<env>.env`。
 * 所以示例环境里能试的一切（导入、补丁、回滚、时间机器）都是真的。
 *
 * @param {string} root 示例存储的根目录
 * @returns {{root:string, components:string[], secrets:string[]}}
 */
export function seedDemo(root) {
  const base = path.resolve(root);
  const storeDir = path.join(base, 'components');
  const secretFile = path.join(base, 'secrets.txt');

  fs.mkdirSync(storeDir, { recursive: true });

  // 重铺一次 = 彻底重来 —— 之前的历史、审计、打卡点全部清掉。
  // 不然「示例」里会带着上次试用留下的痕迹，看着像假数据不干净。
  for (const d of ['history', 'secrets-history', 'locks']) {
    fs.rmSync(path.join(base, '.mw', d), { recursive: true, force: true });
  }
  fs.rmSync(path.join(base, '.mw', 'seen.json'), { force: true });
  fs.rmSync(path.join(base, '.mw', 'audit.jsonl'), { force: true });

  // mw.yaml
  const yaml = stringifyYaml({
    schema_version: 1,
    store_dir: 'components',
    baseline_env: 'prod',
    envs: DEMO_ENVS,
    secret: { file: 'secrets.txt', format: 'kv' },
  });
  fs.writeFileSync(path.join(base, 'mw.yaml'), yaml, { mode: 0o600 });

  // 密钥文件（示例用的假密钥）
  const kv = Object.entries(DEMO_SECRETS)
    .map(([k, v]) => `${k} = ${v}`)
    .join('\n');
  fs.writeFileSync(secretFile, kv, { mode: 0o600 });

  // 组件
  for (const c of DEMO_COMPONENTS) {
    const dir = path.join(storeDir, c.slug);
    fs.mkdirSync(path.join(dir, 'envs'), { recursive: true });
    const meta = {
      name: c.name,
      type: c.type,
      tags: c.tags || [],
      aliases: c.aliases || [],
      owner: 'local',
      instances: {},
    };
    for (const [env, vars] of Object.entries(c.envs)) {
      const list = Object.entries(vars).map(([key, value]) => ({ key, value }));
      fs.writeFileSync(path.join(dir, 'envs', `${env}.env`),
        renderEnv(list, `${c.name} / ${env}`), { mode: 0o600 });
      meta.instances[env] = { version: 'v1', notes: '示例实例' };
    }
    fs.writeFileSync(path.join(dir, 'component.yaml'), stringifyYaml(meta), { mode: 0o600 });
  }

  return {
    root: base,
    components: DEMO_COMPONENTS.map((c) => c.slug),
    secrets: Object.keys(DEMO_SECRETS),
  };
}

/**
 * 把示例数据清掉。
 *
 * 只删自己铺的那些东西 —— 别的文件一律不动。
 */
export function clearDemo(root) {
  const base = path.resolve(root);
  const storeDir = path.join(base, 'components');
  const removed = [];
  for (const c of DEMO_COMPONENTS) {
    const dir = path.join(storeDir, c.slug);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(c.slug);
    }
  }
  const secretFile = path.join(base, 'secrets.txt');
  if (fs.existsSync(secretFile)) fs.rmSync(secretFile, { force: true });
  // 历史、审计、打卡点也一并清掉 —— 留着它们没意义
  for (const d of ['history', 'secrets-history', 'locks']) {
    fs.rmSync(path.join(base, '.mw', d), { recursive: true, force: true });
  }
  fs.rmSync(path.join(base, '.mw', 'seen.json'), { force: true });
  fs.rmSync(path.join(base, '.mw', 'audit.jsonl'), { force: true });
  return removed;
}

export { DEMO_COMPONENTS, DEMO_SECRETS };
