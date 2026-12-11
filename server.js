const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;
const RESOLVED_ROOT = path.resolve(ROOT_DIR);
const DATA_FILE = path.join(RESOLVED_ROOT, 'portal-data.json');
const UPLOADS_DIR = path.join(RESOLVED_ROOT, 'uploads');
const RESOLVED_UPLOADS = path.resolve(UPLOADS_DIR);

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// --- SECURITY CONFIGURATION ---
const ADMIN_PASSCODE_HASH = (process.env.ADMIN_PASSCODE_HASH || '').trim().toLowerCase();
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || '';
const USING_DEFAULT_PASSCODE = !ADMIN_PASSCODE_HASH && !ADMIN_PASSCODE;

const EXPECTED_PASSCODE_DIGEST = /^[a-f0-9]{64}$/.test(ADMIN_PASSCODE_HASH)
  ? Buffer.from(ADMIN_PASSCODE_HASH, 'hex')
  : crypto.createHash('sha256').update(String(ADMIN_PASSCODE || '7655')).digest();

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_COOKIE_NAME = 'ng_admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

const MAX_JSON_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_AUTH_BYTES = 4 * 1024; // 4 KB
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_ATTEMPTS = 5;
const loginAttempts = new Map();

const BLOCKED_ROOT_FILES = new Set([
  path.join(RESOLVED_ROOT, 'server.js'),
  path.join(RESOLVED_ROOT, 'package.json'),
  path.join(RESOLVED_ROOT, 'package-lock.json'),
  path.join(RESOLVED_ROOT, 'portal-data.json'),
  path.join(RESOLVED_ROOT, 'portal-data.json.tmp')
]);

const ALLOWED_UPLOAD_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg',
  '.mp3', '.wav', '.ogg',
  '.mp4', '.webm', '.mov',
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.csv',
  '.glb', '.gltf', '.obj', '.stl'
]);

if (USING_DEFAULT_PASSCODE) {
  console.warn('[SECURITY WARNING] ADMIN_PASSCODE / ADMIN_PASSCODE_HASH is not set. Using fallback default passcode. Set ADMIN_PASSCODE in your environment before deploying.');
}

const sseClients = new Set();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'text/plain; charset=utf-8',
  '.stl': 'model/stl'
};

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://www.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
  "font-src 'self' https://cdnjs.cloudflare.com https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https:",
  "worker-src 'self' blob:",
  "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://drive.google.com https://docs.google.com https://maps.google.com https://www.google.com https://www.instagram.com https://www.facebook.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://docs.google.com",
  "frame-ancestors 'self'"
].join('; ');

function getSecurityHeaders({ isHtml = false, isUploadSvg = false } = {}) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups'
  };
  if (isHtml) {
    headers['Content-Security-Policy'] = HTML_CSP;
  } else if (isUploadSvg) {
    headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
  }
  return headers;
}

function isHttpsRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch (e) {
      out[key] = val;
    }
  }
  return out;
}

function signSessionToken() {
  const payload = {
    role: 'admin',
    exp: Date.now() + SESSION_TTL_MS,
    nonce: crypto.randomBytes(8).toString('hex')
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return Boolean(payload && payload.role === 'admin' && typeof payload.exp === 'number' && payload.exp > Date.now());
  } catch (e) {
    return false;
  }
}

function isAdminAuthenticated(req) {
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[SESSION_COOKIE_NAME]);
}

function buildSessionCookieHeader(req, token, maxAgeSec) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttpsRequest(req)) attrs.push('Secure');
  return attrs.join('; ');
}

function getClientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(ip) {
  const now = Date.now();
  // Prune expired entries occasionally
  if (loginAttempts.size > 500) {
    for (const [k, v] of loginAttempts.entries()) {
      if (v.resetAt <= now) loginAttempts.delete(k);
    }
  }
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_RATE_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function sanitizeJsonValue(val) {
  if (Array.isArray(val)) return val.map(sanitizeJsonValue);
  if (val && typeof val === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      clean[k] = sanitizeJsonValue(v);
    }
    return clean;
  }
  return val;
}

function stripSecretsForPublic(data) {
  if (!data || typeof data !== 'object') return data;
  const clone = JSON.parse(JSON.stringify(data));
  if (clone.config && typeof clone.config === 'object') {
    if (clone.config.cloudSyncKey) clone.config.cloudSyncKey = '';
    if (clone.config.googleReviews && typeof clone.config.googleReviews === 'object' && clone.config.googleReviews.apiKey) {
      clone.config.googleReviews.apiKey = '';
    }
  }
  return clone;
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch (err) {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });

    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(Object.assign(err, { statusCode: 400 }));
    });
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...getSecurityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Gurukulam-Server': '1',
    ...extraHeaders
  });
  res.end(body);
}

function broadcastUpdate(updatedAt) {
  const payload = `data: ${JSON.stringify({ type: 'portal-update', updatedAt })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch (err) {
      sseClients.delete(client);
    }
  }
}

function serveStaticFile(req, res, filePath) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { ...getSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isHtml = ext === '.html';
    const isUploadSvg = filePath.startsWith(RESOLVED_UPLOADS + path.sep) && ext === '.svg';
    const secHeaders = getSecurityHeaders({ isHtml, isUploadSvg });
    const range = req.headers.range;

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      if (isNaN(start) || isNaN(end) || start < 0 || start > end || end >= stat.size) {
        res.writeHead(416, { ...secHeaders, 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...secHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      ...secHeaders,
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': ext === '.json' ? 'no-store' : 'no-cache'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    pathname = decodeURIComponent(parsedUrl.pathname);
  } catch (err) {
    res.writeHead(400, { ...getSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  if (pathname.includes('\0')) {
    res.writeHead(400, { ...getSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  // --- ADMIN AUTHENTICATION ROUTES ---
  if (pathname === '/api/admin/session' && req.method === 'GET') {
    sendJson(res, 200, { server: true, authenticated: isAdminAuthenticated(req) });
    return;
  }

  if (pathname === '/api/admin/login' && req.method === 'POST') {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (!rate.allowed) {
      sendJson(
        res,
        429,
        { ok: false, error: 'Too many failed attempts. Please try again later.' },
        { 'Retry-After': String(rate.retryAfterSec) }
      );
      return;
    }

    try {
      const parsed = await readJsonBody(req, MAX_AUTH_BYTES);
      const passcode = String(parsed?.passcode || '');
      const actualDigest = crypto.createHash('sha256').update(passcode).digest();

      if (actualDigest.length === EXPECTED_PASSCODE_DIGEST.length && crypto.timingSafeEqual(actualDigest, EXPECTED_PASSCODE_DIGEST)) {
        loginAttempts.delete(ip);
        const token = signSessionToken();
        sendJson(
          res,
          200,
          { ok: true, authenticated: true },
          { 'Set-Cookie': buildSessionCookieHeader(req, token, Math.floor(SESSION_TTL_MS / 1000)) }
        );
      } else {
        recordFailedLogin(ip);
        sendJson(res, 401, { ok: false, error: 'Invalid passcode' });
      }
    } catch (err) {
      sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Bad request' });
    }
    return;
  }

  if (pathname === '/api/admin/logout' && req.method === 'POST') {
    sendJson(
      res,
      200,
      { ok: true, authenticated: false },
      { 'Set-Cookie': buildSessionCookieHeader(req, '', 0) }
    );
    return;
  }

  // --- SSE LIVE UPDATES ---
  if (pathname === '/api/events' && req.method === 'GET') {
    req.setTimeout(0);
    res.setTimeout(0);
    res.writeHead(200, {
      ...getSecurityHeaders(),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Gurukulam-Server': '1'
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // --- PORTAL DATA READ / WRITE ---
  if (pathname === '/api/portal-data' && req.method === 'GET') {
    const authed = isAdminAuthenticated(req);
    fs.readFile(DATA_FILE, 'utf8', (err, raw) => {
      if (err) {
        sendJson(res, 200, { server: true, updatedAt: 0 });
        return;
      }
      try {
        const data = JSON.parse(raw);
        sendJson(res, 200, { server: true, data: authed ? data : stripSecretsForPublic(data) });
      } catch (parseErr) {
        sendJson(res, 200, { server: true, updatedAt: 0 });
      }
    });
    return;
  }

  if (pathname === '/api/portal-data' && req.method === 'POST') {
    if (!isAdminAuthenticated(req)) {
      sendJson(res, 401, { ok: false, error: 'Admin authentication required' });
      return;
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return;
    }

    try {
      const rawParsed = await readJsonBody(req, MAX_JSON_BYTES);
      const parsed = sanitizeJsonValue(rawParsed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.classes)) {
        sendJson(res, 400, { ok: false, error: 'Invalid portal data payload' });
        return;
      }
      const tmpFile = DATA_FILE + '.tmp';
      fs.writeFileSync(tmpFile, JSON.stringify(parsed, null, 2), 'utf8');
      fs.renameSync(tmpFile, DATA_FILE);
      broadcastUpdate(parsed.updatedAt || Date.now());
      sendJson(res, 200, { ok: true, updatedAt: parsed.updatedAt || Date.now() });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'Bad request' });
    }
    return;
  }

  // --- FILE UPLOAD ---
  if (pathname === '/api/upload' && req.method === 'POST') {
    if (!isAdminAuthenticated(req)) {
      sendJson(res, 401, { ok: false, error: 'Admin authentication required' });
      return;
    }

    const rawHeaderName = req.headers['x-filename'] || 'upload.bin';
    let originalName = 'upload.bin';
    try {
      originalName = path.basename(decodeURIComponent(String(rawHeaderName)));
    } catch (e) {}

    const ext = path.extname(originalName).toLowerCase();
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      sendJson(res, 400, { ok: false, error: `Unsupported or disallowed file extension (${ext || 'none'})` });
      return;
    }

    const safeName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const destPath = path.join(RESOLVED_UPLOADS, safeName);
    if (!destPath.startsWith(RESOLVED_UPLOADS + path.sep)) {
      sendJson(res, 400, { ok: false, error: 'Invalid upload path' });
      return;
    }

    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > MAX_UPLOAD_BYTES) {
      sendJson(res, 413, { ok: false, error: 'File exceeds 50 MB limit' });
      req.destroy();
      return;
    }

    const writeStream = fs.createWriteStream(destPath);
    let uploadedBytes = 0;
    let failed = false;

    const cleanupPartial = () => {
      try {
        writeStream.destroy();
      } catch (e) {}
      fs.unlink(destPath, () => {});
    };

    req.on('data', chunk => {
      if (failed) return;
      uploadedBytes += chunk.length;
      if (uploadedBytes > MAX_UPLOAD_BYTES) {
        failed = true;
        cleanupPartial();
        sendJson(res, 413, { ok: false, error: 'File exceeds 50 MB limit' });
        req.destroy();
        return;
      }
      if (!writeStream.write(chunk)) {
        req.pause();
      }
    });

    writeStream.on('drain', () => {
      if (!failed) req.resume();
    });

    req.on('end', () => {
      if (!failed) writeStream.end();
    });

    req.on('aborted', () => {
      if (!failed) {
        failed = true;
        cleanupPartial();
      }
    });

    writeStream.on('finish', () => {
      if (!failed) {
        sendJson(res, 200, { ok: true, url: `/uploads/${safeName}` });
      }
    });

    writeStream.on('error', () => {
      if (!failed) {
        failed = true;
        cleanupPartial();
        sendJson(res, 500, { ok: false, error: 'File upload failed' });
      }
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...getSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }

  // --- STATIC FILE SERVING WITH PATH TRAVERSAL & SENSITIVE FILE PROTECTION ---
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (segments.some(seg => seg.startsWith('.'))) {
    res.writeHead(403, { ...getSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  const resolved = path.resolve(RESOLVED_ROOT, relPath);
  if (resolved !== RESOLVED_ROOT && !resolved.startsWith(RESOLVED_ROOT + path.sep)) {
    res.writeHead(403, { ...getSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (BLOCKED_ROOT_FILES.has(resolved)) {
    res.writeHead(403, { ...getSecurityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  serveStaticFile(req, res, resolved);
});

server.requestTimeout = 30000;
server.headersTimeout = 15000;

server.listen(PORT, HOST, () => {
  console.log(`New GURUKULAM Portal running at http://localhost:${PORT}`);
});
