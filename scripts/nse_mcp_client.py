#!/usr/bin/env python3
"""Minimal stdlib-only MCP client for NSE's public MCP servers (mcp.nseindia.in).

  bhavcopy -> https://mcp.nseindia.in/bhavcopy/cm/mcp   official EOD OHLCV (25 tools)
  cmmkt    -> https://mcp.nseindia.in/cmmkt/mcp         near-live cash market (18 tools)

Both servers are stateless JSON-RPC over HTTP with no auth and no session id —
a bare tools/call POST is enough (verified live 2026-12-23 via
scripts/probe_nse_mcp.py). Replies arrive as plain JSON or as an SSE stream;
both are handled here. No third-party deps, so it runs unchanged on Render.

Used by yfinance_backend.py as an official-data source/fallback when Yahoo
rate-limits or blocks datacenter IPs. Helpers raise McpError on failure and
never swallow exceptions — callers decide how to degrade.
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

SERVERS = {
    "bhavcopy": os.environ.get("NSE_MCP_BHAVCOPY_URL", "https://mcp.nseindia.in/bhavcopy/cm/mcp"),
    "cmmkt": os.environ.get("NSE_MCP_CMMKT_URL", "https://mcp.nseindia.in/cmmkt/mcp"),
}
_HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "User-Agent": "momentum-backend/1.0",
}


class McpError(RuntimeError):
    """Any MCP transport / RPC / tool-level failure."""


def _post(url: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=_HEADERS, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raise McpError(f"HTTP {e.code} from {url}: {e.read().decode('utf-8', 'replace')[:200]}") from None
    except Exception as e:  # DNS / TLS / timeout — all degrade the same way
        raise McpError(f"{type(e).__name__}: {e}") from None
    if body.lstrip().startswith("event:") or "\ndata:" in body:  # SSE framing
        for line in body.splitlines():
            if line.startswith("data:"):
                try:
                    return json.loads(line[5:].strip())
                except json.JSONDecodeError:
                    break
        raise McpError("SSE response without a parsable data line")
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        raise McpError(f"non-JSON response from {url}: {body[:200]}") from None


def call(server: str, tool: str, args: dict | None = None, timeout: float = 25.0, retries: int = 1):
    """Invoke a tool and return the parsed JSON payload (or raw text)."""
    if server not in SERVERS:
        raise McpError(f"unknown server '{server}' (have: {', '.join(SERVERS)})")
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": tool, "arguments": args or {}}}
    last: Exception = McpError("unreachable")
    for attempt in range(retries + 1):
        try:
            resp = _post(SERVERS[server], payload, timeout)
        except McpError as e:
            last = e
            continue
        if resp.get("error"):
            raise McpError(f"{tool}: {json.dumps(resp['error'])[:200]}")
        result = resp.get("result") or {}
        texts = [c.get("text", "") for c in result.get("content") or [] if c.get("type") == "text"]
        raw = "\n".join(t for t in texts if t).strip()
        if result.get("isError"):
            raise McpError(f"{tool}: {raw[:200]}")
        if not raw:
            raise McpError(f"{tool}: empty result")
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return raw
    raise McpError(f"{tool}: {last}")


# --- bhavcopy server: official end-of-day data ------------------------------

def index_history(index_name: str = "NIFTY 50", months: int = 12, timeout: float = 40.0):
    """Daily OHLCV + turnover + P/E rows for one index (ascending by date)."""
    return call("bhavcopy", "get_index_history", {"indexName": index_name, "months": months}, timeout)


def market_breadth(date: str, timeout: float = 25.0):
    """Whole-market advances/declines for a trading date (~3,700+ stocks)."""
    return call("bhavcopy", "get_market_breadth", {"date": date}, timeout)


def stock_history(symbol: str, months: int = 3, end_date: str | None = None, timeout: float = 25.0):
    """Daily OHLCV for one symbol; caps at ~3 months per call, so longer
    windows chain backwards via endDate (see _mcp_history_df in
    yfinance_backend.py)."""
    args = {"symbol": symbol, "months": months}
    if end_date:
        args["endDate"] = end_date
    return call("bhavcopy", "get_stock_history", args, timeout)


def bulk_quote(symbols: list, timeout: float = 25.0):
    """Latest EOD snapshot (close/volume/date) for a symbol list in one call."""
    return call("bhavcopy", "get_bulk_quote", {"symbols": symbols}, timeout)


# --- cmmkt server: near-live cash market ------------------------------------

def stock_quote(symbol: str, timeout: float = 15.0):
    """Latest quote for one NSE CM stock (LTP, OHLC, 52w, 30d change, series)."""
    return call("cmmkt", "cm_get_stock_quote", {"symbol": symbol}, timeout)


def data_status(timeout: float = 15.0):
    """Crawl freshness of the cmmkt live feeds (lastCrawled timestamps)."""
    return call("cmmkt", "cm_get_data_status", {}, timeout)


if __name__ == "__main__":  # self-test: python3 scripts/nse_mcp_client.py
    idx = index_history("NIFTY 50", 2)
    rows = idx.get("data") or []
    print(f"index_history NIFTY 50: {len(rows)} rows, last={rows[-1]['date'] if rows else '-'}")
    if rows:
        b = market_breadth(rows[-1]["date"])
        print(f"market_breadth {b.get('date')}: +{b.get('advances')} / -{b.get('declines')} of {b.get('total_stocks')}")
    hist = stock_history("RELIANCE", 3)
    print(f"stock_history RELIANCE: {len(hist.get('data') or [])} rows, next_end_date={hist.get('next_end_date')}")
    q = stock_quote("RELIANCE")
    st = q.get("stock") or {}
    print(f"cm quote RELIANCE: LTP {st.get('lastTradedPrice')} @ {st.get('latestTimestamp')}")
    print("nse_mcp_client self-test OK")
