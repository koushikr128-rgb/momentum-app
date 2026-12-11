#!/usr/bin/env python3
"""Refresh the momentum screen via the deployed Render backend's /analyze endpoint.

WHY
  The deployed render_server.py /screen endpoint fetches all 750 Nifty stocks in one
  request, which exceeds Render's free-tier ~45s request timeout -> HTTP 502. But the
  per-stock /analyze endpoint (one symbol, ~10-13s) completes well within the timeout
  and returns the full compute_metrics output (momentumScore, rsi14, returns, DMAs,
  marketCapCr, avgVolume30d, sector, ...). So we call /analyze for the top-N stocks by
  market cap and assemble the screen ourselves -- no deploy change, no git push.

CONCURRENCY
  Render free gunicorn is `gunicorn -w 1` (1 sync worker) -> requests queue. With
  max_workers=3, the 3rd in-flight request waits ~2*13s=26s + 13s processing = ~39s,
  under the 45s proxy timeout. We use a 40s per-request client timeout so a stuck
  request is abandoned (skipped) rather than blocking a slot.

USAGE
  RENDER_URL=https://momentum-python-backend.onrender.com python3 scripts/refresh_screen_render.py
  # --limit 100 (top-N by mcap, default 100)  --workers 3 (concurrency, default 3)
"""
import sys, os, json, csv, time, argparse, urllib.request, urllib.error, datetime as dt
from concurrent.futures import ThreadPoolExecutor, as_completed
import threading

ROOT = "/home/z/my-project"
UNIVERSE_CSV = os.path.join(ROOT, "data", "nifty750.csv")
OUT_PATH = os.path.join(ROOT, "data", "latest_screen.json")
DEFAULT_URL = "https://momentum-python-backend.onrender.com"
RSI_MIN, MCAP_MIN_CR, VOL_MIN = 50, 200, 20000
print_lock = threading.Lock()


def parse_mcap_cr(raw):
    if not raw:
        return 0.0
    s = str(raw).replace("\u20B9", "").replace("?", "").replace(",", "").strip()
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


def analyze_one(symbol, render_url, timeout):
    body = json.dumps({"symbol": symbol}).encode()
    req = urllib.request.Request(render_url + "/analyze", data=body, method="POST",
                                 headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            d = json.loads(resp.read().decode("utf-8"))
        d["_ms"] = round((time.time() - t0) * 1000)
        return d
    except urllib.error.HTTPError as e:
        return {"symbol": symbol, "_error": f"HTTP {e.code}", "_ms": round((time.time() - t0) * 1000)}
    except Exception as e:
        return {"symbol": symbol, "_error": f"{type(e).__name__} {str(e)[:50]}", "_ms": round((time.time() - t0) * 1000)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=100)
    ap.add_argument("--delay", type=float, default=2.0, help="seconds between requests (avoid edge rate-limit)")
    ap.add_argument("--url", default=os.environ.get("RENDER_URL", DEFAULT_URL))
    ap.add_argument("--timeout", type=int, default=40)
    args = ap.parse_args()

    universe = load_universe(args.limit)
    n = len(universe)
    print(f"Refreshing screen via Render /analyze: top-{n} by mcap, sequential, "
          f"{args.delay}s delay, {args.timeout}s per-call timeout", flush=True)
    print(f"URL: {args.url}", flush=True)

    results, errors, t0 = [], 0, time.time()
    for i, u in enumerate(universe):
        sym = u["symbol"]
        d = analyze_one(sym, args.url, args.timeout)
        if d.get("_error"):
            errors += 1
            print(f"[{i+1}/{n}] {sym}: FAIL {d['_error']} ({d['_ms']}ms)", flush=True)
            # edge rate-limit (HTTP 429) -> back off to avoid a fast-429 cascade
            if "429" in d["_error"]:
                print("  (429 -> backing off 15s)", flush=True)
                time.sleep(15)
        else:
            results.append(d)
            print(f"[{i+1}/{n}] {sym}: OK price={d.get('currentPrice',0):.2f} "
                  f"mom={d.get('momentumScore',0):.1f} rsi={d.get('rsi14',0):.0f} "
                  f"({d['_ms']}ms)", flush=True)
        time.sleep(args.delay)

    elapsed = time.time() - t0
    print(f"\nFetched {len(results)}/{n} in {elapsed:.0f}s ({errors} errors)", flush=True)

    # Apply screen filters + rank by momentumScore
    passed_data = len(results)
    passed_tech = sum(1 for r in results if (r.get("rsi14") or 0) >= RSI_MIN)
    passed_mc = sum(1 for r in results if (r.get("marketCapCr") or 0) >= MCAP_MIN_CR)
    passed = [r for r in results
              if (r.get("rsi14") or 0) >= RSI_MIN
              and (r.get("marketCapCr") or 0) >= MCAP_MIN_CR
              and (r.get("avgVolume30d") or 0) >= VOL_MIN]
    passed.sort(key=lambda r: r.get("momentumScore", 0), reverse=True)
    top10 = passed[:10]
    # strip internal keys
    for r in top10:
        r.pop("_ms", None)

    out = {
        "universeSize": n,
        "passedData": passed_data,
        "passedTech": passed_tech,
        "passedMc": passed_mc,
        "top10": top10,
        "runAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "publishedAt": dt.datetime.now(dt.timezone(dt.timedelta(hours=5, minutes=30))).isoformat(),
        "topN": 10,
        "filters": {"rsiMin": RSI_MIN, "mcapMin": MCAP_MIN_CR, "volMin": VOL_MIN},
        "backend": "render-analyze",
        "refreshStats": {"attempted": n, "succeeded": passed_data, "failed": errors},
    }
    json.dump(out, open(OUT_PATH, "w"), default=str, indent=2)
    print(f"DONE: {passed_data}/{n} fetched, {len(passed)} passed all filters, "
          f"top10 written to {OUT_PATH}", flush=True)
    if top10:
        print("Top 5:", [(r["symbol"], round(r["momentumScore"], 1)) for r in top10[:5]], flush=True)


if __name__ == "__main__":
    main()
