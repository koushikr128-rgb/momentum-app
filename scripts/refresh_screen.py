#!/usr/bin/env python3
"""Throttled single-stock screen refresh.

Yahoo blocks BULK downloads (yf.download of many tickers at once → 429/empty),
but single-stock downloads sometimes succeed in intermittent windows. This
script downloads ~15 liquid large-caps ONE AT A TIME with throttle + retry,
reuses compute_metrics from yfinance_backend.py, and emits a latest_screen.json-
shaped result so it can be published.

Usage: PYTHONPATH=/home/z/my-project/pylibs python3 scripts/refresh_screen.py
"""
import sys, os, json, time, traceback
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, "/home/z/my-project/pylibs")

import yfinance as yf
import pandas as pd
# Reuse the existing indicator + CSV-lookup logic (do NOT reimplement).
from yfinance_backend import compute_metrics, _lookup_csv  # noqa: E402

# Liquid large-caps — more likely to be served by Yahoo than the long tail.
LIQUID = [
    "RELIANCE", "TCS", "HDFCBANK", "INFY", "ICICIBANK", "HINDUNILVR", "SBIN",
    "BHARTIARTL", "ITC", "KOTAKBANK", "LT", "AXISBANK", "MARUTI", "ASIANPAINT",
    "TITAN", "TATAMOTORS", "TATASTEEL", "WIPRO", "HCLTECH", "SUNPHARMA",
    "ULTRACEMCO", "NESTLEIND", "BAJFINANCE", "ADANIENT", "POWERGRID",
]


def fetch_one(sym: str, retries: int = 2):
    """Download 1y daily for one symbol; return df or None."""
    tkr = f"{sym}.NS"
    for attempt in range(retries):
        try:
            df = yf.download(tkr, period="1y", interval="1d",
                             progress=False, threads=False, auto_adjust=False)
            if df is not None and len(df) >= 220:
                return df
        except Exception:
            pass
        time.sleep(3)  # backoff before retry
    return None


def main():
    results = []
    ok = 0
    fail = 0
    for i, sym in enumerate(LIQUID):
        df = fetch_one(sym)
        if df is None:
            fail += 1
            print(f"[{i+1}/{len(LIQUID)}] {sym}: FAIL (no data / Yahoo blocked)", file=sys.stderr)
            time.sleep(2)
            continue
        try:
            m = compute_metrics(sym, df)
            if not m:
                fail += 1
                print(f"[{i+1}/{len(LIQUID)}] {sym}: FAIL (metrics)", file=sys.stderr)
                time.sleep(2)
                continue
            csv_info = _lookup_csv(sym)
            row = {**m, **{
                "symbol": sym,
                "longName": csv_info.get("longName", sym),
                "sector": csv_info.get("sector", "—"),
                "industry": csv_info.get("industry", "—"),
                "marketCapCr": csv_info.get("marketCapCr", 0),
            }}
            results.append(row)
            ok += 1
            print(f"[{i+1}/{len(LIQUID)}] {sym}: OK lastDate={df.index[-1].date()} "
                  f"close={float(df['Close'].iloc[-1]):.2f} mom={row.get('momentumScore',0):.1f}",
                  file=sys.stderr)
        except Exception as e:
            fail += 1
            print(f"[{i+1}/{len(LIQUID)}] {sym}: FAIL ({e})", file=sys.stderr)
        time.sleep(2)  # throttle between stocks

    results.sort(key=lambda r: r.get("momentumScore", 0), reverse=True)
    top10 = results[:10]
    out = {
        "universeSize": len(LIQUID),
        "passedData": ok,
        "passedTech": ok,
        "passedMc": ok,
        "top10": top10,
        "runAt": pd.Timestamp.now(tz="UTC").isoformat(),
        "publishedAt": pd.Timestamp.now(tz="Asia/Kolkata").isoformat(),
        "topN": 10,
        "filters": {"rsi_min": 50, "mcap_min_cr": 200, "vol_min": 20000},
        "backend": "local-python-throttled",
        "refreshStats": {"attempted": len(LIQUID), "succeeded": ok, "failed": fail},
    }
    print(json.dumps(out, default=str))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc()
        sys.exit(1)
