// Durable storage for one document: an append-only log of every accepted update (this IS the
// version history) plus a periodic snapshot so startup doesn't replay everything.
import fs from 'node:fs'
import path from 'node:path'

export class DocStore {
  constructor(dir, id, { fsync = false } = {}) {
    fs.mkdirSync(dir, { recursive: true })
    this.logPath = path.join(dir, `${id}.log`)
    this.snapPath = path.join(dir, `${id}.snapshot.json`)
    this.fsync = fsync
    this.fd = null
  }

  // -> { snapshot: {seq, state} | null, entries: [{seq, time, client, name, update}] }
  load() {
    let snapshot = null
    if (fs.existsSync(this.snapPath)) snapshot = JSON.parse(fs.readFileSync(this.snapPath, 'utf8'))
    const entries = []
    if (fs.existsSync(this.logPath)) {
      for (const line of fs.readFileSync(this.logPath, 'utf8').split('\n')) {
        if (!line) continue
        try { entries.push(JSON.parse(line)) } catch { /* a torn last line from a crash: skip it */ }
      }
    }
    return { snapshot, entries }
  }

  append(entry) {
    if (this.fd === null) this.fd = fs.openSync(this.logPath, 'a')
    fs.writeSync(this.fd, JSON.stringify(entry) + '\n')
    if (this.fsync) fs.fsyncSync(this.fd)
  }

  writeSnapshot(seq, state) {
    const tmp = this.snapPath + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ seq, state }))
    fs.renameSync(tmp, this.snapPath)                         // atomic: never a half-written snapshot
  }

  close() {
    if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null }
  }
}
