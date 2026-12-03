#!/bin/bash
# Build the standalone CLI binary and stage it to the CLI's pear:// link (cli/package.json#upgrade).
# Bump cli/package.json#version first. Pass --dry-run to only see the diff.
set -e
# Always-on blind peer that mirrors both app links (DigitalOcean droplet, see README).
BLIND_PEER=${BLIND_PEER:-i1s3wzw86d6khkbfcyax1a3ggfki18po86mpxcfhrgsbp3bfndny}
cd "$(dirname "$0")/.."
ROOT=$PWD
LINK=$(node -p "require('./cli/package.json').upgrade")
VERSION=$(node -p "require('./cli/package.json').version")
DEPLOY="$ROOT/../deploy/rushes-cli-$VERSION"

(cd cli && npm run make:darwin-arm64)
codesign --force -s - cli/out/darwin-arm64/rushes

rm -rf "$DEPLOY"
pear build --package=./cli/package.json --darwin-arm64-app ./cli/out/darwin-arm64/rushes --target "$DEPLOY"
pear stage "$@" "$LINK" "$DEPLOY"

# Staging restarts Pear's sidecar, which drops running seeders: restart both.
if [[ " $* " != *" --dry-run "* ]]; then
  mkdir -p "$ROOT/../logs"
  for L in "$LINK" "$(node -p "require('./desktop/package.json').upgrade")"; do
    pkill -f "pear seed --no-tty $L" || true
    nohup pear seed --no-tty --blind-peer "$BLIND_PEER" "$L" > "$ROOT/../logs/seed-$(basename "$L").log" 2>&1 &
  done
  echo "seeding $LINK"
fi
