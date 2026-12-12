// Single-machine standalone server: static frontend + JSON reassignment API.
// No build step, no bundler, no framework, no database — plain node:http.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const MAX_BODY = 64 * 1024;

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': MIME['.json'],
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY) {
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('invalid json'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Resolve a request path safely inside ROOT.
function safeResolve(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const clean = decoded.replace(/\/+/g, '/');
  const target = path.resolve(ROOT, '.' + clean);
  if (!target.startsWith(ROOT + path.sep) && target !== ROOT) return null;
  return target;
}

async function serveStatic(res, urlPath) {
  let target = safeResolve(urlPath);
  if (!target) return sendText(res, 403, 'Forbidden');
  try {
    let stat = await fsp.stat(target);
    if (stat.isDirectory()) {
      target = path.join(target, 'index.html');
      stat = await fsp.stat(target);
    }
    if (!stat.isFile()) throw new Error('not a file');
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'no-store',
      'content-length': stat.size,
    });
    fs.createReadStream(target).pipe(res);
  } catch {
    sendText(res, 404, 'Not Found');
  }
}

export function createApp({ seed = 'HUB-CHECKIN-2026' } = {}) {
  const store = createStore({ seed });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    try {
      // ---- API ----
      if (pathname === '/api/schedule' && req.method === 'GET') {
        const genParam = url.searchParams.get('generation');
        const result = store.scheduleForGeneration(genParam);
        if (!result.ok) {
          return sendJson(res, 410, {
            ok: false,
            reason: result.reason,
            message: '排班底表已换版，旧代次底表不可再读取',
            requestedGeneration: result.requestedGeneration,
            currentGeneration: result.currentGeneration,
          });
        }
        return sendJson(res, 200, result.schedule);
      }
      if (pathname === '/api/islands' && req.method === 'GET') {
        return sendJson(res, 200, store.summary());
      }
      if (pathname === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, store.state());
      }
      if (pathname === '/api/records' && req.method === 'GET') {
        return sendJson(res, 200, {
          records: store.listRecords({
            islandId: url.searchParams.get('islandId') || undefined,
            flightNumber: url.searchParams.get('flightNumber') || undefined,
          }),
        });
      }
      const recordMatch = /^\/api\/records\/(\d+)$/.exec(pathname);
      if (recordMatch && req.method === 'GET') {
        const rec = store.getRecord(recordMatch[1]);
        if (!rec) return sendJson(res, 404, { ok: false, reason: 'NOT_FOUND' });
        return sendJson(res, 200, { record: rec });
      }
      if (pathname === '/api/reassign' && req.method === 'POST') {
        const body = await readBody(req);
        const result = store.reassign(body);
        if (result.ok) {
          const { status, ...rest } = result;
          return sendJson(res, status, rest);
        }
        const { status, ...rest } = result;
        return sendJson(res, status, rest);
      }
      if (pathname === '/api/schedule/publish' && req.method === 'POST') {
        const info = store.publishNewGeneration();
        return sendJson(res, 200, { ok: true, ...info });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, reason: 'NOT_FOUND' });
      }

      // ---- Static frontend ----
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendText(res, 405, 'Method Not Allowed');
      }
      if (pathname === '/') return serveStatic(res, '/index.html');
      if (pathname === '/legacy') return serveStatic(res, '/legacy.html');
      return serveStatic(res, pathname);
    } catch (err) {
      const status = err.statusCode || 500;
      if (pathname.startsWith('/api/')) {
        return sendJson(res, status, { ok: false, reason: 'SERVER_ERROR', message: err.message });
      }
      sendText(res, status, status === 413 ? 'Payload Too Large' : 'Server Error');
    }
  });

  return { server, store };
}

export async function startServer({ port = 0, seed, host = '127.0.0.1' } = {}) {
  const { server, store } = createApp({ seed });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  return { server, store, port: addr.port, url: `http://${host}:${addr.port}` };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8787);
  const { url } = await startServer({ port });
  console.log(`[hub-checkin] serving on ${url}`);
  console.log(`[hub-checkin] open ${url}/ for the island guide, ${url}/legacy for the broken legacy demo`);
}
