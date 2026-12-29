// GET /api/backtest
// Spawns Python backtest backend — downloads 3y OHLCV, runs 2y monthly rebalance
import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { promises as fs } from "fs";
import path from "path";

const execFileAsync = promisify(execFile);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Prefer the venv python (3.12, full stack: numpy/pandas/yfinance installed in
// the venv). No PYTHONPATH=pylibs: pylibs holds 3.13 wheels that shadow the
// venv's numpy under 3.12 and crash the import ("numpy._core._multiarray_umath").
const PYTHON = process.env.PYTHON
  || (existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "/usr/bin/python3");
const SCRIPT = path.join(process.cwd(), "scripts", "backtest_backend.py");
const PY_ENV = { ...process.env, PYTHONPATH: process.env.PYTHONPATH || "" };

// 1-hour cache — backtest takes ~30-60s and rarely changes intra-day
let cache: { data: unknown; ts: number } | null = null;
const CACHE_TTL_MS = 60 * 60 * 1000;

export async function GET() {
  const start = Date.now();
  if (cache && Date.now() - cache.ts < CACHE_TTL_MS) {
    return NextResponse.json({ ...(cache.data as object), cached: true, cacheAge: Date.now() - cache.ts, elapsedMs: Date.now() - start });
  }
  try {
    await fs.access(SCRIPT);
    const { stdout, stderr } = await execFileAsync(PYTHON, [SCRIPT], {
      timeout: 280_000,
      maxBuffer: 50 * 1024 * 1024,
      env: PY_ENV,
    });
    void stderr;
    const data = JSON.parse(stdout.trim().split("\n").pop() as string);
    const enriched = { ...data, elapsedMs: Date.now() - start, cached: false };
    cache = { data: enriched, ts: Date.now() };
    return NextResponse.json(enriched);
  } catch (e) {
    return NextResponse.json(
      {
        error: e instanceof Error ? e.message : "Backtest backend failed",
        equity_curve: [],
        monthly_returns: [],
        summary: null,
        picks_history: [],
        run_at: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
