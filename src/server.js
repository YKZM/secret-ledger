/**
 * 本地 HTTP 服务：同时提供 API 与静态前端。
 *
 * 安全边界（缺一不可）：
 *   ① Host 头白名单 —— 防 DNS rebinding
 *   ② Origin 白名单 —— 防跨站请求
 *   ③ 自定义头 X-MW-Token —— 跨站 simple request 带不了，必然触发预检被拒
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApi, HttpError } from './api.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function createServer(ctx, opts = {}) {
  const { config, store, secrets, audit } = ctx;
  const publicDir = opts.publicDir || path.join(ctx.root, 'public');
  const api = createApi(ctx);

  const tokenFile = path.join(ctx.root, '.mw', 'token');
  const useAuth = opts.auth !== false;
  let token = null;

  if (useAuth) {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    if (fs.existsSync(tokenFile)) {
      token = fs.readFileSync(tokenFile, 'utf8').trim();
    }
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    }
  }

  /**
   * 同源检查：写操作要求 Origin 和**实际这个 Host** 对得上。
   *
   * 之前是拿 Origin 的端口去比「请求监听的那个端口」——
   * 可端口被占的时候服务会自己顺延到下一个空闲端口（8791 → 8793），
   * 于是浏览器发来的写操作一律 403，用户只看到一句「来源不被允许」。
   * 跟 Host 头比才是真的同源：浏览器发过来的 Host 就是它访问的地址。
   */
  const sameOrigin = (origin, hostHeader) => {
    if (!origin) return true;              // 不是浏览器来的（curl / 脚本），不管
    try {
      const u = new URL(origin);
      if (!ALLOWED_HOSTS.has(u.hostname)) return false;
      if (!hostHeader) return false;
      return u.host === String(hostHeader);
    } catch {
      return false;
    }
  };

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      res.writeHead(400).end('bad request');
      return;
    }
    const pathname = url.pathname;

    // ① Host 白名单
    const host = (req.headers.host || '').split(':')[0];
    if (!ALLOWED_HOSTS.has(host) && !ALLOWED_HOSTS.has(req.headers.host)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end('仅允许通过 127.0.0.1 / localhost 访问');
      log('REJECT', 421, pathname, started);
      return;
    }

    // ③ token 校验
    if (useAuth && pathname.startsWith('/api/')) {
      const provided = req.headers['x-mw-token'] ||
        url.searchParams.get('t') ||
        parseCookie(req.headers.cookie || '').mw_token;
      if (!provided || !crypto.timingSafeEqual(
        Buffer.from(String(provided)), Buffer.from(token.padEnd(String(provided).length, '\0')),
      )) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ error: '未授权' }));
        log('REJECT', 401, pathname, started);
        return;
      }
