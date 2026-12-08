import { findSpsPps, codecString, concat } from './h264.js';
import { MsePlayer, mseSupported } from './mse.js';
import * as ctl from './control.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const stage = $('stage');
const canvas = $('canvas');
const video = $('video');

const KIND_CONFIG = 1, KIND_KEY = 2, KIND_DELTA = 3, KIND_AUDIO = 4;

const state = {
  ws: null,
  width: 0, // device video size: touch coordinates are expressed in this space
  height: 0,
  config: null,
  player: null,
  audio: null,
  frames: 0,
  fps: 0,
  mode: '',
};
window.__bridge = state; // inspection hook for tests / debugging

function send(buf) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(buf);
}

// ---- Video: WebCodecs path (secure contexts only) ---------------------------
class WebCodecsPlayer {
  constructor(onFrame) {
    this.ctx = canvas.getContext('2d');
    this.onFrame = onFrame;
    this.decoder = null;
    this.waitKey = true;
  }
  static async supported() {
    if (typeof VideoDecoder === 'undefined') return false;
    try {
      const r = await VideoDecoder.isConfigSupported({ codec: 'avc1.42e01f', optimizeForLatency: true });
      return r.supported;
    } catch { return false; }
  }
  configure(config) {
    const { sps } = findSpsPps(config);
    if (!sps) return;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = new VideoDecoder({
      output: (frame) => {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        this.ctx.drawImage(frame, 0, 0);
        frame.close();
        this.onFrame();
      },
      error: (e) => {
        console.warn('decoder error', e);
        this.waitKey = true;
        setTimeout(() => state.config && this.configure(state.config), 0);
        send(new Uint8Array([17]).buffer); // ask the phone for a fresh key frame
      },
    });
    // No description: the decoder then expects Annex B with in-band SPS/PPS.
    this.decoder.configure({ codec: codecString(sps), optimizeForLatency: true });
    this.waitKey = true;
  }
  push(data, key, pts) {
    const d = this.decoder;
    if (!d || d.state !== 'configured') return;
    if (this.waitKey && !key) return;
    if (d.decodeQueueSize > 6 && !key) return; // decoder falling behind: skip to next key frame
    this.waitKey = false;
    const payload = key && state.config ? concat(state.config, data) : data;
    d.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: Number(pts), data: payload }));
  }
}

// ---- Audio: raw PCM s16le 48 kHz stereo -------------------------------------
class PcmPlayer {
  constructor() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000, latencyHint: 'interactive' });
    this.next = 0;
  }
  resume() { return this.ctx.resume(); }
  push(bytes) {
    const ctx = this.ctx;
    const frames = bytes.byteLength >> 2;
    if (!frames) return;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const buf = ctx.createBuffer(2, frames, 48000);
    const l = buf.getChannelData(0), r = buf.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      l[i] = dv.getInt16(i * 4, true) / 32768;
      r[i] = dv.getInt16(i * 4 + 2, true) / 32768;
    }
    const now = ctx.currentTime;
    if (this.next < now + 0.02 || this.next > now + 0.25) this.next = now + 0.06; // re-anchor jitter buffer
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(this.next);
    this.next += buf.duration;
  }
}

// ---- Connection ------------------------------------------------------------
function displaySizeRequest() {
  const dpr = window.devicePixelRatio || 1;
  return {
    type: 'hello',
    width: Math.round(stage.clientWidth * dpr),
    height: Math.round(stage.clientHeight * dpr),
    dpi: Number(params.get('dpi')) || 0,
  };
}

function setStatus(text) { $('msg').textContent = text; }

function onConfig(config) {
  state.config = config;
  try {
    if (state.mode === 'mse') state.player.configure(config, state.width, state.height);
    else state.player.configure(config);
  } catch (e) {
    showOverlay(`영상 설정 실패: ${e.message}`);
  }
}

function onBinary(ab) {
  const u8 = new Uint8Array(ab);
  const kind = u8[0];
  const pts = new DataView(ab).getBigUint64(1);
  const payload = u8.subarray(9);
  if (kind === KIND_CONFIG) onConfig(payload.slice());
  else if (kind === KIND_KEY || kind === KIND_DELTA) state.player?.push(payload, kind === KIND_KEY, pts);
  else if (kind === KIND_AUDIO) state.audio?.push(payload);
}

function onText(text) {
  const msg = JSON.parse(text);
  if (msg.type === 'session') {
    const changed = msg.width !== state.width || msg.height !== state.height;
    state.width = msg.width;
    state.height = msg.height;
    if (changed && state.mode === 'mse' && state.config) state.player.configure(state.config, msg.width, msg.height);
  } else if (msg.type === 'ready') {
    $('overlay').hidden = true;
  } else if (msg.type === 'error') {
    showOverlay(`휴대폰 연결 실패: ${msg.message}`);
  } else if (msg.type === 'ended') {
    showOverlay(`연결이 끊어졌습니다 (${msg.reason}). 다시 시작하세요.`);
  }
}

function showOverlay(text) {
  setStatus(text);
  $('start').textContent = '다시 연결';
  $('overlay').hidden = false;
}

async function start() {
  setStatus('연결 중…');
  try { document.documentElement.requestFullscreen?.().catch(() => {}); } catch { /* not supported */ }
  if (!state.audio && params.get('audio') !== '0') {
    try { state.audio = new PcmPlayer(); } catch (e) { console.warn('audio unavailable', e); }
  }
  await state.audio?.resume().catch(() => {});

  if (!state.player) {
    const forced = params.get('mode');
    const wc = forced !== 'mse' && await WebCodecsPlayer.supported();
    if (wc) {
      state.mode = 'webcodecs';
      state.player = new WebCodecsPlayer(countFrame);
      canvas.hidden = false;
    } else if (mseSupported()) {
      state.mode = 'mse';
      state.player = new MsePlayer(video, countFrame);
      video.hidden = false;
    } else {
      return showOverlay('이 브라우저는 영상 디코딩(WebCodecs/MSE)을 지원하지 않습니다. 점검 페이지를 확인하세요.');
    }
  }

  if (state.ws) state.ws.close();
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;
  ws.onopen = () => ws.send(JSON.stringify(displaySizeRequest()));
  ws.onmessage = (e) => (typeof e.data === 'string' ? onText(e.data) : onBinary(e.data));
  ws.onclose = () => { if (state.ws === ws) showOverlay('중계 서버와 연결이 끊어졌습니다.'); };
}

function countFrame() { state.frames++; }
setInterval(() => {
  state.fps = state.frames;
  state.frames = 0;
  $('stat').textContent = `${state.mode || '-'}\n${state.fps} fps\n${state.width}x${state.height}`;
}, 1000);

// ---- Input -----------------------------------------------------------------
function toDevice(e) {
  const el = state.mode === 'mse' ? video : canvas;
  const r = el.getBoundingClientRect();
  if (!state.width || !r.width) return null;
  const scale = Math.min(r.width / state.width, r.height / state.height);
  const ox = (r.width - state.width * scale) / 2;
  const oy = (r.height - state.height * scale) / 2;
  const x = Math.round((e.clientX - r.left - ox) / scale);
  const y = Math.round((e.clientY - r.top - oy) / scale);
  return { x: Math.max(0, Math.min(state.width - 1, x)), y: Math.max(0, Math.min(state.height - 1, y)) };
}

const active = new Set();
function pointer(action, e) {
  const p = toDevice(e);
  if (!p) return;
  send(ctl.touch(action, e.pointerId, p.x, p.y, state.width, state.height, action === ctl.ACTION_UP ? 0 : 1));
}
stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  active.add(e.pointerId);
  pointer(ctl.ACTION_DOWN, e);
  e.preventDefault();
});
stage.addEventListener('pointermove', (e) => { if (active.has(e.pointerId)) pointer(ctl.ACTION_MOVE, e); });
const up = (e) => {
  if (!active.delete(e.pointerId)) return;
  pointer(ctl.ACTION_UP, e);
};
stage.addEventListener('pointerup', up);
stage.addEventListener('pointercancel', up);
stage.addEventListener('wheel', (e) => {
  const p = toDevice(e);
  if (!p) return;
  send(ctl.scroll(p.x, p.y, state.width, state.height, -e.deltaX / 100, -e.deltaY / 100));
  e.preventDefault();
}, { passive: false });
stage.addEventListener('contextmenu', (e) => e.preventDefault());

function pressKey(code) {
  send(ctl.keycode(ctl.ACTION_DOWN, code));
  send(ctl.keycode(ctl.ACTION_UP, code));
}
const KEYS = { back: ctl.KEY_BACK, home: ctl.KEY_HOME, recent: ctl.KEY_APP_SWITCH };
document.querySelectorAll('[data-key]').forEach((b) => b.addEventListener('click', () => pressKey(KEYS[b.dataset.key])));

$('fs').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.documentElement.requestFullscreen?.().catch(() => {});
});

$('kbd').addEventListener('click', () => {
  $('textbox').hidden = false;
  $('textinput').value = '';
  $('textinput').focus();
});
$('textcancel').addEventListener('click', () => { $('textbox').hidden = true; });
$('textform').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('textinput').value;
  if (text) send(ctl.pasteText(text));
  $('textbox').hidden = true;
});

fetch('apps.json').then((r) => r.json()).then((apps) => {
  for (const a of apps) {
    const b = document.createElement('button');
    b.textContent = a.label;
    b.addEventListener('click', () => send(ctl.startApp(a.app)));
    $('apps').appendChild(b);
  }
}).catch(() => {});

$('start').addEventListener('click', start);
