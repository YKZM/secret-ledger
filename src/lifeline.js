/**
 * 变量生命线：把**一个变量**摊成一条线。
 *
 * 为什么要有这个：
 *   组件视图回答的是「redis 的 dev 环境长什么样」——
 *   但用户真正卡住的时候，问的其实是**变量**：
 *
 *     「REDIS_PASSWORD 是什么时候第一次出现的？」
 *     「这个变量只在 prod 有，dev/test 都没有 —— 什么时候加的？」
 *     「我上个月改的那个端口，是在这几个实例里改的吗？」
 *     「同名变量在几个中间件里指向的其实是不同的东西？」
 *
 *   这些问题的形状是**变量**，不是组件，也不是环境。
 *   组件抽屉要一层层点进去，时间轴要一条条扫过去 ——
 *   都在赌「你已经知道该看哪儿」。
 *
 * 这里做两个正交的视角：
 *   · **并排**（广度）—— 这个变量在所有实例里现在长什么样，哪些缺、哪些值不同
 *   · **生命线**（时间）—— 每个实例上这个变量的出生、变化、消失
 *
 * 安全约束（和别处一致）：
 *   响应里**绝不含密钥明文**。密钥只给引用名 + 掩码；
 *   「两个实例的密码是不是同一个」这种比较在**服务端**做完，
 *   只回一个分组号（1 / 2 / 3…）—— 不回哈希，也不回明文。
 */

import fs from 'node:fs';
import { secretRefOf } from './env.js';

/** 每个实例最多回看多少版 —— 防止历史攒了几千版时页面卡死。 */
const MAX_VERSIONS = 200;

/** 版本号里的数字（v12 → 12）。 */
function versionNum(id) {
  const n = parseInt(String(id || '').replace(/^v/, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

/** 取密钥后端的当前值 —— 拿不到就返回 undefined，不报错。 */
function makeResolver(secrets) {
  if (!secrets) return () => undefined;
  return (ref) => {
    try { return secrets.get(ref); } catch { return undefined; }
  };
}

/**
 * 仓库里出现过的所有变量名。
 *
 * 生命线的入口需要一个「有哪些变量可选」的清单。
 *
 * **连已经删光的变量也要在清单里** —— 「这个变量我以前配过，
 * 什么时候删的？」这个问题，只有查得到名字才答得上来。
 * 历史键从版本索引的 `keys` 里收（不用去翻快照，很便宜）。
 */
export function collectKeys(ctx) {
  const { store, history } = ctx;
  const map = new Map();
  const touch = (key) => {
    if (!map.has(key)) {
      map.set(key, { key, instances: 0, components: new Set(), envs: new Set(), secret: false, gone: false });
    }
    return map.get(key);
  };

  for (const c of store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const it = touch(v.key);
        it.instances += 1;
        it.components.add(c.slug);
        it.envs.add(env);
        if (secretRefOf(v.value)) it.secret = true;
      }
    }
  }

  // 历史里出现过、现在没了的变量
  if (history) {
    for (const c of store.list()) {
      for (const env of c.envNames()) {
        let index;
        try { index = history.readIndex(c.slug, env); } catch { continue; }
        for (const v of index.versions || []) {
          for (const key of v.keys || []) {
            const it = touch(key);
            if (it.instances === 0) it.gone = true;
          }
        }
      }
    }
  }

  return [...map.values()]
    .map((k) => ({
      key: k.key,
      instances: k.instances,
      components: k.components.size,
      envs: k.envs.size,
      secret: k.secret,
