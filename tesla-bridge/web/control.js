// Builders for scrcpy v5.0.1 control messages (see ControlMessageReader.java).
export const KEY_HOME = 3, KEY_BACK = 4, KEY_APP_SWITCH = 187;
export const ACTION_DOWN = 0, ACTION_UP = 1, ACTION_MOVE = 2;

const enc = new TextEncoder();

export function touch(action, pointerId, x, y, w, h, pressure) {
  const b = new ArrayBuffer(32);
  const v = new DataView(b);
  v.setUint8(0, 2); // TYPE_INJECT_TOUCH_EVENT
  v.setUint8(1, action);
  v.setBigInt64(2, BigInt(pointerId));
  v.setInt32(10, x);
  v.setInt32(14, y);
  v.setUint16(18, w);
  v.setUint16(20, h);
  v.setUint16(22, Math.round(Math.min(1, Math.max(0, pressure)) * 0xffff));
  v.setInt32(24, 0); // action button
  v.setInt32(28, 0); // buttons
  return b;
}

// hScroll / vScroll in "notches", range [-16, 16]
export function scroll(x, y, w, h, hScroll, vScroll) {
  const fx = (f) => Math.max(-0x8000, Math.min(0x7fff, Math.round((f / 16) * 0x8000)));
  const b = new ArrayBuffer(21);
  const v = new DataView(b);
  v.setUint8(0, 3);
  v.setInt32(1, x);
  v.setInt32(5, y);
  v.setUint16(9, w);
  v.setUint16(11, h);
  v.setInt16(13, fx(hScroll));
  v.setInt16(15, fx(vScroll));
  v.setInt32(17, 0);
  return b;
}

export function keycode(action, code) {
  const b = new ArrayBuffer(14);
  const v = new DataView(b);
  v.setUint8(0, 0);
  v.setUint8(1, action);
  v.setInt32(2, code);
  v.setInt32(6, 0); // repeat
  v.setInt32(10, 0); // meta state
  return b;
}

// Starts an app on the virtual display: a package name, or "?label" to search by name.
export function startApp(name) {
  const s = enc.encode(name).subarray(0, 255);
  const out = new Uint8Array(2 + s.length);
  out[0] = 16;
  out[1] = s.length;
  out.set(s, 2);
  return out.buffer;
}

// Sets the phone clipboard and pastes it: works for Korean text, which key injection cannot type.
export function pasteText(text) {
  const s = enc.encode(text);
  const out = new Uint8Array(14 + s.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, 9);
  v.setBigUint64(1, 0n);
  v.setUint8(9, 1);
  v.setUint32(10, s.length);
  out.set(s, 14);
  return out.buffer;
}
