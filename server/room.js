// One shared document: the server's replica, the people connected to it, their cursors,
// and the full edit history.
import { Doc } from '../shared/crdt.js'
import { encodeFrame } from './ws.js'

const MAX_CHARS_PER_UPDATE = 1_000_000

function validUpdate(u) {
  if (!u || typeof u !== 'object' || !Array.isArray(u.ins) || !Array.isArray(u.del)) return false
  let chars = 0
  for (const r of u.ins) {
    if (!Array.isArray(r) || r.length !== 5 || !Number.isSafeInteger(r[0]) || r[0] < 1 || !Number.isSafeInteger(r[1]) || r[1] < 0) return false
    if (!(r[2] === null || typeof r[2] === 'string') || !(r[3] === null || typeof r[3] === 'string') || typeof r[4] !== 'string' || !r[4]) return false
    chars += r[4].length
  }
  for (const r of u.del) {
    if (!Array.isArray(r) || r.length !== 3 || !r.every(Number.isSafeInteger) || r[2] < 1 || r[2] > MAX_CHARS_PER_UPDATE) return false
  }
  return chars <= MAX_CHARS_PER_UPDATE
}

export class Room {
  constructor(id, store, { snapshotEvery = 500, checkpointEvery = 200 } = {}) {
    this.id = id
    this.store = store
    this.snapshotEvery = snapshotEvery
    this.checkpointEvery = checkpointEvery
    this.doc = new Doc(0)                      // the server never types, so its own id is unused
    this.peers = new Map()                     // ws -> {client, name, color}
    this.presence = new Map()                  // client -> last presence message
    this.log = []
    this.seq = 0
    this.checkpoints = new Map()               // seq -> encoded state, for fast history lookups
    this.updatesIn = 0
    const { snapshot, entries } = store.load()
    if (snapshot) { this.doc.applyUpdate(snapshot.state); this.seq = snapshot.seq }
    for (const e of entries) {
      this.log.push(e)
      if (!snapshot || e.seq > snapshot.seq) this.doc.applyUpdate(e.update)
      this.seq = Math.max(this.seq, e.seq)
    }
  }

  send(ws, msg) { ws.send(JSON.stringify(msg)) }

  broadcast(msg, except) {
    if (this.peers.size < 2 && this.peers.has(except)) return
    const frame = encodeFrame(JSON.stringify(msg))          // encode once, send the same bytes to everyone
    for (const ws of this.peers.keys()) if (ws !== except) ws.sendFrame(frame)
  }

  handle(ws, msg) {
    if (msg.type === 'hello') return this.join(ws, msg)
    const peer = this.peers.get(ws)
    if (!peer) return this.send(ws, { type: 'error', error: 'say hello first' })
    if (msg.type === 'update') return this.update(ws, peer, msg.update)
    if (msg.type === 'presence') return this.cursor(ws, peer, msg)
  }

  join(ws, m) {
    if (!Number.isSafeInteger(m.client) || m.client < 1) return this.send(ws, { type: 'error', error: 'bad client id' })
    const peer = {
      client: m.client,
      name: String(m.name || 'Anonymous').slice(0, 40),
      color: /^#[0-9a-fA-F]{6}$/.test(m.color) ? m.color : '#888888',
    }
    this.peers.set(ws, peer)
    const sv = m.sv && typeof m.sv === 'object' ? m.sv : {}
    this.send(ws, {
      type: 'sync', update: this.doc.encodeDiff(sv), sv: this.doc.stateVector(), seq: this.seq,
      peers: [...this.peers.values()].filter((p) => p.client !== peer.client),
      presence: [...this.presence.values()].filter((p) => p.client !== peer.client),
    })
    this.broadcast({ type: 'join', ...peer }, ws)
  }

  update(ws, peer, update) {
    if (!validUpdate(update)) return this.send(ws, { type: 'error', error: 'malformed update' })
    const pendingBefore = this.doc.pendingCount, lenBefore = this.doc.length
    const changed = this.doc.applyUpdate(update, peer.client)
    if (!changed && this.doc.pendingCount === pendingBefore && this.doc.length === lenBefore) return   // already had it
    const entry = { seq: ++this.seq, time: Date.now(), client: peer.client, name: peer.name, update }
    this.store.append(entry)
    this.log.push(entry)
    this.updatesIn++
    this.broadcast({ type: 'update', update, client: peer.client, seq: entry.seq }, ws)
    this.send(ws, { type: 'ack', seq: entry.seq })
    if (this.seq % this.snapshotEvery === 0) this.store.writeSnapshot(this.seq, this.doc.encodeDiff())
  }

  cursor(ws, peer, m) {
    const msg = { type: 'presence', client: peer.client, name: peer.name, color: peer.color,
      cursor: typeof m.cursor === 'string' ? m.cursor : null, anchor: typeof m.anchor === 'string' ? m.anchor : null }
    this.presence.set(peer.client, msg)
    this.broadcast(msg, ws)
  }

  leave(ws) {
    const peer = this.peers.get(ws)
    if (!peer) return
    this.peers.delete(ws)
    if (![...this.peers.values()].some((p) => p.client === peer.client)) {
      this.presence.delete(peer.client)
      this.broadcast({ type: 'leave', client: peer.client })
    }
  }

  // Put starting text into a brand-new document (used for the welcome page).
  seed(text) {
    if (this.seq !== 0) return
    const update = this.doc.insert(0, text)
    const entry = { seq: ++this.seq, time: Date.now(), client: 0, name: 'LiveDocs', update }
    this.store.append(entry)
    this.log.push(entry)
  }

  // ---- history ---------------------------------------------------------------------------------

  history() {
    return this.log.map((e) => ({
      seq: e.seq, time: e.time, client: e.client, name: e.name,
      added: e.update.ins.reduce((n, r) => n + r[4].length, 0),
      removed: e.update.del.reduce((n, r) => n + r[2], 0),
    }))
  }

  // The document exactly as it was right after update number `seq`.
  versionAt(seq) {
    seq = Math.max(0, Math.min(seq, this.seq))
    let base = 0
    for (const s of this.checkpoints.keys()) if (s <= seq && s > base) base = s
    const doc = new Doc(0)
    if (base) doc.applyUpdate(this.checkpoints.get(base))
    for (const e of this.log) {
      if (e.seq <= base) continue
      if (e.seq > seq) break
      doc.applyUpdate(e.update)
      if (e.seq % this.checkpointEvery === 0 && !this.checkpoints.has(e.seq)) this.checkpoints.set(e.seq, doc.encodeDiff())
    }
    return { seq, text: doc.text(), spans: doc.spans() }
  }

  close() {
    if (this.seq) this.store.writeSnapshot(this.seq, this.doc.encodeDiff())
    this.store.close()
  }
}
