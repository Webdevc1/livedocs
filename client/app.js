import { Doc, applyTextChange } from '/shared/crdt.js'
import { SyncClient } from '/shared/client.js'

const $ = (id) => document.getElementById(id)
const docId = decodeURIComponent(location.pathname.split('/').pop() || 'welcome')
const COLORS = ['#e11d48', '#2563eb', '#16a34a', '#d97706', '#9333ea', '#0891b2', '#db2777', '#65a30d']

const store = {
  get(k) { try { return localStorage.getItem(k) } catch { return null } },
  set(k, v) { try { localStorage.setItem(k, v) } catch { /* private mode: fine */ } },
}
const myName = store.get('livedocs.name') || `Guest ${Math.floor(Math.random() * 90 + 10)}`
const myColor = store.get('livedocs.color') || COLORS[Math.floor(Math.random() * COLORS.length)]
store.set('livedocs.name', myName); store.set('livedocs.color', myColor)

const doc = new Doc()
const proto = location.protocol === 'https:' ? 'wss' : 'ws'
const sync = new SyncClient({ url: `${proto}://${location.host}/ws/${encodeURIComponent(docId)}`, name: myName, color: myColor, doc })

const ta = $('editor'), mirror = $('mirror')
let lastText = ''
let sel = { start: null, end: null }        // selection as CRDT positions, so remote edits can't move it wrongly
let showAuthors = false
const authorNames = new Map([[0, 'LiveDocs']])  // client -> name (from peers and history); 0 = the server's welcome text

$('docId').textContent = docId
$('nameInput').value = myName
document.title = `${docId} · LiveDocs`

// ---- local typing -> CRDT ------------------------------------------------------------------
ta.addEventListener('input', () => {
  applyTextChange(doc, lastText, ta.value)
  lastText = ta.value
  rememberSelection()
  render()
})
for (const ev of ['select', 'keyup', 'mouseup', 'focus']) ta.addEventListener(ev, rememberSelection)
document.addEventListener('selectionchange', () => { if (document.activeElement === ta) rememberSelection() })
ta.addEventListener('scroll', () => { mirror.scrollTop = ta.scrollTop })
new ResizeObserver(() => render()).observe(ta)        // re-wrap the overlay whenever the editor changes size

let cursorTimer = null
function rememberSelection() {
  sel = { start: doc.relPos(ta.selectionStart), end: doc.relPos(ta.selectionEnd) }
  if (!cursorTimer) cursorTimer = setTimeout(() => {
    cursorTimer = null
    if (sync.status === 'online') sync.sendCursor(ta.selectionEnd, ta.selectionStart)
  }, 50)
}

// ---- remote edits -> textarea, keeping your cursor where it belongs -----------------------
sync.on('remote', () => {
  const text = doc.text()
  if (text !== ta.value) {
    const hadFocus = document.activeElement === ta
    const scroll = ta.scrollTop
    ta.value = text
    const a = doc.absPos(sel.start), b = doc.absPos(sel.end)
    if (hadFocus) ta.setSelectionRange(Math.min(a, b), Math.max(a, b))
    ta.scrollTop = scroll
  }
  lastText = text
  render()
})
sync.on('peers', (peers) => {
  for (const p of peers.values()) authorNames.set(p.client, p.name)
  renderPeers(peers)
  render()
})
sync.on('status', (s) => {
  const el = $('status')
  el.className = 'status ' + s
  el.textContent = { online: 'Online', connecting: 'Connecting', offline: 'Offline' }[s]
  if (s !== 'connecting') ta.disabled = false       // only locked while the very first sync is loading
  $('offlineBtn').textContent = sync.manualOffline ? 'Reconnect' : 'Go offline'
  if (s === 'offline' && sync.manualOffline) toast('You are offline. Keep typing: your edits will merge when you reconnect.')
  renderStats()
})

// ---- the overlay that draws other people's cursors (and authorship colours) ---------------
function colorOf(client) {
  if (client === 0) return '#9ca3af'
  if (client === doc.client) return myColor
  const p = sync.peers.get(client)
  return p?.color || COLORS[client % COLORS.length]
}
// quotes too: names go inside title="..." attributes, where a " would end the attribute
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const tint = (hex, a) => hex + Math.round(a * 255).toString(16).padStart(2, '0')

function render() {
  mirror.style.width = ta.clientWidth + 'px'
  const text = ta.value
  const marks = []                                   // [pos, kind, payload]
  for (const p of sync.peers.values()) {
    if (p.cursor === undefined) continue            // joined, but hasn't placed a cursor yet
    const pos = Math.min(doc.absPos(p.cursor), text.length)
    const anchor = Math.min(doc.absPos(p.anchor), text.length)
    if (anchor !== pos) marks.push([Math.min(pos, anchor), 'selStart', p], [Math.max(pos, anchor), 'selEnd', p])
    marks.push([pos, 'caret', p])
  }
  let bg = null
  if (showAuthors) {
    bg = []
    let at = 0
    for (const s of doc.spans()) { bg.push([at, at + s.text.length, s.client]); at += s.text.length }
  }
  marks.sort((x, y) => x[0] - y[0])
  let html = '', at = 0, mi = 0, open = []
  const segment = (from, to) => {
    if (to <= from) return ''
    if (!bg) return esc(text.slice(from, to))
    let out = ''
    for (const [s, e, c] of bg) {
      const a = Math.max(s, from), b = Math.min(e, to)
      if (a < b) out += `<span style="background:${tint(colorOf(c), 0.22)}">${esc(text.slice(a, b))}</span>`
    }
    return out
  }
  while (mi < marks.length) {
    const [pos, kind, p] = marks[mi++]
    html += segment(at, pos); at = pos
    if (kind === 'caret') html += `<span class="caret" style="border-color:${p.color}"><b style="background:${p.color}">${esc(p.name)}</b></span>`
    else if (kind === 'selStart') { html += `<span class="sel" style="background:${tint(p.color, 0.25)}">`; open.push(p) }
    else if (kind === 'selEnd' && open.length) { html += '</span>'; open.pop() }
  }
  html += segment(at, text.length) + '</span>'.repeat(open.length) + '​'
  mirror.innerHTML = html
  mirror.scrollTop = ta.scrollTop
  renderStats()
}

function renderPeers(peers) {
  const el = $('peers')
  el.innerHTML = ''
  const everyone = [{ client: doc.client, name: myName + ' (you)', color: myColor }, ...peers.values()]
  for (const p of everyone) {
    const d = document.createElement('div')
    d.className = 'avatar'
    d.style.background = p.color
    d.title = p.name
    d.textContent = (p.name || '?').replace(/\s*\(you\)$/, '').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()
    el.appendChild(d)
  }
}

function renderStats() {
  const words = (ta.value.match(/\S+/g) || []).length
  const people = sync.peers.size + 1
  $('stats').textContent = `${ta.value.length.toLocaleString()} characters · ${words.toLocaleString()} words · ${people} ${people === 1 ? 'person' : 'people'} here · version ${sync.seq}`
}

// ---- buttons --------------------------------------------------------------------------------
$('offlineBtn').onclick = () => (sync.manualOffline ? sync.goOnline() : sync.goOffline())
$('shareBtn').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); toast('Link copied. Open it in another window or on your phone.') }
  catch { toast(location.href) }
}
$('authorsBtn').onclick = () => {
  showAuthors = !showAuthors
  $('authorsBtn').setAttribute('aria-pressed', String(showAuthors))
  render()
}
$('nameInput').addEventListener('change', () => {
  const name = $('nameInput').value.trim().slice(0, 40) || myName
  store.set('livedocs.name', name)
  location.reload()
})

let toastTimer
function toast(msg) {
  const t = $('toast')
  t.textContent = msg
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { t.hidden = true }, 3500)
}

// ---- history ----------------------------------------------------------------------------------
let versions = [], previewText = '', previewTimer
$('historyBtn').onclick = () => toggleHistory()
$('closeHistory').onclick = () => toggleHistory(false)

async function toggleHistory(open = $('history').hidden) {
  $('history').hidden = !open
  $('historyBtn').setAttribute('aria-pressed', String(open))
  if (!open) return
  const res = await fetch(`/api/docs/${encodeURIComponent(docId)}/history`)
  versions = res.ok ? (await res.json()).versions : []
  for (const v of versions) if (!authorNames.has(v.client)) authorNames.set(v.client, v.name)
  const slider = $('versionSlider')
  slider.max = versions.length ? versions.at(-1).seq : 0
  slider.value = slider.max
  renderSessions()
  showVersion(Number(slider.value))
}

// Group single edits into "sessions": one person, edits less than a minute apart.
function renderSessions() {
  const sessions = []
  for (const v of versions) {
    const last = sessions.at(-1)
    if (last && last.client === v.client && v.time - last.end < 60000) { last.end = v.time; last.to = v.seq; last.added += v.added; last.removed += v.removed }
    else sessions.push({ client: v.client, name: v.name, start: v.time, end: v.time, from: v.seq, to: v.seq, added: v.added, removed: v.removed })
  }
  const el = $('sessions')
  el.innerHTML = sessions.length ? '' : '<div class="session muted">No edits yet</div>'
  for (const s of sessions.reverse()) {
    const row = document.createElement('div')
    row.className = 'session'
    row.dataset.to = s.to
    const when = new Date(s.end).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    row.innerHTML = `<span class="dot" style="background:${colorOf(s.client)}"></span><span>${esc(s.name)}</span>` +
      `<span class="meta"><span class="add">+${s.added}</span> <span class="del">−${s.removed}</span> · ${when}</span>`
    row.onclick = () => { $('versionSlider').value = s.to; showVersion(s.to) }
    el.appendChild(row)
  }
}

$('versionSlider').addEventListener('input', (e) => {
  clearTimeout(previewTimer)
  previewTimer = setTimeout(() => showVersion(Number(e.target.value)), 60)
})

async function showVersion(seq) {
  const v = versions.find((x) => x.seq === seq)
  $('versionLabel').textContent = v ? `#${seq} · ${new Date(v.time).toLocaleTimeString()}` : `#${seq}`
  for (const row of $('sessions').children) row.classList.toggle('active', Number(row.dataset.to) === seq)
  const res = await fetch(`/api/docs/${encodeURIComponent(docId)}/version/${seq}`)
  if (!res.ok) return
  const data = await res.json()
  previewText = data.text
  $('preview').innerHTML = data.spans.map((s) => `<span style="background:${tint(colorOf(s.client), 0.2)}" title="${esc(authorNames.get(s.client) || 'someone')}">${esc(s.text)}</span>`).join('') || '<span class="muted">(empty)</span>'
}

$('restoreBtn').onclick = () => {
  // Restoring is just another edit: everyone sees it, and it can itself be undone from history.
  applyTextChange(doc, doc.text(), previewText)
  ta.value = lastText = doc.text()
  rememberSelection()
  render()
  toast('Restored. This is saved as a new version.')
}

renderPeers(sync.peers)
sync.connect()
