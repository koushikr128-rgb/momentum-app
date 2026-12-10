#!/usr/bin/env python3
"""Quick probe: does Yahoo let ANY single-stock 1y download through right now?"""
import sys, os, time
sys.path.insert(0, "/home/z/my-project/pylibs")
sys.path.insert(0, "/home/z/my-project/scripts")
import yfinance as yf

PROBE = ["RELIANCE", "TCS", "HDFCBANK", "INFY"]
ok = 0
for sym in PROBE:
    got = False
    for attempt in range(2):
        try:
            df = yf.download(f"{sym}.NS", period="1y", interval="1d",
                             progress=False, threads=False, auto_adjust=False)
            if df is not None and len(df) >= 220:
                print(f"OK   {sym}: rows={len(df)} last={df.index[-1].date()} close={float(df['Close'].iloc[-1]):.2f}", flush=True)
                ok += 1; got = True; break
        except Exception as e:
            print(f"ERR  {sym}: {type(e).__name__} {str(e)[:80]}", flush=True)
        time.sleep(3)
    if not got:
        print(f"FAIL {sym}: no data / Yahoo 429", flush=True)
    time.sleep(2)
print(f"\nPROBE RESULT: {ok}/{len(PROBE)} succeeded", flush=True)
