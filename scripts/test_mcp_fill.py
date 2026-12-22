#!/usr/bin/env python3
"""Validate the bhavcopy MCP history fallback end-to-end:
12-month chained fetch for RELIANCE → compute_metrics; bogus symbol degrades
to None without tripping the breaker; a transport failure trips it for 5 min.
Run: /home/z/.venv/bin/python3 scripts/test_mcp_fill.py
"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import yfinance_backend as yb  # noqa: E402
import nse_mcp_client as mcp  # noqa: E402

# 1. happy path: 12-month chain → DataFrame → compute_metrics
t0 = time.time()
df = yb._mcp_history_df("RELIANCE", 12)
dt = time.time() - t0
print(f"_mcp_history_df RELIANCE 12m: {None if df is None else len(df)} rows in {dt:.1f}s")
assert df is not None and len(df) >= 220, "expected >=220 rows for a 12-month chain"
print("columns:", list(df.columns), "| index:", type(df.index).__name__)
m = yb.compute_metrics("RELIANCE", df)
assert m and m.get("currentPrice"), "compute_metrics failed on MCP-sourced df"
print("compute_metrics OK:", {k: m[k] for k in ("currentPrice", "dma50", "dma200", "rsi14")})

# 2. bogus symbol → None, breaker stays closed (a miss is not an outage)
t0 = time.time()
df2 = yb._mcp_history_df("NOTASTOCKXYZ", 12)
print(f"_mcp_history_df NOTASTOCKXYZ: {df2} in {time.time() - t0:.1f}s")
assert df2 is None
assert yb._mcp_down_until == 0.0, "breaker must NOT trip on a symbol miss"

# 3. transport failure → breaker trips; the next call is instant, offline
orig = mcp.stock_history
mcp.stock_history = lambda *a, **k: (_ for _ in ()).throw(mcp.McpError("boom: connection refused"))
t0 = time.time()
df3 = yb._mcp_history_df("RELIANCE", 12)
print(f"transport-failure call: {df3} in {time.time() - t0:.1f}s (breaker now open)")
assert df3 is None and yb._mcp_down_until > time.time()
t0 = time.time()
df4 = yb._mcp_history_df("RELIANCE", 12)
print(f"breaker-open call: {df4} in {time.time() - t0:.3f}s (no network I/O)")
assert df4 is None and time.time() - t0 < 0.05
mcp.stock_history = orig
yb._mcp_down_until = 0.0

print("test_mcp_fill OK")
