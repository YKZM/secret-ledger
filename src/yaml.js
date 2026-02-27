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

