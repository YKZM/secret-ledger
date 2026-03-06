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
