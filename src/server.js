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
    }

    // ② Origin 白名单（写操作）
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && !sameOrigin(origin, req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ error: '来源不被允许' }));
        log('REJECT', 403, pathname, started);
        return;
      }
    }

    // API
    if (pathname.startsWith('/api/')) {
      let body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try {
          body = await readJsonBody(req);
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
            .end(JSON.stringify({ error: '请求体不是合法 JSON' }));
          return;
        }
      }
      try {
        const result = await api(req, res, url, body);
        const headers = { 'Content-Type': 'application/json; charset=utf-8' };
        if (result && result.noStore) {
          headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, private';
          headers['Pragma'] = 'no-cache';
        }
        headers['X-Content-Type-Options'] = 'nosniff';
        res.writeHead(result && result.status ? result.status : 200, headers)
          .end(JSON.stringify(result ? result.data : null));
        log(req.method, res.statusCode, pathname, started);
      } catch (e) {
        const status = e instanceof HttpError ? e.status : 500;
        if (status >= 500) console.error('[mw] 服务端错误:', e.message);
        const payload = { error: e.message || '服务器内部错误' };
        if (e instanceof HttpError && e.details) payload.details = e.details;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify(payload));
        log(req.method, status, pathname, started);
      }
      return;
    }

    // 静态文件
    serveStatic(publicDir, pathname, res, () => log(req.method, res.statusCode, pathname, started));
  });

  function log(method, status, pathname, started) {
    // 只记 method / path / status —— 绝不记 query、body、响应体
    const ms = Date.now() - started;
    console.log(`  ${String(status).padEnd(3)} ${method.padEnd(6)} ${pathname}  ${ms}ms`);
  }

  return { server, token: useAuth ? token : null, tokenFile };
}

function parseCookie(str) {
  const out = {};
  for (const part of str.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 32 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(text)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function serveStatic(publicDir, pathname, res, done) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = rel.replace(/\.\.+/g, '');
  const file = path.join(publicDir, rel);
  if (!file.startsWith(publicDir)) {
    res.writeHead(403).end('forbidden');
    done();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      // SPA 回退
      fs.readFile(path.join(publicDir, 'index.html'), (e2, html) => {
        if (e2) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
            .end('页面不存在');
        } else {
          res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(html);
        }
        done();
      });
      return;
    }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' }).end(data);
    done();
  });
}

/** 监听端口，占用则向上顺延。 */
export function listen(server, port, host = '127.0.0.1', max = 8899) {
  return new Promise((resolve, reject) => {
    let current = port;
    const attempt = () => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && current < max) {
          current += 1;
          attempt();
        } else {
          reject(err);
        }
      });
      server.listen(current, host, () => resolve({ port: current, host }));
    };
    attempt();
  });
}
