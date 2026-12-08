'use strict';
// Verifies the adb commands the relay issues (push, forward, server command line) using a
// stand-in adb that records its arguments, plus the fake device for the socket protocol.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');
const { startFakeDevice } = require('./fake-device');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-adb-'));
const logFile = path.join(dir, 'adb.log');
const fakeAdb = path.join(dir, 'adb');
fs.writeFileSync(fakeAdb, `#!/bin/sh
printf '%s\\n' "$*" >> "${logFile}"
case "$*" in *" shell "*|shell*) exec sleep 60 ;; esac
exit 0
`);
fs.chmodSync(fakeAdb, 0o755);
const jar = path.join(dir, 'scrcpy-server-v5.0.1');
fs.writeFileSync(jar, 'x');
const clip = path.join(dir, 'clip.h264');
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', '1',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-x264-params', 'aud=1:keyint=30:bframes=0', '-f', 'h264', clip]);

const DEVICE_PORT = 27996, HTTP_PORT = 8093;
const device = startFakeDevice({ port: DEVICE_PORT, file: clip, width: 640, height: 360 });
const relay = spawn(process.execPath, [path.join(__dirname, '..', 'relay', 'relay.js'), '--adb', fakeAdb,
  '--serial', 'localhost:5555', '--push', jar, '--device-port', String(DEVICE_PORT), '--port', String(HTTP_PORT),
  '--dpi', '240', '--bit-rate', '6M'], { stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
relay.stdout.on('data', (d) => { out += d; });
relay.stderr.on('data', (d) => { out += d; });

(async () => {
  try {
    await new Promise((r) => setTimeout(r, 600));
    // Minimal WebSocket client handshake + hello, enough to make the relay start a session.
    const net = require('net');
    const sock = net.connect(HTTP_PORT, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    sock.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    const hello = Buffer.from(JSON.stringify({ type: 'hello', width: 1501, height: 900 }));
    const mask = Buffer.from([1, 2, 3, 4]);
    const masked = Buffer.from(hello.map((b, i) => b ^ mask[i & 3]));
    sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | hello.length]), mask, masked]));
    for (let i = 0; i < 50 && !out.includes('connected to device'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(out.includes('connected to device "FakePhone"'), 'relay did not connect');

    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.strictEqual(lines[0], `-s localhost:5555 push ${jar} /data/local/tmp/scrcpy-server.jar`);
    const fwd = /^-s localhost:5555 forward tcp:27996 localabstract:scrcpy_([0-9a-f]{8})$/.exec(lines[1]);
    assert.ok(fwd, `forward: ${lines[1]}`);
    const shell = lines[2].split(' ');
    assert.deepStrictEqual(shell.slice(0, 8), ['-s', 'localhost:5555', 'shell',
      'CLASSPATH=/data/local/tmp/scrcpy-server.jar', 'app_process', '/', 'com.genymobile.scrcpy.Server', '5.0.1']);
    const kv = Object.fromEntries(shell.slice(8).map((a) => a.split('=')));
    assert.strictEqual(kv.scid, fwd[1], 'scid must match the forwarded socket name');
    assert.strictEqual(kv.new_display, '1496x896/240', 'size rounded down to multiples of 8, dpi from --dpi');
    assert.strictEqual(kv.video_bit_rate, '6000000');
    assert.strictEqual(kv.tunnel_forward, 'true');
    assert.strictEqual(kv.video_codec, 'h264');
    assert.strictEqual(kv.audio_codec, 'raw');
    assert.strictEqual(kv.stay_awake, 'false');
    sock.destroy();
    console.log('PASS', lines[2]);
  } catch (e) {
    console.error('FAIL:', e.message, '\n', out);
    process.exitCode = 1;
  } finally {
    relay.kill();
    device.close();
  }
})();
