// POST /api/stops
// Data source chain: NSE backend (official bhavcopy store + live overlay) →
// yfinance backend → pure TypeScript. The old auto-install of yfinance into
// pylibs is REMOVED: it installed 3.13 wheels into the shared pylibs dir while
// the venv python is 3.12, and the resulting broken numpy shadowed the venv's
// good numpy on every screen scan ("numpy._core._multiarray_umath" crashes).
// The venv now carries the full stack; nothing is installed at request time.

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import { batchFetchDailyCandles } from "@/lib/yahoo";
import { computeMetrics, AllocationStock } from "@/lib/indicators";
import { computeStopLoss } from "@/lib/strategy";

const execFileAsync = promisify(execFile);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Prefer the venv python (3.12, full stack installed — numpy/pandas/yfinance).
const PYTHON = process.env.PYTHON
  || (fs.existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "/usr/bin/python3");
const SCRIPT = path.join(process.cwd(), "scripts", "yfinance_backend.py");
const NSE_SCRIPT = path.join(process.cwd(), "scripts", "nse_backend.py");
const NSE_READY = fs.existsSync(NSE_SCRIPT) && fs.existsSync(path.join(process.cwd(), "data", "nse_history.csv.gz"));
// No PYTHONPATH=pylibs: it shadows the venv's numpy with 3.13 wheels (broken).
const SYSTEM_CA = fs.existsSync("/etc/ssl/certs/ca-certificates.crt")
  ? "/etc/ssl/certs/ca-certificates.crt" : undefined;
const PY_ENV = {
  ...process.env,
  PYTHONPATH: process.env.PYTHONPATH || "",
  ...(SYSTEM_CA ? { CURL_CA_BUNDLE: SYSTEM_CA, SSL_CERT_FILE: SYSTEM_CA } : {}),
};

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const alloc = body.allocation as AllocationStock[];
    if (!Array.isArray(alloc) || alloc.length === 0) {
      return NextResponse.json({ error: "allocation[] is required" }, { status: 400 });
    }

    // 1. NSE backend (official bhavcopy store + live overlay) — primary
    const nseResult = NSE_READY ? await tryNseStops(alloc) : null;
    if (nseResult) return NextResponse.json(nseResult);

    // 2. yfinance backend (venv) — fallback
    const pyResult = await tryPythonStops(alloc);
    if (pyResult) return NextResponse.json(pyResult);

    // 3. Fall back to pure TypeScript
    const symbols = alloc.map((a) => a.symbol);
    const dataMap = await batchFetchDailyCandles(symbols, "6mo", 3);

    const fresh = new Map<string, NonNullable<ReturnType<typeof computeMetrics>>>();
    for (const sym of symbols) {
      const data = dataMap.get(sym);
      if (!data) continue;
      const m = computeMetrics(sym, data.candles);
      if (m) fresh.set(sym, m);
    }

    const stops = computeStopLoss(alloc, fresh);
    const totalPnl = stops.reduce((a, b) => a + b.pnlRupees, 0);
    const totalInvested = stops.reduce((a, b) => a + b.rupees, 0);

    return NextResponse.json({
      stops,
      totalPnl,
      totalInvested,
      pnlPct: (totalPnl / totalInvested) * 100,
      runAt: new Date().toISOString(),
      statusCounts: {
        HOLD: stops.filter((s) => s.status === "HOLD").length,
        WATCH: stops.filter((s) => s.status === "WATCH").length,
        EXIT: stops.filter((s) => s.status === "EXIT").length,
      },
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Internal error" },
      { status: 500 }
    );
  }
}

// NSE backend stops — official bhavcopy store + bounded live overlay. Primary.
async function tryNseStops(alloc: AllocationStock[]) {
  try {
    const payload = JSON.stringify(alloc.map((a) => ({
      symbol: a.symbol,
      sector: a.sector,
      entryPrice: a.currentPrice,
      shares: a.shares,
      rupees: a.rupees,
    })));
    const { stdout } = await execFileAsync(
      PYTHON, [NSE_SCRIPT, "stops", payload],
      { timeout: 50_000, maxBuffer: 20 * 1024 * 1024, env: PY_ENV }
    );
    const lastLine = stdout.trim().split("\n").pop();
    if (!lastLine) return null;
    const data = JSON.parse(lastLine);
    if (!data.stops || data.stops.length === 0) return null;
    const totalPnl = data.stops.reduce((a: number, b: { pnlRupees: number }) => a + b.pnlRupees, 0);
    const totalInvested = data.stops.reduce((a: number, b: { rupees: number }) => a + b.rupees, 0);
    return {
      ...data,
      totalPnl,
      totalInvested,
      pnlPct: totalInvested > 0 ? (totalPnl / totalInvested) * 100 : 0,
      backend: "nse",
      statusCounts: {
        HOLD: data.stops.filter((s: { status: string }) => s.status === "HOLD").length,
        WATCH: data.stops.filter((s: { status: string }) => s.status === "WATCH").length,
        EXIT: data.stops.filter((s: { status: string }) => s.status === "EXIT").length,
      },
    };
  } catch (e) {
    console.log(`[stops] NSE backend failed: ${(e as Error).message?.slice(0, 120)}`);
    return null;
  }
}

async function tryPythonStops(alloc: AllocationStock[]) {
  try {
    // The venv carries the full stack — no auto-install (the old --target
    // install into pylibs put 3.13 wheels there and broke every 3.12 scan).
    const checkOk = await execFileAsync(PYTHON, ["-c", "import yfinance"], { timeout: 10_000, env: PY_ENV })
      .then(() => true).catch(() => false);
    if (!checkOk) {
      console.log("[stops] yfinance unavailable in venv — skipping Python fallback");
      return null;
    }

    const payload = JSON.stringify(alloc.map((a) => ({
      symbol: a.symbol,
      sector: a.sector,
      entryPrice: a.currentPrice,
      shares: a.shares,
      rupees: a.rupees,
    })));

    const { stdout } = await execFileAsync(
      PYTHON, [SCRIPT, "stops", payload],
      { timeout: 60_000, maxBuffer: 20 * 1024 * 1024, env: PY_ENV }
    );
    const lastLine = stdout.trim().split("\n").pop();
    if (!lastLine) return null;
    const data = JSON.parse(lastLine);
    if (!data.stops || data.stops.length === 0) return null;
    // Enrich with summary fields that the Python backend doesn't return
    const totalPnl = data.stops.reduce((a: number, b: { pnlRupees: number }) => a + b.pnlRupees, 0);
    const totalInvested = data.stops.reduce((a: number, b: { rupees: number }) => a + b.rupees, 0);
    return {
      ...data,
      totalPnl,
      totalInvested,
      pnlPct: totalInvested > 0 ? (totalPnl / totalInvested) * 100 : 0,
      statusCounts: {
        HOLD: data.stops.filter((s: { status: string }) => s.status === "HOLD").length,
        WATCH: data.stops.filter((s: { status: string }) => s.status === "WATCH").length,
        EXIT: data.stops.filter((s: { status: string }) => s.status === "EXIT").length,
      },
    };
  } catch {
    return null;
  }
}

