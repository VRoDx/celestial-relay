// server.mjs — celestial-relay (edge on Render free tier)
// Replaces the dead Railway VPS edge. The Colab VM connects OUT via WebSocket
// to /__tunnel?secret=... and this process forwards public HTTP traffic to it.
//
// Public HTTP  : everything -> VM (routed by RELAY_ROUTES), 503 page while tunnel down
// /__keepalive : 204 (sleep prevention ping target)
// /__status    : JSON health {tunnel, uptime, routes}
// WS /__tunnel : the VM side (secret in query string)
// WS /__tcp/N  : raw TCP bridge to VM port N (lavalink etc.)
//
// Env:
//   PORT         (set by Render)
//   RELAY_SECRET shared secret — must match the VM client
//   RELAY_ROUTES JSON, e.g. {"default":9000,"^/api/":3000,"^/trim":8190}
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.RELAY_SECRET || '';
let ROUTES = {};
try { ROUTES = JSON.parse(process.env.RELAY_ROUTES || '{}'); } catch { ROUTES = {}; }
const DEFAULT_PORT = ROUTES['default'] || 9000;
const REQ_TIMEOUT_MS = 45_000;          // nginx used 60s read timeout
const MAX_BODY = 50 * 1024 * 1024;      // nginx had client_max_body_size 50M

if (!SECRET) { console.error('FATAL: RELAY_SECRET is not set'); process.exit(1); }

let tun = null;                          // { ws }
const resolvers = new Map();             // reqId -> {resolve, timer}
const tcpConns = new Map();              // tcpId -> visitor ws (open)

const log = (...a) => console.log(new Date().toISOString(), ...a);

function routePort(req) {
  const url = req.url || '/';
  const host = String(req.headers.host || '').toLowerCase();
  for (const [k, v] of Object.entries(ROUTES)) {
    if (k === 'default' || typeof v !== 'number') continue;
    if (k.startsWith('host:')) {
      const h = k.slice(5);
      if (host === h || host.endsWith('.' + h)) return v;
    } else {
      try { if (new RegExp(k).test(url)) return v; } catch { /* bad route key */ }
    }
  }
  return DEFAULT_PORT;
}

function tunnelDown(res) {
  res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '15' });
  res.end(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Celestial Bot</title></head>
<body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;
background:#0b0716;color:#e6e0f5;font-family:system-ui,'Segoe UI',Tahoma,sans-serif;text-align:center">
<div><div style="font-size:3rem">✦</div>
<h1 style="margin:.4em 0;font-size:1.5rem">السيرفر بيرجع حالاً</h1>
<p style="opacity:.75">الجهاز الأساسي بيتحمّل من جديد — جرب تحديث الصفحة خلال لحظات.</p>
<p style="opacity:.5;font-size:.85rem">Celestial Bot — celestial-bot.work.gd</p></div></body></html>`);
}

function failAllPending(code, msg) {
  for (const [id, r] of resolvers) {
    clearTimeout(r.timer);
    try { r.resolve({ status: code, headers: { 'content-type': 'text/plain' }, body: Buffer.from(msg).toString('base64') }); } catch {}
    resolvers.delete(id);
  }
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';

  if (url === '/__keepalive') { res.writeHead(204); return res.end(); }

  if (url.split('?')[0] === '/__status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true, tunnel: !!(tun && tun.ws.readyState === 1),
      uptime_s: Math.round(process.uptime()), routes: ROUTES,
    }));
  }

  if (!tun || tun.ws.readyState !== 1) return tunnelDown(res);

  const id = crypto.randomUUID();
  const chunks = [];
  let size = 0, aborted = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { aborted = true; req.destroy(); }
    else chunks.push(c);
  });
  req.on('error', () => {});
  req.on('end', () => {
    if (aborted) { res.writeHead(413); return res.end('payload too large'); }
    const fwd = {
      'x-forwarded-for': req.socket.remoteAddress || '',
      'x-forwarded-proto': 'https',
    };
    const timer = setTimeout(() => {
      if (resolvers.delete(id)) {
        try { res.writeHead(504, { 'content-type': 'text/plain' }); res.end('relay: tunnel timeout'); } catch {}
      }
    }, REQ_TIMEOUT_MS);
    resolvers.set(id, {
      timer,
      resolve: (msg) => {
        clearTimeout(timer);
        if (!resolvers.delete(id)) return;
        const h = { ...(msg.headers || {}) };
        for (const k of ['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']) delete h[k];
        const body = msg.body ? Buffer.from(msg.body, 'base64') : Buffer.alloc(0);
        h['content-length'] = String(body.length);
        try { res.writeHead(msg.status || 502, h); res.end(body); } catch {}
      },
    });
    try {
      tun.ws.send(JSON.stringify({
        t: 'req', id, port: routePort(req),
        method: req.method, url,
        headers: { ...req.headers, ...fwd },
        body: Buffer.concat(chunks).toString('base64'),
      }));
    } catch (e) {
      const r = resolvers.get(id);
      if (r) { clearTimeout(r.timer); resolvers.delete(id); }
      tunnelDown(res);
    }
  });
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = req.url || '';
  const u = new URL(url, 'http://x');

  if (u.pathname === '/__tunnel') {
    if (u.searchParams.get('secret') !== SECRET) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (tun && tun.ws.readyState === 1) {
        try { tun.ws.send(JSON.stringify({ t: 'bye', reason: 'replaced' })); } catch {}
        try { tun.ws.close(); } catch {}
      }
      tun = { ws };
      log('tunnel connected from', req.socket.remoteAddress);
      ws.on('message', (data) => {
        let m; try { m = JSON.parse(String(data)); } catch { return; }
        if (m.t === 'res') {
          const r = resolvers.get(m.id);
          if (r) r.resolve(m);
        } else if (m.t === 'tcp-data') {
          const v = tcpConns.get(m.id);
          if (v && v.readyState === 1) { try { v.send(Buffer.from(m.b64, 'base64')); } catch {} }
        } else if (m.t === 'tcp-close') {
          const v = tcpConns.get(m.id);
          tcpConns.delete(m.id);
          if (v) { try { v.close(); } catch {} }
        } else if (m.t === 'pong') {
          /* application-level keepalive answer */
        }
      });
      ws.on('close', () => {
        log('tunnel closed');
        if (tun && tun.ws === ws) tun = null;
        failAllPending(502, 'relay: tunnel disconnected');
        for (const [tid, v] of tcpConns) { try { v.close(); } catch {}; tcpConns.delete(tid); }
      });
      ws.on('error', (e) => log('tunnel ws error:', String(e)));
    });
    return;
  }

  const mtcp = u.pathname.match(/^\/__tcp\/(\d+)$/);
  if (mtcp) {
    const port = Number(mtcp[1]);
    if (!tun || tun.ws.readyState !== 1) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const id = crypto.randomUUID();
      tcpConns.set(id, ws);
      try { tun.ws.send(JSON.stringify({ t: 'tcp-open', id, port })); } catch { tcpConns.delete(id); return ws.close(); }
      log('tcp bridge', port, id.slice(0, 8));
      ws.on('message', (data) => {
        try { tun.ws.send(JSON.stringify({ t: 'tcp-data', id, b64: Buffer.from(data).toString('base64') })); } catch {}
      });
      ws.on('close', () => {
        tcpConns.delete(id);
        try { tun.ws.send(JSON.stringify({ t: 'tcp-close', id })); } catch {}
      });
      ws.on('error', () => { try { ws.close(); } catch {} });
    });
    return;
  }

  socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
  socket.destroy();
});

server.listen(PORT, () => log('celestial-relay listening on', PORT, '| routes:', JSON.stringify(ROUTES)));
