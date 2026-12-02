import { command, flag, arg, summary, footer } from 'paparam'
import { persistent } from 'bare-storage'
import process from 'bare-process'
import os from 'bare-os'
import { isWindows } from 'which-runtime'
import path from 'bare-path'
import pkg from './package.json'
import App from './app.js'

const appName = pkg.name
const isDev = path.basename(Bare.argv[0]) === (isWindows ? 'bare.exe' : 'bare')

const cmd = command(
  appName,
  summary(pkg.description),
  arg('[action]', 'share | get | (nothing: resume everything saved)'),
  arg('[target]', 'share: the folder · get: the key'),
  arg('[dir]', 'get: where the clips go (default: current folder)'),
  flag('--storage <dir>', 'custom storage directory'),
  flag('--no-updates', 'disable OTA updates for this run'),
  footer(
    'Examples:\n  rushes share ~/Footage/day1\n  rushes get <key> ~/Edit/day1\n  rushes            keep seeding everything you shared'
  )
)

cmd.parse(Bare.argv.slice(isDev ? 2 : 1))
if (cmd.flags.help) Bare.exit()

const { action, target, dir: outDir } = cmd.args
const updates = cmd.flags.updates
// Not the desktop app's folder: two processes cannot open the same Corestore.
const storage = cmd.flags.storage || (isDev ? null : path.join(persistent(), 'rushes-cli'))
const dir = storage || path.join(os.tmpdir(), 'pear', 'rushes-cli')

const app = new App({
  dir,
  app: isDev ? null : os.execPath(),
  updates,
  version: pkg.version,
  upgrade: pkg.upgrade,
  name: isWindows ? appName + '.exe' : appName
})

const abs = (p) => path.resolve(os.cwd(), p.replace(/^~(?=$|\/)/, os.homedir()))
const mb = (n = 0) => (n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(1) + ' MB')
const mbps = (n = 0) => ((n * 8) / 1e6).toFixed(1) + ' Mbps'
const log = (...a) => console.log(...a)

let lastLine = ''
function status(line) {
  if (line === lastLine) return
  lastLine = line
  log(line)
}

app.on('event', (e) => {
  switch (e.type) {
    case 'share':
      log(`↑ sharing ${e.folder}`)
      log(`  ${e.files} clips, ${mb(e.bytes)}`)
      log(`  key: ${e.key}`)
      break
    case 'share-added':
      for (const f of e.files) log(`↑ new clip ${f.path} (${mb(f.size)})`)
      break
    case 'sub':
      log(`↓ receiving ${e.key.slice(0, 12)}… into ${e.dir}`)
      break
    case 'file-done':
      log(`↓ ✓ ${e.path} (${mb(e.size)})`)
      break
    case 'stats':
      for (const s of e.shares) {
        if (s.peers || s.rate) status(`↑ ${s.peers} editor(s) · sent ${mb(s.uploaded)}${s.rate ? ' · ' + mbps(s.rate) : ''}`)
      }
      for (const s of e.subs) {
        if (!s.peers) status('↓ looking for the sender…')
        else if (s.current) {
          const pct = s.current.size ? Math.floor((s.current.bytes / s.current.size) * 100) : 0
          status(`↓ ${s.current.path} ${pct}% · ${mbps(s.rate)}`)
        }
      }
      break
    case 'error':
      console.error('! ' + e.message)
      break
  }
})
app.on('log', (m) => log(m))
app.on('updated', () => log('[update] new version downloaded peer to peer, applying…'))
app.on('update-applied', () => log('[update] done: the next run uses the new version'))
app.on('error', (err) => console.error('[error]', err.message))

process.on('SIGINT', () => app.exit(130))
process.on('SIGTERM', () => app.exit(143))

log(`Rushes CLI v${pkg.version} · updates ${updates === false ? 'off' : 'on'}`)

try {
  await app.ready()
  if (action === 'share') {
    if (!target) throw new Error('usage: rushes share <folder>')
    await app.call('share', { folder: abs(target) })
  } else if (action === 'get') {
    if (!target) throw new Error('usage: rushes get <key> [dir]')
    await app.call('get', { key: target, dir: abs(outDir || '.') })
  } else if (action) {
    throw new Error(`unknown action "${action}" (try --help)`)
  } else {
    const { shares, subs } = await app.call('list')
    if (!shares.length && !subs.length) log('Nothing saved yet. Try: rushes share <folder>')
    for (const s of shares) log(`↑ ${s.folder}  key: ${s.key}`)
    for (const s of subs) log(`↓ ${s.key.slice(0, 12)}… → ${s.dir}`)
  }
  log('Running. Ctrl+C to stop.')
} catch (err) {
  console.error('[error]', err.message)
  await app.close().finally(() => Bare.exit(1))
}
