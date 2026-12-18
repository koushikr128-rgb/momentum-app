#!/usr/bin/env bash
# Probe NSE data endpoints from this sandbox:
#  - EOD bhavcopy archives (archives.nseindia.com / nsearchives.nseindia.com)
#  - Live quote API (www.nseindia.com/api/...) — needs cookie handshake + browser UA
# Dec 17 2026 = last completed trading day; Dec 18 2026 = today (market open).
UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

probe() { # $1=label  $2=url
  code=$(curl -sL -o /tmp/nse_body -w "%{http_code}" --max-time 20 \
    -H "User-Agent: $UA" \
    -H "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" \
    "$2")
  sz=$(stat -c%s /tmp/nse_body 2>/dev/null || echo 0)
  echo "[$1] HTTP $code  ${sz} bytes  $2"
}

echo "=== EOD: sec_bhavdata_full (full-market CSV) ==="
probe "bhavdata 17Dec" "https://archives.nseindia.com/products/content/sec_bhavdata_full_17122026.csv"
probe "bhavdata 18Dec" "https://archives.nseindia.com/products/content/sec_bhavdata_full_18122026.csv"
echo "=== EOD: UDiFF bhavcopy ==="
probe "udiff 17Dec" "https://archives.nseindia.com/products/content/equities/eq_bhavcopy_udiff_17122026.csv"
echo "=== EOD: old-format cm zip ==="
probe "cmzip 17Dec" "https://archives.nseindia.com/content/historical/EQUITIES/2026/DEC/cm17DEC2026bhav.csv.zip"
echo "=== nsearchives mirror ==="
probe "mirror 17Dec" "https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_17122026.csv"
echo ""
echo "=== first bytes of last probed body ==="
head -c 400 /tmp/nse_body 2>/dev/null; echo; echo ""
echo "=== www live API (cookie handshake first) ==="
rm -f /tmp/nse_jar
h=$(curl -s -c /tmp/nse_jar -o /dev/null -w "%{http_code}" --max-time 20 -H "User-Agent: $UA" "https://www.nseindia.com/")
echo "[www homepage] HTTP $h"
q=$(curl -s -b /tmp/nse_jar -o /tmp/aq.json -w "%{http_code}" --max-time 30 \
  -H "User-Agent: $UA" -H "Accept: */*" \
  -H "Referer: https://www.nseindia.com/market-data/live-equity-market" \
  "https://www.nseindia.com/api/allQuotes")
echo "[allQuotes] HTTP $q  $(stat -c%s /tmp/aq.json 2>/dev/null || echo 0) bytes"
head -c 300 /tmp/aq.json 2>/dev/null; echo
echo ""
echo "=== dev server still up? ==="
curl -s -o /dev/null -w "localhost:3000 → HTTP %{http_code}\n" --max-time 10 "http://localhost:3000/" || echo "dev server DOWN"
pgrep -af "next dev|next-server" | head -3 || echo "(no next processes)"
