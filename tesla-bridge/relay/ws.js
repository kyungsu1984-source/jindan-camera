'use strict';
// Minimal RFC 6455 WebSocket server (no dependencies) so the relay runs on Termux
// with nothing but Node.js installed.
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1 << 20; // client messages are tiny control packets

class WsConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.fragments = null;
    this.fragOpcode = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._finish());
    socket.on('error', () => this._finish());
    // Bytes the client sent right after its upgrade request arrive separately from 'data'.
    if (head && head.length) setImmediate(() => this._onData(head));
  }

  get bufferedAmount() {
    return this.socket.writableLength;
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.destroy();
        len = Number(big);
        off = 10;
      }
      if (len > MAX_MESSAGE) return this.destroy();
      const maskOff = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const mask = this.buf.subarray(maskOff, maskOff + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(off + len);
      this._onFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _onFrame(fin, opcode, payload) {
    if (opcode === 0x8) { // close
      this._send(0x8, payload.subarray(0, 2));
      this.socket.end();
      return this._finish();
    }
    if (opcode === 0x9) return this._send(0xa, payload); // ping -> pong
    if (opcode === 0xa) return; // pong
    if (opcode === 0x0) { // continuation
      if (!this.fragments) return this.destroy();
      this.fragments.push(payload);
      if (!fin) return;
      payload = Buffer.concat(this.fragments);
      opcode = this.fragOpcode;
      this.fragments = null;
    } else if (!fin) {
      this.fragments = [payload];
      this.fragOpcode = opcode;
      return;
    }
    if (opcode === 0x1) this.emit('text', payload.toString('utf8'));
    else if (opcode === 0x2) this.emit('binary', payload);
  }

  _send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.cork();
    this.socket.write(header);
    this.socket.write(payload);
    this.socket.uncork();
    return true;
  }

  sendText(str) { return this._send(0x1, Buffer.from(str, 'utf8')); }
  sendBinary(buf) { return this._send(0x2, buf); }
  destroy() { this.socket.destroy(); this._finish(); }
}

// Completes the HTTP upgrade handshake; returns a WsConnection or null.
function acceptUpgrade(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new WsConnection(socket, head);
}

module.exports = { acceptUpgrade };
