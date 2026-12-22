#!/bin/bash
# Live test of scripts/render_server.py: instant /health, cold-screen computing
# envelope -> single-flight background fill -> cached result, /nifty + /analyze
# inline paths. Run: bash scripts/test_render_server.sh
set -u
ROOT=/home/z/my-project
PY=/home/z/.venv/bin/python3
PORT=5001
cd "$ROOT"

BACKEND_PYTHON="$PY" RENDER_MAX_CONCURRENT=2 "$PY" scripts/render_server.py > /tmp/render_server_test.log 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT

for i in $(seq 1 20); do curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/health" && break; sleep 0.5; done

echo "=== /health x3 (timed — must be instant every time) ==="
for i in 1 2 3; do
  curl -s -o /tmp/health.json -w "health ${i}: %{time_total}s  " "http://127.0.0.1:$PORT/health"
done
echo ""
head -c 260 /tmp/health.json; echo; echo

echo "=== POST /screen cold -> computing envelope (timed, must NOT block) ==="
curl -s -o /tmp/screen_cold.json -w "screen cold: %{time_total}s\n" \
  -X POST -H 'Content-Type: application/json' \
  -d '{"topN": 10, "filters": {"rsi_min": 50, "mcap_min_cr": 200, "vol_min": 20000}}' \
  "http://127.0.0.1:$PORT/screen"
head -c 200 /tmp/screen_cold.json; echo

echo ""
echo "=== background refresh populates the cache (~15s via MCP), then re-POST ==="
sleep 25
curl -s -o /tmp/screen_fresh.json -w "screen re-POST: %{time_total}s\n" \
  -X POST -H 'Content-Type: application/json' \
  -d '{"topN": 10, "filters": {"rsi_min": 50, "mcap_min_cr": 200, "vol_min": 20000}}' \
  "http://127.0.0.1:$PORT/screen"
"$PY" -c "
import json
d = json.load(open('/tmp/screen_fresh.json'))
print('top10:', len(d.get('top10', [])), '| stale flag:', d.get('stale'), '| passedMc:', d.get('passedMc'), '| error:', d.get('error'))
"

echo ""
echo "=== /health while everything ran (cache view) ==="
curl -s "http://127.0.0.1:$PORT/health" | "$PY" -c "import json,sys; d=json.load(sys.stdin); print('status:', d['status'], '| cache entries:', {k: v['ageS'] for k, v in d['cache'].items()})"

echo ""
echo "=== GET /nifty (inline MCP, timed) ==="
curl -s -o /tmp/nifty_api.json -w "nifty: %{time_total}s\n" "http://127.0.0.1:$PORT/nifty"
"$PY" -c "
import json
d = json.load(open('/tmp/nifty_api.json'))
print('source:', d.get('source'), '| candles:', len(d.get('nifty_candles', [])), '| breadth:', d.get('breadth'))
"

echo ""
echo "=== POST /analyze (inline MCP, timed) ==="
curl -s -o /tmp/analyze_api.json -w "analyze: %{time_total}s\n" -X POST -H 'Content-Type: application/json' -d '{"symbol": "RELIANCE"}' "http://127.0.0.1:$PORT/analyze"
"$PY" -c "
import json
d = json.load(open('/tmp/analyze_api.json'))
print('price:', d.get('currentPrice'), '| score:', d.get('momentumScore'), '| error:', d.get('error'))
"

echo ""
echo "=== bogus symbol -> clean JSON error (no crash) ==="
curl -s -o /tmp/bogus.json -w "bogus analyze: %{time_total}s\n" -X POST -H 'Content-Type: application/json' -d '{"symbol": "NOTASTOCKXYZ"}' "http://127.0.0.1:$PORT/analyze"
head -c 200 /tmp/bogus.json; echo

echo ""
echo "=== server log tail ==="
tail -6 /tmp/render_server_test.log
echo "test_render_server done"
