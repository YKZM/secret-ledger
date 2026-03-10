/**
 * 密钥后端。
 *
 * 原则：不强制迁移用户已有的密钥文件。默认读用户指定的文件，
 * 自动嗅探格式（kv / json / plain）；也可用 macOS 钥匙串。
 *
 * 安全约定：
 *   - 任何返回给上层的密钥值都不带明文日志
 *   - 写钥匙串时值从 stdin 传入，不出现在命令行（ps 可见）
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const KV = /^([A-Za-z0-9_.\-]+)\s*[=:]\s*(.*)$/;
/** 拆出「键 / 分隔符 / 值」三段 —— 分隔符要原样保留。 */
const KV_SPLIT = /^([A-Za-z0-9_.\-]+)(\s*[=:]\s*)(.*)$/;

/** 解析 key=value / key: value 文本。 */
export function parseKv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = KV.exec(line);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/** 每行一个裸值。 */
export function parsePlain(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    out[line] = line;
  }
  return out;
}

/** 嗅探格式。返回 {format, data}。 */
export function sniff(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const data = JSON.parse(trimmed);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        return { format: 'json', data };
      }
    } catch { /* 继续嗅探 */ }
  }
  const kv = parseKv(text);
  if (kv && Object.keys(kv).length) {
    const meaningful = text.split(/\r?\n/).filter(
      (l) => l.trim() && !l.trim().startsWith('#') && !l.trim().startsWith('//'));
    if (meaningful.length === Object.keys(kv).length) {
      return { format: 'kv', data: kv };
    }
  }
  return { format: 'plain', data: parsePlain(text) };
}

export function parseSecretFile(file, format = 'auto') {
  const text = fs.readFileSync(file, 'utf8');
  if (format === 'json') {
    const data = JSON.parse(text);
    return { format: 'json', data: data && typeof data === 'object' ? data : {} };
  }
  if (format === 'kv') return { format: 'kv', data: parseKv(text) };
  if (format === 'plain') return { format: 'plain', data: parsePlain(text) };
  return sniff(text);
}

/**
 * 找出某个键在文件里的行号。找不到返回 -1。
 *
 * 注释行和空行不算 —— 键只可能出现在真正的赋值行上。
 */
function findKeyLine(lines, key) {
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) continue;
    const m = KV.exec(t);
    if (m && m[1] === key) return i;
  }
  return -1;
}

/** 文件里其它键用的分隔符（`=` 还是 `: `）—— 新键跟着走。 */
function guessSeparator(lines) {
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) continue;
    const m = KV_SPLIT.exec(t);
    if (m) return m[2];
  }
  return '=';
}

/** 值里有空白就得加引号，否则解析时首尾空白会被吃掉。 */
function quoteIfNeeded(value) {
  const v = String(value);
  if (!/\s/.test(v)) return v;
  if (v.includes('"')) return `'${v}'`;
  return `"${v}"`;
}

/** 文件的行级结构 —— **不含任何明文**。 */
export function secretStructure(file, format = 'auto') {
  if (!fs.existsSync(file)) return { format, lines: [] };
  const text = fs.readFileSync(file, 'utf8');
  const fmt = format === 'auto' ? sniff(text).format : format;
  const lines = text.split(/\r?\n/);
  const out = [];
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (!t) { out.push({ line: i + 1, kind: 'blank' }); return; }
    if (t.startsWith('#') || t.startsWith('//')) { out.push({ line: i + 1, kind: 'comment' }); return; }
    if (fmt === 'json') { out.push({ line: i + 1, kind: 'other' }); return; }
    const m = KV_SPLIT.exec(t);
    if (m) { out.push({ line: i + 1, kind: 'kv', key: m[1], mask: mask() }); return; }
    // 裸值行：这一行**就是**值，绝不能回传
    out.push({ line: i + 1, kind: 'bare' });
  });
  return { format: fmt, lines: out };
}

/** 文件后端：读写用户已有的密钥文件。 */
export class FileSecretBackend {
  constructor(file, format = 'auto') {
    this.file = path.resolve(file);
    this.format = format;
  }

  get name() { return 'file'; }

  exists() { return fs.existsSync(this.file); }

  describe() { return `file:${this.file}`; }

  list() {
    if (!this.exists()) return {};
    try {
      return parseSecretFile(this.file, this.format).data;
    } catch {
      return {};
    }
  }

  get(key) {
    const data = this.list();
    return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
  }

  /**
   * 写一个键 —— **只动这一行**。
   *
   * 为什么这么较劲：用户的密钥文件是他自己的文件。注释、顺序、格式都是他的。
   * 整文件重写会把「# 我的密钥文件」这类注释吃掉、把顺序打乱、
   * 甚至把 plain 格式改成 kv —— 那等于偷偷迁移了用户的文件。
   *
   * 所以：键在文件里就只替换那一行的值；不在就按文件自己的风格追加一行。
   * 别的行一个字节都不动。
   */
  set(key, value) {
    if (!this.exists()) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, '', { mode: 0o600 });
    }
    if (this.format === 'auto') {
      this.format = sniff(fs.readFileSync(this.file, 'utf8')).format;
    }
    if (this.format === 'json') return this._setJson(key, value);
    if (this.format === 'plain') return this._setPlain(key, value);
    return this._setKv(key, value);
  }

  _setKv(key, value) {
    const { lines, eol } = this._read();
    const at = findKeyLine(lines, key);
    if (at >= 0) {
      const m = KV_SPLIT.exec(lines[at].trim());
      const sep = m ? m[2] : '=';
      lines[at] = `${key}${sep}${quoteIfNeeded(value)}`;
    } else {
      this._append(lines, `${key}${guessSeparator(lines)}${quoteIfNeeded(value)}`);
    }
    this._write(lines, eol);
    return true;
  }

  _setPlain(key, value) {
    const { lines, eol } = this._read();
    // plain 格式里「键」就是那一行的内容本身
    const at = lines.findIndex((l) => l.trim() === key);
    if (at >= 0) lines[at] = String(value);
    else this._append(lines, String(value));
    this._write(lines, eol);
    return true;
  }

  _setJson(key, value) {
    const text = fs.readFileSync(this.file, 'utf8');
    const data = JSON.parse(text);
    data[key] = value; // 已有键保持原位，新键追加到末尾
    const indent = detectIndent(text);
    const out = JSON.stringify(data, null, indent) + (text.endsWith('\n') ? '\n' : '');
    this._write([out.replace(/\n$/, '')], '\n');
    return true;
  }

  /**
   * 删掉一个键。
   *
   * 为什么需要：改名的时候要「旧名删掉、新名加上」，
   * 否则旧名会一直躺在密钥文件里 —— 将来又是一个「两处同值」的秘密。
   *
   * 只删那一行，其余原样保留。
   */
  delete(key) {
    if (!this.exists()) return false;
    if (this.format === 'auto') {
      this.format = sniff(fs.readFileSync(this.file, 'utf8')).format;
    }
    if (this.format === 'json') {
      const text = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(text);
      if (!Object.prototype.hasOwnProperty.call(data, key)) return false;
      delete data[key];
      const indent = detectIndent(text);
      const out = JSON.stringify(data, null, indent) + (text.endsWith('\n') ? '\n' : '');
      this._write([out.replace(/\n$/, '')], '\n');
      return true;
    }
    const { lines, eol } = this._read();
    if (this.format === 'plain') {
      const at = lines.findIndex((l) => l.trim() === key);
      if (at < 0) return false;
      lines.splice(at, 1);
    } else {
      const at = findKeyLine(lines, key);
      if (at < 0) return false;
      lines.splice(at, 1);
    }
    this._write(lines, eol);
    return true;
  }

  _read() {
    const text = fs.readFileSync(this.file, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return { lines: text.split(/\r?\n/), eol };
  }

  /** 追加一行 —— 插在文件末尾的换行之前，别多出一个空行。 */
  _append(lines, line) {
    if (lines.length && lines[lines.length - 1] === '') lines.splice(lines.length - 1, 0, line);
    else lines.push(line);
  }

  /** 原子写。**保留原文件的权限** —— 用户的文件不该被我们改权限。 */
  _write(lines, eol) {
    let mode = 0o600;
    try { mode = fs.statSync(this.file).mode & 0o777; } catch { /* 新文件用 0600 */ }
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, lines.join(eol), { mode });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, mode); } catch { /* 某些文件系统不支持 */ }
  }
}

/** JSON 的缩进 —— 从原文里看出来，别自己决定。 */
function detectIndent(text) {
  const m = /\n([ \t]+)"/.exec(text);
  return m ? m[1] : 2;
}

/** macOS 钥匙串后端。 */
export class KeychainSecretBackend {
  constructor(namespace = 'mw') {
    this.namespace = namespace;
  }

  get name() { return 'keychain'; }

  exists() {
    return process.platform === 'darwin' && fs.existsSync('/usr/bin/security');
  }

  describe() { return `keychain:${this.namespace}`; }

  list() { return {}; } // 钥匙串不支持高效全量列举

  get(key) {
    if (!this.exists()) return undefined;
    const res = spawnSync('security', ['find-generic-password', '-s', this.namespace,
      '-a', key, '-w'], { encoding: 'utf8' });
    if (res.status !== 0) return undefined;
    return res.stdout.trim();
  }

  set(key, value) {
    if (!this.exists()) throw new Error('仅 macOS 支持钥匙串后端');
    // 值走 stdin，避免出现在命令行（ps 可见）
    const res = spawnSync('security', ['add-generic-password', '-U', '-s',
      this.namespace, '-a', key, '-w'], { input: value, encoding: 'utf8' });
    if (res.status !== 0) throw new Error('写入钥匙串失败');
    return true;
  }

  delete(key) {
    if (!this.exists()) return false;
    const res = spawnSync('security', ['delete-generic-password', '-s',
      this.namespace, '-a', key], { encoding: 'utf8' });
    return res.status === 0;
  }
}

/** 聚合后端：文件优先，其次钥匙串。 */
export class SecretStore {
  constructor(config) {
    this.backends = [];
    if (config.secretFile) {
      this.backends.push(new FileSecretBackend(config.secretFile, config.secretFormat));
    }
    if (config.keychainNamespace) {
      this.backends.push(new KeychainSecretBackend(config.keychainNamespace));
    }
  }

  describe() {
    return this.backends.map((b) => b.describe()).join(' | ') || '未配置';
  }

  list() {
    const merged = {};
    for (const b of [...this.backends].reverse()) Object.assign(merged, b.list());
    return merged;
  }

  get(key) {
    for (const b of this.backends) {
      const v = b.get(key);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  set(key, value) {
    for (const b of this.backends) {
      if (b.name === 'file' && b.exists()) return b.set(key, value);
    }
    for (const b of this.backends) {
      if (b.name === 'keychain') return b.set(key, value);
    }
    throw new Error('没有可写的密钥后端，请先在 mw.yaml 里配置 secret.file');
  }

  /**
   * 删一个密钥。文件后端优先，找不到就退到钥匙串。
   * @returns {boolean} 真的删掉了没有
   */
  delete(key) {
    for (const b of this.backends) {
      if (b.name === 'file' && b.exists() && b.delete(key)) return true;
    }
    for (const b of this.backends) {
      if (b.name === 'keychain' && b.delete(key)) return true;
    }
    return false;
  }

  /** 后端里到底存了什么格式（用于设置页展示）。 */
  info() {
    return this.backends.map((b) => {
      if (b.name !== 'file') return { name: 'keychain', ok: b.exists(), detail: b.describe() };
      if (!b.exists()) {
        return { name: 'file', ok: false, detail: b.describe(), message: '文件不存在' };
      }
      let parsed = null;
      try {
        parsed = parseSecretFile(b.file, b.format);
      } catch (e) {
        return { name: 'file', ok: false, detail: b.describe(), message: '解析失败' };
      }
      return {
        name: 'file',
        ok: true,
        detail: b.describe(),
        format: parsed.format,
        count: Object.keys(parsed.data).length,
      };
    });
  }

  /**
   * 文件的行级结构 —— 让用户看得见自己的文件长什么样。
   *
   * 只回传**结构**（哪一行是注释、哪一行是键），不回传任何值。
   */
  structure() {
    for (const b of this.backends) {
      if (b.name === 'file') {
        if (!b.exists()) {
          return { ok: false, backend: 'file', file: b.file, message: '文件不存在', lines: [] };
        }
        try {
          const s = secretStructure(b.file, b.format);
          return {
            ok: true,
            backend: 'file',
            file: b.file,
            format: s.format,
            lines: s.lines,
            comments: s.lines.filter((l) => l.kind === 'comment').length,
            keys: s.lines.filter((l) => l.kind === 'kv').length,
            blanks: s.lines.filter((l) => l.kind === 'blank').length,
          };
        } catch (e) {
          return { ok: false, backend: 'file', file: b.file, message: '解析失败', lines: [] };
        }
      }
    }
    for (const b of this.backends) {
      if (b.name === 'keychain') {
        return { ok: true, backend: 'keychain', file: null, lines: [], comments: 0, keys: 0, blanks: 0 };
      }
    }
    return { ok: false, message: '没有配置密钥文件', lines: [] };
  }
}

/** 定长掩码 —— 不泄漏长度，也不泄漏前后缀。 */
export function mask() {
  return '••••••••';
}
