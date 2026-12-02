#!/bin/sh
# Builds the AgentHub release archive from the committed signer folder: the wallet, the RESET tools and the
# dashboard, without the gateway. Upload it to the GitHub release named in agenthub.json (source.url).
#   sh signer/scripts/agenthub-archive.sh [output folder]
set -eu
cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain -- .)" ] || { echo "Commit the signer folder first." >&2; exit 1; }
VERSION=$(node -p "require('./agenthub.json').version")
NAME=$(node -p "new URL(require('./agenthub.json').source.url).pathname.split('/').pop()")
[ "$NAME" = "reset-$VERSION.tar.gz" ] || { echo "agenthub.json source.url must end in reset-$VERSION.tar.gz" >&2; exit 1; }
OUT="$(cd "${1:-.}" && pwd)/$NAME"
cd ..
git archive --format=tar.gz --prefix="reset-$VERSION/" -o "$OUT" HEAD:signer \
  agenthub.json SKILL.md README.md LICENSE.md assets bin lib dashboard networks package.json package-lock.json
echo "$OUT"
shasum -a 256 "$OUT"
