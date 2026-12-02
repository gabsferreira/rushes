// Thin client for the Rushes worker (rushes-core/worker). Same worker and same
// JSON protocol as the desktop app; only the interface is different.
const FramedStream = require('framed-stream')
const PearRuntime = require('pear-runtime')
const ReadyResource = require('ready-resource')

module.exports = class App extends ReadyResource {
  constructor({ dir, app, updates, version, upgrade, name }) {
    super()
    this.args = [String(updates), version, upgrade, name, dir, app || '']
    this.IPC = null
    this.pipe = null
    this.nextId = 1
    this.pending = new Map()
    this.hello = null
  }

  _open() {
    this.IPC = PearRuntime.run(require.resolve('./workers/main.js'), this.args)
    this.pipe = new FramedStream(this.IPC)
    this.pipe.on('data', (data) => this._onmessage(data.toString()))
    this.pipe.on('error', (err) => this.emit('error', err))
    this.IPC.on('error', (err) => this.emit('error', err))
    this.IPC.on('exit', (code) => {
      if (code === 0 || this.closing !== null || this.closed) return
      this.emit('error', new Error(`Rushes worker exited with code ${code}`))
    })
    // Resolves once the worker has restored saved projects and is ready for commands.
    return new Promise((resolve) => (this.hello = resolve))
  }

  _close() {
    this.pipe?.destroy()
    this.IPC?.destroy()
    this.pipe = null
    this.IPC = null
  }

  call(cmd, args = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.pipe.write(JSON.stringify({ id, cmd, ...args }))
    })
  }

  _onmessage(text) {
    if (text === 'pear:updateApplied') return this.emit('update-applied')
    if (text.startsWith('pear:updateFailed')) return this.emit('error', new Error(text))

    let msg
    try {
      msg = JSON.parse(text)
    } catch {
      return this.emit('log', text)
    }

    if (msg.type === 'hello') return this.hello?.()
    if (msg.type === 'reply') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      return msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result)
    }
    if (msg.type === 'update' && msg.state === 'updated') {
      // A terminal app has no restart button: apply now, the new binary runs next time.
      this.emit('updated')
      this.pipe.write('pear:applyUpdate')
      return
    }
    this.emit('event', msg)
  }

  async exit(code = 0) {
    Bare.exitCode = code
    await this.close()
  }
}
