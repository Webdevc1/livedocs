// LiveDocs server: static files + JSON API over HTTP, live editing over WebSocket.
//   node server/server.js [--port 3000] [--host 127.0.0.1] [--data ./data] [--fsync]
// Use --host 0.0.0.0 to open the editor from your phone on the same Wi-Fi.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachWebSocketServer } from './ws.js'
import { DocStore } from './store.js'
import { Room } from './room.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' }
const DOC_ID = /^[A-Za-z0-9_-]{1,64}$/
const WELCOME = `Welcome to LiveDocs!

Copy the link and open it in a second window (or on your phone with --host 0.0.0.0), then type in both at once. Every keystroke is merged by a CRDT, so nobody's edits are lost and everyone ends up with the same text.

Try this:
- Watch the other window's cursor move as you type.
- Press "Go offline" in one window, edit in both, then press "Reconnect". The edits merge.
- Press "Authors" to colour the text by who wrote it.
- Open "History" and drag the slider to replay the document, then restore any version.

Start your own document by changing the end of the address: /d/anything-you-like
`

export function startServer({ port = 3000, host = '127.0.0.1', dataDir = path.join(ROOT, 'data'), fsync = false, snapshotEvery } = {}) {
  const rooms = new Map()
  const started = Date.now()
  let connections = 0

  const room = (id) => {
    let r = rooms.get(id)
    if (!r) {
      rooms.set(id, (r = new Room(id, new DocStore(dataDir, id, { fsync }), { snapshotEvery })))
      if (id === 'welcome') r.seed(WELCOME)
    }
    return r
  }
  const existing = (id) => rooms.get(id) || (fs.existsSync(path.join(dataDir, `${id}.log`)) ? room(id) : null)

  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    const p = url.pathname
    let m
    if (p === '/') { res.writeHead(302, { Location: '/d/welcome' }); return res.end() }
    if ((m = p.match(/^\/d\/([^/]+)$/)) && DOC_ID.test(m[1])) return serveFile(res, path.join(ROOT, 'client', 'index.html'))
    if (p.startsWith('/client/') || p.startsWith('/shared/')) {
      const file = path.resolve(ROOT, '.' + p)
      if (!file.startsWith(path.join(ROOT, p.split('/')[1]) + path.sep)) return json(res, 404, { error: 'not found' })
      return serveFile(res, file)
    }
    if (p === '/health') return json(res, 200, { ok: true })
    if (p === '/metrics') {
      let docs = 0, updates = 0
      for (const r of rooms.values()) { docs++; updates += r.updatesIn }
      const cpu = process.cpuUsage()
      return json(res, 200, { uptimeSeconds: Math.round((Date.now() - started) / 1000), openDocs: docs, connections, updatesSinceStart: updates,
        cpuSeconds: +((cpu.user + cpu.system) / 1e6).toFixed(2), memoryMB: Math.round(process.memoryUsage().rss / 1048576) })
    }
    if (p === '/api/docs') {
      const ids = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).filter((f) => f.endsWith('.log')).map((f) => f.slice(0, -4)) : []
      return json(res, 200, ids.map((id) => ({ id, length: existing(id).doc.length, versions: existing(id).seq })))
    }
    if ((m = p.match(/^\/api\/docs\/([^/]+)\/(text|history|version)(?:\/(\d+))?$/)) && DOC_ID.test(m[1])) {
      const r = existing(m[1])
      if (!r) return json(res, 404, { error: 'no such document' })
      if (m[2] === 'text') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(r.doc.text()) }
      if (m[2] === 'history') return json(res, 200, { seq: r.seq, versions: r.history() })
      return json(res, 200, r.versionAt(Number(m[3] ?? r.seq)))
    }
    json(res, 404, { error: 'not found' })
  })

  const wss = attachWebSocketServer(server, {
    accept: (req) => { const m = req.url.match(/^\/ws\/([^/?]+)/); return !!m && DOC_ID.test(m[1]) },
    onConnection(ws, req) {
      const r = room(req.url.match(/^\/ws\/([^/?]+)/)[1])
      connections++
      ws.on('message', (text, binary) => {
        if (binary) return
        let msg
        try { msg = JSON.parse(text) } catch { return ws.close(1003, 'not JSON') }
        try { r.handle(ws, msg) } catch (e) { ws.send(JSON.stringify({ type: 'error', error: String(e.message || e) })) }
      })
      ws.on('close', () => { connections--; r.leave(ws) })
    },
  })

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const actual = server.address().port
      resolve({
        port: actual, rooms, server,
        close: () => new Promise((done) => { wss.close(); for (const r of rooms.values()) r.close(); server.close(() => done()) }),
      })
    })
  })
}

function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found') }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' })
    res.end(data)
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def }
  const opts = { port: Number(arg('--port', process.env.PORT || 3000)), host: arg('--host', '127.0.0.1'),
    dataDir: path.resolve(arg('--data', path.join(ROOT, 'data'))), fsync: process.argv.includes('--fsync') }
  const s = await startServer(opts)
  console.log(`LiveDocs running: http://${opts.host === '0.0.0.0' ? 'localhost' : opts.host}:${s.port}/d/welcome  (data in ${opts.dataDir})`)
  if (opts.host === '0.0.0.0') console.log('Listening on all network interfaces: anyone on your network can open and edit documents.')
  const stop = async () => { await s.close(); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
