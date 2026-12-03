// The Rushes worker: the complete backend, run as a Bare process by every shell.
// Desktop (Electron main process), CLI (bare binary) and mobile (BareKit worklet)
// all start this same file and talk to it with the same JSON messages over a
// framed IPC pipe. Based on https://github.com/holepunchto/hello-pear-worker v1.2.0.
//
// It owns one Corestore and one Hyperswarm, shared by two things:
//   - pear-runtime's updater, which follows the app's own pear:// link (OTA updates)
//   - rushes-core, which shares and downloads footage

const PearRuntime = require('pear-runtime')
const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const goodbye = require('graceful-goodbye')
const FramedStream = require('framed-stream')
const path = require('bare-path')
const dir = require('bare-storage')
const { isBareKit } = require('which-runtime')
const Rushes = require('./index.js')

const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]

const updaterConfig = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4) || dir.persistent(),
  app: argv(5),
  // A crew is a handful of machines, not a fleet: apply releases right away
  // instead of spreading them over the default random delay of up to an hour.
  delay: 0
}

const pipe = new FramedStream(Bare.IPC)
const send = (msg) => pipe.write(JSON.stringify(msg))

// Only one process can hold the storage. On an update restart the new worker can
// start while the old one is still closing it, and a Corestore that fails to
// open closes itself for good ("Corestore is closed" on every action). So wait
// for the lock instead of giving up on the first try.
async function openStore(storage) {
  for (let attempt = 1; ; attempt++) {
    const store = new Corestore(storage)
    try {
      await store.ready()
      return store
    } catch (err) {
      await store.close().catch(() => {})
      if (!/lock/i.test(err.message)) throw err
      if (attempt === 60) throw new Error('Rushes is already running (its storage is locked)')
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
}

async function main() {
  const store = await openStore(path.join(updaterConfig.dir, 'pear-runtime', 'corestore'))
  const swarm = new Hyperswarm()
  const pear = new PearRuntime({ ...updaterConfig, swarm, store })

  // Replicate everything in the store on every connection: app updates and footage.
  swarm.on('connection', (connection) => store.replicate(connection))

  if (updaterConfig.updates !== false) {
    const discovery = swarm.join(pear.updater.drive.core.discoveryKey, { client: true, server: false })
    // Hyperswarm re-looks a topic up only every ~15 minutes. Until a seeder is
    // found, look again every 15 s so a release lands while the app is open.
    setInterval(() => {
      if (pear.updater.drive.core.peers.length === 0) discovery.refresh().catch(() => {})
    }, 15000)
  }

  pear.updater.on('error', (err) => send({ type: 'update', state: 'error', message: err.message }))
  pear.updater.on('update-scheduled', (delay) => send({ type: 'update', state: 'scheduled', delay }))
  pear.updater.on('updating', () => send({ type: 'update', state: 'updating' }))
  pear.updater.on('updated', () => send({ type: 'update', state: 'updated' }))

  const rushes = new Rushes(store, swarm, { onEvent: send })

  goodbye(async () => {
    await rushes.close()
    await swarm.destroy()
    await pear.close()
    await store.close()
  })

  const commands = {
    list: () => rushes.list(),
    share: ({ folder }) => rushes.share(folder),
    unshare: ({ folder }) => rushes.unshare(folder),
    get: ({ key, dir }) => rushes.get(key, dir),
    leave: ({ key }) => rushes.leave(key),
    want: ({ key, path }) => rushes.want(key, path),
    follow: ({ key, follow }) => rushes.setFollow(key, follow)
  }

  pipe.on('data', async (data) => {
    const message = data.toString()

    if (message === 'pear:applyUpdate') {
      try {
        await pear.ready()
        await pear.updater.applyUpdate()
        pipe.write('pear:updateApplied')
      } catch (err) {
        pipe.write('pear:updateFailed ' + err.message)
      }
      return
    }

    let req
    try {
      req = JSON.parse(message)
    } catch {
      return send({ type: 'error', message: 'unknown message ' + message })
    }

    const run = commands[req.cmd]
    if (!run) return send({ type: 'reply', id: req.id, error: 'unknown command ' + req.cmd })
    try {
      const result = await run(req)
      send({ type: 'reply', id: req.id, result })
    } catch (err) {
      send({ type: 'reply', id: req.id, error: err.message })
    }
  })

  rushes.ready().then(
    () => send({ type: 'hello', version: updaterConfig.version, updates: updaterConfig.updates }),
    (err) => send({ type: 'error', message: 'backend failed to start: ' + err.message })
  )
}

main().catch((err) => send({ type: 'error', message: 'backend failed to start: ' + err.message }))
