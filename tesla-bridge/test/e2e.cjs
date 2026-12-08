'use strict';
// End-to-end test: fake scrcpy device -> relay -> Chromium (WebCodecs and MSE paths).
// Usage: node e2e.cjs
// The car browser on http://<phone-hotspot-IP> is not a secure context, so WebCodecs is missing and
// the client falls back to MSE. Streaming over MSE is tested on localhost with ?mode=mse (some
// sandboxes block WebSockets to other hosts); the browser check page, which needs only HTTP, runs on
// http://tesla.test, a hostname mapped to 127.0.0.1 that is not a secure context.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');
const { startFakeDevice } = require('./fake-device');

const DEVICE_PORT = 27999;
const HTTP_PORT = 8099;
const W = 1280, H = 720;
const outDir = process.env.E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'tb-e2e-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, timeout = 10000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

(async () => {
  const clip = path.join(outDir, 'clip.h264');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${W}x${H}:rate=30`,
    '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-x264-params', 'aud=1:keyint=30:bframes=0',
    '-f', 'h264', clip]);

  const device = startFakeDevice({ port: DEVICE_PORT, file: clip, width: W, height: H });
  const controls = [];
  device.on('control', (m) => controls.push(m));

  const relay = spawn(process.execPath, [path.join(__dirname, '..', 'relay', 'relay.js'),
    '--no-adb', '--device-port', String(DEVICE_PORT), '--port', String(HTTP_PORT)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let relayLog = '';
  relay.stdout.on('data', (d) => { relayLog += d; });
  relay.stderr.on('data', (d) => { relayLog += d; });
  await waitFor(() => relayLog.includes('listening'), 'relay start');

  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--no-proxy-server',
    '--host-resolver-rules=MAP tesla.test 127.0.0.1']  });
  const results = {};
  try {
    for (const [label, url, expectedMode, diagOrigin] of [
      ['webcodecs', `http://localhost:${HTTP_PORT}/`, 'webcodecs', `http://localhost:${HTTP_PORT}`],
      ['mse', `http://localhost:${HTTP_PORT}/?mode=mse`, 'mse', `http://tesla.test:${HTTP_PORT}`],
    ]) {
      const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(url);
      await page.click('#start');
      await waitFor(() => page.evaluate(() => document.getElementById('overlay').hidden), `${label} ready`);
      const mode = await page.evaluate(() => window.__bridge.mode);
      assert.strictEqual(mode, expectedMode, `${label}: expected ${expectedMode}, got ${mode}`);
      await waitFor(() => page.evaluate(() => window.__bridge.fps > 10), `${label} fps > 10`, 15000);

      // Pixels: draw whatever is displayed into a scratch canvas and look for non-black content.
      const lit = await page.evaluate(() => {
        const src = window.__bridge.mode === 'mse' ? document.getElementById('video') : document.getElementById('canvas');
        const c = document.createElement('canvas');
        c.width = 64; c.height = 36;
        const g = c.getContext('2d');
        g.drawImage(src, 0, 0, 64, 36);
        const d = g.getImageData(0, 0, 64, 36).data;
        let bright = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 60) bright++;
        return bright / (64 * 36);
      });
      assert.ok(lit > 0.3, `${label}: displayed frame looks blank (${lit})`);
      // The test pattern is animated: the displayed picture must keep changing.
      const snap = () => page.evaluate(() => {
        const src = window.__bridge.mode === 'mse' ? document.getElementById('video') : document.getElementById('canvas');
        const c = document.createElement('canvas');
        c.width = 64; c.height = 36;
        c.getContext('2d').drawImage(src, 0, 0, 64, 36);
        return Array.from(c.getContext('2d').getImageData(0, 0, 64, 36).data);
      });
      const a = await snap();
      await sleep(500);
      const b = await snap();
      const diff = a.reduce((n, v, i) => n + (Math.abs(v - b[i]) > 16 ? 1 : 0), 0) / a.length;
      assert.ok(diff > 0.01, `${label}: picture is frozen (changed ${diff})`);
      await page.screenshot({ path: path.join(outDir, `${label}.png`) });

      // Touch mapping: tap the centre and the top-left corner of the video content.
      controls.length = 0;
      const box = await page.locator('#stage').boundingBox();
      const scale = Math.min(box.width / W, box.height / H);
      const ox = box.x + (box.width - W * scale) / 2, oy = box.y + (box.height - H * scale) / 2;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.click(ox + 100 * scale, oy + 50 * scale);
      await page.click('[data-key=home]');
      await page.click('#apps button:first-child');
      await page.click('#kbd');
      await page.fill('#textinput', '강남역');
      await page.click('#textform button[type=submit]');
      await waitFor(() => controls.some((m) => m.type === 'paste'), `${label} paste`);
      const touches = controls.filter((m) => m.type === 'touch');
      const near = (a, b) => Math.abs(a - b) <= 2;
      assert.ok(touches.length >= 4, `${label}: expected 4 touch events, got ${touches.length}`);
      assert.ok(near(touches[0].x, W / 2) && near(touches[0].y, H / 2) && touches[0].action === 0, `${label}: centre tap ${JSON.stringify(touches[0])}`);
      assert.ok(touches[1].action === 1 && touches[1].pressure === 0, `${label}: release`);
      assert.ok(near(touches[2].x, 100) && near(touches[2].y, 50), `${label}: corner tap ${JSON.stringify(touches[2])}`);
      assert.ok(touches.every((t) => t.w === W && t.h === H), `${label}: touch screen size must equal video size`);
      const keys = controls.filter((m) => m.type === 'key');
      assert.deepStrictEqual(keys.map((k) => [k.action, k.keycode]), [[0, 3], [1, 3]], `${label}: home key`);
      assert.strictEqual(controls.find((m) => m.type === 'start_app')?.name, 'com.skt.tmap.ku', `${label}: start app`);
      const paste = controls.find((m) => m.type === 'paste');
      assert.ok(paste.paste === 1 && paste.text === '강남역', `${label}: paste ${JSON.stringify(paste)}`);
      const audio = await page.evaluate(() => {
        const a = window.__bridge.audio;
        return a ? { state: a.ctx.state, ahead: a.next - a.ctx.currentTime } : null;
      });
      assert.ok(audio && audio.ahead > 0, `${label}: audio not scheduled ${JSON.stringify(audio)}`);
      assert.deepStrictEqual(errors, [], `${label}: page errors`);
      results[label] = { mode, changed: Number(diff.toFixed(3)), fps: await page.evaluate(() => window.__bridge.fps), lit: Number(lit.toFixed(2)), audio, touches: touches.length };

      // Browser check page on the same origin
      const diag = await browser.newPage();
      await diag.goto(`${diagOrigin}/diag.html`);
      await diag.click('#run');
      await waitFor(() => diag.evaluate(() => document.getElementById('sum').textContent.includes('MSE → video')), `${label} diag`, 15000);
      results[label].diag = (await diag.evaluate(() => document.getElementById('sum').textContent))
        .split('\n').filter((l) => /주소|보안|VideoDecoder|실제 디코딩/.test(l));
      await diag.screenshot({ path: path.join(outDir, `diag-${label}.png`), fullPage: true });
      await diag.close();
      await page.close();
    }
    // Phone side drops (e.g. scrcpy-server killed): the page must say so, then reconnect cleanly.
    {
      const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
      await page.goto(`http://localhost:${HTTP_PORT}/`);
      await page.click('#start');
      await waitFor(() => page.evaluate(() => window.__bridge.fps > 10), 'pre-drop fps', 15000);
      device.close();
      await waitFor(() => page.evaluate(() => !document.getElementById('overlay').hidden), 'drop reported');
      const msg = await page.textContent('#msg');
      const device2 = startFakeDevice({ port: DEVICE_PORT, file: clip, width: W, height: H });
      device.close = device2.close; // cleanup the new one in finally
      await page.click('#start');
      await waitFor(() => page.evaluate(() => document.getElementById('overlay').hidden), 'reconnect ready');
      await sleep(1500);
      await waitFor(() => page.evaluate(() => window.__bridge.fps > 10), 'post-reconnect fps', 15000);
      results.reconnect = { dropMessage: msg, fps: await page.evaluate(() => window.__bridge.fps) };
      await page.close();
    }
    console.log(JSON.stringify(results, null, 2));
    console.log(`PASS (screenshots in ${outDir})`);
  } catch (e) {
    console.error('FAIL:', e.message);
    console.error(relayLog.split('\n').slice(-20).join('\n'));
    process.exitCode = 1;
  } finally {
    await browser.close();
    relay.kill();
    device.close();
  }
})();
