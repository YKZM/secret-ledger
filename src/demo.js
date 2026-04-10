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
