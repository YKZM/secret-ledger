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
      if (Date.now() > deadline) {
        throw new Error('另一个进程正在写这个环境，稍后再试');
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

export class Component {
  constructor(dir, meta) {
    this.dir = dir;
    this.meta = meta;
  }

  get slug() { return path.basename(this.dir); }
  get name() { return this.meta.name || this.slug; }
  get type() { return this.meta.type || ''; }
  get tags() { return this.meta.tags || []; }
  get aliases() { return this.meta.aliases || []; }
  get envsDir() { return path.join(this.dir, 'envs'); }

  envNames() {
    if (!fs.existsSync(this.envsDir)) return [];
    return fs.readdirSync(this.envsDir)
      .filter((f) => f.endsWith('.env'))
      .map((f) => f.slice(0, -4))
      .sort();
  }

  envPath(env) { return path.join(this.envsDir, `${env}.env`); }

  /** 读取某环境的变量列表。 */
  readEnv(env) {
    const file = this.envPath(env);
    if (!fs.existsSync(file)) return [];
    return parseEnv(fs.readFileSync(file, 'utf8')).vars;
  }

  /** 覆盖写入某环境的变量列表。返回写入的文本。 */
  writeEnv(env, vars) {
    const file = this.envPath(env);
    const content = renderEnv(vars, `${this.name} / ${env}`);
    writeAtomic(file, content);
    return content;
  }

  instance(env) {
    const inst = (this.meta.instances || {})[env] || {};
    return {
      env,
      version: inst.version || null,
      image: inst.image || this.meta.image || null,
      ports: inst.ports || this.meta.ports || null,
      notes: inst.notes || null,
      updatedAt: inst.updated_at || this.meta.updated_at || null,
      schema: inst.schema || null,
      schemaNote: inst.schema_note || null,
      entries: inst.entries || [],
    };
  }

  /** 该环境的 schema / migration 变更记录。 */
  schemaHistory(env) {
    const inst = (this.meta.instances || {})[env] || {};
    return inst.schema_history || [];
  }

  saveMeta() {
    writeAtomic(path.join(this.dir, 'component.yaml'), stringify(this.meta));
  }
}

export class Store {
  constructor(storeDir, opts = {}) {
    this.dir = path.resolve(storeDir);
    this.owner = opts.owner || 'local';
  }

  ensure() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** 列出全部组件。多用户预留：owner 不匹配的视为不存在。 */
  list() {
    if (!fs.existsSync(this.dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(this.dir)) {
      const dir = path.join(this.dir, entry);
      const metaFile = path.join(dir, 'component.yaml');
      if (!fs.existsSync(metaFile)) continue;
      let meta;
      try {
        meta = parse(fs.readFileSync(metaFile, 'utf8')) || {};
      } catch {
        continue;
      }
      const owner = meta.owner || 'local';
      if (owner !== this.owner) continue;
      meta.name = meta.name || entry;
      meta.slug = entry;
      out.push(new Component(dir, meta));
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    return out;
  }

  get(slug) {
    const dir = path.join(this.dir, slug);
    const metaFile = path.join(dir, 'component.yaml');
    if (!fs.existsSync(metaFile)) {
      const alt = this.list().find((c) => c.name === slug || c.slug === slug);
      return alt || null;
    }
    const meta = parse(fs.readFileSync(metaFile, 'utf8')) || {};
    meta.name = meta.name || slug;
    meta.slug = slug;
    return new Component(dir, meta);
  }

  /** 按名字模糊查找（用于命令行的部分匹配）。 */
  findByName(name) {
    const exact = this.get(slugify(name)) ||
      this.list().find((c) => c.name === name || c.aliases.includes(name));
    if (exact) return exact;
    const low = String(name).toLowerCase();
    // 太短的名字不猜 —— "st" 命中 "hist" 那种事，谁都受不了
    if (low.length < 3) return null;
    const hits = this.list().filter((c) =>
      c.name.toLowerCase().includes(low) || c.slug.toLowerCase().includes(low) ||
      c.aliases.some((a) => String(a).toLowerCase().includes(low)));
    // 命中好几个就不猜了 —— 猜错一个，就是把密码写进了别的组件
    return hits.length === 1 ? hits[0] : null;
  }

  /**
   * 「可能就是它」—— 只在**唯一**的时候才敢猜。
   *
   *   只有一个组件以它开头 → 大概是它（"redis" 命中 "redis 主库"）
   *   一旦有多个候选       → 不猜，宁可新建一个
   *
   * 拿不准就不猜 —— 猜错一个，就是把密码写进了别的组件。
   */
  findFuzzy(name) {
    const exact = this.get(slugify(name)) || this.list().find((c) => c.name === name);
    if (exact) return exact;
    const key = String(name).toLowerCase();
    if (key.length < 3) return null;
    const hits = this.list().filter((c) =>
      c.name.toLowerCase().startsWith(key) || c.slug.toLowerCase().startsWith(key));
    return hits.length === 1 ? hits[0] : null;
  }

  /** 新建组件。已存在则复用。 */
  create(name, extra = {}) {
    const slug = slugify(name);
    let slugFinal = slug;
    let n = 2;
    while (fs.existsSync(path.join(this.dir, slugFinal))) slugFinal = `${slug}-${n++}`;
    const dir = path.join(this.dir, slugFinal);
    fs.mkdirSync(path.join(dir, 'envs'), { recursive: true });
    const now = new Date().toISOString();
    const meta = {
      v: 1,
      id: randomUUID(),
      name,
      slug: slugFinal,
      type: extra.type || '',
      aliases: extra.aliases || [],
      tags: extra.tags || [],
      image: extra.image || '',
      ports: extra.ports || [],
      notes: extra.notes || '',
      owner: this.owner,
      created_at: now,
      updated_at: now,
      instances: {},
    };
    for (const [k, v] of Object.entries(meta)) {
      if (v === '' || (Array.isArray(v) && !v.length)) delete meta[k];
    }
    const comp = new Component(dir, meta);
    comp.saveMeta();
    return comp;
  }

  /** 确保组件存在（按名字）。 */
  /**
   * 复用还是新建？—— **只认完全一样的名字**。
   *
   * 之前这里会做模糊匹配，于是新建一个叫 "st" 的组件，
   * 会被认成已经存在的 "history" —— 然后你就在改一个你压根没提过的组件。
   * 这种事一次就够记一辈子了。
   *
   * 名字对不上就是另一个组件 —— 宁可新建一个。
   */
  ensure(name, extra = {}) {
    const slug = slugify(name);
    const low = String(name).toLowerCase();
    const found = this.list().find((c) =>
      c.name.toLowerCase() === low || c.slug.toLowerCase() === slug.toLowerCase());
    return found || this.create(name, extra);
  }

  updateMeta(slug, patch) {
    const comp = this.get(slug);
    if (!comp) return null;
    const allowed = ['name', 'type', 'aliases', 'tags', 'image', 'ports', 'notes'];
    for (const k of allowed) {
      if (patch[k] !== undefined) comp.meta[k] = patch[k];
    }
    comp.meta.updated_at = new Date().toISOString();
    comp.saveMeta();
    return comp;
  }

  setInstance(slug, env, patch) {
    const comp = this.get(slug);
    if (!comp) return null;
    if (!comp.meta.instances) comp.meta.instances = {};
    const prev = comp.meta.instances[env] || {};
    // 白名单：只让这几个字段从接口进来。
    // 不加白名单的话，body 里多带一个键就会被原样写进 component.yaml。
    const allowed = ['version', 'image', 'ports', 'notes'];
    const clean = {};
    for (const k of allowed) {
      if (patch[k] !== undefined) clean[k] = patch[k];
    }
    comp.meta.instances[env] = { ...prev, ...clean, updated_at: new Date().toISOString() };
    comp.meta.updated_at = new Date().toISOString();
    comp.saveMeta();
    return comp;
  }

  /** 写某环境变量（整表覆盖）。 */
  setVars(slug, env, vars) {
    const comp = this.get(slug);
    if (!comp) return null;
    comp.writeEnv(env, vars);
    return comp;
  }

  /** 修改变量表中的一项；返回新的变量表。 */
  setVar(slug, env, key, value) {
    const comp = this.get(slug);
    if (!comp) return null;
    const vars = comp.readEnv(env);
    const idx = vars.findIndex((v) => v.key === key);
    const item = { key, value, raw: `${key}=${value}`, secretRef: secretRefOf(value) };
    if (idx >= 0) vars[idx] = item; else vars.push(item);
    comp.writeEnv(env, vars);
    return vars;
  }

  removeVar(slug, env, key) {
    const comp = this.get(slug);
    if (!comp) return null;
    const vars = comp.readEnv(env).filter((v) => v.key !== key);
    comp.writeEnv(env, vars);
    return vars;
  }

  /**
   * 记录一次 schema / migration 变更。
   * 存在 component.yaml 里 —— 是配置元数据，不是密钥，可以进 git 一起 diff。
   */
  setSchema(slug, env, { schema, note }) {
    const comp = this.get(slug);
    if (!comp) return null;
    if (!comp.meta.instances) comp.meta.instances = {};
    const prev = comp.meta.instances[env] || {};
    const history = Array.isArray(prev.schema_history) ? [...prev.schema_history] : [];
    const at = new Date().toISOString();
    if (schema !== undefined && schema !== null && String(schema) !== String(prev.schema || '')) {
      history.push({ at, from: prev.schema || null, to: schema, note: note || '' });
    } else if (note !== undefined && note !== null && String(note) !== String(prev.schema_note || '')) {
      history.push({ at, from: prev.schema || null, to: prev.schema || null, note: note || '' });
    }
    const patch = { schema_history: history };
    if (schema !== undefined && schema !== null) patch.schema = schema;
    if (note !== undefined && note !== null) patch.schema_note = note;
    comp.meta.instances[env] = { ...prev, ...patch, updated_at: at };
    comp.meta.updated_at = at;
    comp.saveMeta();
    return comp;
  }

  /**
   * 设置某个环境的连接条目。
   * 条目只声明「哪个变量扮演什么角色」，值仍然在 .env 里，不复制。
   */
  setEntries(slug, env, entries) {
    const comp = this.get(slug);
    if (!comp) return null;
    if (!comp.meta.instances) comp.meta.instances = {};
    const prev = comp.meta.instances[env] || {};
    const clean = (Array.isArray(entries) ? entries : []).map((e, i) => {
      const out = {
        label: e.label || `条目 ${i + 1}`,
        varPrefix: e.varPrefix || '',
        scheme: e.scheme || '',
        host: e.host || '',
        port: e.port || '',
        user: e.user || '',
        password: e.password || '',
        notes: e.notes || '',
      };
      return out;
    });
    comp.meta.instances[env] = {
      ...prev,
      entries: clean,
      updated_at: new Date().toISOString(),
    };
    comp.meta.updated_at = new Date().toISOString();
    comp.saveMeta();
    return comp;
  }

  remove(slug) {
    const dir = path.join(this.dir, slug);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
