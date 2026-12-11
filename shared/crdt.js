// A sequence CRDT for plain text (the YATA algorithm, as used by Yjs), written from scratch.
//
// Every character ever typed is an Item with a globally unique id (client, clock) and two
// "origins": the ids of its left and right neighbours at the moment it was typed. Replicas may
// receive items in different orders; integrate() places each item using only its origins and
// a deterministic tie-break, so every replica ends up with the same order. Deleted characters
// stay in the list as tombstones (they may still be someone's origin).
//
// Works unchanged in the browser and in Node (no dependencies, no build step).

const key = (client, clock) => client + ':' + clock

class Item {
  constructor(client, clock, ch, originLeft, originRight) {
    this.client = client
    this.clock = clock
    this.key = key(client, clock)
    this.ch = ch
    this.originLeft = originLeft      // key or null (start of document)
    this.originRight = originRight    // key or null (end of document)
    this.deleted = false
    this.prev = null
    this.next = null
  }
}

export function randomClientId() {
  const a = new Uint32Array(1)
  globalThis.crypto.getRandomValues(a)
  return a[0] >>> 1 || 1
}

export class Doc {
  constructor(client = randomClientId()) {
    this.client = client
    this.head = new Item(-1, 0, '', null, null)   // sentinel before the first character
    this.items = new Map()          // key -> Item
    this.byClient = new Map()       // client -> Item[] (index = clock)
    this.waiting = new Map()        // missing key -> Items that need it before they can be placed
    this.pendingDel = new Set()     // deletes that arrived before the item they delete
    this.length = 0                 // visible characters
    this.listeners = new Set()
    this._cache = null              // {item, pos}: last position looked up (edits are local, so this is usually close)
  }

  get clock() {
    const arr = this.byClient.get(this.client)
    return arr ? arr.length : 0
  }

  get pendingCount() {
    let n = 0
    for (const w of this.waiting.values()) n += w.length
    return n
  }

  on(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  _emit(update, origin) {
    for (const fn of this.listeners) fn(update, origin)
  }

  // ---- reading -------------------------------------------------------------------------------

  text() {
    const out = []
    for (let it = this.head.next; it !== null; it = it.next) if (!it.deleted) out.push(it.ch)
    return out.join('')
  }

  // Runs of visible text by author: [{client, text}], for "who wrote what".
  spans() {
    const out = []
    for (let it = this.head.next; it !== null; it = it.next) {
      if (it.deleted) continue
      const last = out[out.length - 1]
      if (last && last.client === it.client) last.text += it.ch
      else out.push({ client: it.client, text: it.ch })
    }
    return out
  }

  stateVector() {
    const sv = {}
    for (const [c, arr] of this.byClient) sv[c] = arr.length
    return sv
  }

  // The visible item at position `index` (1-based count of visible items), or head for 0.
  _visibleAt(index) {
    if (index < 0 || index > this.length) throw new RangeError(`position ${index} outside 0..${this.length}`)
    let item = this.head, pos = 0
    if (this._cache) ({ item, pos } = this._cache)
    while (pos < index) { item = item.next; if (!item.deleted) pos++ }
    while (pos > index || (item !== this.head && item.deleted)) { if (!item.deleted) pos--; item = item.prev }
    return item
  }

  // A cursor position that survives other people's edits: the id of the character after it.
  relPos(index) {
    if (index >= this.length) return null
    let it = this._visibleAt(index).next
    while (it !== null && it.deleted) it = it.next
    return it ? it.key : null
  }

  absPos(rel) {
    if (rel === null || rel === undefined) return this.length
    const target = this.items.get(rel)
    if (!target) return this.length
    let pos = 0
    for (let it = this.head.next; it !== null && it !== target; it = it.next) if (!it.deleted) pos++
    return pos
  }

  // ---- local edits ---------------------------------------------------------------------------

  insert(index, text) {
    if (!text) return null
    let left = this._visibleAt(index)
    while (left.next !== null && left.next.deleted) left = left.next   // go after tombstones, as Yjs does
    const originRight = left.next ? left.next.key : null
    const c = this.client, k0 = this.clock
    const update = { ins: [[c, k0, left === this.head ? null : left.key, originRight, text]], del: [] }
    let prev = left
    for (let i = 0; i < text.length; i++) {
      const it = new Item(c, k0 + i, text[i], prev === this.head ? null : prev.key, originRight)
      this._link(it, prev)      // the origins are adjacent here, so there is nothing to scan
      prev = it
    }
    this._cache = { item: prev, pos: index + text.length }
    this._emit(update, 'local')
    return update
  }

  delete(index, len) {
    if (len <= 0) return null
    if (index + len > this.length) throw new RangeError(`delete ${index}+${len} outside 0..${this.length}`)
    const start = this._visibleAt(index)
    const del = []
    let it = start, n = 0
    while (n < len) {
      it = it.next
      if (it.deleted) continue
      it.deleted = true
      n++
      const r = del[del.length - 1]
      if (r && r[0] === it.client && r[1] + r[2] === it.clock) r[2]++
      else del.push([it.client, it.clock, 1])
    }
    this.length -= len
    this._cache = { item: start, pos: index }
    const update = { ins: [], del }
    this._emit(update, 'local')
    return update
  }

  // ---- remote edits --------------------------------------------------------------------------

  applyUpdate(update, origin = 'remote') {
    const before = this.length
    let changed = false
    for (const [c, k, ol, or, s] of update.ins || []) {
      for (let i = 0; i < s.length; i++) {
        const clock = k + i
        if (this.items.has(key(c, clock))) continue        // already have it (duplicate delivery)
        if (this._place(new Item(c, clock, s[i], i === 0 ? ol : key(c, clock - 1), or))) changed = true
      }
    }
    for (const [c, k, n] of update.del || []) {
      for (let i = 0; i < n; i++) {
        const it = this.items.get(key(c, k + i))
        if (!it) this.pendingDel.add(key(c, k + i))
        else if (!it.deleted) { it.deleted = true; this.length--; changed = true }
      }
    }
    if (changed || this.length !== before) {
      this._cache = null
      this._emit(update, origin)
    }
    return changed
  }

  // Everything the other side (described by its state vector) is missing.
  encodeDiff(sv = {}) {
    const ins = [], del = []
    for (const [c, arr] of this.byClient) {
      let run = null
      for (let k = sv[c] || 0; k < arr.length; k++) {
        const it = arr[k]
        if (run && it.originLeft === arr[k - 1].key && it.originRight === run[3]) run[4] += it.ch
        else { run = [c, k, it.originLeft, it.originRight, it.ch]; ins.push(run) }
      }
      let r = null
      for (let k = 0; k < arr.length; k++) {
        if (!arr[k].deleted) continue
        if (r && r[1] + r[2] === k) r[2]++
        else { r = [c, k, 1]; del.push(r) }
      }
    }
    for (const kk of this.pendingDel) {
      const [c, k] = kk.split(':').map(Number)
      del.push([c, k, 1])
    }
    return { ins, del }
  }

  // ---- internals -----------------------------------------------------------------------------

  _missing(item) {
    if (item.clock > 0 && !this.items.has(key(item.client, item.clock - 1))) return key(item.client, item.clock - 1)
    if (item.originLeft !== null && !this.items.has(item.originLeft)) return item.originLeft
    if (item.originRight !== null && !this.items.has(item.originRight)) return item.originRight
    return null
  }

  // Integrate the item if its dependencies are here; otherwise park it until they arrive.
  _place(item) {
    const stack = [item]
    let placed = false
    while (stack.length) {
      const it = stack.pop()
      if (this.items.has(it.key)) continue
      const need = this._missing(it)
      if (need !== null) {
        const w = this.waiting.get(need)
        if (w) w.push(it); else this.waiting.set(need, [it])
        continue
      }
      this._integrate(it)
      placed = true
      const woken = this.waiting.get(it.key)
      if (woken) { this.waiting.delete(it.key); stack.push(...woken) }
    }
    return placed
  }

  _integrate(item) {
    let left = item.originLeft === null ? this.head : this.items.get(item.originLeft)
    const right = item.originRight === null ? null : this.items.get(item.originRight)
    let o = left.next
    if (o !== right) {
      // Concurrent inserts at the same place. Scan the items between our origins and decide
      // deterministically where we go (YATA rules; ties broken by client id).
      const beforeOrigin = new Set(), conflicting = new Set()
      while (o !== null && o !== right) {
        beforeOrigin.add(o)
        conflicting.add(o)
        if (item.originLeft === o.originLeft) {
          if (o.client < item.client) { left = o; conflicting.clear() }
          else if (item.originRight === o.originRight) break
        } else if (o.originLeft !== null && beforeOrigin.has(this.items.get(o.originLeft))) {
          if (!conflicting.has(this.items.get(o.originLeft))) { left = o; conflicting.clear() }
        } else break
        o = o.next
      }
    }
    this._link(item, left)
  }

  _link(item, left) {
    item.prev = left
    item.next = left.next
    if (left.next) left.next.prev = item
    left.next = item
    this.items.set(item.key, item)
    let arr = this.byClient.get(item.client)
    if (!arr) this.byClient.set(item.client, (arr = []))
    arr.push(item)
    if (this.pendingDel.delete(item.key)) item.deleted = true
    else this.length++
  }
}

// Turn "old text -> new text" (e.g. a textarea's input event) into the edits that produce it.
export function diffText(oldText, newText) {
  let p = 0
  const max = Math.min(oldText.length, newText.length)
  while (p < max && oldText.charCodeAt(p) === newText.charCodeAt(p)) p++
  let s = 0
  while (s < max - p && oldText.charCodeAt(oldText.length - 1 - s) === newText.charCodeAt(newText.length - 1 - s)) s++
  return { index: p, remove: oldText.length - p - s, insert: newText.slice(p, newText.length - s) }
}

export function applyTextChange(doc, oldText, newText) {
  const d = diffText(oldText, newText)
  if (d.remove) doc.delete(d.index, d.remove)
  if (d.insert) doc.insert(d.index, d.insert)
  return d
}
