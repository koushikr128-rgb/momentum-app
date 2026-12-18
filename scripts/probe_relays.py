#!/usr/bin/env python3
"""Probe relays for NSE EOD data (run with PYTHONPATH=pylibs, CURL_CA_BUNDLE set).
1. Public CORS proxies -> NSE archives bhavcopy
2. Stooq PoW challenge -> free EOD CSVs (.IN suffix, no key)
"""
import hashlib, json, re, sys, time

sys.path.insert(0, "/home/z/my-project/pylibs")
from curl_cffi import requests as cr

IMP = "chrome131"
TARGET_CSV = "https://archives.nseindia.com/products/content/sec_bhavdata_full_17122026.csv"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

def probe(label, url, headers=None):
    try:
        r = cr.get(url, impersonate=IMP, timeout=40, headers=headers or {})
        body = r.text or ""
        ok = r.status_code == 200 and len(body) > 1000 and ("RELIANCE" in body or "Symbol" in body[:500] or "symbol" in body[:500])
        print(f"[{label}] HTTP {r.status_code} {len(body)} bytes {'✅ LOOKS LIKE DATA' if ok else ''}")
        if r.status_code == 200 and len(body) < 300:
            print("   head:", body[:200].replace("\n", " | "))
        elif ok:
            lines = body.splitlines()
            print("   head:", lines[0][:150])
            rel = [l for l in lines if l.startswith("RELIANCE") or ",RELIANCE," in l]
            print("   RELIANCE row:", (rel[0][:150] if rel else "(none)"))
        return ok
    except Exception as e:
        print(f"[{label}] ERR {repr(e)[:130]}")
        return False

print("=== 1. Public CORS proxies -> NSE bhavcopy (17 Dec, last full EOD) ===")
import urllib.parse
enc = urllib.parse.quote(TARGET_CSV, safe="")
probe("codetabs", f"https://api.codetabs.com/v1/proxy?quest={TARGET_CSV}")
probe("allorigins", f"https://api.allorigins.win/raw?url={enc}")
probe("corsproxy.io", f"https://corsproxy.io/?url={enc}")
probe("r.jina.ai", f"https://r.jina.ai/{TARGET_CSV}")

print()
print("=== 2. Stooq PoW challenge solve (free EOD, no key) ===")
try:
    s = cr.Session(impersonate=IMP)
    r = s.get("https://stooq.com/q/d/l/?s=reliance.in&i=d", timeout=30)
    m = re.search(r'const c="([^"]+)"', r.text or "")
    d_m = re.search(r'const d=(\d+),t="0"\.repeat\(d\)', r.text or "")
    if not (m and d_m):
        # maybe already solved / different challenge — check for CSV
        if r.status_code == 200 and "Date,Open" in (r.text or ""):
            print("[stooq] already CSV ✅", len(r.text), "bytes")
        else:
            print("[stooq] challenge page format changed:", (r.text or "")[:150])
    else:
        c, d = m.group(1), int(d_m.group(1))
        prefix = "0" * d
        n = 0
        enc_ = lambda x: x.encode()
        t0 = time.time()
        while True:
            h = hashlib.sha256(enc_(c + str(n))).hexdigest()
            if h.startswith(prefix):
                break
            n += 1
        print(f"  PoW solved: n={n} difficulty={d} in {time.time()-t0:.1f}s")
        v = s.post("https://stooq.com/__verify", data={"c": c, "n": str(n)},
                   headers={"Content-Type": "application/x-www-form-urlencoded"}, timeout=30)
        print("  __verify:", v.status_code)
        r2 = s.get("https://stooq.com/q/d/l/?s=reliance.in&i=d", timeout=30)
        body = r2.text or ""
        if "Date,Open" in body:
            lines = body.splitlines()
            print(f"[stooq] ✅ CSV {len(body)} bytes, {len(lines)} rows")
            print("   head:", lines[0])
            print("   tail:", lines[-1])
        else:
            print("[stooq] after verify:", r2.status_code, body[:150])
except Exception as e:
    print("[stooq] ERR", repr(e)[:200])
