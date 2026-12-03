// rushes-core: the whole peer-to-peer backend of Rushes.
//
// It has no UI and no runtime-specific code, so the same file runs in the
// desktop app's Bare worker, in the CLI binary and in a mobile worklet.
// The caller owns the Corestore and the Hyperswarm (and wires
// `swarm.on('connection', (c) => store.replicate(c))`), so the app's own
// updater and the footage can share one swarm and one store.
//
// Two roles:
//   share(folder)    the creator. The folder becomes a Hyperdrive; new clips
//                    dropped into it are picked up and announced to peers.
//   get(key, dir)    the editor. Downloads the drive's files into a folder,
//                    following new clips as they appear, and frees the
//                    Hypercore copy of every file once it is on disk.

const Hyperdrive = require('hyperdrive')
const Hyperbee = require('hyperbee')
const Localdrive = require('localdrive')
const idEnc = require('hypercore-id-encoding')
const { pipelinePromise, Transform } = require('streamx')

const SCAN_INTERVAL = 3000
const STATS_INTERVAL = 1000
// Hyperswarm looks a topic up once and then about every 15 minutes. If the
// other side was not announced yet (editor opened the app first), that is a
// 15 minute wait, so while a drive has no peers we look again more often.
const REFRESH_INTERVAL = 15000

class Rushes {
  constructor(store, swarm, { onEvent = () => {} } = {}) {
    this.store = store.namespace('rushes')
    this.swarm = swarm
    this.emit = onEvent
    this.db = new Hyperbee(this.store.get({ name: 'projects' }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    this.shares = new Map() // folder -> share state
    this.subs = new Map() // key -> subscription state
    this.statsTimer = null
    this.closing = false
  }

  // Restore every share and subscription saved in the local Hyperbee.
  async ready() {
    await this.db.ready()
    for await (const { key, value } of this.db.createReadStream()) {
      try {
        if (key.startsWith('share/')) await this.share(value.folder)
        else if (key.startsWith('sub/')) await this.get(value.key, value.dir, value)
      } catch (err) {
        this.emit({ type: 'error', message: `could not restore ${key}: ${err.message}` })
      }
    }
    this.statsTimer = setInterval(() => this._stats(), STATS_INTERVAL)
    this.emit({ type: 'ready' })
  }

  // ---------- creator side ----------

  async share(folder) {
    if (this.shares.has(folder)) return this._shareInfo(this.shares.get(folder))

    // One drive per folder. Namespacing by folder path keeps the key stable
    // across restarts: sharing the same folder again gives the same key.
    const drive = new Hyperdrive(this.store.namespace('share:' + folder))
    await drive.ready()

    const s = {
      folder,
      drive,
      local: new Localdrive(folder),
      key: idEnc.encode(drive.key),
      seen: new Map(), // path -> size seen on the previous scan
      files: 0,
      bytes: 0,
      uploaded: 0,
      lastUploaded: 0,
      scanning: false,
      timer: null
    }
    this.shares.set(folder, s)

    await this._scan(s)
    drive.core.on('peer-add', () => this._stats())
    drive.core.on('peer-remove', () => this._stats())
    this._watchUploads(s)

    s.discovery = this.swarm.join(drive.discoveryKey, { server: true, client: true })
    s.timer = setInterval(() => this._scan(s), SCAN_INTERVAL)
    s.refresher = this._keepLooking(drive, s.discovery)

    await this.db.put('share/' + folder, { folder, key: s.key })
    const info = this._shareInfo(s)
    this.emit({ type: 'share', ...info })
    return info
  }

  async unshare(folder) {
    const s = this.shares.get(folder)
    if (!s) return
    clearInterval(s.timer)
    clearInterval(s.refresher)
    this.shares.delete(folder)
    await this.swarm.leave(s.drive.discoveryKey)
    await s.drive.close()
    await this.db.del('share/' + folder)
    this.emit({ type: 'unshare', folder })
  }

  // Import new or changed files from the folder into the drive. A file is only
  // imported once its size is the same on two scans in a row, so a clip that
  // is still being copied from the camera card is not shared half-written.
  async _scan(s) {
    if (s.scanning || this.closing) return
    s.scanning = true
    try {
      let files = 0
      let bytes = 0
      const added = []
      const present = new Set()
      for await (const entry of s.local.list('/')) {
        if (isHidden(entry.key)) continue
        present.add(entry.key)
        const size = entry.value.blob ? entry.value.blob.byteLength : 0
        files++
        bytes += size

        const current = await s.drive.entry(entry.key)
        if (current && current.value.blob && current.value.blob.byteLength === size) continue

        const previous = s.seen.get(entry.key)
        s.seen.set(entry.key, size)
        if (previous !== size) continue // still growing, check again next scan

        await pipelinePromise(s.local.createReadStream(entry.key), s.drive.createWriteStream(entry.key))
        added.push({ path: entry.key, size })
      }
      // A file deleted from the folder leaves the drive too, and its blocks are
      // freed. An empty listing is skipped: it is more likely an unmounted card
      // or disk than a folder someone emptied on purpose.
      const removed = []
      if (files > 0) {
        for await (const entry of s.drive.list('/')) {
          if (present.has(entry.key)) continue
          await s.drive.clear(entry.key)
          await s.drive.del(entry.key)
          s.seen.delete(entry.key)
          removed.push(entry.key)
        }
      }
      s.files = files
      s.bytes = bytes
      if (added.length) {
        this._watchUploads(s)
        this.emit({ type: 'share-added', folder: s.folder, files: added })
      }
      if (removed.length) this.emit({ type: 'share-removed', folder: s.folder, files: removed })
    } catch (err) {
      this.emit({ type: 'error', message: `scan ${s.folder}: ${err.message}` })
    } finally {
      s.scanning = false
    }
  }

  async _watchUploads(s) {
    if (s.blobsWatched) return
    const blobs = await s.drive.getBlobs()
    if (!blobs || s.blobsWatched) return
    s.blobsWatched = true
    blobs.core.on('upload', (index, byteLength) => {
      s.uploaded += byteLength
    })
  }

  _shareInfo(s) {
    return {
      folder: s.folder,
      key: s.key,
      files: s.files,
      bytes: s.bytes,
      peers: s.drive.core.peers.length,
      uploaded: s.uploaded
    }
  }

  // ---------- editor side ----------

  async get(key, dir, { follow = true } = {}) {
    const id = idEnc.normalize(key)
    if (this.subs.has(id)) return this._subInfo(this.subs.get(id))

    // Hyperdrive closes the Corestore it is given, so hand it its own session:
    // passing this.store would close the whole namespace (and the projects
    // Hyperbee) the first time an incoming card is removed.
    const drive = new Hyperdrive(this.store.session(), idEnc.decode(id))
    await drive.ready()

    const sub = {
      key: id,
      dir,
      drive,
      local: new Localdrive(dir),
      follow,
      files: [],
      queue: [],
      wanted: new Set(),
      current: null,
      downloaded: 0,
      lastDownloaded: 0,
      pumping: false,
      refreshing: false,
      again: false
    }
    this.subs.set(id, sub)

    drive.core.on('append', () => this._refresh(sub))
    drive.core.on('peer-add', () => {
      this._stats()
      drive.update({ wait: true }).then(() => this._refresh(sub), noop)
    })
    drive.core.on('peer-remove', () => this._stats())

    const done = drive.findingPeers()
    sub.discovery = this.swarm.join(drive.discoveryKey, { server: false, client: true })
    this.swarm.flush().then(done, done)
    sub.refresher = this._keepLooking(drive, sub.discovery)

    await this.db.put('sub/' + id, { key: id, dir, follow })
    const info = this._subInfo(sub)
    this.emit({ type: 'sub', ...info })
    this._refresh(sub)
    return info
  }

  async leave(key) {
    const id = idEnc.normalize(key)
    const sub = this.subs.get(id)
    if (!sub) return
    this.subs.delete(id)
    clearInterval(sub.refresher)
    sub.queue = []
    await this.swarm.leave(sub.drive.discoveryKey)
    await sub.drive.close()
    await this.db.del('sub/' + id)
    this.emit({ type: 'leave', key: id })
  }

  // Ask for one file (when auto-download is off).
  want(key, path) {
    const sub = this.subs.get(idEnc.normalize(key))
    if (!sub) return
    sub.wanted.add(path)
    this._refresh(sub)
  }

  async setFollow(key, follow) {
    const sub = this.subs.get(idEnc.normalize(key))
    if (!sub) return
    sub.follow = follow
    await this.db.put('sub/' + sub.key, { key: sub.key, dir: sub.dir, follow })
    this._refresh(sub)
  }

  // Re-read the file list and queue whatever is missing on disk.
  async _refresh(sub) {
    if (sub.refreshing) {
      sub.again = true
      return
    }
    sub.refreshing = true
    try {
      do {
        sub.again = false
        const files = []
        for await (const entry of sub.drive.list('/')) {
          const size = entry.value.blob ? entry.value.blob.byteLength : 0
          const onDisk = await sub.local.entry(entry.key)
          const done = !!onDisk && onDisk.value.blob && onDisk.value.blob.byteLength === size
          files.push({ path: entry.key, size, done })
        }
        sub.files = files
        const listed = new Set(files.map((f) => f.path))
        sub.queue = sub.queue.filter((path) => listed.has(path))
        // The sender removed the file being downloaded: its blocks are gone, so
        // the stream would wait forever. Abort it and move on.
        if (sub.current && !listed.has(sub.current.path) && sub.current.stream) {
          sub.current.stream.destroy(new Error('removed by sender'))
        }
        for (const f of files) {
          if (f.done) continue
          if (!sub.follow && !sub.wanted.has(f.path)) continue
          if (sub.current && sub.current.path === f.path) continue
          if (!sub.queue.includes(f.path)) sub.queue.push(f.path)
        }
        this.emit({ type: 'files', key: sub.key, files: sub.files })
      } while (sub.again)
    } catch (err) {
      this.emit({ type: 'error', message: `list ${sub.key}: ${err.message}` })
    } finally {
      sub.refreshing = false
    }
    this._pump(sub)
  }

  // Download queued files one at a time. Once a file is on disk its blocks are
  // cleared from the local Hypercore, so a 300 GB project takes 300 GB on the
  // editor's disk, not 600.
  async _pump(sub) {
    if (sub.pumping) return
    sub.pumping = true
    try {
      while (sub.queue.length && this.subs.get(sub.key) === sub && !this.closing) {
        const path = sub.queue.shift()
        const file = sub.files.find((f) => f.path === path)
        if (!file) continue
        const stream = sub.drive.createReadStream(path)
        sub.current = { path, size: file.size, bytes: 0, stream }
        const counter = new Transform({
          transform(data, cb) {
            sub.current.bytes += data.byteLength
            sub.downloaded += data.byteLength
            cb(null, data)
          }
        })
        try {
          await pipelinePromise(stream, counter, sub.local.createWriteStream(path))
          await sub.drive.clear(path)
        } catch (err) {
          sub.current = null
          if (this.closing || this.subs.get(sub.key) !== sub) break
          const gone = !sub.files.some((f) => f.path === path)
          if (gone) await sub.local.del(path).catch(noop) // drop the half-written copy
          else this.emit({ type: 'error', message: `download ${path}: ${err.message}` })
          continue
        }
        sub.wanted.delete(path)
        file.done = true
        sub.current = null
        this.emit({ type: 'file-done', key: sub.key, path, size: file.size })
        this.emit({ type: 'files', key: sub.key, files: sub.files })
      }
    } finally {
      sub.current = null
      sub.pumping = false
    }
  }

  _subInfo(sub) {
    return {
      key: sub.key,
      dir: sub.dir,
      follow: sub.follow,
      files: sub.files,
      peers: sub.drive.core.peers.length
    }
  }

  _keepLooking(drive, discovery) {
    return setInterval(() => {
      if (drive.core.peers.length === 0 && !this.closing) discovery.refresh().catch(noop)
    }, REFRESH_INTERVAL)
  }

  // ---------- stats ----------

  _stats() {
    const seconds = STATS_INTERVAL / 1000
    const shares = []
    for (const s of this.shares.values()) {
      shares.push({
        folder: s.folder,
        key: s.key,
        files: s.files,
        bytes: s.bytes,
        peers: s.drive.core.peers.length,
        uploaded: s.uploaded,
        rate: (s.uploaded - s.lastUploaded) / seconds
      })
      s.lastUploaded = s.uploaded
    }
    const subs = []
    for (const sub of this.subs.values()) {
      subs.push({
        key: sub.key,
        peers: sub.drive.core.peers.length,
        downloaded: sub.downloaded,
        rate: (sub.downloaded - sub.lastDownloaded) / seconds,
        current: sub.current && { path: sub.current.path, size: sub.current.size, bytes: sub.current.bytes }
      })
      sub.lastDownloaded = sub.downloaded
    }
    this.emit({ type: 'stats', shares, subs })
  }

  list() {
    return {
      shares: [...this.shares.values()].map((s) => this._shareInfo(s)),
      subs: [...this.subs.values()].map((s) => this._subInfo(s))
    }
  }

  async close() {
    this.closing = true
    clearInterval(this.statsTimer)
    for (const s of this.shares.values()) {
      clearInterval(s.timer)
      clearInterval(s.refresher)
      await s.drive.close()
    }
    for (const sub of this.subs.values()) {
      clearInterval(sub.refresher)
      await sub.drive.close()
    }
    await this.db.close()
  }
}

function isHidden(path) {
  return path.split('/').some((part) => part.startsWith('.'))
}

function noop() {}

module.exports = Rushes
