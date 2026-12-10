#!/usr/bin/env python3
"""Refresh the momentum screen using the Twelve Data API (keyed, sandbox-only).

WHY THIS EXISTS
  Yahoo, NSE, BSE and Stooq are all blocked from this sandbox IP (Yahoo 429,
  NSE/BSE 403, Stooq unreachable). The only reachable sources that carry NSE
  daily OHLCV are Tiingo / Twelve Data / FMP / Alpha Vantage, and all require a
  (free) API key. Twelve Data's free plan supports NSE equities, so this script
  targets it. Get a key in ~1 min at https://twelvedata.com/pricing (free plan,
  no card). Then:
    TWELVEDATA_KEY=xxxx python3 scripts/refresh_screen_twelvedata.py
    # optional: --limit 100  (default; top-100 by market cap, fits the free quota)
    #           --all         (full Nifty 750 — needs ~2 free-tier days, resumable)

WHAT IT DOES
  1. Reads the Nifty 750 universe from data/nifty750.csv, sorted by market cap.
  2. Fetches 1y daily OHLCV per symbol from Twelve Data (throttled to 8 req/min,
     the free-tier limit). Each successful fetch is cached to data/td_cache/
     <sym>.json so an interrupted run resumes without re-spending quota.
  3. Builds a DataFrame (Open/High/Low/Close/Volume, DatetimeIndex, >=220 rows)
     and reuses compute_metrics + _lookup_csv from yfinance_backend.py.
  4. Applies the screen filters (RSI>=50, MCap>=200 Cr, vol>=20k), ranks by
     momentum score, writes a fresh data/latest_screen.json (same shape as the
     existing one so the app reads it unchanged).
"""
import sys, os, json, time, csv, argparse, urllib.request, urllib.parse, datetime as dt

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, "/home/z/my-project/pylibs")
sys.path.insert(0, "/home/z/my-project")

import pandas as pd
from yfinance_backend import compute_metrics, _lookup_csv  # noqa: E402

ROOT = "/home/z/my-project"
UNIVERSE_CSV = os.path.join(ROOT, "data", "nifty750.csv")
CACHE_DIR = os.path.join(ROOT, "data", "td_cache")
OUT_PATH = os.path.join(ROOT, "data", "latest_screen.json")
RSI_MIN, MCAP_MIN_CR, VOL_MIN = 50, 200, 20000
MIN_CLOSE_ROWS = 220


def parse_mcap_cr(raw):
    """'?42,423.08' -> 42423.08 (float crore)."""
    if not raw:
        return 0.0
    s = str(raw).replace("?", "").replace(",", "").replace("\u20B9", "").strip()
    try:
        return float(s)
    except ValueError:
        return 0.0


def load_universe(limit):
    """Return list of (symbol, longName, industry, mcapCr) sorted by mcap desc."""
    rows = []
    with open(UNIVERSE_CSV, newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            sym = (r.get("Symbol") or "").strip()
            if not sym:
                continue
            rows.append({
                "symbol": sym,
                "longName": (r.get("Company Name") or sym).strip(),
                "industry": (r.get("Industry") or "\u2014").strip(),
                "marketCapCr": parse_mcap_cr(r.get("Market Capital (? Cr)")),
            })
    rows.sort(key=lambda x: x["marketCapCr"], reverse=True)
    return rows[:limit] if limit else rows


def td_fetch_ohlcv(symbol, key):
    """Fetch 1y daily OHLCV from Twelve Data; return df (Open/High/Low/Close/Volume) or None."""
    params = {
        "symbol": symbol, "exchange": "NSE", "interval": "1day",
        "outputsize": "260", "format": "JSON", "apikey": key,
    }
    url = "https://api.twelvedata.com/time_series?" + urllib.parse.urlencode(params)
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=25) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception as e:
            print(f"    net err: {type(e).__name__} {str(e)[:60]}", flush=True)
            time.sleep(6 * (attempt + 1))
            continue
        if data.get("status") == "error":
            code = data.get("code")
            msg = (data.get("message") or "")[:70]
            if code == 429 or "rate" in msg.lower():
                print(f"    rate-limited, backing off 30s", flush=True)
                time.sleep(30 * (attempt + 1))
                continue
            return None  # symbol not found / no data — skip quietly
        values = data.get("values") or []
        if len(values) < MIN_CLOSE_ROWS:
            return None
        df = pd.DataFrame(values)
        df["datetime"] = pd.to_datetime(df["datetime"])
        df = df.set_index("datetime").sort_index()
        for c in ("open", "high", "low", "close", "volume"):
            df[c] = pd.to_numeric(df[c], errors="coerce")
        df = df.rename(columns={"open": "Open", "high": "High", "low": "Low",
                                "close": "Close", "volume": "Volume"})
        return df[["Open", "High", "Low", "Close", "Volume"]]
    return None


def cache_get(symbol):
    p = os.path.join(CACHE_DIR, f"{symbol}.json")
    if not os.path.exists(p):
        return None
    try:
        d = json.load(open(p))
        fetched = d.get("_fetched")
        if fetched == dt.date.today().isoformat():
            vals = d.get("values") or []
            if len(vals) >= MIN_CLOSE_ROWS:
                df = pd.DataFrame(vals)
                df["datetime"] = pd.to_datetime(df["datetime"])
                df = df.set_index("datetime").sort_index()
                for c in ("open", "high", "low", "close", "volume"):
                    df[c] = pd.to_numeric(df[c], errors="coerce")
                df = df.rename(columns={"open": "Open", "high": "High", "low": "Low",
                                        "close": "Close", "volume": "Volume"})
                return df[["Open", "High", "Low", "Close", "Volume"]]
    except Exception:
        pass
    return None


def cache_put(symbol, df):
    os.makedirs(CACHE_DIR, exist_ok=True)
    p = os.path.join(CACHE_DIR, f"{symbol}.json")
    vals = [{"datetime": str(idx.date()), "open": float(r["Open"]), "high": float(r["High"]),
             "low": float(r["Low"]), "close": float(r["Close"]), "volume": float(r["Volume"])}
            for idx, r in df.iterrows()]
    json.dump({"_fetched": dt.date.today().isoformat(), "values": vals}, open(p, "w"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=100, help="top-N by market cap (default 100)")
    ap.add_argument("--all", action="store_true", help="full Nifty 750 (resumable across days)")
    ap.add_argument("--out", default=OUT_PATH)
    args = ap.parse_args()
    if args.all:
        args.limit = 0

    key = os.environ.get("TWELVEDATA_KEY")
    if not key:
        print("ERROR: set TWELVEDATA_KEY env var (free key from https://twelvedata.com/pricing)", flush=True)
        sys.exit(2)

    universe = load_universe(args.limit)
    n = len(universe)
    label = f"top-{n} by mcap" if args.limit else "full Nifty 750"
    print(f"Refreshing screen for {label} ({n} symbols) via Twelve Data...", flush=True)

    results, passed_data, passed_tech, passed_mc, fails = [], 0, 0, 0, 0
    last_req = 0.0
    for i, u in enumerate(universe):
        sym = u["symbol"]
        df = cache_get(sym)
        source = "cache"
        if df is None:
            # throttle: >=8s between live requests (free tier = 8 req/min)
            wait = max(0.0, 8.0 - (time.time() - last_req))
            if wait:
                time.sleep(wait)
            df = td_fetch_ohlcv(sym, key)
            last_req = time.time()
            source = "live"
        if df is None or len(df) < MIN_CLOSE_ROWS:
            fails += 1
            print(f"[{i+1}/{n}] {sym}: FAIL (no data, {source})", flush=True)
            continue
        if source == "live":
            cache_put(sym, df)
        passed_data += 1
        try:
            m = compute_metrics(sym, df)
            if not m:
                fails += 1; continue
            csv_info = _lookup_csv(sym)
            row = {**m, "symbol": sym,
                   "longName": u.get("longName") or csv_info.get("longName", sym),
                   "sector": csv_info.get("sector", "\u2014"),
                   "industry": u.get("industry") or csv_info.get("industry", "\u2014"),
                   "marketCapCr": u.get("marketCapCr") or csv_info.get("marketCapCr", 0)}
            rsi = row.get("rsi14", 0) or 0
            mcap = row.get("marketCapCr", 0) or 0
            vol = row.get("avgVolume30d", 0) or 0
            if rsi >= RSI_MIN:
                passed_tech += 1
            if mcap >= MCAP_MIN_CR:
                passed_mc += 1
            if rsi >= RSI_MIN and mcap >= MCAP_MIN_CR and vol >= VOL_MIN:
                results.append(row)
            print(f"[{i+1}/{n}] {sym}: OK ({source}) close={row.get('currentPrice',0):.2f} "
                  f"mom={row.get('momentumScore',0):.1f} rsi={rsi:.0f}", flush=True)
        except Exception as e:
            fails += 1
            print(f"[{i+1}/{n}] {sym}: METRICS FAIL {type(e).__name__} {str(e)[:60]}", flush=True)

    results.sort(key=lambda r: r.get("momentumScore", 0), reverse=True)
    top10 = results[:10]
    out = {
        "universeSize": n,
        "passedData": passed_data,
        "passedTech": passed_tech,
        "passedMc": passed_mc,
        "top10": top10,
        "runAt": pd.Timestamp.now(tz="UTC").isoformat(),
        "publishedAt": pd.Timestamp.now(tz="Asia/Kolkata").isoformat(),
        "topN": 10,
        "filters": {"rsiMin": RSI_MIN, "mcapMin": MCAP_MIN_CR, "volMin": VOL_MIN},
        "backend": "twelvedata-keyed",
        "refreshStats": {"attempted": n, "succeeded": passed_data, "failed": fails},
    }
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    json.dump(out, open(args.out, "w"), default=str, indent=2)
    print(f"\nDONE: {passed_data}/{n} fetched, {len(results)} passed all filters, "
          f"top10 written to {args.out}", flush=True)


if __name__ == "__main__":
    main()
