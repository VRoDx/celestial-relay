// relay2_client.mjs — VM side of celestial-relay (runs on the Colab VM).
// Replaces the old `ssh -R` tunnel to the dead Railway VPS.
//
//   - connects OUT to wss://RELAY_HOST/__tunnel?secret=... (auto-reconnect, backoff)
//   - answers forwarded HTTP requests against local services
//     (gateway :9000 / api :3000 / trim :8190 / anything the relay routes)
//   - bridges raw TCP (lavalink :2333 etc.) when the relay asks
//   - pings every 45s: keeps the connection alive AND keeps the Render free
//     instance from sleeping (WebSocket messages count as traffic)
//
// Env (read from process env or /content/infra/relay2.env):
//   RELAY_HOST   e.g. celestial-relay-abcd.onrender.com  (no scheme)
//   RELAY_SECRET shared secret
import fs from 'node:fs';
import net from 'node:net';

// ---- env ------------------------------------------------------------------
try {
  for (const line of fs.readFileSync('/content/infra/relay2.env', 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
} catch { /* no env file — rely on process env */ }

const RELAY_HOST = (process.env.RELAY_HOST || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
const SECRET = process.env.RELAY_SECRET || '';
if (!RELAY_HOST || !SECRET) { console.error('relay2: RELAY_HOST/RELAY_SECRET missing'); process.exit(1); }

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- websocket provider (global on node>=22, fallback to bundled ws) ------
let WS;
if (typeof WebSocket === 'function') {
  WS = WebSocket;
} else {
  try {
    const wsmod = await import('ws');
    WS = wsmod.default || wsmod.WebSocket;
  } catch (e) {
    console.error('relay2: no WebSocket available (node too old and ws not installed)');
    process.exit(1);
  }
}

const tcpSocks = new Map();   // tcpId -> net.Socket
let ws = null;
let backoff = 3000;

// ---- request forwarding ---------------------------------------------------
const HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection']);

async function handleReq(m) {
  const headers = {};
  for (const [k, v] of Object.entries(m.headers || {})) if (!HOP.has(k.toLowerCase())) headers[k] = v;
  let body = null;
  if (m.body) body = Buffer.from(m.body, 'base64');
  try {
    const res = await fetch(`http://127.0.0.1:${m.port}${m.url}`, {
      method: m.method,
      headers,
      body: body && body.length ? body : undefined,
      redirect: 'manual',
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const rh = {};
    for (const [k, v] of res.headers) if (k.toLowerCase() !== 'transfer-encoding') rh[k] = v;
    send({ t: 'res', id: m.id, status: res.status, headers: rh, body: buf.toString('base64') });
  } catch (e) {
    send({
      t: 'res', id: m.id, status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: Buffer.from('relay2: local service on port ' + m.port + ' unreachable: ' + String(e)).toString('base64'),
    });
  }
}

// ---- tcp bridge -----------------------------------------------------------
function handleTcpOpen(m) {
  const s = net.connect(m.port, '127.0.0.1');
  tcpSocks.set(m.id, s);
  s.on('data', (d) => send({ t: 'tcp-data', id: m.id, b64: d.toString('base64') }));
  s.on('error', (e) => { log('tcp', m.port, 'err', String(e)); try { s.destroy(); } catch {} });
  s.on('close', () => { tcpSocks.delete(m.id); send({ t: 'tcp-close', id: m.id }); });
}

function send(obj) {
  if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} }
}

// ---- connection loop ------------------------------------------------------
function connect() {
  log('connecting to', RELAY_HOST);
  const sock = new WS(`wss://${RELAY_HOST}/__tunnel?secret=${encodeURIComponent(SECRET)}`);
  ws = sock;

  sock.on('open', () => { backoff = 3000; log('tunnel up'); });

  sock.on('message', (data) => {
    let m; try { m = JSON.parse(String(data)); } catch { return; }
    if (m.t === 'req') handleReq(m).catch((e) => log('req err', String(e)));
    else if (m.t === 'tcp-open') handleTcpOpen(m);
    else if (m.t === 'tcp-data') { const s = tcpSocks.get(m.id); if (s) { try { s.write(Buffer.from(m.b64, 'base64')); } catch {} } }
    else if (m.t === 'tcp-close') { const s = tcpSocks.get(m.id); tcpSocks.delete(m.id); if (s) { try { s.end(); } catch {} } }
    else if (m.t === 'ping') send({ t: 'pong' });
    else if (m.t === 'bye') { log('relay said bye:', m.reason); try { sock.close(); } catch {} }
  });

  sock.on('close', () => {
    log('tunnel down — reconnect in', backoff / 1000, 's');
    if (ws === sock) ws = null;
    for (const [, s] of tcpSocks) { try { s.destroy(); } catch {} }
    tcpSocks.clear();
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 60000);
  });

  sock.on('error', (e) => log('ws error:', String(e)));
}

setInterval(() => {
  if (ws && ws.readyState === 1) send({ t: 'ping' });   // keeps Render awake
}, 45000);

connect();
