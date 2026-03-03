/**
 * 数据层：组件 / 环境实例 / 变量 的读写。
 *
 * 真相源是文件树：
 *   components/<slug>/component.yaml
 *   components/<slug>/envs/<env>.env
 *
 * 写入用「临时文件 + rename」保证原子性；跨进程写用目录锁串行化。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from './yaml.js';
import { parseEnv, renderEnv, secretRefOf } from './env.js';

const LOCK_STALE_MS = 10_000;

/** 组件名 → 目录名 slug。 */
export function slugify(name) {
  const s = String(name)
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w一-龥.-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return s || 'component';
}

/** 原子写文件。 */
export function writeAtomic(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

/** 目录锁（mkdir 是原子的）。 */
export async function withLock(dir, fn) {
  const lockDir = path.join(dir, '.mw-lock');
  const deadline = Date.now() + 5000;
  let got = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      got = true;
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch { /* 并发释放了 */ }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  if (!got) throw new Error('获取文件锁超时');
  try {
    return await fn();
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

/** 同步睡眠 —— 同步锁里等锁的时候要它。 */
function sleepSync(ms) {
  // Atomics.wait 是唯一能在同步代码里让出 CPU 的办法（Node 里没有 Atomics.sleep）
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

/**
 * 同步目录锁。
 *
 * 为什么需要同步版：写历史的流程是「读索引 → 算下一个版本号 → 写索引」，
 * 这三步之间不能有别人插进来。异步锁没法用在这条同步链上。
 *
 * 跨进程才需要它 —— 同一个进程里 JS 是单线程的，同步函数天然不会被打断。
 */
export function withLockSync(dir, fn, timeoutMs = 5000) {
  const lockDir = path.join(dir, '.mw-lock');
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* noop */ }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      // **不能带 recursive** —— 带了就变成幂等 mkdir，已存在也不报错，锁就形同虚设
      fs.mkdirSync(lockDir, { mode: 0o700 });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch { /* 并发释放了 */ }
