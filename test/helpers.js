import { Doc } from '../shared/crdt.js'

export function rng(seed) {             // mulberry32: small, fast, seeded
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const ALPHABET = 'abcdefghijklmnopqrstuvwxyz \n'

export function randomEdit(doc, r) {
  if (doc.length > 0 && r() < 0.35) {
    const i = Math.floor(r() * doc.length)
    doc.delete(i, 1 + Math.floor(r() * Math.min(5, doc.length - i)))
  } else {
    const i = Math.floor(r() * (doc.length + 1))
    let s = ''
    const n = 1 + Math.floor(r() * 4)
    for (let j = 0; j < n; j++) s += ALPHABET[Math.floor(r() * ALPHABET.length)]
    doc.insert(i, s)
  }
}

export function syncAll(docs) {
  for (const a of docs) for (const b of docs) if (a !== b) b.applyUpdate(a.encodeDiff(b.stateVector()))
}

export { Doc }
