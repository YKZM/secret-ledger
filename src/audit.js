/**
 * 变更审计。
 *
 * 硬约束：**只记录 HMAC 指纹，绝不记录明文**。
 * 审计日志本身不应该成为第二个密钥泄漏点。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class Audit {
  constructor(root, saltFile) {
    this.dir = path.join(root, '.mw');
    this.file = path.join(this.dir, 'audit.jsonl');
    this.saltFile = saltFile || path.join(this.dir, 'salt');
  }

  ensure() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(this.saltFile)) {
      fs.writeFileSync(this.saltFile, crypto.randomBytes(32), { mode: 0o600 });
    }
  }

  salt() {
    this.ensure();
    return fs.readFileSync(this.saltFile);
  }

  /**
   * 值指纹。加 salt 防低熵密码被字典反推；用 HMAC 防拿到日志后离线爆破。
   */
  fingerprint(value) {
    if (value === undefined || value === null || value === '') return null;
    return crypto.createHmac('sha256', this.salt())
      .update(String(value))
      .digest('hex')
      .slice(0, 16);
  }

  /** 追加一条审计记录。 */
  record(entry) {
    this.ensure();
    const row = {
      ts: new Date().toISOString(),
      actor: entry.actor || 'local',
      action: entry.action,
      component: entry.component || null,
      env: entry.env || null,
      key: entry.key || null,
      old: entry.old === undefined ? null : entry.old,
      new: entry.new === undefined ? null : entry.new,
      detail: entry.detail || null,
    };
    fs.appendFileSync(this.file, JSON.stringify(row) + '\n', { mode: 0o600 });
    return row;
  }

  /** 读取最近的记录。 */
  list(limit = 200, filter = {}) {
    if (!fs.existsSync(this.file)) return [];
    const lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      if (filter.component && row.component !== filter.component) continue;
      if (filter.action && row.action !== filter.action) continue;
      out.push(row);
    }
    return out;
  }

  clear() {
    if (fs.existsSync(this.file)) fs.writeFileSync(this.file, '');
  }
}
