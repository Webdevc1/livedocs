// The WebSocket protocol (RFC 6455) from scratch on top of Node's TCP sockets:
// the HTTP upgrade handshake, frame parsing (lengths, masking, fragmentation), ping/pong,
// the close handshake, size limits, and a heartbeat that drops dead connections.
// Includes a client, used by the tests and the load benchmark (browsers use their own).
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export const acceptKey = (key) => createHash('sha1').update(key + GUID).digest('base64')

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa }
export const CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3

export class WebSocketConn extends EventEmitter {
  constructor(socket, { isClient = false, maxMessage = 8 * 1024 * 1024 } = {}) {
    super()
    this.socket = socket
    this.isClient = isClient
    this.maxMessage = maxMessage
    this.readyState = OPEN
    this.isAlive = true
    this.buf = Buffer.alloc(0)
    this.fragments = null
    this.fragOpcode = 0
    this.fragSize = 0
    this.bytesIn = 0
    this.bytesOut = 0
    socket.setNoDelay(true)
    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('close', () => this._closed(1006, ''))
    socket.on('error', () => socket.destroy())
  }

  send(text) {
    if (this.readyState !== OPEN) return false
    this._write(OP.TEXT, Buffer.from(text, 'utf8'))
    return true
  }

  // Server -> many clients: frames from a server are never masked, so one message is encoded
  // once and the very same bytes are written to every socket (see encodeFrame).
  sendFrame(frame) {
    if (this.readyState !== OPEN) return false
    this.bytesOut += frame.length
    this.socket.write(frame)
    return true
  }

  ping(data = Buffer.alloc(0)) { if (this.readyState === OPEN) this._write(OP.PING, data) }

  close(code = 1000, reason = '') {
    if (this.readyState !== OPEN) return
    const r = Buffer.from(reason, 'utf8')
    const p = Buffer.alloc(2 + r.length)
    p.writeUInt16BE(code, 0)
    r.copy(p, 2)
    this._write(OP.CLOSE, p)
    this.readyState = CLOSING
    setTimeout(() => this.socket.destroy(), 1000).unref()      // don't wait forever for the reply
  }

  terminate() { this.socket.destroy() }

  _write(opcode, payload) {
    const len = payload.length
    const maskLen = this.isClient ? 4 : 0
    let header
    if (len < 126) { header = Buffer.alloc(2 + maskLen); header[1] = len }
    else if (len < 65536) { header = Buffer.alloc(4 + maskLen); header[1] = 126; header.writeUInt16BE(len, 2) }
    else { header = Buffer.alloc(10 + maskLen); header[1] = 127; header.writeUInt32BE(Math.floor(len / 2 ** 32), 2); header.writeUInt32BE(len >>> 0, 6) }
    header[0] = 0x80 | opcode                                   // FIN + opcode
    if (this.isClient) {                                        // clients must mask what they send
      header[1] |= 0x80
      const mask = randomBytes(4)
      mask.copy(header, header.length - 4)
      payload = Buffer.from(payload)
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3]
    }
    this.bytesOut += header.length + len
    this.socket.write(len ? Buffer.concat([header, payload]) : header)    // one write, one TCP segment for small messages
  }

  _onData(chunk) {
    this.bytesIn += chunk.length
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    while (this.readyState !== CLOSED) {
      const b = this.buf
      if (b.length < 2) return
      const fin = (b[0] & 0x80) !== 0, rsv = b[0] & 0x70, opcode = b[0] & 0x0f
      const masked = (b[1] & 0x80) !== 0
      let len = b[1] & 0x7f, off = 2
      if (rsv) return this._fail(1002, 'reserved bits set')
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4 }
      else if (len === 127) {
        if (b.length < 10) return
        if (b.readUInt32BE(2) !== 0) return this._fail(1009, 'message too big')
        len = b.readUInt32BE(6); off = 10
      }
      if (masked === this.isClient) return this._fail(1002, this.isClient ? 'server frames must not be masked' : 'client frames must be masked')
      if (len > this.maxMessage) return this._fail(1009, 'message too big')
      const need = off + (masked ? 4 : 0) + len
      if (b.length < need) return
      let payload
      if (masked) {
        const mask = b.subarray(off, off + 4), src = off + 4
        payload = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) payload[i] = b[src + i] ^ mask[i & 3]
      } else payload = Buffer.from(b.subarray(off, need))
      this.buf = b.subarray(need)
      this._frame(fin, opcode, payload)
    }
  }

  _frame(fin, opcode, payload) {
    if (opcode >= 0x8) {                                        // control frames
      if (!fin || payload.length > 125) return this._fail(1002, 'bad control frame')
      if (opcode === OP.PING) this._write(OP.PONG, payload)
      else if (opcode === OP.PONG) { this.isAlive = true; this.emit('pong') }
      else if (opcode === OP.CLOSE) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        if (this.readyState === OPEN) { this._write(OP.CLOSE, payload.subarray(0, 2)); this.readyState = CLOSING }
        this.socket.end()
        this._closed(code, payload.subarray(2).toString('utf8'))
      } else this._fail(1002, 'unknown opcode')
      return
    }
    if (opcode === OP.CONT) {
      if (!this.fragments) return this._fail(1002, 'unexpected continuation')
      this.fragments.push(payload)
      this.fragSize += payload.length
      if (this.fragSize > this.maxMessage) return this._fail(1009, 'message too big')
      if (fin) {
        const data = Buffer.concat(this.fragments)
        const op = this.fragOpcode
        this.fragments = null
        this._deliver(op, data)
      }
      return
    }
    if (opcode !== OP.TEXT && opcode !== OP.BINARY) return this._fail(1002, 'unknown opcode')
    if (this.fragments) return this._fail(1002, 'expected continuation')
    if (fin) return this._deliver(opcode, payload)
    this.fragments = [payload]
    this.fragOpcode = opcode
    this.fragSize = payload.length
  }

  _deliver(opcode, data) {
    if (opcode === OP.TEXT) this.emit('message', data.toString('utf8'), false)
    else this.emit('message', data, true)
  }

  _fail(code, reason) {
    this.close(code, reason)
    this.readyState = CLOSED
    this.socket.destroy()
    this._closed(code, reason)
  }

  _closed(code, reason) {
    if (this._didClose) return
    this._didClose = true
    this.readyState = CLOSED
    this.emit('close', code, reason)
  }
}

export function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10
  const frame = Buffer.allocUnsafe(head + len)
  frame[0] = 0x80 | OP.TEXT
  if (len < 126) frame[1] = len
  else if (len < 65536) { frame[1] = 126; frame.writeUInt16BE(len, 2) }
  else { frame[1] = 127; frame.writeUInt32BE(Math.floor(len / 2 ** 32), 2); frame.writeUInt32BE(len >>> 0, 6) }
  payload.copy(frame, head)
  return frame
}

// Accept WebSocket upgrades on an existing HTTP server.
export function attachWebSocketServer(server, { onConnection, accept = () => true, maxMessage, heartbeatMs = 30000 }) {
  const clients = new Set()
  server.on('upgrade', (req, socket, head) => {
    const h = req.headers
    const key = h['sec-websocket-key']
    const ok = (h.upgrade || '').toLowerCase() === 'websocket' && /upgrade/i.test(h.connection || '') &&
      h['sec-websocket-version'] === '13' && key && Buffer.from(key, 'base64').length === 16
    if (!ok || !accept(req)) {
      socket.end(`HTTP/1.1 ${ok ? '404 Not Found' : '400 Bad Request'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`, '', ''].join('\r\n'))
    const ws = new WebSocketConn(socket, { maxMessage })
    clients.add(ws)
    ws.on('close', () => clients.delete(ws))
    if (head && head.length) ws._onData(head)
    onConnection(ws, req)
  })
  const timer = setInterval(() => {                             // drop connections that stopped answering
    for (const ws of clients) {
      if (!ws.isAlive) { ws.terminate(); continue }
      ws.isAlive = false
      ws.ping()
    }
  }, heartbeatMs)
  timer.unref()
  return { clients, close() { clearInterval(timer); for (const ws of clients) ws.terminate() } }
}

// Client side: open a WebSocket to ws://host:port/path.
export function connect(url, { maxMessage } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const key = randomBytes(16).toString('base64')
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    })
    req.on('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== acceptKey(key)) { socket.destroy(); return reject(new Error('bad Sec-WebSocket-Accept')) }
      const ws = new WebSocketConn(socket, { isClient: true, maxMessage })
      if (head && head.length) ws._onData(head)
      resolve(ws)
    })
    req.on('response', (res) => { res.resume(); reject(new Error(`upgrade refused: HTTP ${res.statusCode}`)) })
    req.on('error', reject)
    req.end()
  })
}

// A browser-style wrapper (onopen/onmessage/onclose/send/close) so shared code can use either.
export class NodeWebSocket {
  constructor(url) {
    this.readyState = CONNECTING
    this.onopen = this.onmessage = this.onclose = null
    connect(url).then((ws) => {
      this.ws = ws
      this.readyState = OPEN
      ws.on('message', (data) => this.onmessage && this.onmessage({ data }))
      ws.on('close', (code) => { this.readyState = CLOSED; this.onclose && this.onclose({ code }) })
      this.onopen && this.onopen()
    }, () => { this.readyState = CLOSED; this.onclose && this.onclose({ code: 1006 }) })
  }
  send(text) { if (this.ws) this.ws.send(text) }
  close() { if (this.ws) this.ws.close(); else this.readyState = CLOSED }
}
