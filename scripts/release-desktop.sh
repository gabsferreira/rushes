#!/bin/bash
# Package the macOS app and stage it to the app's pear:// link (package.json#upgrade).
# Bump desktop/package.json#version first: installs only update to a strictly higher version.
#   ./scripts/release-desktop.sh            stage for real
#   ./scripts/release-desktop.sh --dry-run  show the diff only
set -e
cd "$(dirname "$0")/.."
ROOT=$PWD
LINK=$(node -p "require('./desktop/package.json').upgrade")
VERSION=$(node -p "require('./desktop/package.json').version")
DEPLOY="$ROOT/../deploy/rushes-$VERSION"   # deployment folder must live outside the app

(cd desktop && npm run package)
# No Apple Developer ID here: ad-hoc sign so the repackaged bundle has a valid signature.
codesign --force --deep -s - desktop/out/Rushes-darwin-arm64/Rushes.app

rm -rf "$DEPLOY"
pear build --package=./desktop/package.json \
  --darwin-arm64-app ./desktop/out/Rushes-darwin-arm64/Rushes.app \
  --target "$DEPLOY"

pear stage "$@" "$LINK" "$DEPLOY"

# Staging restarts Pear's sidecar, which silently drops any running `pear seed`.
# Restart it, or nobody can fetch the release.
if [[ " $* " != *" --dry-run "* ]]; then
  mkdir -p "$ROOT/../logs"
  pkill -f "pear seed --no-tty $LINK" || true
  nohup pear seed --no-tty "$LINK" > "$ROOT/../logs/seed-$(basename "$LINK").log" 2>&1 &
  CLI_LINK=$(node -p "require('./cli/package.json').upgrade")
  pkill -f "pear seed --no-tty $CLI_LINK" || true
  nohup pear seed --no-tty "$CLI_LINK" > "$ROOT/../logs/seed-$(basename "$CLI_LINK").log" 2>&1 &
  echo "seeding $LINK (log: ../logs/seed-app.log)"
fi
