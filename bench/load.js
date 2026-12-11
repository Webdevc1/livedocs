// Load test: many people typing into one document at once.
// The server runs as its own process; simulated clients run in worker threads. Every keystroke
// carries its send time, so each receiver measures true edit-to-screen latency. At the end every
// client's copy must equal the server's.
//
//   node bench/load.js                     (default scenarios)
//   node bench/load.js 100 5 10            (100 clients, 5 keystrokes/s each, 10 seconds)
import { spawn } from 'node:child_process'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connect } from '../server/ws.js'
import { Doc } from '../shared/crdt.js'

const now = () => performance.timeOrigin + performance.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12)

if (!isMainThread) {
  const { port, docId, clients, rate, seconds, firstId } = workerData
  const lat = []
  const sims = []
  for (let i = 0; i < clients; i++) {
    const ws = await connect(`ws://127.0.0.1:${port}/ws/${docId}`)
    const doc = new Doc(firstId + i)
    const sim = { ws, doc, ready: false }
    ws.on('message', (text) => {
      const m = JSON.parse(text)
      if (m.type === 'sync') { doc.applyUpdate(m.update); sim.ready = true }
      else if (m.type === 'update') { doc.applyUpdate(m.update); if (m.update.t) lat.push(now() - m.update.t) }
    })
    ws.send(JSON.stringify({ type: 'hello', client: doc.client, name: 'bot' + doc.client, sv: {} }))
    sims.push(sim)
  }
  while (!sims.every((s) => s.ready)) await sleep(10)
  parentPort.postMessage({ ready: true })
  await new Promise((r) => parentPort.once('message', r))          // start together
  let sent = 0
  const end = now() + seconds * 1000
  const timers = sims.map((s, i) => setTimeout(function tick() {
    if (now() > end) return
    const d = s.doc
    const pos = Math.floor(Math.random() * (d.length + 1))
    const u = d.length > 20 && Math.random() < 0.2 ? d.delete(Math.min(pos, d.length - 1), 1) : d.insert(pos, 'abcdefghij'[i % 10])
    u.t = now()
    s.ws.send(JSON.stringify({ type: 'update', update: u }))
    sent++
    setTimeout(tick, (1000 / rate) * (0.5 + Math.random()))       // human-ish jitter
  }, Math.random() * (1000 / rate)))
  let lastMsg = now()
  for (const s of sims) s.ws.on('message', () => { lastMsg = now() })
  await sleep(seconds * 1000)
  while (now() - lastMsg < 1500 && now() < end + 120000) await sleep(100)   // wait until everything has arrived
  timers.forEach(clearTimeout)
  parentPort.postMessage({ lat, sent, hashes: sims.map((s) => hash(s.doc.text())) })
  for (const s of sims) s.ws.terminate()
  process.exit(0)
}

async function scenario(clients, rate, seconds) {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'livedocs-load-'))
  const server = spawn(process.execPath, [fileURLToPath(new URL('../server/server.js', import.meta.url)), '--port', String(port), '--data', data], { stdio: 'ignore' })
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/health`); break } catch { await sleep(50) } }
  const nWorkers = Math.max(1, Math.min(os.cpus().length - 1, Math.ceil(clients / 25)))
  const per = Math.ceil(clients / nWorkers)
  const workers = []
  for (let w = 0; w < nWorkers; w++) {
    const n = Math.min(per, clients - w * per)
    if (n > 0) workers.push(new Worker(fileURLToPath(import.meta.url), { workerData: { port, docId: 'load', clients: n, rate, seconds, firstId: 1 + w * per } }))
  }
  const msgs = workers.map((w) => new Promise((r) => w.once('message', r)))
  await Promise.all(msgs)
  const done = workers.map((w) => new Promise((r) => w.on('message', (m) => { if (m.lat) r(m) })))
  const cpu0 = (await (await fetch(`http://127.0.0.1:${port}/metrics`)).json()).cpuSeconds
  const t0 = now()
  for (const w of workers) w.postMessage('go')
  const results = await Promise.all(done)
  const elapsed = (now() - t0) / 1000
  const metrics = await (await fetch(`http://127.0.0.1:${port}/metrics`)).json()
  const serverText = await (await fetch(`http://127.0.0.1:${port}/api/docs/load/text`)).text()
  server.kill()
  fs.rmSync(data, { recursive: true, force: true })
  const lat = results.flatMap((r) => r.lat).sort((a, b) => a - b)
  const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]
  const sent = results.reduce((n, r) => n + r.sent, 0)
  const converged = results.every((r) => r.hashes.every((h) => h === hash(serverText)))
  return { clients, rate, seconds, editsPerSec: Math.round(sent / seconds), deliveriesPerSec: Math.round(lat.length / seconds),
    p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: lat.at(-1), converged, docLength: serverText.length,
    serverCpu: ((metrics.cpuSeconds - cpu0) / elapsed) * 100, serverMB: metrics.memoryMB }
}

const args = process.argv.slice(2).map(Number)
const plans = args.length ? [args] : [[10, 5, 10], [50, 5, 10], [100, 5, 10], [200, 2, 10]]
console.log(`${os.cpus().length} CPU cores; server in its own process, clients in worker threads\n`)
console.log('| Clients | Keystrokes/s (total) | Deliveries/s | Latency p50 | p95 | p99 | Server CPU | Server RAM | All copies identical |')
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
for (const [c, r, s] of plans) {
  const x = await scenario(c, r, s)
  console.log(`| ${x.clients} | ${x.editsPerSec} | ${x.deliveriesPerSec.toLocaleString()} | ${x.p50.toFixed(1)} ms | ${x.p95.toFixed(1)} ms | ${x.p99.toFixed(1)} ms | ${x.serverCpu.toFixed(0)}% | ${x.serverMB} MB | ${x.converged ? 'yes' : 'NO'} (${x.docLength.toLocaleString()} chars) |`)
}
