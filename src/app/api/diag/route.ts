// GET /api/diag — environment self-check for the deployed instance.
//
// The public site runs the same code as the sandbox but in a much tighter
// environment (1 vCPU, 1 GB RAM). Live scans that work locally can still die
// there (OOM kill, slow CPU vs. the scan timeout, blocked egress) and the
// server logs are not reachable from the sandbox — so this endpoint reports
// the facts directly:
//
//   /api/diag         → fast: node memory, python version, pandas import,
//                       data files, outbound reachability (4 tiny probes)
//   /api/diag?py=1    → additionally runs the REAL NSE screen backend and
//                       reports duration / exit code / stderr (heavy, ~30-150s)
//
// Read-only and best-effort: every section is independently try/caught and the
// route always answers with JSON, never throws. It exposes no secrets — only
// versions, sizes and booleans.

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";
import os from "os";

const execFileAsync = promisify(execFile);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

const PYTHON = process.env.PYTHON || "python3";
const NSE_SCRIPT = path.join(process.cwd(), "scripts", "nse_backend.py");
const VENDOR = path.join(process.cwd(), "vendor");

// Same CA pinning as the scan routes (certifi's bundle once went missing).
const SYSTEM_CA = fs.existsSync("/etc/ssl/certs/ca-certificates.crt")
  ? "/etc/ssl/certs/ca-certificates.crt" : undefined;
const PY_ENV = {
  ...process.env,
  PYTHONPATH: process.env.PYTHONPATH || (fs.existsSync(VENDOR) ? VENDOR : ""),
  ...(SYSTEM_CA ? { CURL_CA_BUNDLE: SYSTEM_CA, SSL_CERT_FILE: SYSTEM_CA } : {}),
};

async function probeUrl(url: string, timeoutMs = 6000) {
  const start = Date.now();
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" },
    });
    return { reachable: res.status < 500, status: res.status, ms: Date.now() - start };
  } catch (e: any) {
    return { reachable: false, error: String(e?.message || e).slice(0, 100), ms: Date.now() - start };
  } finally {
    clearTimeout(t);
  }
}

function fileFacts(p: string) {
  try {
    const st = fs.statSync(p);
    return { exists: true, sizeKB: Math.round(st.size / 1024) };
  } catch {
    return { exists: false };
  }
}

export async function GET(req: Request) {
  const start = Date.now();
  const url = new URL(req.url);
  const runPy = url.searchParams.get("py") === "1";

  // ---- Node / memory ----
  const mem = process.memoryUsage();
  const node = {
    version: process.version,
    uptimeSec: Math.round(process.uptime()),
    rssMB: Math.round(mem.rss / (1024 * 1024)),
    heapUsedMB: Math.round(mem.heapUsed / (1024 * 1024)),
    heapTotalMB: Math.round(mem.heapTotal / (1024 * 1024)),
    osTotalMB: Math.round(os.totalmem() / (1024 * 1024)),
    osFreeMB: Math.round(os.freemem() / (1024 * 1024)),
    loadavg: os.loadavg().map((n) => Math.round(n * 100) / 100),
  };

  // ---- Python + pandas (the scan backends' prerequisite) ----
  let python: Record<string, unknown> = { bin: PYTHON };
  try {
    const { stdout } = await execFileAsync(PYTHON, ["--version"], { timeout: 8000, env: PY_ENV });
    python.version = stdout.trim();
  } catch (e: any) {
    python.error = String(e?.message || e).slice(0, 200);
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      PYTHON,
      ["-c", "import pandas, numpy; print(pandas.__version__, numpy.__version__)"],
      { timeout: 30000, env: PY_ENV }
    );
    const [pandas, numpy] = stdout.trim().split(" ");
    python.pandas = pandas; python.numpy = numpy;
  } catch (e: any) {
    python.pandasError = String(e?.message || e).replace(/\n/g, " ").slice(0, 300);
  }

  // ---- Data files the NSE backend needs ----
  const gz = fileFacts(path.join(process.cwd(), "data", "nse_history.csv.gz"));
  const files = {
    nseBackendPy: fileFacts(NSE_SCRIPT),
    nseHistoryCsvGz: gz,
    vendor: { exists: fs.existsSync(VENDOR) },
    pylibs: { exists: fs.existsSync(path.join(process.cwd(), "pylibs")) },
    latestScreen: fileFacts(path.join(process.cwd(), "data", "latest_screen.json")),
    positionsBackup: fileFacts(path.join(process.cwd(), "data", "positions_backup.json")),
    nseReady: fs.existsSync(NSE_SCRIPT) && gz.exists,
  };

  // ---- Outbound reachability (the "unreachable sources" question) ----
  const egress: Record<string, unknown> = {};
  const probes: Array<[string, string]> = [
    ["githubApi", "https://api.github.com/zen"],
    ["githubRaw", "https://raw.githubusercontent.com/Chaudharyrohit2506/Bhavcopy/main/README.md"],
    ["yahooQuote", "https://query1.finance.yahoo.com/v8/finance/chart/RELIANCE.NS?range=1d&interval=1d"],
    ["nseIndia", "https://www.nseindia.com/"],
  ];
  const results = await Promise.all(probes.map(async ([k, u]) => [k, await probeUrl(u)] as const));
  for (const [k, v] of results) egress[k] = v;

  // ---- Optional: run the real NSE screen backend (?py=1) ----
  let pyScreen: Record<string, unknown> | undefined;
  if (runPy && fs.existsSync(NSE_SCRIPT)) {
    const s = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync(
        PYTHON,
        [NSE_SCRIPT, "screen", "3", JSON.stringify({ rsi_min: 50, mcap_min_cr: 200, vol_min: 20000 })],
        { timeout: 150_000, maxBuffer: 50 * 1024 * 1024, env: PY_ENV }
      );
      const lastLine = stdout.trim().split("\n").pop() || "";
      let summary: Record<string, unknown> = {};
      try {
        const d = JSON.parse(lastLine);
        summary = {
          universeSize: d.universeSize, passedData: d.passedData, passedTech: d.passedTech,
          eodDate: d.eodDate, liveOverlay: d.liveOverlay, liveCount: d.liveCount,
          rows: Array.isArray(d.top10) ? d.top10.length : 0,
          firstSymbol: d.top10?.[0]?.symbol,
          error: d.error,
        };
      } catch {
        summary = { parseError: "stdout last line is not JSON", stdoutTail: stdout.slice(-200) };
      }
      pyScreen = { ok: true, durationMs: Date.now() - s, ...summary, stderrTail: (stderr || "").slice(-400) };
    } catch (e: any) {
      pyScreen = {
        ok: false,
        durationMs: Date.now() - s,
        killed: e?.killed === true,
        signal: e?.signal,
        code: e?.code,
        message: String(e?.message || e).slice(0, 300),
        stderrTail: String(e?.stderr || "").slice(-500),
      };
    }
  }

  return NextResponse.json({
    at: new Date().toISOString(),
    cwd: process.cwd(),
    node,
    python,
    files,
    egress,
    ...(pyScreen ? { pyScreen } : {}),
    diagMs: Date.now() - start,
  });
}
