/**
 * 标准 .env 文件的解析与生成。
 *
 * 解析保留原始顺序与注释；生成时输出规范化的 key=value。
 * 值的两种形态：
 *   - 普通值        REDIS_HOST=10.0.0.1
 *   - 密钥引用      REDIS_PASSWORD=@secret:REDIS_PASSWORD
 */

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.\-]*)\s*=\s*(.*)$/;

/**
 * 解析 .env 文本。
 * @returns {{vars: Array<{key:string,value:string,raw:string,secretRef:string|null}>, comments: string[]}}
 */
export function parseEnv(text) {
  const vars = [];
  const comments = [];
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      if (trimmed.startsWith('#')) comments.push(trimmed);
      continue;
    }
    const m = LINE.exec(raw);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] &&
        (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/\s+#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    const secretRef = value.startsWith('@secret:') ? value.slice('@secret:'.length) : null;
    vars.push({ key, value, raw, secretRef });
  }
  return { vars, comments };
}

/** 判断一个值是不是密钥引用（@secret:KEY）。 */
export function secretRefOf(value) {
  return typeof value === 'string' && value.startsWith('@secret:')
    ? value.slice('@secret:'.length)
    : null;
}

/** 生成 .env 文本。 */
export function renderEnv(vars, header) {
  const out = [];
  if (header) {
    for (const line of String(header).split('\n')) out.push(`# ${line}`);
  }
  for (const v of vars) {
    out.push(`${v.key}=${quoteIfNeeded(v.value)}`);
  }
  return out.join('\n') + '\n';
}

export function quoteIfNeeded(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (s === '' || /[\s#"'`$]/.test(s)) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
  }
  return s;
}

/** 只输出 key=value，不带注释（用于导出）。 */
export function dumpEnv(vars) {
  return vars.map((v) => `${v.key}=${quoteIfNeeded(v.value)}`).join('\n') + '\n';
}

/**
 * 猜测哪些变量名像密钥。用于导入向导的启发式提示。
 */
const SECRET_HINTS = [
  'password', 'passwd', 'pwd', 'secret', 'token', 'credential',
  'private_key', 'access_key', 'apikey', 'api_key', 'auth', 'cert',
];

/** 作为独立词出现的敏感词（避免 compass / bypass 这类误判）。 */
const SECRET_WORDS = /(^|[_-])(pass|passphrase|passwd|pwd|key|keys|token|secret|password)$/i;

export function looksSecret(key) {
  const k = String(key).toLowerCase();
  if (SECRET_HINTS.some((h) => k.includes(h))) return true;
  return SECRET_WORDS.test(k);
}

/** 解析 docker-compose 的 environment 行（用于从已有 compose 文件导入）。 */
export function parseComposeEnvironment(text) {
  const vars = [];
  const lines = text.split(/\r?\n/);
  let inEnv = false;
  let envIndent = 0;
  for (const raw of lines) {
    const ind = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (/^environment:/.test(trimmed)) {
      inEnv = true;
      envIndent = ind;
      const inline = trimmed.slice('environment:'.length).trim();
      if (inline) {
        const m = /^-?\s*([A-Za-z_][A-Za-z0-9_.\-]*)\s*=\s*(.*)$/.exec(inline);
        if (m) vars.push({ key: m[1], value: m[2].trim(), raw, secretRef: null });
      }
      continue;
    }
    if (inEnv) {
      if (trimmed === '' || ind <= envIndent) { inEnv = false; continue; }
      const m = /^-?\s*([A-Za-z_][A-Za-z0-9_.\-]*)\s*[:=]\s*(.*)$/.exec(trimmed);
      if (m) vars.push({ key: m[1], value: m[2].trim(), raw, secretRef: null });
    }
  }
  return vars;
}
