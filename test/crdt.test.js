import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Doc, applyTextChange, diffText } from '../shared/crdt.js'
import { rng, randomEdit, syncAll, ALPHABET } from './helpers.js'

test('single replica behaves exactly like a string', () => {
  const r = rng(1), d = new Doc(1)
  let s = ''
  for (let step = 0; step < 5000; step++) {
    if (s.length && r() < 0.4) {
      const i = Math.floor(r() * s.length), n = 1 + Math.floor(r() * Math.min(8, s.length - i))
      d.delete(i, n); s = s.slice(0, i) + s.slice(i + n)
    } else {
      const i = Math.floor(r() * (s.length + 1)), t = ALPHABET[Math.floor(r() * 27)].repeat(1 + Math.floor(r() * 3))
      d.insert(i, t); s = s.slice(0, i) + t + s.slice(i)
    }
    assert.equal(d.length, s.length)
  }
  assert.equal(d.text(), s)
})

test('concurrent typing at the same spot never interleaves', () => {
  for (const [ca, cb] of [[1, 2], [2, 1]]) {
    const a = new Doc(ca), b = new Doc(cb)
    a.insert(0, 'Hi '); syncAll([a, b])
    a.insert(3, 'Alice'); b.insert(3, 'Bob')
    syncAll([a, b])
    assert.equal(a.text(), b.text())
    assert.ok(['Hi AliceBob', 'Hi BobAlice'].includes(a.text()), a.text())
  }
})

test('typing word by word concurrently keeps each word together', () => {
  const a = new Doc(7), b = new Doc(3)
  for (const w of ['one ', 'two ', 'three ']) a.insert(a.length, w)
  for (const w of ['uno ', 'dos ', 'tres ']) b.insert(b.length, w)
  syncAll([a, b])
  assert.equal(a.text(), b.text())
  assert.ok(a.text().includes('one two three ') && a.text().includes('uno dos tres '), a.text())
})

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
  test(`random edits, random delivery order, duplicates: all replicas converge (seed ${seed})`, () => {
    const r = rng(seed)
    const docs = [1, 2, 3, 4].map((c) => new Doc(c * 1000 + seed))
    const inbox = docs.map(() => [])
    docs.forEach((d, i) => d.on((u, origin) => {
      if (origin !== 'local') return
      inbox.forEach((box, j) => { if (j !== i) box.push(JSON.parse(JSON.stringify(u))) })
    }))
    for (let step = 0; step < 600; step++) {
      const i = Math.floor(r() * docs.length)
      randomEdit(docs[i], r)
      if (r() < 0.3) {                               // deliver some messages, out of order, sometimes twice
        const j = Math.floor(r() * docs.length), box = inbox[j]
        for (let m = 0; m < box.length; m++) {
          if (r() < 0.5) {
            const [u] = box.splice(Math.floor(r() * box.length), 1)
            docs[j].applyUpdate(u)
            if (r() < 0.1) docs[j].applyUpdate(u)
          }
        }
      }
      if (r() < 0.02) syncAll([docs[0], docs[1]])   // occasional full state sync between two peers
    }
    inbox.forEach((box, j) => { for (const u of box.reverse()) docs[j].applyUpdate(u) })
    const texts = docs.map((d) => d.text())
    for (const t of texts) assert.equal(t, texts[0])
    for (const d of docs) { assert.equal(d.pendingCount, 0); assert.equal(d.length, texts[0].length) }
  })
}

test('updates delivered in reverse order are parked until their dependencies arrive', () => {
  const a = new Doc(1), b = new Doc(2)
  const ups = []
  a.on((u) => ups.push(u))
  a.insert(0, 'hello'); a.insert(5, ' world'); a.delete(0, 1); a.insert(0, 'H'); a.insert(6, 'big ')
  for (const u of ups.slice().reverse()) b.applyUpdate(u)
  assert.equal(b.text(), 'Hello big world')
  assert.equal(b.pendingCount, 0)
})

test('state-vector sync sends only what is missing, and a snapshot rebuilds the document', () => {
  const a = new Doc(1), b = new Doc(2)
  a.insert(0, 'abcdef'); syncAll([a, b])
  b.insert(3, 'XYZ'); a.delete(0, 2)
  const diff = a.encodeDiff(b.stateVector())
  assert.equal(diff.ins.length, 0)                     // b already has all of a's characters
  assert.deepEqual(diff.del, [[1, 0, 2]])
  syncAll([a, b])
  assert.equal(a.text(), 'cXYZdef')
  const c = new Doc(3)
  c.applyUpdate(JSON.parse(JSON.stringify(a.encodeDiff())))
  assert.equal(c.text(), a.text())
  assert.deepEqual(c.stateVector(), a.stateVector())
})

test('typing runs are sent as one compact operation', () => {
  const a = new Doc(5)
  a.insert(0, 'hello world')
  const enc = a.encodeDiff()
  assert.equal(enc.ins.length, 1)
  assert.deepEqual(enc.ins[0], [5, 0, null, null, 'hello world'])
})

test('relative cursor positions follow the text they are attached to', () => {
  const a = new Doc(1), b = new Doc(2)
  a.insert(0, 'The cat sat'); syncAll([a, b])
  const cursor = b.relPos(8)                           // just before "sat"
  a.insert(4, 'black '); a.delete(0, 4)
  syncAll([a, b])
  assert.equal(b.text(), 'black cat sat')
  assert.equal(b.absPos(cursor), 10)
  assert.equal(b.absPos(b.relPos(b.length)), b.length)
})

test('authorship spans', () => {
  const a = new Doc(1), b = new Doc(2)
  a.insert(0, 'hello world'); syncAll([a, b])
  b.insert(5, ' there'); syncAll([a, b])
  assert.deepEqual(a.spans(), [{ client: 1, text: 'hello' }, { client: 2, text: ' there' }, { client: 1, text: ' world' }])
})

test('textarea diffs become the right edits', () => {
  assert.deepEqual(diffText('hello world', 'hello brave world'), { index: 6, remove: 0, insert: 'brave ' })
  assert.deepEqual(diffText('aaa', 'aa'), { index: 2, remove: 1, insert: '' })
  assert.deepEqual(diffText('abc', 'axc'), { index: 1, remove: 1, insert: 'x' })
  const d = new Doc(1)
  let text = ''
  for (const next of ['hi', 'hi there', 'hey there', 'they', '', 'x']) { applyTextChange(d, text, next); text = next; assert.equal(d.text(), next) }
})

test('out-of-range edits throw instead of corrupting the document', () => {
  const d = new Doc(1)
  d.insert(0, 'abc')
  assert.throws(() => d.insert(5, 'x'), RangeError)
  assert.throws(() => d.delete(2, 5), RangeError)
  assert.equal(d.text(), 'abc')
})
