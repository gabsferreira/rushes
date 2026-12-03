#!/bin/bash
# Package the macOS and Windows apps and stage them to the app's pear:// link (package.json#upgrade).
# Bump desktop/package.json#version first: installs only update to a strictly higher version.
#   ./scripts/release-desktop.sh            stage for real
#   ./scripts/release-desktop.sh --dry-run  show the diff only
set -e
# Always-on blind peer that mirrors both app links (DigitalOcean droplet, see README).
BLIND_PEER=${BLIND_PEER:-i1s3wzw86d6khkbfcyax1a3ggfki18po86mpxcfhrgsbp3bfndny}
cd "$(dirname "$0")/.."
ROOT=$PWD
LINK=$(node -p "require('./desktop/package.json').upgrade")
VERSION=$(node -p "require('./desktop/package.json').version")
DEPLOY="$ROOT/../deploy/rushes-$VERSION"   # deployment folder must live outside the app

(cd desktop && npm run package)
# Windows x64 packages fine from a Mac: every native addon (and bare.exe) ships prebuilds.
# Every release must carry both, or the platform left out stops getting updates.
(cd desktop && npx electron-forge package --platform=win32 --arch=x64)
# pear build wants the Windows folder named after the product.
rm -rf desktop/out/win32-x64 && mkdir -p desktop/out/win32-x64
mv desktop/out/Rushes-win32-x64 desktop/out/win32-x64/Rushes
# No Apple Developer ID here: ad-hoc sign so the repackaged bundle has a valid signature.
codesign --force --deep -s - desktop/out/Rushes-darwin-arm64/Rushes.app

rm -rf "$DEPLOY"
pear build --package=./desktop/package.json \
  --darwin-arm64-app ./desktop/out/Rushes-darwin-arm64/Rushes.app \
  --win32-x64-app ./desktop/out/win32-x64/Rushes \
  --target "$DEPLOY"

pear stage "$@" "$LINK" "$DEPLOY"

# Staging restarts Pear's sidecar, which silently drops any running `pear seed`.
# Restart it, or nobody can fetch the release.
if [[ " $* " != *" --dry-run "* ]]; then
  mkdir -p "$ROOT/../logs"
  pkill -f "pear seed --no-tty $LINK" || true
  nohup pear seed --no-tty --blind-peer "$BLIND_PEER" "$LINK" > "$ROOT/../logs/seed-$(basename "$LINK").log" 2>&1 &
  CLI_LINK=$(node -p "require('./cli/package.json').upgrade")
  pkill -f "pear seed --no-tty $CLI_LINK" || true
  nohup pear seed --no-tty --blind-peer "$BLIND_PEER" "$CLI_LINK" > "$ROOT/../logs/seed-$(basename "$CLI_LINK").log" 2>&1 &
  echo "seeding $LINK (log: ../logs/seed-app.log)"
fi
