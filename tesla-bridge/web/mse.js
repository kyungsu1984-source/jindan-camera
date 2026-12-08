// Minimal fragmented-MP4 muxer + MediaSource player. Used when WebCodecs is
// unavailable, which is the case on plain-http private addresses (not a secure context).
import { splitNalUnits, findSpsPps, codecString } from './h264.js';

const TIMESCALE = 1000000;
const FRAME_DURATION = 16667; // nominal 60 fps; real timing is irrelevant for a live mirror

function box(type, ...payloads) {
  let size = 8;
  for (const p of payloads) size += p.length;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of payloads) { out.set(p, off); off += p.length; }
  return out;
}

function bytes(...parts) {
  // parts: numbers as [value, byteLength] pairs or Uint8Arrays
  const arrs = parts.map((p) => {
    if (p instanceof Uint8Array) return p;
    const [v, len] = p;
    const a = new Uint8Array(len);
    let x = BigInt(v);
    for (let i = len - 1; i >= 0; i--) { a[i] = Number(x & 0xffn); x >>= 8n; }
    return a;
  });
  let size = 0;
  for (const a of arrs) size += a.length;
  const out = new Uint8Array(size);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

const zeros = (n) => new Uint8Array(n);
const MATRIX = bytes([0x00010000, 4], [0, 4], [0, 4], [0, 4], [0x00010000, 4], [0, 4], [0, 4], [0, 4], [0x40000000, 4]);

function initSegment(sps, pps, width, height) {
  const ftyp = box('ftyp', new TextEncoder().encode('isom'), bytes([0x200, 4]),
    new TextEncoder().encode('isomiso2avc1mp41'));
  const mvhd = box('mvhd', bytes([0, 4], [0, 4], [0, 4], [1000, 4], [0, 4], [0x00010000, 4], [0x0100, 2]),
    zeros(10), MATRIX, zeros(24), bytes([2, 4]));
  const tkhd = box('tkhd', bytes([3, 4], [0, 4], [0, 4], [1, 4], [0, 4], [0, 4]), zeros(8),
    bytes([0, 2], [0, 2], [0, 2], [0, 2]), MATRIX, bytes([width << 16 >>> 0, 4], [height << 16 >>> 0, 4]));
  const mdhd = box('mdhd', bytes([0, 4], [0, 4], [0, 4], [TIMESCALE, 4], [0, 4], [0x55c4, 2], [0, 2]));
  const hdlr = box('hdlr', bytes([0, 4], [0, 4]), new TextEncoder().encode('vide'), zeros(12),
    new TextEncoder().encode('VideoHandler\0'));
  const vmhd = box('vmhd', bytes([1, 4], [0, 8]));
  const dinf = box('dinf', box('dref', bytes([0, 4], [1, 4]), box('url ', bytes([1, 4]))));
  const avcC = box('avcC', bytes([1, 1], [sps[1], 1], [sps[2], 1], [sps[3], 1], [0xff, 1], [0xe1, 1],
    [sps.length, 2]), sps, bytes([1, 1], [pps.length, 2]), pps);
  const avc1 = box('avc1', zeros(6), bytes([1, 2]), zeros(16), bytes([width, 2], [height, 2],
    [0x00480000, 4], [0x00480000, 4], [0, 4], [1, 2]), zeros(32), bytes([0x18, 2], [0xffff, 2]), avcC);
  const stsd = box('stsd', bytes([0, 4], [1, 4]), avc1);
  const empty = (t) => box(t, bytes([0, 4], [0, 4]));
  const stsz = box('stsz', bytes([0, 4], [0, 4], [0, 4]));
  const stbl = box('stbl', stsd, empty('stts'), empty('stsc'), stsz, empty('stco'));
  const minf = box('minf', vmhd, dinf, stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);
  const mvex = box('mvex', box('trex', bytes([0, 4], [1, 4], [1, 4], [0, 4], [0, 4], [0, 4])));
  return bytes(ftyp, box('moov', mvhd, trak, mvex));
}

function mediaSegment(seq, baseTime, duration, sample, key) {
  const mfhd = box('mfhd', bytes([0, 4], [seq, 4]));
  const tfhd = box('tfhd', bytes([0x020000, 4], [1, 4])); // default-base-is-moof
  const tfdt = box('tfdt', bytes([0x01000000, 4], [baseTime, 8]));
  const flags = key ? 0x02000000 : 0x01010000;
  // trun: data-offset, sample duration, size and flags present
  const trunLen = 8 + 4 + 4 + 4 + 12;
  const moofLen = 8 + mfhd.length + 8 + tfhd.length + tfdt.length + trunLen;
  const trun = box('trun', bytes([0x000701, 4], [1, 4], [moofLen + 8, 4], [duration, 4], [sample.length, 4],
    [flags, 4]));
  const moof = box('moof', mfhd, box('traf', tfhd, tfdt, trun));
  return bytes(moof, box('mdat', sample));
}

// Annex B access unit -> length-prefixed (AVCC) sample, dropping parameter sets / AUDs.
function toAvcc(data) {
  const nals = splitNalUnits(data).filter((n) => n.type !== 7 && n.type !== 8 && n.type !== 9);
  let size = 0;
  for (const n of nals) size += 4 + n.data.length;
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (const n of nals) { dv.setUint32(off, n.data.length); out.set(n.data, off + 4); off += 4 + n.data.length; }
  return out;
}

export function mseSupported() {
  return typeof MediaSource !== 'undefined';
}

export class MsePlayer {
  constructor(video, onFrame) {
    this.video = video;
    this.onFrame = onFrame;
    this.queue = [];
    this.sb = null;
    this.seq = 1;
    this.time = 0;
    this.configKey = '';
    this.ms = null;
    // Count presented frames (not appended ones) when the browser can report them.
    this.presentCallback = typeof video.requestVideoFrameCallback === 'function';
    if (this.presentCallback && onFrame) {
      const tick = () => { onFrame(); video.requestVideoFrameCallback(tick); };
      video.requestVideoFrameCallback(tick);
    }
  }

  configure(config, width, height) {
    const { sps, pps } = findSpsPps(config);
    if (!sps || !pps) return;
    const key = `${Array.from(sps).join()}|${Array.from(pps).join()}|${width}x${height}`;
    if (key === this.configKey) return;
    this.configKey = key;
    const codec = codecString(sps);
    const mime = `video/mp4; codecs="${codec}"`;
    if (!MediaSource.isTypeSupported(mime)) throw new Error(`MSE does not support ${mime}`);
    this.reset();
    this.ms = new MediaSource();
    this.video.src = URL.createObjectURL(this.ms);
    this.ms.addEventListener('sourceopen', () => {
      this.sb = this.ms.addSourceBuffer(mime);
      this.sb.mode = 'segments';
      this.sb.addEventListener('updateend', () => this._pump());
      this.queue.unshift(initSegment(sps, pps, width, height));
      this._pump();
    }, { once: true });
    this.waitKey = true;
  }

  reset() {
    this.queue = [];
    this.sb = null;
    this.seq = 1;
    this.time = 0;
  }

  // scrcpy only sends frames when the screen changes, so real timestamps would leave gaps that
  // stall MSE. Each frame is instead placed right after the previous one on a synthetic timeline:
  // the buffer stays contiguous and playback sits at the live edge.
  push(data, key) {
    if (!this.configKey) return;
    if (this.waitKey && !key) return;
    this.waitKey = false;
    this.queue.push(mediaSegment(this.seq++, this.time, FRAME_DURATION, toAvcc(data), key));
    this.time += FRAME_DURATION;
    this._pump();
  }

  _pump() {
    const sb = this.sb;
    if (!sb || sb.updating || !this.queue.length) return;
    try {
      sb.appendBuffer(this.queue.shift());
    } catch (e) {
      if (e.name === 'QuotaExceededError' && this.video.currentTime > 2) {
        sb.remove(0, this.video.currentTime - 1);
      } else {
        console.warn('appendBuffer failed', e);
      }
      return;
    }
    this._chase();
  }

  // Keep playback pinned near the live edge.
  _chase() {
    const v = this.video;
    const b = v.buffered;
    if (!b.length) return;
    const end = b.end(b.length - 1);
    if (v.paused) v.play().catch(() => {});
    if (end - v.currentTime > 0.3) v.currentTime = Math.max(b.start(b.length - 1), end - 0.05);
    if (this.sb && !this.sb.updating && v.currentTime > 30 && b.start(0) < v.currentTime - 20) {
      try { this.sb.remove(0, v.currentTime - 10); } catch { /* retry next time */ }
    }
    if (!this.presentCallback) this.onFrame?.();
  }
}
