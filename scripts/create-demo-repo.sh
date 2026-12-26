#!/usr/bin/env bash
# Creates a PRIVATE GitHub repo from examples/mathkit under your account and pushes it.
# Usage: ./scripts/create-demo-repo.sh [repo-name]      (default: forge-demo)
set -euo pipefail
NAME="${1:-forge-demo}"
OWNER="$(gh api user --jq .login)"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cp -R "$ROOT/examples/mathkit/." "$TMP"
rm -rf "$TMP/node_modules" "$TMP/dist"
cd "$TMP"
git init -q -b main
git add -A
git commit -q -m "mathkit: initial commit"
gh repo create "$OWNER/$NAME" --private --source . --push
echo
echo "Created https://github.com/$OWNER/$NAME"
echo "Add this line to $ROOT/.env:"
echo "FORGE_REPOS=$OWNER/$NAME"
