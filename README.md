# Rushes

Send raw footage from the camera to the editor, peer to peer. No upload, no cloud folder, no file-size limit.

The creator picks the folder where footage lands and gets a key. The editor pastes the key and picks where clips should go. Every clip in the folder streams straight from one machine to the other, end-to-end encrypted, and new clips show up on the editor's side as they are dropped in.

Built on [Pear](https://docs.pears.com) by Holepunch. The app itself installs and updates from a `pear://` link: there is no download server and no update server either.

## Install

Desktop (macOS, Apple Silicon):

```sh
npx pear install pear://ey13u7gcinin9egzodfkqkkxefhazi9en3735g7qhambawhkoyby
```

CLI:

```sh
npx pear install pear://znznnwodjs6mieo5gtmtbj7wkjnzr1rpp7apzqhdaeh3bsrpbr8o

rushes share ~/Footage/day1        # prints a key
rushes get <key> ~/Edit/day1       # on the editor's machine
rushes                             # keep seeding everything you shared
```

## Always available

Both `pear://` links are mirrored by a [blind peer](https://docs.pears.com/p2p/explanation/blind-peering/) on a small always-on server (`pear blind-peer start`, run as a systemd service), so the app installs and updates even when my laptop is closed. Releases register with it via `pear seed --blind-peer <key>`; it then holds and serves the app's cores like any other peer.

Tested: with every local seeder and the Pear sidecar shut down, a client with empty storage connected only to the blind peer and pulled the 191 MB Electron framework from it in 12 s.

## How it works

```
core/      rushes-core: the whole P2P backend (Hyperswarm, Hyperdrive, Hyperbee, pear-runtime updater)
desktop/   Electron shell, from hello-pear-electron
cli/       terminal shell, from hello-pear-bare
```

- **One backend for every shell.** `core/worker.js` is a Bare worker that both the desktop app and the CLI start, and talk to with the same JSON messages over a framed IPC pipe. A mobile app (BareKit worklet) would start the same file.
- **A shared folder is a Hyperdrive.** Its key is derived from the folder path, so sharing the same folder after a restart gives the same key. The folder is rescanned every 3 s; a file is only shared once its size is stable across two scans, so clips still copying off a card are not sent half-written.
- **The editor follows the drive.** New files are downloaded as they appear (or one by one, with auto-download off). Once a file is written to disk its blocks are cleared from the local Hypercore, so 300 GB of footage takes 300 GB on the editor's disk, not 600.
- **Projects persist in a Hyperbee** on each machine, so both sides resume after a restart.
- **OTA updates.** Each build follows its `package.json#upgrade` link with `pear-runtime`. A new release is `npm version` + `./scripts/release-desktop.sh`; running apps download it from peers and show *Update ready · Restart*.

## Things that bit me

- **Hyperswarm looks a topic up once, then about every 15 minutes.** If the editor opens the app before the creator has announced, they wait up to 15 minutes. While a drive has no peers, Rushes refreshes the lookup every 15 s (footage drives and the app's own update drive).
- **`pear stage` restarts Pear's sidecar, which silently drops a running `pear seed`.** Nobody can fetch the release until the seeder is restarted. The release scripts restart it.

Testing with my editor, on Windows, found three more. All three are fixed:

- **Hyperdrive closes the Corestore you hand it.** Rushes opened incoming drives on its shared namespace, so removing one incoming folder closed storage for the whole app, and every action after that failed with `Corestore is closed`. Each drive now gets its own `store.session()`.
- **Only one process can hold the storage, and a Corestore that fails to open closes itself for good.** On an update restart the new worker started while the old one was still closing a 13 GB store. It hit the lock, its store closed, nothing was restored, and the app looked empty. The worker now waits up to 30 s for the lock. This one would have broken the live update in the video.
- **A shared folder that only ever grew.** The editor received my footage inside the folder they were sharing, so 722 clips streamed straight back to me. Deleting them didn't help, because the scan only added files. Deletions now propagate. The editor keeps whatever they already downloaded, and a download whose file disappears halfway is dropped instead of blocking the queue. An empty folder deletes nothing, because it could just be an unplugged card.

## Known limits

- The sender keeps a second copy: importing a folder writes its content into the local Corestore.
- Something has to be online for a key to be reachable: the creator's machine, or an always-on seeder. The app links have a blind peer; footage folders don't use one yet.
- Footage blocks are encrypted in transit but stored in the clear. Before mirroring footage to a blind peer, drives should use Hyperdrive's `encryptionKey`, so the blind peer can serve blocks it cannot read.
- macOS builds are ad-hoc signed (no Apple Developer ID).
- Windows: every release also carries a win32-x64 build, and the app runs (tested sending and receiving with a Mac). But `pear install` on Windows installs an MSIX, which has to be signed with a certificate the machine trusts, and making one needs Windows tooling. Until then, Windows means the zipped build and no OTA updates.
- Sending is one-way: files the editor adds don't come back. Next step is a reply drive the editor's app creates and announces over a Hypercore extension, with each side skipping what came from the other.

## License

Apache-2.0
