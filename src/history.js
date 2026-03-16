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
    }
    return data;
  }

  writeIndex(slug, env, index) {
    writeJson(path.join(this.envDir(slug, env), INDEX), index, 0o600);
  }

  /**
   * 下一个版本号。
   *
   * 取**索引和磁盘的较大值** + 1 —— 索引少了条目也不会覆盖磁盘上已有的快照。
   */
  nextId(index, slug, env) {
    let max = 0;
    for (const v of index.versions || []) {
      const n = versionNum(v.id);
      if (n > max) max = n;
    }
    if (slug && env) {
      for (const d of this.diskVersions(slug, env)) {
        if (d.n > max) max = d.n;
      }
    }
    return `v${max + 1}`;
  }

  /**
   * 记一个新版本。
   *
   * @param {object} p
   * @param {string} p.slug
   * @param {string} p.env
   * @param {string} p.action  动作（set / add / import / replace / rollback / adopt）
   * @param {string} p.summary 一句话说明
   * @param {string} p.content 该版本的 .env 全文
   * @param {Array}  p.varsBefore 变更前的变量表
   * @param {Array}  p.varsAfter  变更后的变量表
   * @returns {object} 新版本记录
   */
  record({ slug, env, action, summary, content, varsBefore = [], varsAfter = [] }) {
    const dir = this.envDir(slug, env);
    ensureDir(dir, 0o700);
    const index = this.readIndex(slug, env);
    const id = this.nextId(index, slug, env);
    const at = new Date().toISOString();
    const prevId = (index.versions || []).length
      ? index.versions[index.versions.length - 1].id
      : null;

    fs.writeFileSync(path.join(dir, `${id}.env`), content, { mode: 0o600 });

    // 密钥变化：本版本里「值变了 / 新增 / 被删除」的密钥
    const delta = this.computeSecretDelta(slug, env, prevId, varsAfter);
    if (Object.keys(delta).length) {
      writeJson(path.join(this.secretEnvDir(slug, env), `${id}.json`), delta, 0o600);
    }

    // 差异统计必须按**解算后的真实值**算：
    // 密码轮换时 .env 里只是 `@secret:REF` 没变，不解算就会显示「改了 0 个键」。
    const effBefore = this.effectiveVars(slug, env, prevId, varsBefore);
    const effAfter = this.effectiveVars(slug, env, null, varsAfter);
    const stat = diffStats(effBefore, effAfter);

    const rec = {
      id,
      at,
      action: action || 'update',
      summary: summary || '',
      keys: stat.keys,
      added: stat.added,
      removed: stat.removed,
      changed: stat.changed,
      secretChanged: Object.keys(delta).length,
      hash: hash(content),
    };
    index.versions = index.versions || [];
    index.versions.push(rec);
    this.writeIndex(slug, env, index);
    return rec;
  }

  /**
   * 把变量表里的 `@secret:REF` 换成真实值。
   * @param {string|null} atVersion 从哪个版本往回找密钥值；null 表示用当前密钥后端的值
   */
  effectiveVars(slug, env, atVersion, vars) {
    if (!this.secrets) return vars.map((v) => ({ key: v.key, value: v.value, secretRef: null }));
    return vars.map((v) => {
      const ref = secretRefOf(v.value);
      if (!ref) return { key: v.key, value: v.value, secretRef: null };
      const val = atVersion
        ? this.secretAt(slug, env, atVersion, ref)
        : this.secrets.get(ref);
      if (val === undefined || val === null) return { key: v.key, value: v.value, secretRef: ref };
      // ref 名字要留着 —— 改名也是一次「变了」
      return { key: v.key, value: val, secretRef: ref };
    });
  }

  /**
   * 计算「本版本相对上一版，哪些密钥的值变了」。
   * 值的来源是密钥后端的当前值（写完密钥后才调用本方法）。
   */
  computeSecretDelta(slug, env, prevId, varsAfter) {
    const delta = {};
    if (!this.secrets) return delta;

    const nowRefs = refsOf(varsAfter);
    for (const ref of nowRefs) {
      const cur = this.secrets.get(ref);
      if (cur === undefined) continue;
      const prev = prevId ? this.secretAt(slug, env, prevId, ref) : undefined;
      if (prev !== cur) delta[ref] = cur;
    }
    // 上一版有、这一版没有的密钥 → 记 tombstone
    if (prevId) {
      const prevVars = this.read(slug, env, prevId);
      if (prevVars) {
        for (const ref of refsOf(prevVars.vars)) {
          if (!nowRefs.has(ref)) delta[ref] = null;
        }
      }
    }
    return delta;
  }

  /**
   * 某个 ref 在指定版本时刻的值。
   * 从该版本往回找最近一条记录；值为 null 表示那时已不存在；undefined 表示本来就没有。
   */
  secretAt(slug, env, id, ref) {
    const index = this.readIndex(slug, env);
    const versions = index.versions || [];
    const pos = versions.findIndex((v) => v.id === id);
    if (pos < 0) return undefined;
    for (let i = pos; i >= 0; i -= 1) {
      const file = path.join(this.secretEnvDir(slug, env), `${versions[i].id}.json`);
      const data = readJson(file, null);
      if (data && Object.prototype.hasOwnProperty.call(data, ref)) {
        return data[ref];
      }
    }
    return undefined;
  }

  /** 版本列表（新的在前）。 */
  list(slug, env) {
    const index = this.readIndex(slug, env);
    const versions = [...(index.versions || [])].reverse();
    return versions;
  }

  /** 读某个版本的完整内容。 */
  read(slug, env, id) {
    const file = path.join(this.envDir(slug, env), `${id}.env`);
    if (!fs.existsSync(file)) return null;
    const content = fs.readFileSync(file, 'utf8');
    const { vars } = parseEnv(content);
    const index = this.readIndex(slug, env);
    const meta = (index.versions || []).find((v) => v.id === id) || null;
    return { id, content, vars, meta };
  }

  /**
   * 某个版本时刻的变量表，密钥已解算成真实值。
   */
  resolveAt(slug, env, id) {
    const v = this.read(slug, env, id);
    if (!v) return null;
    return v.vars.map((item) => {
      const ref = secretRefOf(item.value);
      if (!ref) return { key: item.key, value: item.value, secretRef: null };
      const real = this.secretAt(slug, env, id, ref);
      return {
        key: item.key,
        value: real === undefined || real === null ? item.value : real,
        secretRef: ref,
      };
    });
  }

  /**
   * 两个版本之间的差异。服务端解算密钥，只回传「是否不同」，不回传明文。
   */
  diff(slug, env, fromId, toId) {
    const a = this.resolveAt(slug, env, fromId);
    const b = this.resolveAt(slug, env, toId);
    if (!a || !b) return null;
    const ma = new Map(a.map((v) => [v.key, v]));
    const mb = new Map(b.map((v) => [v.key, v]));
    const keys = [...new Set([...ma.keys(), ...mb.keys()])].sort();
    const rows = [];
    for (const key of keys) {
      const va = ma.get(key);
      const vb = mb.get(key);
      const isSecret = Boolean(va && va.secretRef) || Boolean(vb && vb.secretRef);
      // 值一样**还不够** —— ref 名字变了也是变了（改名 / 换引用）
      const same = Boolean(va && vb && va.value === vb.value
        && (va.secretRef || null) === (vb.secretRef || null));
      rows.push({
        key,
        a: va && !isSecret ? va.value : null,
        b: vb && !isSecret ? vb.value : null,
        aRef: va && va.secretRef ? va.secretRef : null,
        bRef: vb && vb.secretRef ? vb.secretRef : null,
        inA: Boolean(va),
        inB: Boolean(vb),
        isSecret,
        diff: !same,
      });
    }
    return { rows, diffCount: rows.filter((r) => r.diff).length };
  }

  /**
   * 目标版本的密钥引用清单（界面上用来标出哪些是密钥）。
   */
  refsOfVersion(slug, env, id) {
    const v = this.read(slug, env, id);
    return v ? [...refsOf(v.vars)] : [];
  }

  /**
   * 当前工作副本是否被外部改过（没走工具直接编辑了 .env）。
   */
  externalDrift(slug, env, currentContent) {
    const versions = this.list(slug, env);
    if (!versions.length) return false;
    const newest = versions[0];
    return newest.hash !== hash(currentContent);
  }

  /** 删掉某个（组件 × 环境）的全部历史。 */
  clear(slug, env) {
    fs.rmSync(this.envDir(slug, env), { recursive: true, force: true });
    fs.rmSync(this.secretEnvDir(slug, env), { recursive: true, force: true });
  }

  /** 删掉全部历史（含所有密码副本）。 */
  clearAll() {
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.rmSync(this.secretDir, { recursive: true, force: true });
  }

  /** 统计信息（设置页展示）。 */
  stats() {
    const out = { envs: 0, versions: 0, secretVersions: 0, dir: this.dir, secretDir: this.secretDir };
    const walk = (base, cb) => {
      if (!fs.existsSync(base)) return;
      for (const slug of fs.readdirSync(base)) {
        const sdir = path.join(base, slug);
        if (!fs.statSync(sdir).isDirectory()) continue;
        for (const env of fs.readdirSync(sdir)) {
          const edir = path.join(sdir, env);
          if (!fs.statSync(edir).isDirectory()) continue;
          cb(slug, env, edir);
        }
      }
    };
    walk(this.dir, (slug, env, edir) => {
      out.envs += 1;
      const index = readJson(path.join(edir, INDEX), null);
      out.versions += (index && index.versions ? index.versions.length : 0);
    });
    walk(this.secretDir, (slug, env, edir) => {
      out.secretVersions += fs.readdirSync(edir).filter((f) => f.endsWith('.json')).length;
    });
    return out;
  }
}
