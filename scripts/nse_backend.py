#!/usr/bin/env python3
"""
NSE backend — PRIMARY data source for the momentum screen (replaces Yahoo
Finance, which stays only as an emergency fallback in route.ts).

Why this design:
  - NSE's own servers (archives/www/charting.nseindia.com) hard-block this
    sandbox's IP at Akamai (403 even with Chrome TLS impersonation).
  - The public GitHub repo `Chaudharyrohit2506/Bhavcopy` mirrors NSE's OFFICIAL
    full-market bhavcopy CSVs (one file per trading day, EQ series) via a
    00:30 IST cron on a GitHub Actions runner (different IP — not blocked).
  - raw.githubusercontent.com is fast + reachable from the sandbox, so we get
    official NSE EOD data with ZERO Yahoo scan traffic.

Data flow:
  1. data/nse_history.csv.gz — local history store (symbol,date,open,high,low,
     close,volume). Synced incrementally from the mirror (missing days only).
  2. `screen` — TWO passes:
       Pass 1: compute_metrics() (imported from yfinance_backend — single
               source of mathematical truth) on EOD data for the whole
               universe. Rank by signalScore, take the top slice.
       Pass 2: IF the store's last EOD day is older than today, fetch LIVE
               prices for just that top slice (raw Yahoo chart API, ≤25s
               wall-clock, best-effort), append a synthetic today-candle and
               recompute + re-rank the slice. Live data where it's visible,
               without ever making 750 Yahoo requests.
     If the live fetch fails entirely, the Pass-1 EOD result is returned —
     the screen can never hang or fail because of Yahoo.
  3. `stops` — same stop math as yfinance_backend cmd_stops, from the local
     store + live overlay for the held symbols (tiny set).
  4. `sync` [max_days] — (re)build history; safe to run any time.
  5. `status` — store freshness (for route logging).

Usage:
  python3 scripts/nse_backend.py screen 50 '{"rsi_min":50,"mcap_min_cr":200,"vol_min":20000}'
  python3 scripts/nse_backend.py stops '[{"symbol":"HONASA","entryPrice":500,"shares":10,"rupees":5000,"sector":"FMCG"}]'
  python3 scripts/nse_backend.py sync
"""
import sys, json, os, gzip, io, csv, re
import pandas as pd
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from yfinance_backend import compute_metrics, compute_bear_metrics, _compute_pullback_bridge, _lookup_csv, _fuzzy_match_csv  # identical math as the Yahoo backend

# Project root = parent of the scripts/ dir (works in the sandbox AND on the
# cloud where the app root is /app, not /home/z/my-project). Hardcoding the
# sandbox path made every cloud scan die with "no NSE history" even though the
# 14MB store was sitting right there in /app/data — the root cause of the
# "Live scan failed … still showing the snapshot" error on the published site.
BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HISTORY_PATH = os.path.join(BASE, "data", "nse_history.csv.gz")
MIRROR_RAW = "https://raw.githubusercontent.com/Chaudharyrohit2506/Bhavcopy/main/data/raw"
MIRROR_DIR_API = "https://api.github.com/repos/Chaudharyrohit2506/Bhavcopy/contents/data/raw"
HIST_COLS = ["symbol", "date", "open", "high", "low", "close", "volume"]


# ----------------------------------------------------------------------------
# History store
# ----------------------------------------------------------------------------
def _http_get(url, timeout=30):
    import urllib.request
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def _fetch_day(day: str):
    """Fetch one bhavcopy day-CSV from the mirror → DataFrame[hist cols] or None."""
    try:
        raw = _http_get(f"{MIRROR_RAW}/{day}.csv", timeout=30)
    except Exception:
        return None
    df = pd.read_csv(io.BytesIO(raw))
    df.columns = [c.strip() for c in df.columns]
    if "SYMBOL" not in df.columns:
        return None
    if "SERIES" in df.columns:
        df = df[df["SERIES"].astype(str).str.strip() == "EQ"]
    out = pd.DataFrame({
        "symbol": df["SYMBOL"].astype(str).str.strip(),
        "date": pd.to_datetime(df["DATE1"].astype(str).str.strip(), format="%d-%b-%Y", errors="coerce"),
        "open": pd.to_numeric(df["OPEN_PRICE"], errors="coerce"),
        "high": pd.to_numeric(df["HIGH_PRICE"], errors="coerce"),
        "low": pd.to_numeric(df["LOW_PRICE"], errors="coerce"),
        "close": pd.to_numeric(df["CLOSE_PRICE"], errors="coerce"),
        "volume": pd.to_numeric(df["TTL_TRD_QNTY"], errors="coerce"),
    })
    out = out.dropna(subset=["date", "close"])
    out["date"] = out["date"].dt.strftime("%Y-%m-%d")
    return out if len(out) else None


_MIRROR_LISTING_CACHE = {"days": None, "ts": 0.0}

def _mirror_days() -> set:
    """{'YYYY-MM-DD', ...} for all bhavcopy day-CSVs in the mirror (1 API call).

    Cached for 30 min: the GitHub contents API is rate-limited (403) and a
    failed listing falls back to weekday-probing raw URLs, which is fine —
    but don't burn quota on every screen call."""
    import time as _t
    if _MIRROR_LISTING_CACHE["days"] is not None and _t.time() - _MIRROR_LISTING_CACHE["ts"] < 1800:
        return _MIRROR_LISTING_CACHE["days"]
    import urllib.request, json as _json
    req = urllib.request.Request(MIRROR_DIR_API, headers={
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/vnd.github+json",
        **({"Authorization": f"token {os.environ['GH_TOKEN']}"} if os.environ.get("GH_TOKEN") else {}),
    })
    with urllib.request.urlopen(req, timeout=40) as r:
        entries = _json.loads(r.read().decode())
    days = {e["name"][:-4] for e in entries
            if e.get("type") == "file" and re.fullmatch(r"\d{4}-\d{2}-\d{2}\.csv", e["name"])}
    _MIRROR_LISTING_CACHE.update(days=days, ts=_t.time())
    return days


def _weekdays_since(start: str, today) -> list:
    """Weekdays since `start` — superset of NSE trading days (missing mirror
    file = holiday/weekend, simply skipped)."""
    d = pd.Timestamp(start)
    days = []
    while d <= today:
        if d.weekday() < 5:
            days.append(d.strftime("%Y-%m-%d"))
        d += pd.Timedelta(days=1)
    return days


def sync_history(max_days: int = 500, verbose: bool = True):
    """Incrementally append missing bhavcopy days to the history store.

    Refetches the last 3 local days too so revised bhavcopies overwrite bad
    rows (keep='last' on (symbol,date))."""
    today = pd.Timestamp.now(tz="Asia/Kolkata").normalize().tz_localize(None)
    if os.path.exists(HISTORY_PATH):
        hist = pd.read_csv(HISTORY_PATH, dtype={"symbol": str})
        have = set(hist["date"].unique())
        start = min(have) if have else "2025-06-04"
    else:
        hist = pd.DataFrame(columns=HIST_COLS)
        have = set()
        start = "2025-06-04"

    # Trading days = weekdays since start (superset; missing mirror file =
    # holiday → _fetch_day returns None → skipped). Only consult the API
    # listing when we already have local history (cheap freshness check); the
    # initial bootstrap probes raw URLs directly instead (no API rate limit).
    if have:
        try:
            mirror = _mirror_days()
        except Exception as e:
            print(f"[nse] mirror listing failed (continuing with weekday probe): {e}", file=sys.stderr)
            mirror = set()
        target = [d for d in _weekdays_since(start, today) if (d in mirror if mirror else True)]
    else:
        mirror = set()
        target = _weekdays_since(start, today)

    refresh = sorted(set(target) & have)[-3:] if have else []
    todo = [d for d in sorted(target) if d not in have] + [d for d in refresh]
    todo = todo[-max_days:]
    if verbose:
        print(f"[nse] history: {len(have)} days local, {len(target)} on mirror, fetching {len(todo)}", file=sys.stderr)

    frames = [hist] if not hist.empty else []
    fetched = 0
    import time as _t
    for d in todo:
        day_df = _fetch_day(d)
        if day_df is None:
            continue
        frames.append(day_df)
        fetched += 1
        _t.sleep(0.15)  # gentle on raw.githubusercontent

    if fetched == 0:
        if verbose:
            print("[nse] store already current", file=sys.stderr)
        return HISTORY_PATH if not hist.empty else None

    new = pd.concat(frames, ignore_index=True)
    new = new.drop_duplicates(subset=["symbol", "date"], keep="last")
    new = new.sort_values(["symbol", "date"]).reset_index(drop=True)
    tmp = HISTORY_PATH + ".tmp"
    with gzip.open(tmp, "wt", newline="") as f:
        new.to_csv(f, index=False)
    os.replace(tmp, HISTORY_PATH)
    if verbose:
        print(f"[nse] store updated: {len(new)} rows, {new['date'].nunique()} days "
              f"({new['date'].min()} → {new['date'].max()})", file=sys.stderr)
    return HISTORY_PATH


def _load_history() -> pd.DataFrame:
    if not os.path.exists(HISTORY_PATH):
        return pd.DataFrame(columns=HIST_COLS)
    df = pd.read_csv(HISTORY_PATH, dtype={"symbol": str})
    df["date"] = pd.to_datetime(df["date"])
    return df


# ----------------------------------------------------------------------------
# Live overlay (bounded + best-effort; NEVER fails the screen)
# ----------------------------------------------------------------------------
def _live_prices(symbols: list, budget_s: int = 25) -> dict:
    """Live LTP via raw Yahoo chart API. Hard wall-clock budget: on timeout we
    cancel pending futures and return what we have. Any error → partial/empty."""
    from concurrent.futures import ThreadPoolExecutor, as_completed
    import urllib.request, urllib.parse, time as _t

    def one(sym):
        u = ("https://query1.finance.yahoo.com/v8/finance/chart/"
             f"{urllib.parse.quote(sym)}.NS?range=1d&interval=1d")
        req = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})
        try:
            with urllib.request.urlopen(req, timeout=4) as r:
                d = json.loads(r.read().decode())
            m = d["chart"]["result"][0]
            p = m.get("meta", {}).get("regularMarketPrice")
            return sym, (float(p) if p and p > 0 else None)
        except Exception:
            return sym, None

    got, t0 = {}, _t.time()
    ex = ThreadPoolExecutor(max_workers=10)
    futs = {ex.submit(one, s): s for s in symbols[:60]}
    try:
        for f in as_completed(futs):
            if _t.time() - t0 > budget_s:
                break
            s, p = f.result()
            if p is not None:
                got[s] = p
    except Exception:
        pass
    finally:
        ex.shutdown(wait=False, cancel_futures=True)
    return got


def _with_synthetic_today(df: pd.DataFrame, price: float, today_ts) -> pd.DataFrame:
    """Append a synthetic today-candle at `price` (Volume NaN → excluded from
    volume stats by compute_metrics' dropna, so avgVolume30d/VSA stay honest)."""
    row = pd.DataFrame(
        {"Open": [price], "High": [price], "Low": [price],
         "Close": [price], "Volume": [np.nan]},
        index=[today_ts])
    return pd.concat([df, row])


# ----------------------------------------------------------------------------
# universe / mcap lookup (same CSV the Yahoo backend uses)
# ----------------------------------------------------------------------------
def _mcap_lookup() -> dict:
    # Nifty 750 total market is the tracked universe (the 500 file exists as a
    # fallback for the intraday scanner, but screen/shorts/breadth stay on 750).
    p = os.path.join(BASE, "data", "nifty750.csv")
    lookup = {}
    if os.path.exists(p):
        with open(p, "r", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                sym = (row.get("Symbol") or "").strip()
                if not sym:
                    continue
                mc_raw = (row.get("Market Capital (? Cr)") or "").replace("?", "").replace(",", "").replace("₹", "").strip()
                try:
                    mc = float(mc_raw)
                except (TypeError, ValueError):
                    mc = 0
                sector = (row.get("Industry") or "—").strip()
                lookup[sym] = {
                    "marketCapCr": mc,
                    "sector": sector,
                    "longName": (row.get("Company Name") or sym).strip(),
                    "industry": sector,
                }
    return lookup


def _pass_tech(metrics, rsi_min, vol_min):
    return [m for m in metrics
            if m["currentPrice"] > m["dma200"]
            and m["currentPrice"] > m["dma50"]
            and m["dma50"] > m["dma200"]
            and m["rsi14"] > rsi_min
            and m["avgVolume30d"] > vol_min
            and m["ret6mPct"] is not None]


# ----------------------------------------------------------------------------
# screen (two-pass: EOD rank → live overlay on the top slice)
# ----------------------------------------------------------------------------
def cmd_screen(top_n: int = 10, filters: dict | None = None):
    f = filters or {}
    rsi_min = float(f.get("rsi_min", 50))
    mcap_min_cr = float(f.get("mcap_min_cr", 200))
    vol_min = float(f.get("vol_min", 20000))

    hist = _load_history()
    if hist.empty:
        print(json.dumps({"error": "no NSE history — run: python3 scripts/nse_backend.py sync"}))
        return

    today_ts = pd.Timestamp.now(tz="Asia/Kolkata").normalize().tz_localize(None)
    last_day = hist["date"].max()
    need_live = last_day < today_ts

    candles = {}
    for sym, g in hist.groupby("symbol"):
        g = g.sort_values("date")
        candles[sym] = pd.DataFrame({
            "Open": g["open"].to_numpy(),
            "High": g["high"].to_numpy(),
            "Low": g["low"].to_numpy(),
            "Close": g["close"].to_numpy(),
            "Volume": g["volume"].to_numpy(),
        }, index=pd.DatetimeIndex(g["date"].to_numpy()))

    lookup = _mcap_lookup()
    universe = [s for s in lookup if s in candles]

    # ---- Pass 1: EOD metrics for the whole universe, rank, keep top slice ----
    metrics = []
    for sym in universe:
        m = compute_metrics(sym, candles[sym])
        if m:
            metrics.append(m)
    passed_tech = _pass_tech(metrics, rsi_min, vol_min)
    ranked = []
    for m in passed_tech:
        c = lookup.get(m["symbol"])
        if not c or c["marketCapCr"] <= mcap_min_cr:
            continue
        ranked.append({**m, "longName": c["longName"], "sector": c["sector"],
                       "industry": c["industry"], "marketCapCr": c["marketCapCr"]})
    ranked.sort(key=lambda x: x.get("signalScore", 0), reverse=True)
    out = ranked[:top_n]

    # ---- Pass 2: live overlay on the top slice only ----
    overlay_used, live_count = False, 0
    if need_live and out:
        live = _live_prices([s["symbol"] for s in out], budget_s=25)
        if live:
            overlay_used, live_count = True, len(live)
            recompute = []
            for s in out:
                sym = s["symbol"]
                if sym not in live:
                    recompute.append(s)  # keep EOD row as-is
                    continue
                m2 = compute_metrics(sym, _with_synthetic_today(candles[sym], live[sym], today_ts))
                if m2:
                    recompute.append({**s, **m2})
                else:
                    recompute.append(s)
            recompute.sort(key=lambda x: x.get("signalScore", 0), reverse=True)
            for i, s in enumerate(recompute):
                s["rank"] = i + 1
            out = recompute
            print(f"[nse] live overlay: {live_count}/{len(out)} top-slice symbols", file=sys.stderr)

    # persistence contract shared with the Yahoo backend (refresh-prices reads this)
    try:
        _prices = {m["symbol"]: {"price": float(m["currentPrice"]), "date": str(m.get("lastDate", ""))}
                   for m in out if m.get("currentPrice")}
        if _prices:
            with open(os.path.join(BASE, "data", "latest_prices.json"), "w") as pf:
                json.dump({"prices": _prices, "updatedAt": pd.Timestamp.now(tz="UTC").isoformat(),
                           "count": len(_prices)}, pf)
    except Exception:
        pass

    print(json.dumps({
        "universeSize": len(universe),
        "passedData": len(metrics),
        "passedTech": len(passed_tech),
        "passedMc": len(ranked),
        "top10": out,
        "runAt": pd.Timestamp.now(tz="UTC").isoformat(),
        "backend": "nse",
        "eodDate": str(last_day)[:10],
        "liveOverlay": overlay_used,
        "liveCount": live_count,
    }, default=str))


# ----------------------------------------------------------------------------
# stops (same math as yfinance_backend cmd_stops + live overlay)
# ----------------------------------------------------------------------------
def cmd_stops(payload):
    hist = _load_history()
    if hist.empty:
        print(json.dumps({"error": "no NSE history — run: python3 scripts/nse_backend.py sync"}))
        return
    today_ts = pd.Timestamp.now(tz="Asia/Kolkata").normalize().tz_localize(None)
    syms = [p["symbol"] for p in payload]
    sub = hist[hist["symbol"].isin(syms)]

    live = {}
    if len(sub) and sub["date"].max() < today_ts:
        live = _live_prices(syms, budget_s=15)

    results = []
    for p in payload:
        sym = p["symbol"]
        g = sub[sub["symbol"] == sym].sort_values("date")
        if len(g) < 50:
            continue
        close = g["close"].reset_index(drop=True)
        if sym in live:
            close = pd.concat([close, pd.Series([live[sym]])], ignore_index=True)
        current = float(close.iloc[-1])
        dma50 = float(close.tail(50).mean())
        peak = float(close.max())
        hard_stop = p["entryPrice"] * 0.92
        trailing = peak * 0.85
        trend_stop = dma50
        active = max(hard_stop, trailing, trend_stop)
        status = "HOLD"
        reasons = []
        if current < dma50:
            status = "EXIT"; reasons.append(f"Below 50 DMA (₹{dma50:.2f})")
        if current <= hard_stop:
            status = "EXIT"; reasons.append(f"Hard stop hit (₹{hard_stop:.2f})")
        if current <= trailing:
            status = "EXIT"; reasons.append(f"Trailing stop hit (₹{trailing:.2f})")
        if status != "EXIT":
            gaps = [
                ((current - trend_stop) / current, "Near 50 DMA"),
                ((current - hard_stop) / current, "Near hard stop"),
                ((current - trailing) / current, "Near trailing stop"),
            ]
            for gg, label in gaps:
                if gg < 0.02:
                    status = "WATCH"; reasons.append(f"{label} ({gg*100:+.1f}%)")
        pnl_pct = (current / p["entryPrice"] - 1) * 100
        pnl_rupees = (current - p["entryPrice"]) * p["shares"]
        results.append({
            "symbol": sym,
            "sector": p["sector"],
            "entryPrice": p["entryPrice"],
            "currentPrice": current,
            "dma50": dma50,
            "peakSinceEntry": peak,
            "hardStop": hard_stop,
            "trailingStop": trailing,
            "trendStop": trend_stop,
            "activeStop": active,
            "pnlPct": pnl_pct,
            "pnlRupees": pnl_rupees,
            "shares": p["shares"],
            "rupees": p["rupees"],
            "status": status,
            "reasons": "; ".join(reasons),
            "backend": "nse",
        })
    print(json.dumps({
        "stops": results,
        "runAt": pd.Timestamp.now(tz="UTC").isoformat(),
        "backend": "nse",
    }, default=str))


def cmd_prices(argv):
    """prices SYM1,SYM2,... — LTP for position refresh.
    EOD close from the bhavcopy store, overlaid with live prices when reachable
    (bounded 15s, best-effort). Falls back to EOD close for any symbol the
    live pass misses. Output: {"prices": {sym: price}, "source": "nse", ...}"""
    if len(argv) < 3:
        print(json.dumps({"error": "prices needs a symbol list"}))
        return
    syms = [s.strip() for s in argv[2].split(",") if s.strip()]
    hist = _load_history()
    eod = {}
    for sym in syms:
        g = hist[hist["symbol"] == sym] if not hist.empty else pd.DataFrame()
        if len(g):
            eod[sym] = float(g.sort_values("date")["close"].iloc[-1])
    live = _live_prices(syms, budget_s=15) if syms else {}
    prices = {}
    for sym in syms:
        if sym in live:
            prices[sym] = live[sym]
        elif sym in eod:
            prices[sym] = eod[sym]
    print(json.dumps({
        "prices": prices,
        "liveCount": len(live),
        "eodCount": sum(1 for s in syms if s in eod and s not in live),
        "source": "nse",
        "refreshedAt": pd.Timestamp.now(tz="UTC").isoformat(),
    }))


def cmd_sparklines(argv):
    """sparklines SYM1,SYM2,... — last 30 EOD closes per symbol for the mini
    charts. Reads ONLY the local bhavcopy store (no network, no Yahoo)."""
    if len(argv) < 3:
        print(json.dumps({"error": "sparklines needs a symbol list"}))
        return
    syms = [s.strip().upper() for s in argv[2].split(",") if s.strip()]
    hist = _load_history()
    out = {}
    if not hist.empty:
        # one pass over the whole store, grouped by symbol — cheaper than a
        # per-symbol filter over ~914k rows
        sub = hist[hist["symbol"].isin(syms)]
        for sym, g in sub.groupby("symbol"):
            closes = g.sort_values("date")["close"].tail(30).tolist()
            if len(closes) > 5:
                out[sym] = [float(c) for c in closes]
    # Live overlay: while today's session runs (its bhavcopy only lands after
    # close), append the live LTP as the last point so the sparkline ends at
    # the same price the row displays. Best-effort, bounded 15s — on failure
    # the sparkline simply ends at yesterday's EOD close.
    from datetime import datetime, timezone, timedelta
    ist_today = datetime.now(timezone(timedelta(hours=5, minutes=30))).strftime("%Y-%m-%d")
    store_last = str(hist["date"].max())[:10] if not hist.empty else None
    if store_last and store_last < ist_today and out:
        live = _live_prices(sorted(out.keys()), budget_s=15)
        for sym, ltp in live.items():
            if ltp and sym in out:
                out[sym] = (out[sym] + [float(ltp)])[-30:]
    print(json.dumps({
        "sparklines": out,
        "source": "nse",
        "storeLast": store_last,
        "refreshedAt": pd.Timestamp.now(tz="UTC").isoformat(),
    }))


def cmd_nifty():
    """NIFTY index candles + market breadth for /api/regime.
    Index: one ^NSEI chart call (the EQ bhavcopy store carries stocks only and
    the mirror has no index files — verified 404). Breadth: % of store symbols
    above their 50-DMA, computed from the LOCAL store — replaces the old
    47-ticker yfinance breadth download. Live index LTP overlaid best-effort."""
    import urllib.request, urllib.parse
    u = "https://query1.finance.yahoo.com/v8/finance/chart/%5ENSEI?range=1y&interval=1d"
    req = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            d = json.loads(r.read().decode())
        m = d["chart"]["result"][0]
        ts = m.get("timestamp") or []
        q = (m.get("indicators") or {}).get("quote") or [{}]
        q = q[0] if isinstance(q, list) else q
        candles = []
        for i in range(len(ts)):
            o, h, l, c = q.get("open", [None]*len(ts))[i], q.get("high", [None]*len(ts))[i], \
                         q.get("low", [None]*len(ts))[i], q.get("close", [None]*len(ts))[i]
            if c is None:
                continue
            candles.append({
                "timestamp": int(ts[i]),
                "open": float(o if o is not None else c),
                "high": float(h if h is not None else c),
                "low": float(l if l is not None else c),
                "close": float(c),
                "volume": float((m.get("indicators", {}).get("quote", [{}])[0].get("volume", [0]*len(ts))[i] or 0)),
            })
        if len(candles) < 220:
            print(json.dumps({"error": f"NIFTY chart too short: {len(candles)} candles"}))
            return
        # Live LTP for the last candle (during market hours Yahoo's chart is
        # delayed ~15min for NSE; still better than yesterday's close).
        ltp = m.get("meta", {}).get("regularMarketPrice")
        if ltp and candles and ts and candles[-1]["timestamp"] == ts[-1]:
            candles[-1]["close"] = float(ltp)
    except Exception as e:
        print(json.dumps({"error": f"NIFTY chart fetch failed: {e}"}))
        return

    # Breadth from the LOCAL store: % of symbols whose latest close is above
    # their 50-DMA. Covers the whole universe (~2000 symbols), not a 47-stock
    # sample, and costs zero network calls.
    hist = _load_history()
    advancing = total = 0
    if not hist.empty:
        import numpy as np
        h = hist.sort_values(["symbol", "date"])
        # one groupby pass: symbol is "advancing" iff its latest close is above
        # the mean of its last 50 EOD closes (needs >=50 days of history)
        counts = h.groupby("symbol")["close"].apply(
            lambda s: len(s) >= 50 and float(s.values[-1]) > float(np.mean(s.values[-50:])))
        advancing = int(counts.sum())
        total = int(counts.size)
    print(json.dumps({
        "nifty_candles": candles,
        "breadth": {"advancing": advancing, "total": total,
                    "pct": (advancing / total * 100) if total > 0 else 50.0},
        "breadthSource": "nse-store",
    }, default=str))


def cmd_status():
    hist = _load_history()
    if hist.empty:
        print(json.dumps({"backend": "nse", "error": "no history"}))
        return
    print(json.dumps({
        "backend": "nse",
        "rows": int(len(hist)),
        "days": int(hist["date"].nunique()),
        "first": str(hist["date"].min())[:10],
        "last": str(hist["date"].max())[:10],
    }))


def cmd_analyze(symbol: str):
    """NSE-primary single-stock analyze — same payload as the Yahoo backend's
    cmd_analyze: shared compute_metrics (indicators + setup + trade plan) plus
    the Pullback Bridge, computed from the LOCAL bhavcopy store with a live
    LTP overlay during market hours. Yahoo only needed for store misses."""
    sym_clean = (symbol or "").upper().replace(".NS", "").strip()
    if not sym_clean:
        print(json.dumps({"error": "Symbol is required"}))
        return

    hist = _load_history()
    g = hist[hist["symbol"] == sym_clean].sort_values("date") if not hist.empty else pd.DataFrame()
    if len(g) < 220:
        err = (f"Could not fetch data for {sym_clean} (got {len(g)} rows). "
               "This usually means the symbol doesn't exist on NSE or has insufficient history.")
        print(json.dumps({"error": err, "query": sym_clean,
                          "suggestions": _fuzzy_match_csv(sym_clean, limit=5)}))
        return

    # Same candle shape cmd_screen feeds compute_metrics
    today_ts = pd.Timestamp.now(tz="Asia/Kolkata").normalize().tz_localize(None)
    candles = pd.DataFrame({
        "Open": g["open"].to_numpy(),
        "High": g["high"].to_numpy(),
        "Low": g["low"].to_numpy(),
        "Close": g["close"].to_numpy(),
        "Volume": g["volume"].to_numpy(),
    }, index=pd.DatetimeIndex(g["date"].to_numpy()))

    # Live overlay so today's session shows up (same rule as the screen)
    if g["date"].max() < today_ts:
        try:
            live = _live_prices([sym_clean], budget_s=10)
            if live.get(sym_clean):
                candles = _with_synthetic_today(candles, live[sym_clean], today_ts)
        except Exception:
            pass  # overlay is best-effort; EOD data still analyzes fine

    m = compute_metrics(sym_clean, candles)
    if not m:
        print(json.dumps({"error": f"Could not compute indicators for {sym_clean}"}))
        return

    # Pullback Bridge off the same candles (store has ~18 monthly candles —
    # enough for the 15-candle monthly RSI the Yahoo path wants). The live
    # synthetic candle carries NaN volume (compute_metrics drops it); zero-fill
    # for the bridge so close/volume lengths match — a 0-volume candle can't
    # win the highest-volume anchor-candle pick, so the bridge stays honest.
    try:
        bridge_df = candles
        if bridge_df["Volume"].isna().any():
            bridge_df = bridge_df.copy()
            bridge_df["Volume"] = bridge_df["Volume"].fillna(0)
        pullback_bridge = _compute_pullback_bridge(bridge_df)
    except Exception:
        pullback_bridge = None

    csv_info = _lookup_csv(sym_clean)
    if not csv_info:
        lookup = _mcap_lookup()
        csv_info = lookup.get(sym_clean, {})
    result = {**m, **{
        "symbol": sym_clean,
        "longName": csv_info.get("longName", sym_clean),
        "sector": csv_info.get("sector", "—"),
        "industry": csv_info.get("industry", "—"),
        "marketCapCr": csv_info.get("marketCapCr", 0),
        "pullbackBridge": pullback_bridge,
        "dataSource": "nse",
    }}
    print(json.dumps(result, default=str))


def _fo_symbols() -> set:
    """NSE F&O tradable stock symbols, cached 7 days in data/fo_lots.json.
    Primary source: Dhan's public scrip master (no auth, daily-updated) — the
    NSE FUTSTK (single-stock futures) contracts ARE the F&O stock universe.
    Secondary: NSE's official fo_mktlots.csv (blocks scripted requests with 403,
    kept as a fallback). Final fallback: the stale cache, so an old list beats
    no list. Context: NSE cash shorts are intraday-only; overnight short
    exposure requires F&O (or SLB), so this set = what can be shorted overnight."""
    cache_path = os.path.join(BASE, "data", "fo_lots.json")

    def _from_cache() -> set:
        try:
            with open(cache_path) as f:
                d = json.load(f)
            return set(d.get("symbols", []))
        except Exception:
            return set()

    try:
        if os.path.exists(cache_path):
            with open(cache_path) as f:
                d = json.load(f)
            if (pd.Timestamp.now() - pd.Timestamp(d["fetchedAt"])).days < 7:
                return set(d.get("symbols", []))
    except Exception:
        pass
    # ---- primary: Dhan scrip master (29 MB CSV, stream-parse FUTSTK rows) ----
    try:
        import csv as _csv, io as _io, re as _re
        text = _http_get("https://images.dhan.co/api-data/api-scrip-master.csv", timeout=90).decode("utf-8", "replace")
        syms = set()
        for row in _csv.DictReader(_io.StringIO(text)):
            if row.get("SEM_EXM_EXCH_ID") != "NSE" or row.get("SEM_INSTRUMENT_NAME") != "FUTSTK":
                continue
            ts = (row.get("SEM_TRADING_SYMBOL") or "").strip().upper()
            if not ts or "NSETEST" in ts:  # exchange test contracts, not real stocks
                continue
            body = ts[:-4] if ts.endswith("-FUT") else ts
            # drop the trailing expiry segment ("-28Dec2026") — keeps M&M / BAJAJ-AUTO intact
            parts = body.rsplit("-", 1)
            underlying = parts[0] if len(parts) > 1 and _re.search(r"\d", parts[1]) and _re.search(r"[A-Z]", parts[1]) else body
            syms.add(underlying)
        if len(syms) >= 100:  # sanity: the NSE F&O stock universe is ~200+
            with open(cache_path, "w") as f:
                json.dump({"fetchedAt": pd.Timestamp.now().isoformat(),
                           "source": "dhan-scrip-master (NSE FUTSTK contracts)",
                           "symbols": sorted(syms)}, f)
            return syms
        print(f"[nse] Dhan scrip master returned only {len(syms)} F&O symbols — ignoring", file=sys.stderr)
    except Exception as e:
        print(f"[nse] F&O list via Dhan failed (best-effort): {e}", file=sys.stderr)
    # ---- secondary: NSE archives (usually 403 for scripts) ----
    try:
        url = "https://nsearchives.nseindia.com/content/fo/fo_mktlots.csv"
        text = _http_get(url, timeout=10).decode("utf-8", "replace")
        import csv as _csv, io
        rows = list(_csv.DictReader(io.StringIO(text)))
        syms = sorted({(r.get("SYMBOL") or "").strip().upper() for r in rows if r.get("SYMBOL")})
        if syms:
            with open(cache_path, "w") as f:
                json.dump({"fetchedAt": pd.Timestamp.now().isoformat(), "symbols": syms}, f)
            return set(syms)
    except Exception as e:
        print(f"[nse] F&O list fetch failed (best-effort): {e}", file=sys.stderr)
    # ---- final fallback: stale cache beats no list ----
    stale = _from_cache()
    if stale:
        print(f"[nse] F&O list fetch failed — using stale cache ({len(stale)} symbols)", file=sys.stderr)
    return stale


def cmd_shorts(top_n: int = 15, filters: dict | None = None):
    """Breakdown / short-candidates screen — the mirror of cmd_screen.
    Pass 1: compute_bear_metrics over the whole universe from the LOCAL store,
    rank by shortScore, keep the top slice. Pass 2: live LTP overlay on that
    slice (market hours), recompute, re-rank."""
    f = filters or {}
    rsi_max = float(f.get("rsi_max", 50))
    mcap_min_cr = float(f.get("mcap_min_cr", 200))
    vol_min = float(f.get("vol_min", 20000))
    fno_only = bool(f.get("fno_only", False))

    hist = _load_history()
    if hist.empty:
        print(json.dumps({"error": "no NSE history — run: python3 scripts/nse_backend.py sync"}))
        return

    today_ts = pd.Timestamp.now(tz="Asia/Kolkata").normalize().tz_localize(None)
    last_day = hist["date"].max()
    need_live = last_day < today_ts

    candles = {}
    for sym, g in hist.groupby("symbol"):
        g = g.sort_values("date")
        candles[sym] = pd.DataFrame({
            "Open": g["open"].to_numpy(),
            "High": g["high"].to_numpy(),
            "Low": g["low"].to_numpy(),
            "Close": g["close"].to_numpy(),
            "Volume": g["volume"].to_numpy(),
        }, index=pd.DatetimeIndex(g["date"].to_numpy()))

    lookup = _mcap_lookup()
    universe = [s for s in lookup if s in candles]
    fo = _fo_symbols()

    # ---- Pass 1: bear metrics for the universe, rank by shortScore ----
    rows = []
    for sym in universe:
        m = compute_bear_metrics(sym, candles[sym])
        if m:
            rows.append(m)
    passed_weak = [m for m in rows if m["rsi14"] <= rsi_max and m["avgVolume30d"] >= vol_min]
    ranked = []
    for m in passed_weak:
        c = lookup.get(m["symbol"])
        if not c or c["marketCapCr"] < mcap_min_cr:
            continue
        ranked.append({**m, "longName": c["longName"], "sector": c["sector"],
                       "industry": c["industry"], "marketCapCr": c["marketCapCr"],
                       # None when the F&O list couldn't be fetched — the UI shows
                       # "—" instead of a false "cash-only" claim
                       "fno": (m["symbol"] in fo) if fo else None})
    ranked.sort(key=lambda x: x.get("shortScore", 0), reverse=True)
    # F&O-only filter: keep just the stocks with live single-stock futures —
    # the only cash names that can be shorted overnight (F&O/SLB).
    fno_warning = None
    filtered = ranked
    if fno_only:
        if fo:
            filtered = [s for s in ranked if s.get("fno")]
        else:
            fno_warning = "F&O list unavailable — showing all weak candidates (verify tradability before shorting)"
    out = filtered[:top_n]
    for i, s in enumerate(out):
        s["rank"] = i + 1

    # ---- Pass 2: live overlay on the top slice only ----
    if need_live and out:
        live = _live_prices([s["symbol"] for s in out], budget_s=25)
        if live:
            recompute = []
            for s in out:
                sym = s["symbol"]
                p = live.get(sym)
                if not p:
                    recompute.append(s)  # keep EOD row as-is
                    continue
                m2 = compute_bear_metrics(sym, _with_synthetic_today(candles[sym], p, today_ts))
                if m2:
                    recompute.append({**s, **m2})  # refresh live fields, keep enrichment
                else:
                    recompute.append(s)
            recompute.sort(key=lambda x: x.get("shortScore", 0), reverse=True)
            for i, s in enumerate(recompute):
                s["rank"] = i + 1
            out = recompute
            print(f"[nse] live overlay (shorts): {sum(1 for s in out if s.get('lastDate') == str(today_ts)[:10])}/{len(out)} top-slice symbols", file=sys.stderr)

    print(json.dumps({
        "universeSize": len(universe),
        "passedData": len(rows),
        "passedWeak": len(passed_weak),
        "passedMc": len(ranked),
        "passedFno": len(filtered),
        "fnoOnly": fno_only,
        "fnoWarning": fno_warning,
        "top10": out,
        "runAt": pd.Timestamp.now(tz="UTC").isoformat(),
        "storeLast": str(last_day)[:10],
        "mode": "breakdown",
        "backend": "nse",
    }, default=str))


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "screen"
    if cmd == "sync":
        sync_history(max_days=int(sys.argv[2]) if len(sys.argv) > 2 else 500)
    elif cmd == "status":
        cmd_status()
    elif cmd == "screen":
        # incremental freshen (usually 0-1 files) before screening
        try:
            sync_history(max_days=10, verbose=False)
        except Exception as e:
            print(f"[nse] presync skipped: {e}", file=sys.stderr)
        top_n = int(sys.argv[2]) if len(sys.argv) > 2 else 10
        top_n = max(1, min(50, top_n))
        filters = json.loads(sys.argv[3]) if len(sys.argv) > 3 else None
        cmd_screen(top_n, filters)
    elif cmd == "stops":
        cmd_stops(json.loads(sys.argv[2]))
    elif cmd == "prices":
        cmd_prices(sys.argv)
    elif cmd == "sparklines":
        cmd_sparklines(sys.argv)
    elif cmd == "nifty":
        cmd_nifty()
    elif cmd == "analyze":
        cmd_analyze(sys.argv[2] if len(sys.argv) > 2 else "")
    elif cmd == "shorts":
        # incremental freshen (usually 0-1 files) before screening — same as screen
        try:
            sync_history(max_days=10, verbose=False)
        except Exception as e:
            print(f"[nse] presync skipped: {e}", file=sys.stderr)
        top_n = int(sys.argv[2]) if len(sys.argv) > 2 else 15
        top_n = max(1, min(50, top_n))
        filters = json.loads(sys.argv[3]) if len(sys.argv) > 3 else None
        cmd_shorts(top_n, filters)
    else:
        print(json.dumps({"error": f"unknown command: {cmd}"}))


if __name__ == "__main__":
    main()
