#!/bin/bash
# Rebuild .zcode-site/stage from the current source tree — the package that
# `node skills/site-deploy/scripts/zcode-site.mjs deploy .zcode-site/stage` ships.
#
# Layout contract (see skills/site-deploy/SKILL.md):
#   - root start.sh (kept as-is — it carries the cloud memory/env tuning)
#   - vendor/       = linux x86-64 CPython 3.12 wheels (NEVER copy local venv)
#   - data/         = universe CSVs + published snapshots + NSE history store
#   - scripts/      = the 4 python backends
#   - trade_journal.json is COPIED IF PRESENT so the cloud seeds with the
#     sandbox's latest journal on every deploy (instance storage is temporary).
#
# Watch-outs (each once caused a broken deploy):
#   - Next.js file tracing re-includes pylibs/ (py3.13 wheels — import poison
#     on the cloud's 3.12) whenever the directory exists locally → delete it
#     from the stage after the copy.
#   - .env / .env.local leak into the stage via tracing → delete.
#   - .next/cache bloat → removed together with the old .next.
set -euo pipefail
cd /home/z/my-project

STAGE=.zcode-site/stage

# 1) Build the standalone bundle.
npm run build

# 2) Refresh the server bits (keep vendor/, data/, scripts/, start.sh).
rm -rf "$STAGE/.next" "$STAGE/node_modules" "$STAGE/server.js" "$STAGE/package.json" "$STAGE/pylibs"
cp -r .next/standalone/. "$STAGE/"

# 3) Static assets.
rm -rf "$STAGE/public"
cp -r public "$STAGE/" 2>/dev/null || true

# 4) Data files the app needs at boot (published snapshots + universe + NSE store).
mkdir -p "$STAGE/data"
for f in nifty750.csv nifty500.csv fo_lots.json \
         latest_screen.json latest_shorts.json latest_intraday.json latest_prices.json \
         nse_history.csv.gz; do
  [ -f "data/$f" ] && cp "data/$f" "$STAGE/data/"
done
# Trade journal seed: whatever the sandbox server holds right now. May be
# absent (first run) — that's fine, the GitHub bridge takes over later.
[ -f data/trade_journal.json ] && cp data/trade_journal.json "$STAGE/data/"

# 5) Python backends.
cp scripts/nse_backend.py scripts/yfinance_backend.py \
   scripts/correlation_backend.py scripts/backtest_backend.py "$STAGE/scripts/"

# 6) Scrub secrets and traced-in junk.
rm -f "$STAGE/.env" "$STAGE/.env.local" "$STAGE/data/positions_backup.json"
rm -rf "$STAGE/pylibs" "$STAGE/.git"

# 7) Sanity: start.sh must still exist with LF endings; report the size.
chmod +x "$STAGE/start.sh"
echo "---- stage refreshed ----"
du -sh "$STAGE"
ls "$STAGE"
