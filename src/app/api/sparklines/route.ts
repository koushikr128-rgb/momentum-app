// GET /api/sparklines?symbols=RELIANCE,TCS,INFY
// Returns 30-day closing prices per symbol for the mini sparkline charts.
// Source chain: 1. NSE bhavcopy store (local read, no network, no Yahoo),
//               2. yfinance download (legacy fallback), 3. Yahoo TS.
// The data already sits in data/nse_history.csv.gz after every screen sync —
// reading it locally is instant and rate-limit-proof.

import { NextResponse } from "next/server";
import { batchFetchDailyCandles } from "@/lib/yahoo";
import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";

const execFileAsync = promisify(execFile);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const PYTHON = process.env.PYTHON
  || (fs.existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "/usr/bin/python3");
const NSE_SCRIPT = path.join(process.cwd(), "scripts", "nse_backend.py");
const NSE_READY = fs.existsSync(NSE_SCRIPT) && fs.existsSync(path.join(process.cwd(), "data", "nse_history.csv.gz"));
const IS_SANDBOX = !process.env.RENDER_URL && process.env.VERCEL !== "1";
const SYSTEM_CA = fs.existsSync("/etc/ssl/certs/ca-certificates.crt")
  ? "/etc/ssl/certs/ca-certificates.crt" : undefined;
const PY_ENV = {
  ...process.env,
  PYTHONPATH: process.env.PYTHONPATH || "",
  ...(SYSTEM_CA ? { CURL_CA_BUNDLE: SYSTEM_CA, SSL_CERT_FILE: SYSTEM_CA } : {}),
};

export async function GET(req: Request) {
  const url = new URL(req.url);
  const symbolsParam = url.searchParams.get("symbols") || "";
  const symbols = symbolsParam.split(",").filter(Boolean).map(s => s.trim().toUpperCase()).slice(0, 50);

  if (symbols.length === 0) {
    return NextResponse.json({ error: "No symbols provided" }, { status: 400 });
  }

  // 1. NSE store (sandbox) — local read, zero Yahoo traffic
  if (IS_SANDBOX && NSE_READY) {
    try {
      const { stdout } = await execFileAsync(
        PYTHON, [NSE_SCRIPT, "sparklines", symbols.join(",")],
        { timeout: 25_000, maxBuffer: 10 * 1024 * 1024, env: PY_ENV }
      );
      const data = JSON.parse(stdout.trim().split("\n").pop() || "{}");
      if (data.sparklines && Object.keys(data.sparklines).length > 0) {
        return NextResponse.json({ sparklines: data.sparklines, source: "nse" });
      }
    } catch (e: any) {
      console.error("[sparklines] NSE store read failed:", e.message);
    }
  }

  // 2. Fallback: Python yfinance (sandbox)
  if (IS_SANDBOX) {
    try {
      const symbolsStr = symbols.join(",");
      const pythonCode = `
import yfinance as yf
import json
symbols = "${symbolsStr}".split(",")
result = {}
tickers = [f"{s}.NS" for s in symbols]
data = yf.download(tickers, period="1mo", interval="1d", progress=False, threads=True, group_by="ticker")
for sym in symbols:
    try:
        if len(tickers) > 1:
            df = data[sym + ".NS"]["Close"].squeeze().dropna()
        else:
            df = data["Close"].squeeze().dropna()
        if len(df) > 5:
            result[sym] = [float(x) for x in df.tail(30).values]
    except:
        pass
print(json.dumps(result))
`;
      const { exec } = await import("child_process");
      const execAsync = promisify(exec);
      const { stdout } = await execAsync(`${process.env.PYTHON || "/home/z/.venv/bin/python3"} -c '${pythonCode.replace(/'/g, "'\\''")}'`, { timeout: 25000, env: PY_ENV });
      const sparklines = JSON.parse(stdout.trim());
      if (Object.keys(sparklines).length > 0) {
        return NextResponse.json({ sparklines, source: "python" });
      }
    } catch (e: any) {
      console.error("[sparklines] Python failed:", e.message);
    }
  }

  // 3. Fallback: Yahoo TS
  try {
    const yahooSymbols = symbols.map(s => s.endsWith(".NS") ? s : `${s}.NS`);
    const dataMap = await batchFetchDailyCandles(yahooSymbols, "1mo", 1);

    if (dataMap.size > 0) {
      const result: Record<string, number[]> = {};
      for (const sym of symbols) {
        const key = sym.endsWith(".NS") ? sym : `${sym}.NS`;
        const data = dataMap.get(key);
        if (data && data.candles.length > 5) {
          const closes = data.candles.slice(-30).map(c => c.close);
          result[sym] = closes;
        }
      }
      if (Object.keys(result).length > 0) {
        return NextResponse.json({ sparklines: result, source: "yahoo" });
      }
    }
  } catch {}

  return NextResponse.json({ sparklines: {}, source: "none" });
}
