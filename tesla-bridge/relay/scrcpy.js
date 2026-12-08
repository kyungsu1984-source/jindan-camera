'use strict';
// Talks to scrcpy-server (pinned to SERVER_VERSION) over an adb forward tunnel.
// Protocol reference: scrcpy doc/develop.md and server sources at tag v5.0.1.
const net = require('net');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');

const SERVER_VERSION = '5.0.1';
const DEVICE_JAR = '/data/local/tmp/scrcpy-server.jar';

const CODEC_H264 = 0x68323634;
const CODEC_RAW = 0x00726177;
const FLAG_SESSION = 1n << 63n;
const FLAG_CONFIG = 1n << 62n;
const FLAG_KEY = 1n << 61n;
const PTS_MASK = FLAG_KEY - 1n;

// Async exact-length reader over a net.Socket.
class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.chunks = [];
    this.length = 0;
    this.waiter = null;
    this.ended = false;
    socket.on('data', (d) => { this.chunks.push(d); this.length += d.length; this._wake(); });
    socket.on('end', () => { this.ended = true; this._wake(); });
    socket.on('close', () => { this.ended = true; this._wake(); });
    socket.on('error', () => { this.ended = true; this._wake(); });
  }
  _wake() { const w = this.waiter; this.waiter = null; if (w) w(); }
  async read(n) {
    while (this.length < n) {
      if (this.ended) throw new Error('socket closed');
      await new Promise((r) => { this.waiter = r; });
    }
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.length = rest.length;
    return out;
  }
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')}: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Events: 'session' {width,height}, 'config' Buffer, 'video' {data,key,pts},
 *         'audio' Buffer (PCM s16le 48 kHz stereo), 'log' string, 'end' reason.
 */
class ScrcpySession extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.sockets = [];
    this.control = null;
    this.proc = null;
    this.stopped = false;
    this.width = 0;
    this.height = 0;
    this.config = null;
  }

  _adbArgs(...args) {
    return this.opts.serial ? ['-s', this.opts.serial, ...args] : args;
  }

  async start({ width, height, dpi }) {
    const o = this.opts;
    const port = o.devicePort;
    if (o.useAdb) {
      const scid = (Math.random() * 0x7fffffff) >>> 0;
      const scidHex = scid.toString(16).padStart(8, '0');
      if (o.serverJar) {
        this.emit('log', `pushing ${o.serverJar}`);
        await run(o.adb, this._adbArgs('push', o.serverJar, DEVICE_JAR));
      }
      await run(o.adb, this._adbArgs('forward', `tcp:${port}`, `localabstract:scrcpy_${scidHex}`));
      this.forwardSpec = `tcp:${port}`;
      const args = [
        `CLASSPATH=${DEVICE_JAR}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', SERVER_VERSION,
        `scid=${scidHex}`, 'log_level=info', 'tunnel_forward=true',
        'video_codec=h264', `video_bit_rate=${o.bitRate}`, `max_fps=${o.maxFps}`,
        ...(o.codecOptions ? [`video_codec_options=${o.codecOptions}`] : []),
        `new_display=${width}x${height}/${dpi}`,
        `control=true`, `audio=${o.audio}`, 'audio_codec=raw',
        `stay_awake=${o.stayAwake}`, 'cleanup=true',
      ];
      this.emit('log', `adb shell ${args.join(' ')}`);
      this.proc = spawn(o.adb, this._adbArgs('shell', ...args), { stdio: ['ignore', 'pipe', 'pipe'] });
      const onOut = (d) => String(d).split('\n').filter(Boolean).forEach((l) => this.emit('log', `[server] ${l}`));
      this.proc.stdout.on('data', onOut);
      this.proc.stderr.on('data', onOut);
      this.proc.on('exit', (code) => this._end(`scrcpy-server exited (${code})`));
    }

    // The first socket receives a dummy byte once the server is really listening;
    // before that, the adb forward accepts and immediately closes the connection.
    const host = o.deviceHost;
    let video;
    for (let attempt = 0; ; attempt++) {
      if (this.stopped) throw new Error('stopped');
      const sock = await this._connect(host, port).catch(() => null);
      if (sock) {
        const reader = new SocketReader(sock);
        try {
          await reader.read(1);
          video = { sock, reader };
          break;
        } catch { sock.destroy(); }
      }
      if (attempt > 100) throw new Error('scrcpy-server did not start (no dummy byte)');
      await sleep(100);
    }
    this.sockets.push(video.sock);
    let audio = null;
    if (o.audio) {
      const sock = await this._connect(host, port);
      audio = { sock, reader: new SocketReader(sock) };
      this.sockets.push(sock);
    }
    const control = await this._connect(host, port);
    this.sockets.push(control);
    this.control = control;
    control.on('data', () => {}); // drain device messages (clipboard, acks)
    control.on('close', () => this._end('control socket closed'));

    const meta = await video.reader.read(64);
    const name = meta.subarray(0, meta.indexOf(0) >= 0 ? meta.indexOf(0) : 64).toString('utf8');
    this.emit('log', `connected to device "${name}"`);
    this.deviceName = name;

    this._videoLoop(video.reader).catch((e) => this._end(`video: ${e.message}`));
    if (audio) this._audioLoop(audio.reader).catch((e) => this.emit('log', `audio stopped: ${e.message}`));
  }

  _connect(host, port) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host, port }, () => { s.setNoDelay(true); resolve(s); });
      s.once('error', reject);
    });
  }

  async _videoLoop(reader) {
    const codec = (await reader.read(4)).readUInt32BE(0);
    if (codec !== CODEC_H264) throw new Error(`unexpected video codec 0x${codec.toString(16)}`);
    for (;;) {
      const header = await reader.read(12);
      const first = header.readBigUInt64BE(0);
      if (first & FLAG_SESSION) {
        this.width = header.readUInt32BE(4);
        this.height = header.readUInt32BE(8);
        this.emit('session', { width: this.width, height: this.height });
        continue;
      }
      const size = header.readUInt32BE(8);
      const data = Buffer.from(await reader.read(size));
      if (first & FLAG_CONFIG) {
        this.config = data;
        this.emit('config', data);
      } else {
        this.emit('video', { data, key: (first & FLAG_KEY) !== 0n, pts: first & PTS_MASK });
      }
    }
  }

  async _audioLoop(reader) {
    const codec = (await reader.read(4)).readUInt32BE(0);
    if (codec === 0) throw new Error('audio disabled by device (needs Android 11+)');
    if (codec === 1) throw new Error('audio configuration error');
    if (codec !== CODEC_RAW) throw new Error(`unexpected audio codec 0x${codec.toString(16)}`);
    for (;;) {
      const header = await reader.read(12);
      const size = header.readUInt32BE(8);
      const data = Buffer.from(await reader.read(size));
      if (header.readBigUInt64BE(0) & FLAG_CONFIG) continue;
      this.emit('audio', data);
    }
  }

  sendControl(buf) {
    if (this.control && !this.control.destroyed) this.control.write(buf);
  }

  requestKeyFrame() {
    this.sendControl(Buffer.from([17])); // TYPE_RESET_VIDEO
  }

  _end(reason) {
    if (this.stopped) return;
    this.stopped = true;
    for (const s of this.sockets) s.destroy();
    if (this.proc) this.proc.kill();
    if (this.opts.useAdb && this.forwardSpec) {
      run(this.opts.adb, this._adbArgs('forward', '--remove', this.forwardSpec)).catch(() => {});
    }
    this.emit('end', reason);
  }

  stop() { this._end('stopped'); }
}

module.exports = { ScrcpySession, SERVER_VERSION };
