/**
 * 变更历史：让「上一次更新是什么样」变成能查的东西。
 *
 * 真相源仍然是 .env 文件，历史是它的**快照链**：
 *
 *   .mw/history/<slug>/<env>/index.json        版本索引
 *   .mw/history/<slug>/<env>/v3.env             v3 时刻的 .env 全文
 *   .mw/secrets-history/<slug>/<env>/v3.json    v3 时刻**发生变化**的密钥值
 *
 * 两个目录都在应用根下（不在 store_dir 里），默认不进 git。
 *
 * 关键性质：
 *   1. 快照里的密钥是 `@secret:KEY` 引用，不是明文 —— 所以「上次的配置长什么样」
 *      可以零成本回看，不会多出一份密码副本。
 *   2. 「上次的密码是多少」由 secrets-history 回答：每个版本只记**自己这一版变化过的**
 *      密钥的新值，从目标版本往回找最近一条，即「那个时刻的值」。
 *      删除即 tombstone（值为 null）。
 *   3. 密钥历史单独一个目录，可以整目录删除来抹掉所有密码副本。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseEnv, secretRefOf } from './env.js';

const INDEX = 'index.json';

function ensureDir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, mode });
  try { fs.chmodSync(dir, mode); } catch { /* 某些文件系统不支持 chmod */ }
}

function writeJson(file, data, mode = 0o600) {
  ensureDir(path.dirname(file), 0o700);
  // 原子写：先写临时文件再 rename。
  // 直接 writeFileSync 的话，断电会留下半截 JSON —— 而索引是**全部历史**的目录。
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch { /* 某些文件系统不支持 chmod */ }
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : fallback;
  } catch {
    return fallback;
  }
}

function hash(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}

/** 版本号里的数字（v12 → 12）。 */
function versionNum(id) {
  const n = parseInt(String(id || '').replace(/^v/, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

/** 统计两份变量表的差异。 */
/**
 * 差异统计。
 *
 * 密钥比的是「**值 + ref 名字**」两样：
 *   - 密码轮换 → 值变了 → 算改了 ✓
 *   - ref 改名（REDIS_PASSWORD → REDIS_PASSWORD_2）→ 值没变，名字变了 → 也要算改了 ✓
 *
 * 只比值会漏掉改名那一种 —— .env 里那行明明变了，工具却说「没变」。
 * 只比 ref 名字又会漏掉轮换 —— 那才是密码轮换的主场景。
 */
export function diffStats(varsA, varsB) {
  const ma = new Map(varsA.map((v) => [v.key, v]));
  const mb = new Map(varsB.map((v) => [v.key, v]));
  const keys = [...new Set([...ma.keys(), ...mb.keys()])].sort();
  let added = 0;
  let removed = 0;
  let changed = 0;
  const touched = [];
  for (const k of keys) {
    const a = ma.get(k);
    const b = mb.get(k);
    if (a === undefined && b !== undefined) { added += 1; touched.push(k); }
    else if (a !== undefined && b === undefined) { removed += 1; touched.push(k); }
    else if (!sameVar(a, b)) { changed += 1; touched.push(k); }
  }
  return { added, removed, changed, keys: touched };
}

/** 两个变量算不算「同一个」：值一样，而且 ref 名字也一样。 */
function sameVar(a, b) {
  if (a.value !== b.value) return false;
  return (a.secretRef || null) === (b.secretRef || null);
}

/** 取出版本里引用到的所有密钥名。 */
function refsOf(vars) {
  const out = new Set();
  for (const v of vars) {
    const ref = secretRefOf(v.value);
    if (ref) out.add(ref);
  }
  return out;
}

export class History {
  /**
   * @param {string} root 应用根目录（mw.yaml 所在目录）
   * @param {object} secrets SecretStore，用于取密钥当前值
   */
  constructor(root, secrets) {
    this.root = path.resolve(root);
    this.secrets = secrets || null;
    this.dir = path.join(this.root, '.mw', 'history');
    this.secretDir = path.join(this.root, '.mw', 'secrets-history');
  }

  envDir(slug, env) { return path.join(this.dir, slug, env); }
  secretEnvDir(slug, env) { return path.join(this.secretDir, slug, env); }

  /**
   * 磁盘上有哪些版本文件。
   *
   * 索引坏了的时候，**磁盘才是真的** —— 每个 vN.env 都是一版快照。
   * 索引只是目录，丢了能重建；快照丢了就没了。
   */
  diskVersions(slug, env) {
    const dir = this.envDir(slug, env);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      const m = /^v(\d+)\.env$/.exec(f);
      if (!m) continue;
      let at = null;
      try {
        at = new Date(fs.statSync(path.join(dir, f)).mtimeMs).toISOString();
      } catch { /* 拿不到就用 null */ }
      out.push({ id: `v${m[1]}`, n: parseInt(m[1], 10), at });
    }
    return out.sort((a, b) => a.n - b.n);
  }

  /** 从磁盘上的 vN.env 反向重建索引条目。 */
  recoveredEntry(d) {
    return {
      id: d.id,
      at: d.at,
      action: 'recovered',
      summary: '从磁盘补回（索引里缺这一条）',
      keys: [],
      added: 0,
      removed: 0,
      changed: 0,
      secretChanged: 0,
      hash: '',
      recovered: true,
    };
  }

  /**
   * 读版本索引。
   *
   * 关键：**索引坏了不许假装历史是空的**。
   * 假装是空的 → 下一次写入从 v1 开始 → 直接覆盖掉旧快照 → 用户攒了几个月的历史没了。
   * 所以这里宁可返回「从磁盘重建」的条目，也不能返回空数组。
   */
  readIndex(slug, env) {
    const file = path.join(this.envDir(slug, env), INDEX);
    const disk = this.diskVersions(slug, env);

    if (!fs.existsSync(file)) {
      return { versions: disk.map((d) => this.recoveredEntry(d)), recovered: disk.length > 0 };
    }

    let data = null;
    let corrupt = false;
    let error = null;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || !Array.isArray(data.versions)) throw new Error('索引结构不对');
    } catch (e) {
      corrupt = true;
      error = e.message;
      data = { versions: [] };
    }

    // 磁盘上有、索引里没有的版本 —— 补回来（写索引时断电就会这样）
    const known = new Set(data.versions.map((v) => v.id));
    for (const d of disk) {
      if (!known.has(d.id)) {
        data.versions.push(this.recoveredEntry(d));
        corrupt = corrupt || false;
      }
    }
    data.versions.sort((a, b) => versionNum(a.id) - versionNum(b.id));
    if (corrupt) {
      data.corrupt = true;
      data.error = error;
