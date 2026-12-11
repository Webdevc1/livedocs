// Real-world benchmark: the editing history of an actual academic paper (Kleppmann et al.),
// 259,778 keystrokes recorded character by character, from github.com/automerge/automerge-perf.
// Replays it (1) as the person typing, (2) as a remote replica receiving every update, and
// (3) as a snapshot save/load. Checks the final text matches the paper exactly each time.
//
//   node bench/trace.js            (downloads the trace once, ~4.5 MB, into bench/data/)
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { Doc } from '../shared/crdt.js'

const TRACE_URL = 'https://raw.githubusercontent.com/automerge/automerge-perf/master/edit-by-index/editing-trace.js'
const SRC = new URL('./data/editing-trace.js', import.meta.url)

async function loadTrace() {
  if (!existsSync(SRC)) {
    console.log('downloading the editing trace...')
    const res = await fetch(TRACE_URL).catch((e) => ({ ok: false, statusText: e.message }))
    if (!res.ok) { console.log(`download failed (${res.statusText}). Save ${TRACE_URL} as bench/data/editing-trace.js and rerun.`); process.exit(1) }
    mkdirSync(new URL('./data/', import.meta.url), { recursive: true })
    writeFileSync(SRC, await res.text())
  }
  // Parse it as data (no eval): the file is a JS array literal plus a string literal.
  const js = readFileSync(SRC, 'utf8')
  const arr = js.slice(js.indexOf('['), js.indexOf('];') + 1).replace(/,\s*\]$/, ']')
  const fin = js.slice(js.indexOf('const finalText = ') + 18, js.lastIndexOf(';\n\nif'))
  return { edits: JSON.parse(arr), finalText: JSON.parse(fin) }
}

const mb = (b) => (b / 1048576).toFixed(1) + ' MB'
const ms = (t) => t.toFixed(0) + ' ms'
const gc = () => globalThis.gc && globalThis.gc()

const { edits, finalText } = await loadTrace()
let inserts = 0, deletes = 0
for (const e of edits) { if (e[1]) deletes++; if (e.length > 2) inserts++ }
console.log(`trace: ${edits.length.toLocaleString()} edits (${inserts.toLocaleString()} inserts, ${deletes.toLocaleString()} deletes), final document ${finalText.length.toLocaleString()} characters\n`)

// 1. local typing
gc(); const heap0 = process.memoryUsage().heapUsed
const a = new Doc(1)
const updates = []
a.on((u) => updates.push(u))
let t = performance.now()
for (const [pos, del, ...ins] of edits) {
  if (del) a.delete(pos, del)
  if (ins.length) a.insert(pos, ins.join(''))
}
const tLocal = performance.now() - t
if (a.text() !== finalText) throw new Error('local replay produced the wrong text')
gc(); const heap1 = process.memoryUsage().heapUsed
console.log(`local typing:     ${ms(tLocal)}  (${(edits.length / tLocal * 1000 / 1e6).toFixed(2)}M edits/s), text correct, memory ~${mb(heap1 - heap0)}`)

// 2. remote replica receiving every keystroke as a separate network update
const b = new Doc(2)
const wire = updates.map((u) => JSON.stringify(u))
t = performance.now()
for (const w of wire) b.applyUpdate(JSON.parse(w))
const tRemote = performance.now() - t
if (b.text() !== finalText) throw new Error('remote replay produced the wrong text')
console.log(`remote replica:   ${ms(tRemote)}  (${wire.length.toLocaleString()} JSON messages parsed and merged), text correct`)

// 3. snapshot
t = performance.now()
const snap = JSON.stringify(a.encodeDiff())
const tEnc = performance.now() - t
t = performance.now()
const c = new Doc(3)
c.applyUpdate(JSON.parse(snap))
const tLoad = performance.now() - t
if (c.text() !== finalText) throw new Error('snapshot load produced the wrong text')
console.log(`snapshot:         ${mb(snap.length)} (${(snap.length / finalText.length).toFixed(1)}x the plain text, keeps full history), save ${ms(tEnc)}, load ${ms(tLoad)}`)

// optional: the same replay on Yjs, for reference
const Y = await import(process.env.YJS_PATH || 'yjs').catch(() => null)
if (Y) {
  const yd = new Y.Doc(); const yt = yd.getText('t')
  t = performance.now()
  for (const [pos, del, ...ins] of edits) { if (del) yt.delete(pos, del); if (ins.length) yt.insert(pos, ins.join('')) }
  const ty = performance.now() - t
  const yu = Y.encodeStateAsUpdate(yd)
  console.log(`\nYjs (reference): local typing ${ms(ty)}, snapshot ${mb(yu.length)} (binary encoding), text ${yt.toString() === finalText ? 'correct' : 'WRONG'}`)
}
