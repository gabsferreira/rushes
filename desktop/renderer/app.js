const bridge = window.bridge
const decoder = new TextDecoder('utf-8')
const WORKER = '/workers/main.js'

const $ = (id) => document.getElementById(id)

// The 88px header inset only makes room for the macOS traffic lights.
if (new URLSearchParams(location.search).get('platform') !== 'darwin') {
  document.documentElement.classList.add('framed')
}
const state = { shares: new Map(), subs: new Map(), stats: { shares: [], subs: [] } }

$('version').innerText = 'v' + bridge.pkg().version

// ---------- worker plumbing ----------

let nextId = 1
const pending = new Map()

function call(cmd, args = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    bridge.writeWorkerIPC(WORKER, JSON.stringify({ id, cmd, ...args }))
  })
}

bridge.startWorker(WORKER)
bridge.onWorkerStdout(WORKER, (d) => console.log('[worker]', decoder.decode(d)))
bridge.onWorkerStderr(WORKER, (d) => console.error('[worker]', decoder.decode(d)))
bridge.onWorkerExit(WORKER, (code) => toast('The P2P backend stopped (code ' + code + '). Restart Rushes.'))
bridge.onWorkerIPC(WORKER, (data) => {
  const text = decoder.decode(data)
  if (text.startsWith('pear:')) return // handled by the main process
  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return console.log('[worker]', text)
  }
  onMessage(msg)
})

function onMessage(msg) {
  switch (msg.type) {
    case 'reply': {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      return msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result)
    }
    case 'share':
      state.shares.set(msg.folder, msg)
      return render()
    case 'unshare':
      state.shares.delete(msg.folder)
      return render()
    case 'sub':
      state.subs.set(msg.key, msg)
      return render()
    case 'leave':
      state.subs.delete(msg.key)
      return render()
    case 'files': {
      const sub = state.subs.get(msg.key)
      if (sub) sub.files = msg.files
      return render()
    }
    case 'file-done':
      // 1.2.0: tell the editor when a clip lands, even if Rushes is in the background.
      try {
        new Notification('Clip arrived', { body: msg.path.slice(1) + ' · ' + bytes(msg.size), silent: false })
      } catch {}
      return
    case 'stats':
      state.stats = msg
      return render()
    case 'update':
      return onUpdate(msg)
    case 'error':
      return toast(msg.message)
  }
}

// ---------- OTA updates ----------

function onUpdate(msg) {
  const btn = $('update')
  if (msg.state === 'updating') {
    btn.style.display = 'inline-block'
    btn.disabled = true
    btn.innerText = 'Downloading update…'
  }
  if (msg.state === 'updated') {
    btn.style.display = 'inline-block'
    btn.disabled = false
    btn.innerText = 'Update ready · Restart'
  }
  if (msg.state === 'error') console.warn('updater:', msg.message)
}

$('update').onclick = async () => {
  const btn = $('update')
  btn.disabled = true
  btn.innerText = 'Restarting…'
  try {
    await bridge.applyUpdate()
    await bridge.appAfterUpdate()
  } catch (err) {
    toast('Update failed: ' + err.message)
    btn.innerText = 'Update failed'
  }
}

// ---------- actions ----------

$('share-btn').onclick = async () => {
  const folder = await bridge.pickFolder({ title: 'Folder to share' })
  if (!folder) return
  try {
    await call('share', { folder })
  } catch (err) {
    toast(err.message)
  }
}

$('key-input').oninput = () => {
  $('get-btn').disabled = $('key-input').value.trim().length < 52
}

$('get-btn').onclick = async () => {
  const key = $('key-input').value.trim()
  const dir = await bridge.pickFolder({ title: 'Where should the clips go?', create: true })
  if (!dir) return
  try {
    await call('get', { key, dir })
    $('key-input').value = ''
    $('get-btn').disabled = true
  } catch (err) {
    toast(err.message.includes('Invalid') ? 'That does not look like a Rushes key.' : err.message)
  }
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]')
  if (!el) return
  const { act, folder, key, path } = el.dataset
  try {
    if (act === 'copy') {
      await navigator.clipboard.writeText(key)
      el.innerText = 'Copied'
      setTimeout(() => (el.innerText = 'Copy'), 1200)
    }
    if (act === 'unshare') await call('unshare', { folder })
    if (act === 'leave') await call('leave', { key })
    if (act === 'open') await bridge.openPath(path)
    if (act === 'want') await call('want', { key, path })
  } catch (err) {
    toast(err.message)
  }
})

document.addEventListener('change', async (e) => {
  if (e.target.dataset.act !== 'follow') return
  await call('follow', { key: e.target.dataset.key, follow: e.target.checked })
  const sub = state.subs.get(e.target.dataset.key)
  if (sub) sub.follow = e.target.checked
})

// ---------- rendering ----------

function render() {
  const shareStats = new Map(state.stats.shares.map((s) => [s.folder, s]))
  const subStats = new Map(state.stats.subs.map((s) => [s.key, s]))

  $('shares').innerHTML = state.shares.size
    ? [...state.shares.values()].map((s) => shareCard(s, shareStats.get(s.folder))).join('')
    : '<div class="empty">Nothing shared yet.</div>'

  $('subs').innerHTML = state.subs.size
    ? [...state.subs.values()].map((s) => subCard(s, subStats.get(s.key))).join('')
    : '<div class="empty">Nothing incoming yet.</div>'
}

function shareCard(s, st = {}) {
  const peers = st.peers ?? s.peers ?? 0
  return `<div class="card">
    <div class="card-head">
      <div>
        <div class="card-title">${esc(basename(s.folder))}</div>
        <div class="card-sub">${esc(s.folder)}</div>
      </div>
      <button class="x" title="Stop sharing" data-act="unshare" data-folder="${esc(s.folder)}">×</button>
    </div>
    <div class="key"><code>${s.key}</code><button class="ghost" data-act="copy" data-key="${s.key}">Copy</button></div>
    <div class="stats">
      <span><b>${st.files ?? s.files}</b> clips</span>
      <span><b>${bytes(st.bytes ?? s.bytes)}</b></span>
      <span class="peers ${peers ? 'on' : ''}"><b>${peers}</b> ${peers === 1 ? 'editor' : 'editors'} connected</span>
      <span>sent <b>${bytes(st.uploaded ?? 0)}</b>${st.rate ? ` · <b>${rate(st.rate)}</b>` : ''}</span>
    </div>
  </div>`
}

function subCard(s, st = {}) {
  const peers = st.peers ?? s.peers ?? 0
  const files = s.files || []
  const done = files.filter((f) => f.done).length
  const current = st.current
  const left = files.filter((f) => !f.done && (s.follow || (current && current.path === f.path)))
  const remaining = left.reduce((n, f) => n + f.size, 0) - (current ? current.bytes : 0)
  const eta = st.rate > 0 && remaining > 0 ? duration(remaining / st.rate) : null
  const rows = files
    .map((f) => {
      let status
      if (f.done) status = '<span class="status done">on disk</span>'
      else if (current && current.path === f.path) {
        const pct = current.size ? Math.floor((current.bytes / current.size) * 100) : 0
        status = `<span class="status">${pct}%<div class="bar"><i style="width:${pct}%"></i></div></span>`
      } else if (s.follow) status = '<span class="status">queued</span>'
      else
        status = `<span class="status"><button class="ghost" data-act="want" data-key="${s.key}" data-path="${esc(f.path)}">Download</button></span>`
      return `<div class="file"><span class="name" title="${esc(f.path)}">${esc(f.path.slice(1))}</span><span class="size">${bytes(f.size)}</span>${status}</div>`
    })
    .join('')

  return `<div class="card">
    <div class="card-head">
      <div>
        <div class="card-title">${esc(basename(s.dir))}</div>
        <div class="card-sub">from ${s.key.slice(0, 12)}…</div>
      </div>
      <button class="x" title="Stop receiving" data-act="leave" data-key="${s.key}">×</button>
    </div>
    <div class="stats">
      <span class="peers ${peers ? 'on' : ''}">${peers ? 'connected to sender' : 'looking for sender…'}</span>
      <span><b>${done}/${files.length}</b> clips</span>
      <span>received <b>${bytes(st.downloaded ?? 0)}</b>${st.rate ? ` · <b>${rate(st.rate)}</b>` : ''}</span>
      ${eta ? `<span><b>${eta}</b> left</span>` : ''}
      <button class="ghost" data-act="open" data-path="${esc(s.dir)}">Open folder</button>
    </div>
    <label class="toggle"><input type="checkbox" data-act="follow" data-key="${s.key}" ${s.follow ? 'checked' : ''}/> Download new clips automatically</label>
    ${files.length ? `<div class="files">${rows}</div>` : ''}
  </div>`
}

// ---------- helpers ----------

function bytes(n = 0) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + ' GB'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB'
  if (n >= 1e3) return (n / 1e3).toFixed(0) + ' KB'
  return n + ' B'
}

function rate(bps) {
  return ((bps * 8) / 1e6).toFixed(1) + ' Mbps'
}

function duration(sec) {
  if (sec < 60) return Math.ceil(sec) + 's'
  if (sec < 3600) return Math.floor(sec / 60) + 'm ' + String(Math.floor(sec % 60)).padStart(2, '0') + 's'
  return Math.floor(sec / 3600) + 'h ' + String(Math.floor((sec % 3600) / 60)).padStart(2, '0') + 'm'
}

function basename(p = '') {
  return p.split(/[\\/]/).filter(Boolean).pop() || p
}

function esc(s = '') {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

let toastTimer = null
function toast(text) {
  const el = $('toast')
  el.innerText = text
  el.style.display = 'block'
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (el.style.display = 'none'), 6000)
}

render()
