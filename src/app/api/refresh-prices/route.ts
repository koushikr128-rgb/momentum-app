// POST /api/refresh-prices
// Fetches live LTP for a list of symbols.
// Tries: 1. Zerodha Kite LTP, 2. NSE backend (bhavcopy store + live overlay),
//        3. Yahoo TS. The old yfinance per-symbol path is gone (it used the
//        broken /usr/bin/python3 + pylibs env and tick-by-tick Yahoo hits).

import { NextResponse } from "next/server";
import { fetchLTP } from "@/lib/kite";
import { batchFetchDailyCandles } from "@/lib/yahoo";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";

const execFileAsync = promisify(execFile);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// venv python (3.12, full stack). No PYTHONPATH=pylibs: pylibs' numpy is a
// 3.13 wheel that shadows the venv numpy under 3.12 and crashes the import.
const PYTHON = process.env.PYTHON
  || (fs.existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "/usr/bin/python3");
const NSE_SCRIPT = path.join(process.cwd(), "scripts", "nse_backend.py");
const NSE_READY = fs.existsSync(NSE_SCRIPT) && fs.existsSync(path.join(process.cwd(), "data", "nse_history.csv.gz"));
const SYSTEM_CA = fs.existsSync("/etc/ssl/certs/ca-certificates.crt")
  ? "/etc/ssl/certs/ca-certificates.crt" : undefined;
const PY_ENV = { ...process.env, PYTHONPATH: process.env.PYTHONPATH || "",
  ...(SYSTEM_CA ? { CURL_CA_BUNDLE: SYSTEM_CA, SSL_CERT_FILE: SYSTEM_CA } : {}) };

const IS_SANDBOX = !process.env.RENDER_URL && process.env.VERCEL !== "1";

export async function POST(req: Request) {
  try {
    const { stocks, kiteToken } = await req.json();
    if (!stocks || !Array.isArray(stocks) || stocks.length === 0) {
      return NextResponse.json({ error: "No stocks provided" }, { status: 400 });
    }

    const symbols = stocks.map((s: any) => s.symbol);
    const updatedPrices: Record<string, { price: number; changePct: number; source: string }> = {};

    // 1. Try Zerodha LTP (if token provided)
    if (kiteToken) {
      try {
        const ltpMap = await fetchLTP(kiteToken, symbols.slice(0, 50));
        for (const [symbol, price] of ltpMap.entries()) {
          const stock = stocks.find((s: any) => s.symbol === symbol);
          const oldPrice = stock?.currentPrice || 0;
          const changePct = oldPrice > 0 ? ((price - oldPrice) / oldPrice) * 100 : 0;
          updatedPrices[symbol] = { price, changePct, source: "zerodha" };
        }
        if (Object.keys(updatedPrices).length > 0) {
          return NextResponse.json({ prices: updatedPrices, source: "zerodha", refreshedAt: new Date().toISOString() });
        }
      } catch (e: any) {
        console.error("[refresh-prices] Zerodha failed:", e.message);
      }
    }

    // 2. NSE backend prices (sandbox) — live overlay, official EOD base (sandbox) — bhavcopy EOD close + bounded live
    // overlay. One process call for ALL symbols; immune to Yahoo rate-limiting.
    if (IS_SANDBOX && NSE_READY) {
      try {
        const { stdout } = await execFileAsync(
          PYTHON, [NSE_SCRIPT, "prices", symbols.join(",")],
          { timeout: 25_000, maxBuffer: 5 * 1024 * 1024, env: PY_ENV }
        );
        const lastLine = stdout.trim().split("\n").pop();
        const data = lastLine ? JSON.parse(lastLine) : {};
        for (const [sym, price] of Object.entries(data.prices || {})) {
          const stock = stocks.find((s: any) => s.symbol === sym);
          const oldPrice = stock?.currentPrice || 0;
          const changePct = oldPrice > 0 ? ((price as number - oldPrice) / oldPrice) * 100 : 0;
          updatedPrices[sym] = { price: price as number, changePct, source: "nse" };
        }
        if (Object.keys(updatedPrices).length > 0) {
          return NextResponse.json({ prices: updatedPrices, source: "nse", refreshedAt: data.refreshedAt || new Date().toISOString() });
        }
      } catch (e: any) {
        console.error("[refresh-prices] NSE backend failed:", e.message);
      }
    }

    // 2b. Cache fallback (last scan's prices — same-day, instant) from the last screen scan (instant, immune to Yahoo rate-limiting)
    if (Object.keys(updatedPrices).length === 0) {
      try {
        const fs = await import("fs/promises");
        const cachePath = path.join(process.cwd(), "data", "latest_prices.json");
        const cacheRaw = await fs.readFile(cachePath, "utf-8");
        const cache = JSON.parse(cacheRaw);
        const cachedPrices = cache.prices || {};
        for (const sym of symbols) {
          const entry = cachedPrices[sym];
          if (entry && typeof entry.price === "number") {
            const stock = stocks.find((s: any) => s.symbol === sym);
            const oldPrice = stock?.currentPrice || 0;
            const changePct = oldPrice > 0 ? ((entry.price - oldPrice) / oldPrice) * 100 : 0;
            updatedPrices[sym] = { price: entry.price, changePct, source: "cache" };
          }
        }
        if (Object.keys(updatedPrices).length > 0) {
          return NextResponse.json({ prices: updatedPrices, source: "cache", refreshedAt: cache.updatedAt || new Date().toISOString() });
        }
      } catch (e: any) {
        console.error("[refresh-prices] cache read failed:", e.message);
      }
    }

    // 3. Fallback: Yahoo TS
    try {
      const yahooSymbols = symbols.map(s => s.endsWith(".NS") ? s : `${s}.NS`);
      const dataMap = await batchFetchDailyCandles(yahooSymbols, "5d", 1);
      for (const sym of symbols) {
        const key = sym.endsWith(".NS") ? sym : `${sym}.NS`;
        const data = dataMap.get(key);
        if (data && data.candles.length > 0) {
          const price = data.candles[data.candles.length - 1].close;
          const stock = stocks.find((s: any) => s.symbol === sym);
          const oldPrice = stock?.currentPrice || 0;
          const changePct = oldPrice > 0 ? ((price - oldPrice) / oldPrice) * 100 : 0;
          updatedPrices[sym] = { price, changePct, source: "yahoo" };
        }
      }
      if (Object.keys(updatedPrices).length > 0) {
        return NextResponse.json({ prices: updatedPrices, source: "yahoo", refreshedAt: new Date().toISOString() });
      }
    } catch (e: any) {
      console.error("[refresh-prices] Yahoo failed:", e.message);
    }

    return NextResponse.json({ error: "Could not fetch live prices — all sources failed" }, { status: 502 });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
