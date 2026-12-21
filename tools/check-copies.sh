#!/usr/bin/env bash
# Fails when a file kept both here and in catodi differs from catodi's main on GitHub (README.md, "Copies").
set -euo pipefail
cd "$(dirname "$0")/.."
catodi=https://raw.githubusercontent.com/catodi-tv/catodi/main
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
bad=0

# same <file here> <file in catodi> <what to do>
same() {
  local code
  code=$(curl -sSL --retry 3 -o "$tmp" -w '%{http_code}' "$catodi/$2") || code="no answer"
  case $code in
    200) cmp -s "$1" "$tmp" && return ;;
    404) ;;
    *) echo "::error::cannot read $catodi/$2 ($code)"; bad=1; return ;;
  esac
  echo "::error::$1 differs from catodi's $2. $3"
  bad=1
}

# shortcut: a file that exists only in catodi's protocols/request goes unseen until a shared file uses it.
while read -r f; do
  same "$f" "$f" "catodi is the source: change it there, then copy the folder here."
done < <(find protocols/request -type f -not -path '*/node_modules/*')
for f in requests.example.yaml requests-tidarr.example.yaml; do
  same "servers/requests/$f" "sites/docs.catodi.tv/public/$f" "This repo is the source: copy the file to catodi."
done
exit $bad
