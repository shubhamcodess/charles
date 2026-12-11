#!/usr/bin/env bash
# Usage: scripts/new-package.sh <dir-name> "<description>" [dep ...]
# Creates packages/<dir>/ with package.json, tsconfig.json and src/index.ts.
set -euo pipefail
name="$1"; desc="$2"; shift 2
root="$(cd "$(dirname "$0")/.." && pwd)"
dir="$root/packages/$name"
mkdir -p "$dir/src" "$dir/test"
deps=""; refs=""
for d in "$@"; do
  deps="$deps\"@kg/$d\": \"workspace:*\","
  refs="$refs{ \"path\": \"../$d\" },"
done
deps="${deps%,}"; refs="${refs%,}"
cat > "$dir/package.json" <<JSON
{
  "name": "@kg/$name",
  "version": "0.1.0",
  "description": "$desc",
  "license": "Apache-2.0",
  "type": "module",
  "exports": {
    ".": {
      "kg-source": "./src/index.ts",
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "files": ["dist"],
  "dependencies": { $deps }
}
JSON
cat > "$dir/tsconfig.json" <<JSON
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist" },
  "include": ["src"],
  "references": [ $refs ]
}
JSON
[ -f "$dir/src/index.ts" ] || echo "export {};" > "$dir/src/index.ts"
echo "created packages/$name"
