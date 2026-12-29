// GET /api/shorts?topN=15&rsiMax=50&mcapMin=200&volMin=20000
// Breakdown / short-candidates screener — NSE-primary mirror of /api/screen.
// Runs nse_backend.py `shorts` (bear metrics from the local bhavcopy store +
// live LTP overlay on the top slice) with the same market-hours cache TTL,
// non-blocking background refresh and disk persistence as the long screen.

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";

const execFileAsync = promisify(execFile);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

const PYTHON = process.env.PYTHON
  || (fs.existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "python3");
const NSE_SCRIPT = path.join(process.cwd(), "scripts", "nse_backend.py");
const NSE_READY = fs.existsSync(NSE_SCRIPT) && fs.existsSync(path.join(process.cwd(), "data", "nse_history.csv.gz"));
const PY_ENV = { ...process.env, PYTHONPATH: process.env.PYTHONPATH || "" };
const VENV = "/home/z/.venv/bin/python3";

const SCAN_TOP_N = 50; // one scan feeds every topN — topN is applied at serve time
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
function isNseOpen(now = new Date()): boolean {
  const w = new Date(now.getTime() + IST_OFFSET_MS);
  const day = w.getUTCDay();
  const mins = w.getUTCHours() * 60 + w.getUTCMinutes();
  return day >= 1 && day <= 5 && mins >= 9 * 60 && mins < 16 * 60;
}
const MARKET_OPEN_TTL_MS = 5 * 60 * 1000;
const MARKET_CLOSED_TTL_MS = 30 * 60 * 1000;
const cacheTtlMs = () => (isNseOpen() ? MARKET_OPEN_TTL_MS : MARKET_CLOSED_TTL_MS);

const PUBLISHED_PATH = path.join(process.cwd(), "data", "latest_shorts.json");

type CacheEntry = { data: any; ts: number };
const cache = new Map<string, CacheEntry>();
let lastSuccessful: CacheEntry | null = null;
let refreshing: Promise<void> | null = null;
let refreshingKey: string | null = null;

// Sandbox recycles can wipe the venv — same self-heal as the screen route.
let venvHealing = false;
function healVenv(errText: string) {
  if (venvHealing || !fs.existsSync(VENV)) return;
  if (!/No module named|ModuleNotFoundError|ImportError/i.test(errText)) return;
  venvHealing = true;
  console.log("[shorts] venv broken — reinstalling in background...");
  execFileAsync(
    VENV,
    ["-m", "pip", "install", "--quiet", "pandas", "numpy", "yfinance", "curl_cffi", "multitasking", "peewee", "protobuf"],
    { timeout: 240_000, env: PY_ENV }
  ).then(() => {
    venvHealing = false;
    console.log("[shorts] venv reinstalled");
  }).catch(() => { venvHealing = false; });
}

async function persistShortsToDisk(data: any) {
  try {
    const payload = { ...data, publishedAt: new Date().toISOString(), publishedFrom: "sandbox" };
    // Atomic write (tmp + rename) — a torn write once corrupted the published cache.
    const tmpPath = PUBLISHED_PATH + ".tmp";
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload, null, 2));
    await fs.promises.rename(tmpPath, PUBLISHED_PATH);
  } catch {}
}

async function tryNseShorts(topN: number, rsiMax: number, mcapMin: number, volMin: number, start: number, fnoOnly: boolean = false) {
  if (!NSE_READY) { console.log("[shorts] NSE skip: store not ready"); return null; }
  try {
    const filtersJson = JSON.stringify({ rsi_max: rsiMax, mcap_min_cr: mcapMin, vol_min: volMin, fno_only: fnoOnly });
    const { stdout, stderr } = await execFileAsync(
      PYTHON,
      [NSE_SCRIPT, "shorts", String(SCAN_TOP_N), filtersJson],
      // 165s — same 1-vCPU headroom rationale as the screen route.
      { timeout: 165_000, maxBuffer: 50 * 1024 * 1024, env: PY_ENV }
    );
    const lastLine = stdout.trim().split("\n").pop();
    if (!lastLine) {
      console.log(`[shorts] NSE empty stdout — stderr: ${(stderr || "").slice(-300)}`);
      healVenv(stderr || "");
      return null;
    }
    const data = JSON.parse(lastLine);
    if (data.error) {
      console.log(`[shorts] NSE error: ${String(data.error).slice(0, 160)}`);
      return null;
    }
    if (!data.top10 || data.top10.length === 0) {
      console.log("[shorts] NSE returned no rows (filters too tight?)");
      return null;
    }
    return { ...data, elapsedMs: Date.now() - start, cached: false, backend: "nse" };
  } catch (e) {
    const msg = (e as Error).message || "";
    console.log(`[shorts] NSE backend failed: ${msg.slice(0, 120)}`);
    healVenv(msg);
    return null;
  }
}

async function tryPublishedShorts(start: number) {
  try {
    if (!fs.existsSync(PUBLISHED_PATH)) return null;
    const raw = await fs.promises.readFile(PUBLISHED_PATH, "utf-8");
    const data = JSON.parse(raw);
    if (!data.top10 || data.top10.length === 0) return null;
    return { ...data, cached: true, backend: "published", elapsedMs: Date.now() - start };
  } catch {
    return null;
  }
}

function sliceTopN(data: any, topN: number) {
  return { ...data, top10: (data.top10 || []).slice(0, topN) };
}

function triggerBackgroundRefresh(cacheKey: string, rsiMax: number, mcapMin: number, volMin: number, fnoOnly: boolean = false) {
  if (refreshing && refreshingKey === cacheKey) return;
  refreshingKey = cacheKey;
  refreshing = (async () => {
    const rStart = Date.now();
    try {
      let result: any = await tryNseShorts(SCAN_TOP_N, rsiMax, mcapMin, volMin, rStart, fnoOnly);
      let liveFailed = false;
      if (!result) {
        liveFailed = true;
        result = await tryPublishedShorts(rStart);
      }
      if (result) {
        if (liveFailed) {
          // Same age-aware tone as the screen route: a snapshot taken earlier
          // today is still current data — don't alarm the user about it.
          const ts = result.publishedAt || result.runAt;
          const t = ts ? Date.parse(ts) : NaN;
          const ageH = Number.isFinite(t) ? (Date.now() - t) / 3_600_000 : Infinity;
          let note: string;
          if (Number.isFinite(t) && ageH < 8) {
            const w = new Date(t + IST_OFFSET_MS);
            const hh = String(w.getUTCHours()).padStart(2, "0");
            const mm = String(w.getUTCMinutes()).padStart(2, "0");
            note = `Live refresh could not reach the data sources from the server just now — still showing today's snapshot taken at ${hh}:${mm} IST. Click Run Breakdown to retry.`;
          } else {
            const dt = ts ? new Date(t).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "the last successful scan";
            const ageTxt = Number.isFinite(t) ? ` (${Math.round(ageH)}h old)` : "";
            note = `Live shorts scan failed (data sources are unreachable from this server right now) — still showing the snapshot from ${dt}${ageTxt}. The next load retries automatically; click Run Breakdown to retry now.`;
          }
          result = {
            ...result, stale: true, liveBlocked: true,
            warning: note,
          };
        }
        cache.set(cacheKey, { data: result, ts: Date.now() });
        if (!liveFailed) lastSuccessful = { data: result, ts: Date.now() };
        if (result.backend !== "published") await persistShortsToDisk(result);
        console.log(`[shorts] background refresh done in ${Date.now() - rStart}ms via ${result.backend || "?"}${liveFailed ? " (LIVE FAILED)" : ""}`);
      }
    } catch (e) {
      console.log(`[shorts] background refresh error:`, (e as Error).message);
    } finally {
      refreshing = null;
      refreshingKey = null;
    }
  })();
}

export async function GET(req: Request) {
  const start = Date.now();
  const url = new URL(req.url);
  const topN = Math.max(1, Math.min(50, Number(url.searchParams.get("topN") || "15")));
  const rsiMax = Number(url.searchParams.get("rsiMax") || "50");
  const mcapMin = Number(url.searchParams.get("mcapMin") || "200");
  const volMin = Number(url.searchParams.get("volMin") || "20000");
  // Default: track the full Nifty 750 total market. fnoOnly=1 restricts to the
  // stocks with live single-stock futures — the only cash names that can be
  // shorted overnight (F&O/SLB).
  const fnoOnly = url.searchParams.get("fnoOnly") === "1";

  const cacheKey = `${rsiMax}-${mcapMin}-${volMin}-${fnoOnly ? 1 : 0}`;
  const cached = cache.get(cacheKey);
  const cacheAge = cached ? Date.now() - cached.ts : Infinity;

  const sync = url.searchParams.get("sync") === "1";
  if (sync) {
    const existing = cached?.data ?? lastSuccessful?.data;
    if (existing) {
      triggerBackgroundRefresh(cacheKey, rsiMax, mcapMin, volMin, fnoOnly);
      return NextResponse.json({
        ...sliceTopN(existing, topN),
        cached: true, refreshing: true,
        cacheAge: cached ? cacheAge : 0,
        elapsedMs: Date.now() - start,
        topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
      });
    }
    // First-ever load: published fallback, else block on a synchronous scan
    const published = await tryPublishedShorts(start);
    if (published) {
      cache.set(cacheKey, { data: published, ts: Date.now() });
      lastSuccessful = { data: published, ts: Date.now() };
      triggerBackgroundRefresh(cacheKey, rsiMax, mcapMin, volMin, fnoOnly);
      return NextResponse.json({
        ...sliceTopN(published, topN), refreshing: true,
        elapsedMs: Date.now() - start,
        topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
      });
    }
    let result: any = await tryNseShorts(SCAN_TOP_N, rsiMax, mcapMin, volMin, start, fnoOnly);
    if (result && result.backend === "published") {
      result = { ...result, stale: true, liveBlocked: true };
    }
    if (result) {
      cache.set(cacheKey, { data: result, ts: Date.now() });
      lastSuccessful = { data: result, ts: Date.now() };
      await persistShortsToDisk(result);
      return NextResponse.json({
        ...sliceTopN(result, topN), sync: true,
        elapsedMs: Date.now() - start,
        topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
      });
    }
    return NextResponse.json({
      error: "Shorts scan failed and no cache available. Please retry.",
      universeSize: 0, passedData: 0, passedWeak: 0, passedMc: 0, top10: [],
      runAt: new Date().toISOString(),
      elapsedMs: Date.now() - start, cached: false,
      topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
    });
  }

  function startBackgroundIfStale() {
    if (!cached || cacheAge >= cacheTtlMs() / 2) triggerBackgroundRefresh(cacheKey, rsiMax, mcapMin, volMin, fnoOnly);
  }

  // 1. Fresh cache hit → serve + proactively refresh past half-TTL
  if (cached && cacheAge < cacheTtlMs()) {
    startBackgroundIfStale();
    return NextResponse.json({
      ...sliceTopN(cached.data, topN),
      cached: true, cacheAge,
      refreshing: refreshingKey === cacheKey,
      elapsedMs: Date.now() - start,
      topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
    });
  }

  // 2. Stale cache → serve instantly + background refresh
  if (cached) {
    triggerBackgroundRefresh(cacheKey, rsiMax, mcapMin, volMin, fnoOnly);
    return NextResponse.json({
      ...sliceTopN(cached.data, topN),
      cached: true, cacheAge,
      refreshing: refreshingKey === cacheKey,
      elapsedMs: Date.now() - start,
      topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
    });
  }

  // 3. No cache → published fallback + background refresh
  const published = await tryPublishedShorts(start);
  if (published) {
    cache.set(cacheKey, { data: published, ts: Date.now() });
    triggerBackgroundRefresh(cacheKey, rsiMax, mcapMin, volMin, fnoOnly);
    return NextResponse.json({
      ...sliceTopN(published, topN),
      cached: true, refreshing: refreshingKey === cacheKey,
      elapsedMs: Date.now() - start,
      topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
    });
  }

  // 4. Nothing anywhere — block on a synchronous scan (first load only)
  let result: any = await tryNseShorts(SCAN_TOP_N, rsiMax, mcapMin, volMin, start, fnoOnly);
  if (result) {
    cache.set(cacheKey, { data: result, ts: Date.now() });
    lastSuccessful = { data: result, ts: Date.now() };
    await persistShortsToDisk(result);
    return NextResponse.json({
      ...sliceTopN(result, topN), sync: true,
      elapsedMs: Date.now() - start,
      topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
    });
  }
  // Self-diagnostics: make cloud failures self-explaining instead of opaque.
  const diag: Record<string, unknown> = { cwd: process.cwd(), pyPath: PYTHON, pyEnvPath: PY_ENV.PYTHONPATH || null };
  try {
    const pubExists = fs.existsSync(PUBLISHED_PATH);
    diag.pubExists = pubExists;
    diag.pubSize = pubExists ? fs.statSync(PUBLISHED_PATH).size : 0;
    if (pubExists) {
      const j = JSON.parse(fs.readFileSync(PUBLISHED_PATH, "utf-8"));
      diag.pubTop10 = (j.top10 || []).length;
    }
  } catch (e: any) {
    diag.pubError = String(e?.message || e).slice(0, 140);
  }
  diag.scriptExists = fs.existsSync(NSE_SCRIPT);
  try {
    const gzPath = path.join(process.cwd(), "data", "nse_history.csv.gz");
    diag.gzExists = fs.existsSync(gzPath);
    diag.gzSize = diag.gzExists ? fs.statSync(gzPath).size : 0;
  } catch {}
  try {
    const { stdout, stderr } = await execFileAsync(PYTHON, ["--version"], { timeout: 5000, env: PY_ENV });
    diag.pyVer = (stdout || stderr).trim();
  } catch (e: any) {
    diag.pyVer = "EXEC_FAIL: " + String(e?.message || e).slice(0, 140);
  }
  return NextResponse.json({
    error: "Shorts scan failed — NSE store unavailable. Run `python3 scripts/nse_backend.py sync` and retry.",
    diag,
    universeSize: 0, passedData: 0, passedWeak: 0, passedMc: 0, top10: [],
    runAt: new Date().toISOString(),
    elapsedMs: Date.now() - start, cached: false,
    topN, filters: { rsiMax, mcapMin, volMin, fnoOnly },
  });
}
