import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB safety limit per message

/**
 * Encodes a WebSocket server frame (unmasked, per RFC 6455).
 * @param {number} opcode
 * @param {Buffer} payload
 * @returns {Buffer}
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

/**
 * Represents a single RFC 6455 WebSocket connection over a Node.js net.Socket.
 */
export class WebSocketConnection {
  /**
   * @param {import('node:net').Socket} socket
   * @param {object} meta
   */
  constructor(socket, meta = {}) {
    this.socket = socket;
    this.meta = meta;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = null;
    this._handlers = {
      message: [],
      close: [],
      error: [],
    };

    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('close', () => this._handleClose());
    this.socket.on('end', () => this._handleClose());
    this.socket.on('error', (err) => {
      for (const fn of this._handlers.error) fn(err);
      this._handleClose();
    });
  }

  on(event, fn) {
    if (this._handlers[event]) {
      this._handlers[event].push(fn);
    }
    return this;
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    const payload = Buffer.from(text, 'utf8');
    this.socket.write(encodeFrame(0x1, payload));
    return true;
  }

  sendJson(data) {
    return this.sendText(JSON.stringify(data));
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.end(encodeFrame(0x8, payload));
    }
    for (const fn of this._handlers.close) fn();
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this._handlers.close) fn();
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2) {
      const firstByte = this._buffer[0];
      const secondByte = this._buffer[1];
      const fin = Boolean(firstByte & 0x80);
      const opcode = firstByte & 0x0f;
      const masked = Boolean(secondByte & 0x80);
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }

      if (!masked) {
        // Client-to-server frames MUST be masked per RFC 6455.
        this.close(1002, 'Unmasked client frame');
        return;
      }

      const maskOffset = offset;
      const dataOffset = offset + 4;
      const totalFrameLen = dataOffset + payloadLen;

      if (this._buffer.length < totalFrameLen) return;

      const maskKey = this._buffer.subarray(maskOffset, dataOffset);
      const payload = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = this._buffer[dataOffset + i] ^ maskKey[i % 4];
      }

      this._buffer = this._buffer.subarray(totalFrameLen);
      this._processFrame(fin, opcode, payload);
    }
  }

  _processFrame(fin, opcode, payload) {
    // Control frames
    if (opcode === 0x8) {
      this.close(1000, 'Normal closure');
      return;
    }
    if (opcode === 0x9) {
      if (!this.closed && !this.socket.destroyed) {
        this.socket.write(encodeFrame(0xA, payload));
      }
      return;
    }
    if (opcode === 0xA) {
      return; // Pong received
    }

    // Data frames (text=0x1, binary=0x2, continuation=0x0)
    if (opcode === 0x1 || opcode === 0x2) {
      if (this._fragmentOpcode !== null) {
        this.close(1002, 'Unexpected new data frame before continuation finished');
        return;
      }
      if (fin) {
        this._emitMessage(opcode, payload);
      } else {
        this._fragmentOpcode = opcode;
        this._fragments = [payload];
      }
      return;
    }

    if (opcode === 0x0) {
      if (this._fragmentOpcode === null) {
        this.close(1002, 'Unexpected continuation frame');
        return;
      }
      this._fragments.push(payload);
      const total = this._fragments.reduce((sum, b) => sum + b.length, 0);
      if (total > MAX_FRAME_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }
      if (fin) {
        const full = Buffer.concat(this._fragments);
        const op = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = null;
        this._emitMessage(op, full);
      }
    }
  }

  _emitMessage(opcode, payload) {
    if (opcode === 0x1) {
      const text = payload.toString('utf8');
      for (const fn of this._handlers.message) fn(text);
    }
  }
}

/**
 * Completes the HTTP -> WebSocket upgrade handshake.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:net').Socket} socket
 * @returns {WebSocketConnection | null}
 */
export function acceptWebSocketUpgrade(req, socket) {
  const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
  const wsKey = req.headers['sec-websocket-key'];

  if (upgradeHeader !== 'websocket' || typeof wsKey !== 'string' || !wsKey.trim()) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const acceptKey = crypto
    .createHash('sha1')
    .update(wsKey.trim() + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '',
    '',
  ].join('\r\n');

  socket.write(responseHeaders);
  return new WebSocketConnection(socket);
}
