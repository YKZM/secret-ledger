/**
 * 全局配置 mw.yaml 的读写。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from './yaml.js';

/** 展开 ~ 到用户主目录。 */
export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export const DEFAULT_ENVS = [
  { name: 'prod', color: 'red' },
  { name: 'dev', color: 'green' },
  { name: 'test', color: 'yellow' },
];

export class Config {
  constructor(root) {
    this.root = path.resolve(root);
    this.path = path.join(this.root, 'mw.yaml');
    this.data = {};
    if (fs.existsSync(this.path)) {
      const text = fs.readFileSync(this.path, 'utf8');
      this.data = parse(text) || {};
    }
    if (!this.data.store_dir) this.data.store_dir = 'components';
    if (!this.data.schema_version) this.data.schema_version = 1;
    if (!this.data.envs || !this.data.envs.length) {
      this.data.envs = DEFAULT_ENVS.map((e) => ({ ...e }));
    }
    if (!this.data.secret) this.data.secret = {};
  }

  get storeDir() {
    return path.resolve(this.root, this.data.store_dir);
  }

  get secretFile() {
    const f = this.data.secret && this.data.secret.file;
    return f ? path.resolve(this.root, expandHome(f)) : null;
  }

  get secretFormat() {
    return (this.data.secret && this.data.secret.format) || 'auto';
  }

  get keychainNamespace() {
    return (this.data.secret && this.data.secret.keychain_namespace) || null;
  }

  get envs() {
    return this.data.envs || [];
  }

  get envNames() {
    return this.envs.map((e) => e.name);
  }

  get baselineEnv() {
    return this.data.baseline_env || 'prod';
  }

  save() {
    fs.mkdirSync(this.root, { recursive: true });
    const text = stringify(this.data);
    const tmp = this.path + '.tmp';
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, this.path);
  }

  ensure() {
    fs.mkdirSync(this.storeDir, { recursive: true });
    if (!fs.existsSync(this.path)) this.save();
    const gitignore = path.join(this.storeDir, '.gitignore');
    if (!fs.existsSync(gitignore)) {
      fs.writeFileSync(gitignore,
        '# 由 mw 自动生成 —— 防止密钥文件被误提交\n' +
        '*.secret.env\n*.pem\n*.key\n*.p12\n*.jks\n' +
        '# 若密钥文件被放在本目录内，也一并忽略\n' +
        (this.secretFile && this.secretFile.startsWith(this.storeDir)
          ? path.basename(this.secretFile) + '\n' : ''));
    }
  }
}
