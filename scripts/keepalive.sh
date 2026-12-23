#!/bin/bash
# Keep the momentum-app sandbox preview alive + data fresh.
# Idempotent + locked — safe to run every few minutes via cron.
#
# What it does:
#   1. Restart `next dev` on :3000 if it isn't listening (sandbox recycle kill).
#   2. Repair pylibs if numpy won't import (e.g. Python version changed).
#   3. Refresh data/latest_screen.json if older than 4 hours.
#
# Log: data/keepalive.log
set -u
ROOT=/home/z/my-project
LOG="$ROOT/data/keepalive.log"
ts() { date '+%Y-%m-%d %H:%M:%S%z'; }
log() { echo "[$(ts)] $*" >> "$LOG"; }

# Prefer the venv Python 3.12 — pylibs' numpy is built for 3.12, but the system
# /usr/bin/python3 is 3.13 here and can't load the 3.12 .so. Falling back to
# "python3" would silently break the pylibs health check + the data refresh.
PY=/home/z/.venv/bin/python3
[ -x "$PY" ] || PY=python3

mkdir -p "$ROOT/data"
# Only one keepalive at a time (a refresh takes ~3 min; don't overlap).
exec 9>/tmp/keepalive.lock
if ! flock -n 9; then
  log "another keepalive running — skip"
  exit 0
fi

log "=== keepalive tick ==="

# 1. Dev server on :3000?
if ! ss -tln 2>/dev/null | grep -qE ':3000(\b| )'; then
  log "port 3000 NOT listening — restarting next dev"
  pkill -f "next dev" 2>/dev/null || true
  sleep 1
  cd "$ROOT"
  setsid nohup ./node_modules/.bin/next dev -p 3000 > "$ROOT/dev.log" 2>&1 < /dev/null &
  for i in $(seq 1 40); do
    ss -tln 2>/dev/null | grep -qE ':3000(\b| )' && break
    sleep 1
  done
  PID=$(pgrep -f "next dev" | head -1)
  echo "$PID" > "$ROOT/.zscripts/dev.pid"
  if [ -n "$PID" ]; then
    log "next dev restarted (PID $PID)"
  else
    log "ERROR: next dev failed to start — see dev.log"
  fi
else
  log "dev server OK on :3000"
fi

# 2. pylibs healthy? (numpy importable + certifi CA bundle present). Catches a
#    Python-version bump breaking the .so AND the cacert.pem-gone-missing case
#    that once broke all yfinance SSL handshakes.
if ! PYTHONPATH="$ROOT/pylibs" "$PY" -c "import numpy, yfinance; import certifi, os; assert os.path.exists(certifi.where())" >/dev/null 2>&1; then
  log "pylibs broken (numpy/yfinance/certifi) on $("$PY" --version 2>&1) — reinstalling"
  cd "$ROOT"
  for pkg in numpy pandas curl_cffi cffi lxml charset_normalizer websockets yfinance certifi; do
    rm -rf "pylibs/$pkg" "pylibs/${pkg}.libs" "pylibs/${pkg}-*.dist-info" "pylibs/${pkg//_/-}-*.dist-info" 2>/dev/null
  done
  rm -f pylibs/_cffi_backend.cpython-*.so 2>/dev/null
  "$PY" -m pip install --target "$ROOT/pylibs" --upgrade \
    numpy pandas yfinance curl_cffi cffi lxml charset_normalizer websockets certifi >> "$LOG" 2>&1
  if PYTHONPATH="$ROOT/pylibs" "$PY" -c "import numpy, yfinance; import certifi, os; assert os.path.exists(certifi.where())" >/dev/null 2>&1; then
    log "pylibs repaired"
  else
    log "ERROR: pylibs reinstall failed — screen scan will fall back to published data"
  fi
else
  log "pylibs OK"
fi

# 3. Refresh screen data if stale (>4h) — NSE daily OHLCV only changes once/day,
#    so 4h cadence keeps it fresh without burning Yahoo quota.
SCREEN="$ROOT/data/latest_screen.json"
if [ -f "$SCREEN" ]; then
  AGE_S=$(( $(date +%s) - $(stat -c %Y "$SCREEN") ))
else
  AGE_S=999999999
fi
AGE_H=$(( AGE_S / 3600 ))
if [ "$AGE_S" -gt 14400 ]; then
  log "latest_screen.json ${AGE_H}h old — refreshing"
  cd "$ROOT"
  if "$PY" scripts/refresh_screen.py 30 50 200 20000 >> "$LOG" 2>&1; then
    log "refresh OK"
  else
    log "WARN: refresh failed (Yahoo rate-limited?) — serving existing snapshot"
  fi
else
  log "latest_screen.json fresh (${AGE_H}h old)"
fi

# 4. Ping the Render backend's /health — keeps the free instance warm so it
#    doesn't spin down after 15 idle minutes and then blow the 5 s health
#    check on cold start (the other recurring cause of Render's "health check
#    timed out" alert emails), and leaves a reachability trail in this log.
#    Disable with RENDER_PING_URL=off; override the URL via RENDER_PING_URL.
PING_URL="${RENDER_PING_URL:-https://momentum-python-backend.onrender.com}"
if [ "$PING_URL" = "off" ]; then
  log "render ping disabled (RENDER_PING_URL=off)"
else
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 25 "$PING_URL/health" 2>/dev/null || echo 000)
  log "render ping: HTTP $code — $PING_URL/health"
fi

log "=== keepalive done ==="
