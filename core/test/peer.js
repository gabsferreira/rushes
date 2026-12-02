// Manual e2e harness, runs in Bare or Node:
//   bare test/peer.js share <storage> <folder>
//   bare test/peer.js get <storage> <key> <dir>
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const Rushes = require('..')

const argv = global.Bare ? Bare.argv.slice(2) : process.argv.slice(2)
const [mode, storage, a, b] = argv

const store = new Corestore(storage)
const swarm = new Hyperswarm()
swarm.on('connection', (c) => store.replicate(c))

const rushes = new Rushes(store, swarm, {
  onEvent(e) {
    if (e.type === 'stats') {
      for (const s of e.shares) if (s.peers || s.rate) console.log(`[share] peers=${s.peers} up=${(s.uploaded / 1e6).toFixed(1)}MB`)
      for (const s of e.subs) console.log(`[get] peers=${s.peers} down=${(s.downloaded / 1e6).toFixed(1)}MB ${s.current ? s.current.path : ''}`)
      return
    }
    if (e.type === 'files') return console.log('[files]', e.files.map((f) => `${f.path}${f.done ? ' ✓' : ''}`).join(' '))
    console.log('[' + e.type + ']', JSON.stringify(e))
  }
})

async function main() {
  await rushes.ready()
  if (mode === 'share') await rushes.share(a)
  if (mode === 'get') await rushes.get(a, b)
}
main()
