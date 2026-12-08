'use strict';
// Emulates scrcpy-server v5.0.1 (forward tunnel) for tests: video, audio and control sockets.
const net = require('net');
const fs = require('fs');
const { EventEmitter } = require('events');

function splitNals(buf) {
  const out = [];
  let start = -1;
  for (let i = 0; i + 3 <= buf.length;) {
    let sc = 0;
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) sc = 3;
      else if (buf[i + 2] === 0 && buf[i + 3] === 1) sc = 4;
    }
    if (sc) { if (start >= 0) out.push(buf.subarray(start, i)); start = i + sc; i += sc; } else i++;
  }
  if (start >= 0) out.push(buf.subarray(start));
  return out;
}

function loadStream(file) {
  const nals = splitNals(fs.readFileSync(file));
  const sc = Buffer.from([0, 0, 0, 1]);
  let config = null;
  const frames = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    frames.push({ key: cur.some((n) => (n[0] & 0x1f) === 5), data: Buffer.concat(cur.flatMap((n) => [sc, n])) });
    cur = [];
  };
  for (const n of nals) {
    const type = n[0] & 0x1f;
    if (type === 9) { flush(); continue; }
    if (type === 7 || type === 8) {
      if (!config || frames.length === 0) config = Buffer.concat([config || Buffer.alloc(0), sc, n]);
      continue;
    }
    cur.push(n);
  }
  flush();
  return { config, frames };
}

function header(flags, pts, size) {
  const h = Buffer.alloc(12);
  h.writeBigUInt64BE(flags | BigInt(pts), 0);
  h.writeUInt32BE(size, 8);
  return h;
}

function parseControl(buf) {
  const msgs = [];
  let i = 0;
  while (i < buf.length) {
    const type = buf[i];
    if (type === 2 && i + 32 <= buf.length) {
      msgs.push({ type: 'touch', action: buf[i + 1], pointerId: Number(buf.readBigInt64BE(i + 2)),
        x: buf.readInt32BE(i + 10), y: buf.readInt32BE(i + 14), w: buf.readUInt16BE(i + 18), h: buf.readUInt16BE(i + 20),
        pressure: buf.readUInt16BE(i + 22) });
      i += 32;
    } else if (type === 0 && i + 14 <= buf.length) {
      msgs.push({ type: 'key', action: buf[i + 1], keycode: buf.readInt32BE(i + 2) }); i += 14;
    } else if (type === 16) {
      const len = buf[i + 1]; msgs.push({ type: 'start_app', name: buf.subarray(i + 2, i + 2 + len).toString() }); i += 2 + len;
    } else if (type === 9) {
      const len = buf.readUInt32BE(i + 10);
      msgs.push({ type: 'paste', paste: buf[i + 9], text: buf.subarray(i + 14, i + 14 + len).toString() }); i += 14 + len;
    } else if (type === 3 && i + 21 <= buf.length) {
      msgs.push({ type: 'scroll', x: buf.readInt32BE(i + 1), y: buf.readInt32BE(i + 5), v: buf.readInt16BE(i + 15) }); i += 21;
    } else if (type === 17) {
      msgs.push({ type: 'reset_video' }); i += 1;
    } else {
      msgs.push({ type: 'unknown', byte: type }); break;
    }
  }
  return msgs;
}

function startFakeDevice({ port, file, width, height, fps = 30 }) {
  const ev = new EventEmitter();
  const { config, frames } = loadStream(file);
  const sockets = [];
  let timers = [];
  const server = net.createServer((sock) => {
    sockets.push(sock);
    sock.on('error', () => {});
    const idx = sockets.length - 1;
    if (idx === 0) sock.write(Buffer.from([0])); // dummy byte on the first socket
    if (idx === 2) begin();
  });

  function begin() {
    const [video, audio, control] = sockets;
    const name = Buffer.alloc(64);
    name.write('FakePhone');
    video.write(name);
    video.write(Buffer.from([0x68, 0x32, 0x36, 0x34])); // "h264"
    const session = Buffer.alloc(12);
    session.writeUInt32BE(0x80000000, 0);
    session.writeUInt32BE(width, 4);
    session.writeUInt32BE(height, 8);
    video.write(session);
    let i = 0;
    let pts = 0;
    let resend = true;
    const sendFrame = () => {
      if (resend) {
        video.write(header(1n << 62n, 0, config.length));
        video.write(config);
        while (!frames[i % frames.length].key) i++;
        resend = false;
      }
      const f = frames[i % frames.length];
      video.write(header(f.key ? 1n << 61n : 0n, pts, f.data.length));
      video.write(f.data);
      i++;
      pts += Math.round(1e6 / fps);
      ev.emit('frame');
    };
    timers.push(setInterval(sendFrame, 1000 / fps));

    audio.write(Buffer.from([0x00, 0x72, 0x61, 0x77])); // "raw"
    let phase = 0;
    timers.push(setInterval(() => {
      const n = 960; // 20 ms at 48 kHz
      const pcm = Buffer.alloc(n * 4);
      for (let k = 0; k < n; k++) {
        const s = Math.round(Math.sin(phase) * 8000);
        phase += (2 * Math.PI * 440) / 48000;
        pcm.writeInt16LE(s, k * 4);
        pcm.writeInt16LE(s, k * 4 + 2);
      }
      audio.write(header(0n, 0, pcm.length));
      audio.write(pcm);
    }, 20));

    control.on('data', (d) => {
      for (const m of parseControl(d)) {
        if (m.type === 'reset_video') resend = true;
        ev.emit('control', m);
      }
    });
    ev.emit('connected');
  }

  server.listen(port, '127.0.0.1');
  ev.close = () => { timers.forEach(clearInterval); sockets.forEach((s) => s.destroy()); server.close(); };
  return ev;
}

module.exports = { startFakeDevice };
