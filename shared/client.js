// The editing client's networking, shared by the browser app and the Node tests/benchmarks.
// Connects, syncs by state vector (so offline edits merge on reconnect), streams local edits,
// relays cursor presence, and reconnects with backoff.
import { Doc } from './crdt.js'

export class SyncClient {
  constructor({ url, name = 'Anonymous', color = '#3b82f6', doc = new Doc(), WebSocketImpl = globalThis.WebSocket, autoReconnect = true, batchMs = 20 }) {
    this.url = url
    this.name = name
    this.color = color
    this.doc = doc
    this.WebSocketImpl = WebSocketImpl
    this.autoReconnect = autoReconnect
    this.status = 'offline'           // offline | connecting | online
    this.manualOffline = false
    this.peers = new Map()            // client -> {client, name, color, cursor, anchor}
    this.seq = 0
    this.retries = 0
    this.handlers = { status: [], remote: [], peers: [] }
    this.batchMs = batchMs
    this.outbox = null                // local edits waiting to be sent together (fast typing -> fewer messages)
    this.unsub = doc.on((update, origin) => {
      if (origin !== 'local' || this.status !== 'online') return    // offline edits go out with the next sync
      if (!this.batchMs) return this._send({ type: 'update', update })
      if (!this.outbox) {
        this.outbox = { ins: [], del: [] }
        this.flushTimer = setTimeout(() => this.flush(), this.batchMs)
      }
      this.outbox.ins.push(...update.ins)
      this.outbox.del.push(...update.del)
    })
  }

  on(event, fn) { this.handlers[event].push(fn) }
  _fire(event, ...args) { for (const fn of this.handlers[event]) fn(...args) }
  _setStatus(s) { this.status = s; this._fire('status', s) }
  _send(msg) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg)) }

  connect() {
    this.manualOffline = false
    this._setStatus('connecting')
    const ws = (this.ws = new this.WebSocketImpl(this.url))
    ws.onopen = () => this._send({ type: 'hello', client: this.doc.client, name: this.name, color: this.color, sv: this.doc.stateVector() })
    ws.onmessage = (ev) => this._onMessage(JSON.parse(ev.data))
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.peers.clear()
      this._fire('peers', this.peers)
      this._setStatus('offline')
      if (this.autoReconnect && !this.manualOffline) {
        const delay = Math.min(10000, 300 * 2 ** this.retries++)
        this.timer = setTimeout(() => this.connect(), delay)
      }
    }
    return this
  }

  _onMessage(m) {
    if (m.type === 'sync') {
      this.doc.applyUpdate(m.update, 'server')
      const mine = this.doc.encodeDiff(m.sv)           // everything we typed that the server hasn't seen (offline edits)
      if (mine.ins.length || mine.del.length) this._send({ type: 'update', update: mine })
      this.seq = m.seq
      this.retries = 0
      this.peers = new Map(m.peers.map((p) => [p.client, { ...p }]))
      for (const p of m.presence) this.peers.set(p.client, { ...this.peers.get(p.client), ...p })
      this._setStatus('online')
      this._fire('remote')
      this._fire('peers', this.peers)
    } else if (m.type === 'update') {
      this.doc.applyUpdate(m.update, 'server')
      this.seq = m.seq
      this._fire('remote')
    } else if (m.type === 'ack') {
      this.seq = m.seq
    } else if (m.type === 'join' || m.type === 'presence') {
      this.peers.set(m.client, { ...this.peers.get(m.client), ...m })
      this._fire('peers', this.peers)
    } else if (m.type === 'leave') {
      this.peers.delete(m.client)
      this._fire('peers', this.peers)
    }
  }

  flush() {
    clearTimeout(this.flushTimer)
    const u = this.outbox
    this.outbox = null
    if (u && this.status === 'online') this._send({ type: 'update', update: u })
  }

  sendCursor(index, anchor = index) {
    this.flush()                      // the cursor refers to characters, so send them first
    this._send({ type: 'presence', cursor: this.doc.relPos(index), anchor: this.doc.relPos(anchor) })
  }

  goOffline() { this.manualOffline = true; clearTimeout(this.timer); this.flush(); if (this.ws) this.ws.close() }
  goOnline() { if (!this.ws) this.connect() }
  close() { this.autoReconnect = false; this.goOffline(); this.unsub() }
}
