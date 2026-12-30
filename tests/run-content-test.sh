#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHROME="${CHROME_BIN:-google-chrome}"
out="$("$CHROME" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --virtual-time-budget=8000 --dump-dom "file://$ROOT/tests/mock-gemini.html" 2>/dev/null)"
if printf '%s' "$out" | rg -q '"ok":true'; then
  echo "CONTENT TEST OK"
  printf '%s' "$out" | rg -o '<pre id="result">[^<]*' || true
  exit 0
fi
printf '%s' "$out" | tail -40
echo "CONTENT TEST FAILED" >&2
exit 1
