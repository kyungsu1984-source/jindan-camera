#!/usr/bin/env node
'use strict';
// Tesla Bridge relay: serves the web client to the car browser and bridges it
// to scrcpy-server running on the phone (virtual display + audio + touch).
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { acceptUpgrade } = require('./ws');
const { ScrcpySession, SERVER_VERSION } = require('./scrcpy');

const DEFAULTS = {
  port: 8080,
  adb: 'adb',
  serial: '',
  serverJar: '',
  useAdb: true,
  deviceHost: '127.0.0.1',
  devicePort: 27183,
  bitRate: 8000000,
  maxFps: 60,
  codecOptions: '',
  audio: true,
  stayAwake: false,
  dpi: 0,
  size: '',
  cert: '',
  key: '',
};

function parseArgs(argv) {
  const o = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--port': o.port = Number(next()); break;
      case '--adb': o.adb = next(); break;
      case '--serial': case '-s': o.serial = next(); break;
      case '--push': o.serverJar = next(); break;
      case '--no-adb': o.useAdb = false; break;
      case '--device-host': o.deviceHost = next(); break;
      case '--device-port': o.devicePort = Number(next()); break;
      case '--bit-rate': o.bitRate = parseBitRate(next()); break;
      case '--max-fps': o.maxFps = Number(next()); break;
      case '--codec-options': o.codecOptions = next(); break;
      case '--no-audio': o.audio = false; break;
      case '--stay-awake': o.stayAwake = true; break;
      case '--dpi': o.dpi = Number(next()); break;
      case '--size': o.size = next(); break;
      case '--cert': o.cert = next(); break;
      case '--key': o.key = next(); break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: console.error(`unknown option ${a}`); usage(); process.exit(2);
    }
  }
  return o;
}

function parseBitRate(v) {
  const m = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(v);
  if (!m) throw new Error(`bad bit rate ${v}`);
  const mul = { '': 1, k: 1e3, K: 1e3, m: 1e6, M: 1e6 }[m[2]];
  return Math.round(Number(m[1]) * mul);
}

function usage() {
  console.log(`Usage: node relay.js [options]
  --port N            HTTP(S) port for the car browser (default 8080)
  --push FILE         push this scrcpy-server v${SERVER_VERSION} file to the phone first
  --serial ID         adb device serial (when several devices are connected)
  --size WxH          virtual display size (default: from the car browser window)
  --dpi N             virtual display density (default: 200, or ?dpi= in the URL)
  --bit-rate 8M       video bit rate         --max-fps 60
  --codec-options S   scrcpy video_codec_options, e.g. profile=1
  --no-audio          video and touch only
  --stay-awake        keep the phone screen on while charging (Android 10-12 may need it)
  --cert F --key F    serve HTTPS (needed for the WebCodecs low-latency path)
  --no-adb --device-host H --device-port P   connect to an already running server (tests)`);
}

const opts = parseArgs(process.argv.slice(2));
const WEB_DIR = path.join(__dirname, '..', 'web');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml' };

function log(...a) { console.log(new Date().toISOString().slice(11, 19), ...a); }

// ---- HTTP ----------------------------------------------------------------
function handleHttp(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/') urlPath = '/index.html';
  if (urlPath === '/status') {
    res.writeHead(200, { 'content-type': MIME['.json'] });
    return res.end(JSON.stringify({ running: !!session, width: session?.width, height: session?.height,
      device: session?.deviceName, clients: clients.size }));
  }
  const file = path.normalize(path.join(WEB_DIR, urlPath));
  if (!file.startsWith(WEB_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache' });
    res.end(data);
  });
}

const server = opts.cert
  ? https.createServer({ cert: fs.readFileSync(opts.cert), key: fs.readFileSync(opts.key) }, handleHttp)
  : http.createServer(handleHttp);

// ---- Clients & fan-out -----------------------------------------------------
// Binary frames to the browser: [kind u8][pts u64 BE][payload]
const KIND_CONFIG = 1, KIND_KEY = 2, KIND_DELTA = 3, KIND_AUDIO = 4;
const MAX_BUFFERED = 2 * 1024 * 1024;
// Control message types the browser may send (scrcpy ControlMessage ids).
const ALLOWED_CONTROL = new Set([0, 1, 2, 3, 4, 9, 16, 17]);

const clients = new Set();
let session = null;
let starting = null;

function frame(kind, pts, payload) {
  const b = Buffer.allocUnsafe(9 + payload.length);
  b[0] = kind;
  b.writeBigUInt64BE(BigInt(pts), 1);
  payload.copy(b, 9);
  return b;
}

function broadcastJson(obj) {
  const s = JSON.stringify(obj);
  for (const c of clients) c.ws.sendText(s);
}

function attachSession(s) {
  s.on('log', (m) => log(m));
  s.on('session', ({ width, height }) => {
    log(`video ${width}x${height}`);
    broadcastJson({ type: 'session', width, height });
  });
  s.on('config', (data) => {
    const f = frame(KIND_CONFIG, 0, data);
    for (const c of clients) c.ws.sendBinary(f);
  });
  s.on('video', ({ data, key, pts }) => {
    const f = frame(key ? KIND_KEY : KIND_DELTA, pts, data);
    for (const c of clients) {
      // A slow client skips delta frames until the next key frame instead of lagging forever.
      if (c.ws.bufferedAmount > MAX_BUFFERED) { c.needKey = true; continue; }
      if (c.needKey && !key) continue;
      c.needKey = false;
      c.ws.sendBinary(f);
    }
  });
  s.on('audio', (pcm) => {
    const f = frame(KIND_AUDIO, 0, pcm);
    for (const c of clients) if (c.ws.bufferedAmount < MAX_BUFFERED) c.ws.sendBinary(f);
  });
  s.on('end', (reason) => {
    log(`session ended: ${reason}`);
    if (session === s) session = null;
    broadcastJson({ type: 'ended', reason });
  });
}

function sizeFromHello(hello) {
  if (opts.size) {
    const [w, h] = opts.size.split('x').map(Number);
    return { width: w, height: h };
  }
  // Clamp to what phone encoders handle reliably and keep dimensions multiples of 8.
  let w = Math.max(320, Math.min(Number(hello.width) || 1280, 1920));
  let h = Math.max(240, Math.min(Number(hello.height) || 720, 1920));
  return { width: w & ~7, height: h & ~7 };
}

async function ensureSession(hello) {
  if (session) return session;
  if (starting) return starting;
  const { width, height } = sizeFromHello(hello);
  const dpi = opts.dpi || Number(hello.dpi) || 200;
  const s = new ScrcpySession(opts);
  attachSession(s);
  log(`starting virtual display ${width}x${height} @${dpi}dpi`);
  starting = s.start({ width, height, dpi })
    .then(() => { session = s; return s; })
    .finally(() => { starting = null; });
  return starting;
}

function onClient(ws, req) {
  const client = { ws, needKey: true };
  clients.add(client);
  log(`browser connected from ${req.socket.remoteAddress} (${clients.size} total)`);
  ws.on('text', async (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === 'hello') {
      try {
        const s = await ensureSession(msg);
        if (s.width) ws.sendText(JSON.stringify({ type: 'session', width: s.width, height: s.height }));
        if (s.config) ws.sendBinary(frame(KIND_CONFIG, 0, s.config));
        client.needKey = true;
        s.requestKeyFrame();
        ws.sendText(JSON.stringify({ type: 'ready', device: s.deviceName }));
      } catch (e) {
        log(`start failed: ${e.message}`);
        ws.sendText(JSON.stringify({ type: 'error', message: e.message }));
      }
    } else if (msg.type === 'restart' && session) {
      session.stop();
    }
  });
  ws.on('binary', (buf) => {
    if (!session || buf.length === 0 || !ALLOWED_CONTROL.has(buf[0])) return;
    session.sendControl(buf);
  });
  ws.on('close', () => {
    clients.delete(client);
    log(`browser disconnected (${clients.size} left)`);
  });
}

server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
  const ws = acceptUpgrade(req, socket, head);
  if (ws) onClient(ws, req);
});

server.listen(opts.port, '0.0.0.0', () => {
  const scheme = opts.cert ? 'https' : 'http';
  let addrs = [];
  try {
    addrs = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  } catch {
    // Android 11+ forbids this call inside Termux; the hotspot address is shown in Settings instead.
  }
  if (!addrs.length) addrs = ['<phone-hotspot-IP>'];
  log(`Tesla Bridge relay (scrcpy-server ${SERVER_VERSION}) listening on port ${opts.port}`);
  for (const a of addrs) log(`  open in the car browser: ${scheme}://${a}:${opts.port}/`);
  log(`  browser check page:      ${scheme}://<address>:${opts.port}/diag.html`);
});

process.on('SIGINT', () => { if (session) session.stop(); process.exit(0); });
