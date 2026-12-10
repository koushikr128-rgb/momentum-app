#!/usr/bin/env python3
"""Refresh the momentum screen using Kite Connect (Zerodha) — the app's intended data path.

WHY
  Yahoo / NSE / BSE / Stooq are all blocked from this sandbox IP; Twelve Data's
  free plan excludes NSE symbols. But api.kite.trade IS reachable, the app already
  has a registered Kite Connect app (api_key + api_secret in src/lib/kite.ts), and
  Kite Connect is free with a Zerodha account — it gives full NSE historical daily
  OHLCV at 3 req/sec, so the entire Nifty 750 refreshes in ~4 minutes.

FLOW
  1. User opens the Kite login URL in a browser, logs into Zerodha, and is redirected
     to <redirect_uri>?request_token=XXXX&status=success. They copy request_token.
  2. This script exchanges request_token -> access_token (SHA256(api_key+req+secret)).
  3. Fetches the public instruments dump, maps tradingsymbol -> instrument_token.
  4. For each Nifty-750 symbol, fetches 1y historical daily OHLCV (candles).
  5. Builds a DataFrame (Open/High/Low/Close/Volume, DatetimeIndex, >=220 rows) and
     reuses compute_metrics + _lookup_csv from yfinance_backend.py.
  6. Applies screen filters (RSI>=50, MCap>=200 Cr, vol>=20k), ranks by momentum score,
     writes data/latest_screen.json (same shape -> the app reads it unchanged).

USAGE
  KITE_REQUEST_TOKEN=xxxx python3 scripts/refresh_screen_kite.py
  # optional: --limit 100  (top-N by market cap; default = full Nifty 750)
  #           --instruments-cache data/kite_instruments.csv  (reuse prior dump)
"""
import sys, os, json, csv, time, argparse, urllib.request, urllib.parse, hashlib, re, datetime as dt

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, "/home/z/my-project/pylibs")
sys.path.insert(0, "/home/z/my-project")

import pandas as pd
from yfinance_backend import compute_metrics, _lookup_csv  # noqa: E402

ROOT = "/home/z/my-project"
UNIVERSE_CSV = os.path.join(ROOT, "data", "nifty750.csv")
KITE_SRC = os.path.join(ROOT, "src", "lib", "kite.ts")
OUT_PATH = os.path.join(ROOT, "data", "latest_screen.json")
RSI_MIN, MCAP_MIN_CR, VOL_MIN = 50, 200, 20000
MIN_CLOSE_ROWS = 220
KITE_BASE = "https://api.kite.trade"


def load_kite_creds():
    """Read api_key + api_secret from env, falling back to the values in src/lib/kite.ts.
    Never prints them. Returns (api_key, api_secret)."""
    api_key = os.environ.get("KITE_API_KEY")
    api_secret = os.environ.get("KITE_API_SECRET")
    if api_key and api_secret:
        return api_key, api_secret
    try:
        src = open(KITE_SRC).read()
        km = re.search(r'API_KEY\s*=\s*process\.env\.KITE_API_KEY\s*\|\|\s*"([^"]+)"', src)
        sm = re.search(r'API_SECRET\s*=\s*process\.env\.KITE_API_SECRET\s*\|\|\s*"([^"]+)"', src)
        api_key = api_key or (km.group(1) if km else "")
        api_secret = api_secret or (sm.group(1) if sm else "")
    except Exception:
        pass
    if not api_key or not api_secret:
        print("ERROR: could not find KITE_API_KEY / KITE_API_SECRET in env or src/lib/kite.ts", flush=True)
        sys.exit(2)
    return api_key, api_secret


def kite_get(path, api_key, access_token, params=None):
    url = KITE_BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={
        "X-Kite-Version": "3",
        "Authorization": f"token {api_key}:{access_token}",
        "User-Agent": "Mozilla/5.0",
    })
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def exchange_token(api_key, api_secret, request_token):
    """POST /session/token -> access_token. Raises on error."""
    checksum = hashlib.sha256((api_key + request_token + api_secret).encode()).hexdigest()
    body = urllib.parse.urlencode({"api_key": api_key, "request_token": request_token, "checksum": checksum}).encode()
    req = urllib.request.Request(KITE_BASE + "/session/token", data=body, method="POST", headers={
        "X-Kite-Version": "3", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Mozilla/5.0",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            d = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        d = json.loads(e.read().decode("utf-8"))
        raise RuntimeError(f"token exchange failed ({e.code}): {d.get('message') or d}")
    if d.get("status") != "success":
        raise RuntimeError(f"token exchange failed: {d.get('message') or d}")
    return d["data"]["access_token"], d["data"].get("user_id")


def fetch_instruments_map(cache_path):
    """Public CSV dump -> {tradingsymbol: instrument_token} for NSE EQ stocks.
    NSE equities have exchange=='NSE', segment=='NSE', instrument_type=='EQ'
    (segment is NOT 'EQ' for NSE — that tripped an earlier version)."""
    import io
    if cache_path and os.path.exists(cache_path):
        with open(cache_path, newline="", encoding="utf-8") as f:
            raw = f.read()
    else:
        url = KITE_BASE + "/instruments"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        print("Fetching Kite instruments dump (public)...", flush=True)
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode("utf-8")
        if cache_path:
            with open(cache_path, "w", encoding="utf-8") as f:
                f.write(raw)
    m = {}
    for r in csv.DictReader(io.StringIO(raw)):
        if (r.get("exchange") == "NSE" and r.get("segment") == "NSE"
                and r.get("instrument_type") == "EQ"):
            try:
                m[r["tradingsymbol"]] = int(r["instrument_token"])
            except (ValueError, KeyError):
                pass
    print(f"Loaded {len(m)} NSE EQ instruments from "
          f"{'cache' if os.path.exists(cache_path or '') else 'Kite'}", flush=True)
    return m


def fetch_history(api_key, access_token, instrument_token, days=370):
    to = dt.date.today()
    fr = to - dt.timedelta(days=days)
    d = kite_get(f"/instruments/historical/{instrument_token}/day", api_key, access_token,
                 {"from": fr.isoformat(), "to": to.isoformat()})
    if d.get("status") != "success":
        return None
    candles = d.get("data", {}).get("candles") or []
    if len(candles) < MIN_CLOSE_ROWS:
        return None
    # candles: [[iso_ts, o, h, l, c, v], ...]
    df = pd.DataFrame(candles, columns=["datetime", "Open", "High", "Low", "Close", "Volume"])
    df["datetime"] = pd.to_datetime(df["datetime"])
    df = df.set_index("datetime").sort_index()
    for c in ("Open", "High", "Low", "Close", "Volume"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    return df[["Open", "High", "Low", "Close", "Volume"]]


def parse_mcap_cr(raw):
    if not raw:
        return 0.0
    s = str(raw).replace("?", "").replace(",", "").replace("\u20B9", "").strip()
    try:
        return float(s)
    except ValueError:
        return 0.0


def load_universe(limit):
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


def diagnose_scopes(api_key, access_token):
    """Test which Kite scopes the token has, BEFORE the big fetch (avoid 750 useless 403s).
    Returns dict with profile_ok, ltp_ok, historical_ok + the historical status/body."""
    out = {"profile_ok": False, "ltp_ok": False, "historical_ok": False,
           "historical_status": None, "historical_body": ""}
    try:
        d = kite_get("/user/profile", api_key, access_token)
        out["profile_ok"] = d.get("status") == "success"
    except Exception as e:
        out["profile_err"] = f"{type(e).__name__} {str(e)[:80]}"
    try:
        d = kite_get("/quote/ltp", api_key, access_token, {"i": "NSE:RELIANCE"})
        out["ltp_ok"] = d.get("status") == "success"
    except Exception as e:
        out["ltp_err"] = f"{type(e).__name__} {str(e)[:80]}"
    to = dt.date.today(); fr = to - dt.timedelta(days=10)
    try:
        d = kite_get("/instruments/historical/738561/day", api_key, access_token,
                     {"from": fr.isoformat(), "to": to.isoformat()})
        out["historical_ok"] = d.get("status") == "success"
        out["historical_status"] = 200
    except urllib.error.HTTPError as e:
        out["historical_status"] = e.code
        out["historical_body"] = e.read().decode("utf-8", "replace")[:400]
    except Exception as e:
        out["historical_body"] = f"{type(e).__name__}: {str(e)[:200]}"
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="top-N by mcap (0 = full Nifty 750, default)")
    ap.add_argument("--instruments-cache", default=os.path.join(ROOT, "data", "kite_instruments.csv"))
    args = ap.parse_args()

    access_token = os.environ.get("KITE_ACCESS_TOKEN")
    request_token = os.environ.get("KITE_REQUEST_TOKEN")
    if not access_token and not request_token:
        print("ERROR: set KITE_REQUEST_TOKEN env var (or KITE_ACCESS_TOKEN to reuse a saved one).", flush=True)
        print("Get request_token by opening this URL + logging into Zerodha:", flush=True)
        print("  https://kite.zerodha.com/connect/login?api_key=<kite_api_key>&v=3", flush=True)
        sys.exit(2)

    api_key, api_secret = load_kite_creds()
    if access_token:
        print("Reusing saved KITE_ACCESS_TOKEN (skipping exchange).", flush=True)
        user_id = "(saved)"
    else:
        print("Exchanging request_token for access_token...", flush=True)
        try:
            access_token, user_id = exchange_token(api_key, api_secret, request_token)
        except Exception as e:
            msg = str(e)
            print(f"ERROR: {msg}", flush=True)
            if "expired" in msg.lower() or "invalid" in msg.lower():
                print("The request_token expires ~2 min after login. Re-open the login URL + paste a fresh one.", flush=True)
            sys.exit(3)
        tok_path = os.path.join(ROOT, "data", "kite_access_token.txt")
        with open(tok_path, "w") as f:
            f.write(access_token)
        os.chmod(tok_path, 0o600)
        print(f"  access_token obtained for user {user_id} + saved to data/kite_access_token.txt", flush=True)

    # Diagnose scopes before the big fetch — never waste 750 calls on a 403 again.
    diag = diagnose_scopes(api_key, access_token)
    print(f"  scopes: profile={'OK' if diag['profile_ok'] else 'FAIL'} "
          f"ltp={'OK' if diag['ltp_ok'] else 'FAIL'} "
          f"historical={'OK('+str(diag['historical_status'])+')' if diag['historical_ok'] else 'FAIL('+str(diag['historical_status'])+')'}", flush=True)
    if not diag["historical_ok"]:
        print(f"  historical error body: {diag['historical_body']}", flush=True)
        print("\nABORT: historical endpoint not accessible. The Kite app (api_key in src/lib/kite.ts)", flush=True)
        print("needs the Historical data scope enabled at https://developers.kite.trade -> your app -> Scopes.", flush=True)
        print("After enabling, RE-RUN with the saved token (no new login needed, valid till ~6 AM IST):", flush=True)
        print("  KITE_ACCESS_TOKEN=$(cat data/kite_access_token.txt) python3 scripts/refresh_screen_kite.py", flush=True)
        sys.exit(4)

    inst_map = fetch_instruments_map(args.instruments_cache)
    universe = load_universe(args.limit)
    n = len(universe)
    label = f"top-{n} by mcap" if args.limit else "full Nifty 750"
    print(f"Refreshing screen for {label} ({n} symbols) via Kite historical...", flush=True)

    results, passed_data, passed_tech, passed_mc, fails, no_token = [], 0, 0, 0, 0, 0
    for i, u in enumerate(universe):
        sym = u["symbol"]
        itok = inst_map.get(sym)
        if not itok:
            no_token += 1
            fails += 1
            print(f"[{i+1}/{n}] {sym}: SKIP (not in NSE EQ instruments)", flush=True)
            continue
        try:
            df = fetch_history(api_key, access_token, itok)
        except Exception as e:
            fails += 1
            print(f"[{i+1}/{n}] {sym}: FETCH FAIL {type(e).__name__} {str(e)[:60]}", flush=True)
            time.sleep(0.4)
            continue
        if df is None:
            fails += 1
            continue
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
            print(f"[{i+1}/{n}] {sym}: OK close={row.get('currentPrice',0):.2f} "
                  f"mom={row.get('momentumScore',0):.1f} rsi={rsi:.0f}", flush=True)
        except Exception as e:
            fails += 1
            print(f"[{i+1}/{n}] {sym}: METRICS FAIL {type(e).__name__} {str(e)[:60]}", flush=True)
        time.sleep(0.34)  # respect ~3 req/sec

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
        "backend": "kite-connect",
        "refreshStats": {"attempted": n, "succeeded": passed_data, "failed": fails, "noInstrumentToken": no_token},
    }
    json.dump(out, open(OUT_PATH, "w"), default=str, indent=2)
    print(f"\nDONE: {passed_data}/{n} fetched, {len(results)} passed all filters, "
          f"top10 written to {OUT_PATH}", flush=True)


if __name__ == "__main__":
    main()
