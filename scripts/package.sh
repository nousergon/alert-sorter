#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C TZ=UTC

out=${1:-dist/alert-sorter.zip}
dir=$(dirname "$out")
mkdir -p "$dir"
work=$(mktemp -d "$dir/.package.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cp -R package.json package-lock.json src "$work/"
(
  cd "$work"
  test -f src/snapshot.ts
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent
  rm package-lock.json node_modules/.package-lock.json
  echo "export { handler } from './src/snapshot.ts';" > index.mjs

  find . -type f -exec chmod 644 {} + -exec touch -t 200001010000 {} +
  find -L index.mjs package.json src node_modules -type f | sort | zip -q -MM -X -D alert-sorter.zip -@
)
mv "$work/alert-sorter.zip" "$out"
