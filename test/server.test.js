import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { startServer } from '../server/server.js'
import { SyncClient } from '../shared/client.js'
import { NodeWebSocket, connect } from '../server/ws.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(cond, ms = 4000) {
  const t = Date.now()
  while (!cond()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await sleep(5) }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'livedocs-'))
const client = (port, doc, name, extra = {}) =>
  new SyncClient({ url: `ws://127.0.0.1:${port}/ws/${doc}`, name, WebSocketImpl: NodeWebSocket, ...extra }).connect()
const get = (port, p) => fetch(`http://127.0.0.1:${port}${p}`)

test('two people editing at once end up with the same document as the server', async () => {
  const s = await startServer({ port: 0, dataDir: tmp() })
  const a = client(s.port, 'shared', 'A'), b = client(s.port, 'shared', 'B')
  await until(() => a.status === 'online' && b.status === 'online')
  a.doc.insert(0, 'Hello world')
  await until(() => b.doc.text() === 'Hello world')
  a.doc.insert(5, ',')                      // concurrent: neither has seen the other's edit yet
  b.doc.insert(11, '!')
  await until(() => a.doc.text() === b.doc.text() && a.doc.text().length === 13)
  assert.equal(a.doc.text(), 'Hello, world!')
  assert.equal(await (await get(s.port, '/api/docs/shared/text')).text(), 'Hello, world!')
  a.close(); b.close(); await s.close()
})

test('edits made offline merge when the connection comes back', async () => {
  const s = await startServer({ port: 0, dataDir: tmp() })
  const a = client(s.port, 'trip', 'A'), b = client(s.port, 'trip', 'B')
  await until(() => a.status === 'online' && b.status === 'online')
  a.doc.insert(0, 'Packing list: ')
  await until(() => b.doc.text() === 'Packing list: ')
  a.goOffline()
  await until(() => a.status === 'offline')
  a.doc.insert(a.doc.length, 'tent, ')               // on the train, no signal
  b.doc.insert(b.doc.length, 'stove, ')
  b.doc.delete(0, 8)                                  // b also rewrites the title
  await sleep(50)
  assert.notEqual(a.doc.text(), b.doc.text())
  a.goOnline()
  await until(() => a.status === 'online' && a.doc.text() === b.doc.text())
  assert.ok(['list: tent, stove, ', 'list: stove, tent, '].includes(a.doc.text()), a.doc.text())
  a.close(); b.close(); await s.close()
})

test('documents and their full history survive a server restart', async () => {
  const dir = tmp()
  let s = await startServer({ port: 0, dataDir: dir, snapshotEvery: 3 })
  const a = client(s.port, 'notes', 'A')
  await until(() => a.status === 'online')
  const versions = []
  for (const [op, i, x] of [['ins', 0, 'abc'], ['ins', 3, 'def'], ['del', 1, 2], ['ins', 0, 'XY'], ['del', 0, 1], ['ins', 5, '!!']]) {
    const before = a.seq
    if (op === 'ins') a.doc.insert(i, x); else a.doc.delete(i, x)
    await until(() => a.seq === before + 1)
    versions.push({ seq: a.seq, text: a.doc.text() })
  }
  a.close(); await s.close()
  s = await startServer({ port: 0, dataDir: dir })
  assert.equal(await (await get(s.port, '/api/docs/notes/text')).text(), versions.at(-1).text)
  const h = await (await get(s.port, '/api/docs/notes/history')).json()
  assert.equal(h.versions.length, 6)
  assert.deepEqual(h.versions.map((v) => [v.added, v.removed]), [[3, 0], [3, 0], [0, 2], [2, 0], [0, 1], [2, 0]])
  for (const v of versions) {
    const got = await (await get(s.port, `/api/docs/notes/version/${v.seq}`)).json()
    assert.equal(got.text, v.text, `version ${v.seq}`)
  }
  const b = client(s.port, 'notes', 'B')                // a new visitor gets the latest text
  await until(() => b.status === 'online')
  assert.equal(b.doc.text(), versions.at(-1).text)
  b.close(); await s.close()
})

test('cursors are shared and follow the text', async () => {
  const s = await startServer({ port: 0, dataDir: tmp() })
  const a = client(s.port, 'c', 'Asha', { color: '#ff0000' }), b = client(s.port, 'c', 'Bilal')
  await until(() => a.status === 'online' && b.status === 'online')
  a.doc.insert(0, 'The quick fox')
  await until(() => b.doc.text() === 'The quick fox')
  a.sendCursor(10)                                    // before "fox"
  await until(() => b.peers.get(a.doc.client)?.cursor)
  const peer = b.peers.get(a.doc.client)
  assert.equal(peer.name, 'Asha'); assert.equal(peer.color, '#ff0000')
  b.doc.insert(4, 'very ')
  assert.equal(b.doc.absPos(peer.cursor), 15)         // moved with the text
  a.close()
  await until(() => !b.peers.has(a.doc.client))
  b.close(); await s.close()
})

// ---- WebSocket protocol details, tested with hand-built frames -----------------------------

function frame(opcode, payload, { fin = true, mask = true } = {}) {
  payload = Buffer.from(payload)
  const head = [((fin ? 0x80 : 0) | opcode), (mask ? 0x80 : 0) | payload.length]
  const m = randomBytes(4)
  const body = mask ? Buffer.from(payload.map((b, i) => b ^ m[i & 3])) : payload
  return Buffer.concat([Buffer.from(head), mask ? m : Buffer.alloc(0), body])
}

test('websocket: fragmented messages, ping/pong, and protocol errors', async () => {
  const s = await startServer({ port: 0, dataDir: tmp() })
  const ws = await connect(`ws://127.0.0.1:${s.port}/ws/proto`)
  const got = []
  ws.on('message', (m) => got.push(JSON.parse(m)))
  const hello = JSON.stringify({ type: 'hello', client: 42, name: 'raw', sv: {} })
  ws.socket.write(frame(0x1, hello.slice(0, 10), { fin: false }))     // text frame, not final
  ws.socket.write(frame(0x0, hello.slice(10)))                        // continuation, final
  await until(() => got.some((m) => m.type === 'sync'))
  let pong = false
  ws.on('pong', () => { pong = true })
  ws.ping(Buffer.from('hi'))
  await until(() => pong)
  ws.send('{"type":"update","update":{"ins":[["x"]],"del":[]}}')     // malformed: rejected, connection stays up
  await until(() => got.some((m) => m.type === 'error'))
  ws.send('not json')
  const code = await new Promise((r) => ws.on('close', r))
  assert.equal(code, 1003)

  const raw = await connect(`ws://127.0.0.1:${s.port}/ws/proto`)       // unmasked client frame -> 1002
  raw.socket.write(frame(0x1, 'hello', { mask: false }))
  assert.equal(await new Promise((r) => raw.on('close', r)), 1002)

  const big = await connect(`ws://127.0.0.1:${s.port}/ws/proto`)       // a 100 MB frame header -> 1009
  const h = Buffer.alloc(14); h[0] = 0x81; h[1] = 0x80 | 127; h.writeUInt32BE(100 * 1024 * 1024, 6)
  big.socket.write(h)
  assert.equal(await new Promise((r) => big.on('close', r)), 1009)

  await assert.rejects(connect(`ws://127.0.0.1:${s.port}/ws/bad%20id`), /404/)
  const status = await new Promise((resolve) => {                     // not a websocket handshake -> 400
    const sock = net.connect(s.port, '127.0.0.1', () => sock.write('GET /ws/x HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'))
    sock.on('data', (d) => { resolve(d.toString().split('\r\n')[0]); sock.destroy() })
  })
  assert.equal(status, 'HTTP/1.1 400 Bad Request')
  await s.close()
})

test('http: static files are served but nothing outside client/ and shared/', async () => {
  const s = await startServer({ port: 0, dataDir: tmp() })
  assert.equal((await get(s.port, '/d/my-doc')).status, 200)
  assert.equal((await get(s.port, '/shared/crdt.js')).status, 200)
  for (const p of ['/client/../server/server.js', '/client/%2e%2e/server/server.js', '/shared/..%2fpackage.json', '/d/../../etc'])
    assert.equal((await get(s.port, p)).status, 404, p)
  assert.equal((await get(s.port, '/api/docs/nope/text')).status, 404)
  await s.close()
})
