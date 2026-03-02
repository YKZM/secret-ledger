/**
 * 极简 YAML 子集解析器 / 生成器 —— 零依赖。
 *
 * 支持：注释、嵌套映射、块序列、行内流式序列/映射、引号与裸标量、
 *       块标量（| > 及 -/+ 裁剪）、true/false/null、数字。
 * 不支持：锚点、别名、标签、多文档、复杂键。
 *
 * 只服务于本工具自己生成的 YAML，格式受控，因此刻意不做完整 YAML。
 */

const NUM = /^-?\d+$/;
const FLOAT = /^-?\d+\.\d+$/;

/** 去掉行尾注释（引号内的 # 保留）。 */
function stripComment(line) {
  let quote = null;
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
    out += ch;
  }
  return out;
}

function indentOf(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

function isIgnorable(line) {
  const t = line.trim();
  return t === '' || t.startsWith('#');
}

function isSeqItem(line) {
  const t = line.slice(indentOf(line));
  return t === '-' || t.startsWith('- ');
}

/** 在引号外找第一个 `key:` 的冒号。 */
function splitKey(text) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ']' || ch === '}') { depth--; continue; }
    if (ch === ':' && depth === 0) {
      const after = text[i + 1];
      if (after === undefined || after === ' ' || after === '\t') {
        return { key: text.slice(0, i).trim(), rest: text.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function unquote(s) {
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/** 解析流式集合 `[a, b]` / `{a: b}`。 */
function parseFlow(s) {
  const inner = s.slice(1, -1).trim();
  if (s[0] === '[') {
    if (!inner) return [];
    return splitFlow(inner).map((p) => parseScalar(p.trim()));
  }
  const obj = {};
  if (!inner) return obj;
  for (const part of splitFlow(inner)) {
    const kv = splitKey(part.trim());
    if (kv) obj[unquote(kv.key)] = parseScalar(kv.rest);
  }
  return obj;
}

/** 按顶层逗号切分流式集合内容。 */
function splitFlow(s) {
  const parts = [];
  let quote = null;
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '[' || ch === '{') { depth++; cur += ch; continue; }
    if (ch === ']' || ch === '}') { depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseScalar(s) {
  if (s === '') return null;
  if (s[0] === '[' || s[0] === '{') return parseFlow(s);
  if (s[0] === '"' || s[0] === "'") return unquote(s);
  if (s === 'true' || s === 'True') return true;
  if (s === 'false' || s === 'False') return false;
  if (s === 'null' || s === '~') return null;
  if (NUM.test(s)) return parseInt(s, 10);
  if (FLOAT.test(s)) return parseFloat(s);
  return s;
}

function readBlockScalar(lines, i, parentIndent, header) {
  const fold = header[0] === '>';
  const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
  const collected = [];
  let j = i;
  let blockIndent = null;
  while (j < lines.length) {
    const line = lines[j];
    if (line.trim() === '') { collected.push(''); j++; continue; }
    const ind = indentOf(line);
    if (ind <= parentIndent) break;
    if (blockIndent === null) blockIndent = ind;
    collected.push(line.slice(blockIndent));
    j++;
  }
  while (collected.length && collected[collected.length - 1] === '') collected.pop();
  let text;
  if (fold) {
    const out = [];
    for (const l of collected) out.push(l);
    text = out.join(' ');
  } else {
    text = collected.join('\n');
  }
  if (chomp === 'clip' && text !== '') text += '\n';
  if (chomp === 'keep') text += '\n';
  return [text, j];
}

function skipIgnorable(lines, i) {
  while (i < lines.length && isIgnorable(lines[i])) i++;
  return i;
}

function parseBlock(lines, start, indent) {
  const i = skipIgnorable(lines, start);
  if (i >= lines.length) return [null, i];
  const ind = indentOf(lines[i]);
  if (ind < indent) return [null, i];
  if (isSeqItem(lines[i])) return parseSeq(lines, i, ind);
  return parseMap(lines, i, ind);
}

function parseMap(lines, i, indent) {
  const out = {};
  while (i < lines.length) {
    i = skipIgnorable(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    const ind = indentOf(line);
    if (ind < indent) break;
    if (ind > indent) throw new Error(`YAML 缩进异常 (第 ${i + 1} 行)`);
    if (isSeqItem(line)) break;
    const trimmed = line.slice(ind);
    const kv = splitKey(trimmed);
    if (!kv) throw new Error(`YAML 语法错误 (第 ${i + 1} 行): ${trimmed}`);
    const key = unquote(kv.key);
    const rest = kv.rest;
    i++;
    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-' ||
        rest === '|+' || rest === '>+') {
      const [text, ni] = readBlockScalar(lines, i, ind, rest);
      out[key] = text;
      i = ni;
      continue;
    }
    if (rest === '') {
      const j = skipIgnorable(lines, i);
      if (j < lines.length && indentOf(lines[j]) > ind) {
        const [v, ni] = parseBlock(lines, j, indentOf(lines[j]));
        out[key] = v;
        i = ni;
      } else if (j < lines.length && indentOf(lines[j]) === ind && isSeqItem(lines[j])) {
        const [v, ni] = parseSeq(lines, j, ind);
        out[key] = v;
        i = ni;
      } else {
        out[key] = null;
        i = j;
      }
      continue;
    }
    out[key] = parseScalar(rest);
  }
  return [out, i];
}

function parseSeq(lines, i, indent) {
  const out = [];
  while (i < lines.length) {
    i = skipIgnorable(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    const ind = indentOf(line);
    if (ind < indent) break;
    if (ind !== indent || !isSeqItem(line)) break;

    const after = line.slice(ind + 1);
    const content = after.trimStart();
    if (content === '') {
      // "-" 单独一行：内容是下一层块
      const j = skipIgnorable(lines, i + 1);
      if (j < lines.length && indentOf(lines[j]) > ind) {
        const [v, ni] = parseBlock(lines, j, indentOf(lines[j]));
        out.push(v);
        i = ni;
      } else {
        out.push(null);
        i = i + 1;
      }
      continue;
    }

    const virtualIndent = ind + 1 + (after.length - content.length);
    const saved = lines[i];
    lines[i] = ' '.repeat(virtualIndent) + content;
    const kv = splitKey(content);
    if (kv) {
      const [v, ni] = parseMap(lines, i, virtualIndent);
      out.push(v);
      i = ni;
    } else {
      out.push(parseScalar(content));
      i = i + 1;
    }
    lines[i - 1] = lines[i - 1]; // no-op，保持行序
    void saved;
  }
  return [out, i];
}

export function parse(text) {
  const lines = text.split(/\r?\n/).map((l) => stripComment(l));
  const [value] = parseBlock(lines, 0, 0);
  return value === undefined ? {} : value;
}

// ------------------------------------------------------------------ 生成

function needsQuote(s) {
  if (s === '') return true;
  if (/^[\s]|[\s]$/.test(s)) return true;
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(s)) return true;
  if (s === '-' || s === '?') return true;
  if (/^(true|false|null|~|yes|no|on|off)$/i.test(s)) return true;
  if (NUM.test(s) || FLOAT.test(s)) return true;
  if (/^\s|\s$/.test(s)) return true;
  return false;
}

function dumpScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  const s = String(v);
  if (s.includes('\n')) return null; // 需要块标量
  return needsQuote(s) ? JSON.stringify(s) : s;
}

export function stringify(value) {
  const lines = [];
  emitMap(value, 0, lines);
  return lines.length ? lines.join('\n') + '\n' : '';
}

function emitMap(obj, indent, lines) {
  const pad = ' '.repeat(indent);
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const key = needsQuote(String(k)) ? JSON.stringify(String(k)) : String(k);
    if (Array.isArray(v)) {
      if (v.length === 0) { lines.push(`${pad}${key}: []`); continue; }
      lines.push(`${pad}${key}:`);
      emitSeq(v, indent + 2, lines);
    } else if (v && typeof v === 'object') {
      if (Object.keys(v).length === 0) { lines.push(`${pad}${key}: {}`); continue; }
      lines.push(`${pad}${key}:`);
      emitMap(v, indent + 2, lines);
    } else if (typeof v === 'string' && v.includes('\n')) {
      // 块标量的裁剪标记要跟尾部换行数匹配，否则 round-trip 会掉换行
      const header = v.endsWith('\n\n') ? '|+' : v.endsWith('\n') ? '|' : '|-';
      lines.push(`${pad}${key}: ${header}`);
      const body = header === '|+' ? v : v.replace(/\n+$/, '');
      for (const l of body.split('\n')) {
        lines.push(`${pad}  ${l}`);
      }
    } else {
      lines.push(`${pad}${key}: ${dumpScalar(v)}`);
    }
  }
}

function emitSeq(arr, indent, lines) {
  const pad = ' '.repeat(indent);
  for (const item of arr) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entries = Object.entries(item).filter(([, v]) => v !== undefined);
      if (entries.length === 0) { lines.push(`${pad}- {}`); continue; }
      const [first, ...rest] = entries;
      const firstVal = dumpScalar(first[1]);
      lines.push(`${pad}- ${first[0]}: ${firstVal === null ? '' : firstVal}`);
      emitMap(Object.fromEntries(rest), indent + 2, lines);
    } else if (Array.isArray(item)) {
      lines.push(`${pad}-`);
      emitSeq(item, indent + 2, lines);
    } else {
      const s = dumpScalar(item);
      lines.push(`${pad}- ${s === null ? 'null' : s}`);
    }
  }
}

export default { parse, stringify };
