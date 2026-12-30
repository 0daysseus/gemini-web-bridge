#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CHROME="${CHROME_BIN:-google-chrome}"
node "$ROOT/tests/goal-core.test.mjs"
out="$("$CHROME" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --virtual-time-budget=60000 --dump-dom "file://$ROOT/tests/mock-gemini-goal.html" 2>/dev/null)"
res="$(printf '%s' "$out" | rg -o '<pre id="result">[^<]*' || true)"
echo "$res"
if printf '%s' "$res" | rg -q '"dragged":"0,-?[0-9]+,0,0,true;-200,-100,min,\\"saved\\"","boxes":\["Other Tool=on","LocalMCP=on"\],"status":"complete","turns":3' && [ "$(printf '%s' "$res" | rg -o '"chip":"@LocalMCP\+@Other Tool"' | wc -l)" = 3 ]; then
  echo "GOAL PAGE TEST OK"
  exit 0
fi
echo "GOAL PAGE TEST FAILED" >&2
exit 1
