#!/usr/bin/env python3
"""Fetch the official NSE Nifty 500 constituents list → data/nifty500.csv.

Primary source: NSE archives ind_nifty500list.csv (Symbol column, EQ series).
Fallback: top 500 rows of data/nifty750.csv by market-cap column (documented
approximation — the 750 CSV is not mcap-sorted, so we sort). Validates the
symbol shape so the intraday scanner can consume it directly.
"""
import csv, io, os, re, sys, urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(BASE, "data", "nifty500.csv")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"}

SOURCES = [
    "https://archives.nseindia.com/content/indices/ind_nifty500list.csv",
    "https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv",
    "https://www.niftyindices.com/IndexConstituents/ind_nifty500list.csv",
]


def try_nse(url: str):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


def parse_symbols(raw: bytes):
    text = raw.decode("utf-8-sig", errors="replace")
    rows = list(csv.reader(io.StringIO(text)))
    if not rows or len(rows) < 100:
        return None
    header = [h.strip().lower() for h in rows[0]]
    if "symbol" not in header:
        return None
    col = header.index("symbol")
    seen, syms = set(), []
    for row in rows[1:]:
        if len(row) <= col:
            continue
        s = row[col].strip().upper()
        if s and s != "NSETEST" and all(c.isalnum() or c in "&-" for c in s) and s not in seen:
            seen.add(s)
            syms.append(s)
    return syms if len(syms) >= 450 else None


def fallback_from_750():
    """Top 500 rows of data/nifty750.csv by market cap, keeping the full row
    layout (mcap/industry/ISIN) so nse_backend's _mcap_lookup can read the
    file unchanged. Approximates the NSE Nifty 500 when its archives 403."""
    path = os.path.join(BASE, "data", "nifty750.csv")
    rows = list(csv.reader(open(path, encoding="utf-8")))
    header = rows[0]
    mcap_col = next(i for i, h in enumerate(header) if "market capital" in h.lower())
    scored = []
    for row in rows[1:]:
        if len(row) <= mcap_col or len(row) < 3:
            continue
        sym = row[2].strip().upper()
        # the 750 CSV's mcap column comes mojibake'd ("?42,423.08") — keep digits/dot only
        raw = re.sub(r"[^0-9.]", "", row[mcap_col])
        try:
            mcap = float(raw)
        except ValueError:
            continue
        scored.append((mcap, row))
    scored.sort(key=lambda t: t[0], reverse=True)
    return [row for _, row in scored[:500]], header


def main():
    rows, header = None, None
    used = None
    for url in SOURCES:
        try:
            syms = parse_symbols(try_nse(url))
            used = url
            if syms:
                # official constituents file → emit Symbol-only layout
                rows, header = [[s] for s in syms], ["Symbol"]
                break
        except Exception as e:
            print(f"  {url} failed: {e}")
    if not rows:
        print("  all NSE sources failed → fallback: top-500 by mcap from nifty750.csv (full-row layout)")
        rows, header = fallback_from_750()
        used = "fallback:mcap-top500"
    with open(OUT, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(header)
        for r in rows:
            w.writerow(r)
    n = len(rows)
    print(f"wrote {n} rows → {OUT} (source: {used})")
    return 0 if n >= 450 else 1


if __name__ == "__main__":
    sys.exit(main())
