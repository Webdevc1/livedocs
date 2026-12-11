// Cross-check against Yjs, the most widely used CRDT library (same YATA algorithm).
// Runs thousands of random concurrent editing sessions on both and checks the documents are
// character-for-character identical at every sync point.
//
//   npm install --no-save yjs      (only needed for this check; LiveDocs itself has no dependencies)
//   node bench/compare_yjs.js [sessions]
import { Doc } from '../shared/crdt.js'
import { rng, ALPHABET } from '../test/helpers.js'

const Y = await import(process.env.YJS_PATH || 'yjs').catch(() => null)
if (!Y) { console.log('yjs is not installed: run `npm install --no-save yjs` first'); process.exit(0) }

function session(seed) {
  const r = rng(seed)
  const n = 2 + Math.floor(r() * 3)
  const ids = Array.from({ length: n }, (_, i) => 1 + i + Math.floor(r() * 1000) * 10)
  const ours = ids.map((c) => new Doc(c))
  const theirs = ids.map((c) => { const d = new Y.Doc(); d.clientID = c; return d })
  const syncPair = (i, j) => {
    ours[j].applyUpdate(ours[i].encodeDiff(ours[j].stateVector()))
    Y.applyUpdate(theirs[j], Y.encodeStateAsUpdate(theirs[i], Y.encodeStateVector(theirs[j])))
  }
  for (let step = 0; step < 200; step++) {
    const i = Math.floor(r() * n), a = ours[i], t = theirs[i].getText('t')
    if (a.length && r() < 0.35) {
      const at = Math.floor(r() * a.length), len = 1 + Math.floor(r() * Math.min(4, a.length - at))
      a.delete(at, len); t.delete(at, len)
    } else {
      const at = Math.floor(r() * (a.length + 1))
      let s = ''
      for (let k = 1 + Math.floor(r() * 4); k > 0; k--) s += ALPHABET[Math.floor(r() * 26)]
      a.insert(at, s); t.insert(at, s)
    }
    if (r() < 0.25) {
      const x = Math.floor(r() * n), y = Math.floor(r() * n)
      if (x !== y) syncPair(x, y)
    }
    for (let k = 0; k < n; k++) {
      if (ours[k].text() !== theirs[k].getText('t').toString()) return { seed, step, replica: k, ours: ours[k].text(), yjs: theirs[k].getText('t').toString() }
    }
  }
  for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) if (x !== y) syncPair(x, y)
  const final = ours[0].text()
  for (let k = 0; k < n; k++) {
    if (ours[k].text() !== final || theirs[k].getText('t').toString() !== final) return { seed, step: 'final', ours: ours[k].text(), yjs: theirs[k].getText('t').toString() }
  }
  return null
}

const sessions = Number(process.argv[2] || 2000)
const t0 = performance.now()
let failures = 0
for (let s = 1; s <= sessions; s++) {
  const bad = session(s)
  if (bad) { failures++; if (failures <= 3) console.log('MISMATCH', JSON.stringify(bad).slice(0, 400)) }
}
console.log(`${sessions} random concurrent sessions, ${failures} mismatches vs Yjs ${Y.Doc ? '' : ''}(${((performance.now() - t0) / 1000).toFixed(1)}s)`)
process.exit(failures ? 1 : 0)
