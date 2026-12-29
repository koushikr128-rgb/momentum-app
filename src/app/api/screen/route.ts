// GET /api/screen
// Hybrid: tries Render Python backend (when RENDER_URL is set),
// falls back to local Python execFile (in sandbox),
// falls back to CSV-backed TypeScript,
// falls back to cache.

import { NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";
import { dedupUniverse } from "@/lib/universe";
import { batchFetchDailyCandles } from "@/lib/yahoo";
import { fetchBatchQuotes } from "@/lib/yahoo-batch";
import { computeMetrics, ScreenedStock, StockMetrics } from "@/lib/indicators";
import { applyTechnicalFilter } from "@/lib/strategy";
import { getNifty750Symbols, getNifty750Map } from "@/lib/nifty750";

const execFileAsync = promisify(execFile);
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180; // allow synchronous ~105s scan for ?sync=1 (explicit Refresh)

// Portable Python locations (resolve relative to the app root, never hardcoded).
// On cloud deploys (Vercel/ZCode) the script or pylibs won't exist — tryLocalPython
// detects that and skips immediately instead of wasting a 10s timeout + a failed pip install.
// Prefer the venv Python 3.12 — pylibs' numpy is built for 3.12, but the
// system /usr/bin/python3 is 3.13 here and can't load the 3.12 .so. Resolving
// "python3" to 3.13 silently broke the screen scan + regime Python backend.
const PYTHON = process.env.PYTHON
  || (fs.existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "python3");
const SCRIPT = path.join(process.cwd(), "scripts", "yfinance_backend.py");
const PY_LIBS = path.join(process.cwd(), "pylibs");
// Defensive: pin curl_cffi to the system CA bundle so yfinance SSL works even if
// certifi's cacert.pem goes missing (it did once, breaking all downloads).
const SYSTEM_CA_SCREEN = fs.existsSync("/etc/ssl/certs/ca-certificates.crt")
  ? "/etc/ssl/certs/ca-certificates.crt" : undefined;
// PYTHONPATH deliberately EXCLUDES pylibs for the venv python: pylibs' numpy is
// a 3.13 wheel (installed by an auto-install route) that SHADOWS the venv's good
// numpy 2.1.3 under python3.12 → "No module named numpy._core._multiarray_umath"
// on every scan. The venv now carries the full stack (numpy/pandas/yfinance/
// curl_cffi), so no PYTHONPATH is needed at all.
const PY_ENV = {
  ...process.env,
  PYTHONPATH: process.env.PYTHONPATH || "",
  ...(SYSTEM_CA_SCREEN ? { CURL_CA_BUNDLE: SYSTEM_CA_SCREEN, SSL_CERT_FILE: SYSTEM_CA_SCREEN } : {}),
};
// True only when the Python backend + its vendored deps actually exist on this machine.
const LOCAL_PYTHON_READY = fs.existsSync(SCRIPT) && fs.existsSync(PY_LIBS);

// Render Python backend URL (set as env var on Vercel)
const RENDER_URL = process.env.RENDER_URL || "";
const IS_SANDBOX = !RENDER_URL && process.env.VERCEL !== "1";

type CacheEntry = { data: unknown; ts: number };
const cache = new Map<string, CacheEntry>();
// Market-hours-aware TTL. During NSE hours (Mon–Sat 09:15–16:00 IST, including
// the 9:00–9:15 pre-open window) prices move every minute, so a 30-min cache
// served "2:05 data at 2:40". While open: cache valid 5 min, then a GET serves
// the cached copy AND triggers a background NSE refresh (~25s) whose result the
// client polls for. Closed: 30 min is plenty (EOD close doesn't change).
// IST = UTC+5:30 exactly (no DST), so wall-clock is pure math — no locale
// formatting pitfalls. Shift the epoch by +5:30 and read the UTC getters.
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
function isNseOpen(now = new Date()): boolean {
  const w = new Date(now.getTime() + IST_OFFSET_MS); // IST wall clock via getUTC*
  const day = w.getUTCDay();                         // 0=Sun … 6=Sat
  const mins = w.getUTCHours() * 60 + w.getUTCMinutes();
  // NSE regular session: Mon–Fri, pre-open 09:00, close (incl. auction) 16:00
  return day >= 1 && day <= 5 && mins >= 9 * 60 && mins < 16 * 60;
}
const MARKET_OPEN_TTL_MS = 5 * 60 * 1000;
const MARKET_CLOSED_TTL_MS = 30 * 60 * 1000;
function cacheTtlMs(): number {
  return isNseOpen() ? MARKET_OPEN_TTL_MS : MARKET_CLOSED_TTL_MS;
}
let lastSuccessful: CacheEntry | null = null;
// A single in-flight background refresh promise (prevents overlapping 90s scans)
let refreshing: Promise<void> | null = null;
let refreshingKey: string | null = null;

// Persist a fresh (non-published) scan to data/latest_screen.json so a
// dev-server restart still serves fresh data instead of falling back to an
// old published snapshot. Atomic-ish write; never throws (best-effort).
async function persistScreenToDisk(data: any) {
  try {
    if (!data || data.backend === "published") return;
    const fsAsync = await import("fs/promises");
    const pathAsync = await import("path");
    const filePath = pathAsync.join(process.cwd(), "data", "latest_screen.json");
    const payload = { ...data, publishedAt: new Date().toISOString() };
    // Atomic write (tmp + rename) — prevents torn JSON snapshots at build time.
    const tmpPath = filePath + ".tmp";
    await fsAsync.writeFile(tmpPath, JSON.stringify(payload, null, 2));
    await fsAsync.rename(tmpPath, filePath);
    console.log("[screen] persisted fresh scan to data/latest_screen.json");
  } catch (e: any) {
    console.log("[screen] persist failed:", e.message);
  }
}

// The scan works the full universe regardless of topN (topN only slices the
// result), so we scan ONCE with the max (50) and slice per request. This fixes
// "does not refresh": topN had been baked into the cache key, so the Dashboard
// fetching topN=5/10/30 in parallel spawned 3+ scans of the SAME universe →
// Yahoo rate-limited the parallel hits → scans hung → refreshing never cleared.
// One scan, one cache entry (keyed by filters only), sliced on serve.
const SCAN_TOP_N = 50;
function sliceTopN(data: any, topN: number) {
  if (!data) return data;
  const rows = Array.isArray(data.top10) ? data.top10.slice(0, topN) : [];
  return { ...data, top10: rows.map((s: any, i: number) => ({ ...s, rank: i + 1 })), topN };
}

// ----- NSE backend (PRIMARY live source) -----
// Replaces the 750-ticker Yahoo scan as the first choice. Reads NSE's official
// bhavcopy EOD history from data/nse_history.csv.gz (synced from the public
// Chaudharyrohit2506/Bhavcopy GitHub mirror of NSE bhavcopies) and overlays
// live prices for the top slice during market hours. Fast (~5-30s) and immune
// to Yahoo rate-limiting. Yahoo chain stays as fallback below.
const NSE_SCRIPT = path.join(process.cwd(), "scripts", "nse_backend.py");
const NSE_READY = fs.existsSync(NSE_SCRIPT) && fs.existsSync(path.join(process.cwd(), "data", "nse_history.csv.gz"));

async function tryNse(topN: number, rsiMin: number, mcapMin: number, volMin: number, start: number) {
  if (!NSE_READY) { console.log("[screen] NSE skip: store not ready"); return null; }
  try {
    const filtersJson = JSON.stringify({ rsi_min: rsiMin, mcap_min_cr: mcapMin, vol_min: volMin });
    const { stdout, stderr } = await execFileAsync(
      PYTHON,
      [NSE_SCRIPT, "screen", String(topN), filtersJson],
      // 165s: the public cloud box has 1 vCPU — the same scan that takes ~26s on
      // the multi-core sandbox can take 60-120s there. Background refresh is not
      // bound by maxDuration, so give the weak box headroom instead of killing
      // a scan that was about to finish (a timeout here = "live scan failed").
      { timeout: 165_000, maxBuffer: 50 * 1024 * 1024, env: PY_ENV }
    );
    const lastLine = stdout.trim().split("\n").pop();
    if (!lastLine) {
      console.log(`[screen] NSE empty stdout — stderr: ${(stderr || "").slice(-300)}`);
      // Self-heal: after a sandbox recycle the venv can lose pandas/numpy.
      // Kick off a background reinstall so the NEXT attempt works.
      healVenv(stderr || "");
      return null;
    }
    const data = JSON.parse(lastLine);
    if (data.error && (!data.top10 || data.top10.length === 0)) {
      console.log(`[screen] NSE error: ${String(data.error).slice(0, 160)}`);
      return null;
    }
    if (!data.top10 || data.top10.length === 0) {
      console.log("[screen] NSE returned no rows (filters too tight?)");
      return null;
    }
    return {
      ...data,
      elapsedMs: Date.now() - start,
      cached: false,
      topN,
      filters: { rsiMin, mcapMin, volMin },
      backend: "nse",
    };
  } catch (e) {
    const msg = (e as Error).message || "";
    console.log(`[screen] NSE backend failed: ${msg.slice(0, 120)}`);
    healVenv(msg);
    return null;
  }
}

// Sandbox recycles can wipe the venv's site-packages (pandas/numpy/yfinance).
// Detect the import-crash signature and reinstall in the background so the
// next screen attempt succeeds. Never blocks the current request.
const VENV = "/home/z/.venv/bin/python3";
let venvHealing = false;
function healVenv(errText: string) {
  if (venvHealing || !fs.existsSync(VENV)) return;
  if (!/No module named|ModuleNotFoundError|ImportError/i.test(errText)) return;
  venvHealing = true;
  console.log("[screen] venv broken (recycle wiped site-packages) — reinstalling in background...");
  execFileAsync(
    VENV, ["-m", "pip", "install", "--quiet", "pandas", "numpy", "yfinance", "curl_cffi", "multitasking", "peewee", "protobuf"],
    { timeout: 240_000, env: PY_ENV }
  ).then(() => {
    venvHealing = false;
    console.log("[screen] venv reinstalled — NSE/Yahoo backends ready again");
  }).catch((e) => {
    venvHealing = false;
    console.log(`[screen] venv reinstall failed: ${(e as Error).message?.slice(0, 120)}`);
  });
}

export async function GET(req: Request) {
  const start = Date.now();
  const url = new URL(req.url);
  const topN = Math.max(1, Math.min(50, Number(url.searchParams.get("topN") || "10")));
  const rsiMin = Number(url.searchParams.get("rsiMin") || "50");
  const mcapMin = Number(url.searchParams.get("mcapMin") || "200");
  const volMin = Number(url.searchParams.get("volMin") || "20000");

  // topN is NOT in the key (see SCAN_TOP_N / sliceTopN) — all topN values share
  // one cache entry + one scan, so parallel topN requests don't hammer Yahoo.
  const cacheKey = `${rsiMin}-${mcapMin}-${volMin}`;
  const cached = cache.get(cacheKey);
  const cacheAge = cached ? Date.now() - cached.ts : Infinity;

  // SYNC MODE (?sync=1): explicit Refresh button.
  // NON-BLOCKING: if any cached/published data exists, return it instantly and
  // refresh in the background — avoids gateway/proxy timeouts on the 35-49s
  // scan (the #1 cause of "Screen Failed"). Only block (synchronous scan) on
  // the very first load when no data exists yet.
  const sync = url.searchParams.get("sync") === "1";
  if (sync) {
    const existing = cached?.data ?? lastSuccessful?.data;
    if (existing) {
      triggerBackgroundRefresh();
      return NextResponse.json({
        ...sliceTopN(existing, topN),
        cached: true, refreshing: true,
        cacheAge: cached ? cacheAge : (lastSuccessful ? Date.now() - lastSuccessful.ts : 0),
        elapsedMs: Date.now() - start,
        topN, filters: { rsiMin, mcapMin, volMin },
      });
    }
    // First-ever load: try fast published fallback, else synchronous scan
    const published = await tryPublishedScreen(SCAN_TOP_N,start);
    if (published) {
      cache.set(cacheKey, { data: published, ts: Date.now() });
      lastSuccessful = { data: published, ts: Date.now() };
      triggerBackgroundRefresh();
      return NextResponse.json({
        ...sliceTopN(published, topN), refreshing: true,
        elapsedMs: Date.now() - start,
        topN, filters: { rsiMin, mcapMin, volMin },
      });
    }
    // No data anywhere — block on synchronous scan (first load only).
    // LIVE sources first; the stale published snapshot is the LAST resort so a
    // refresh actually produces fresh data instead of silently serving an old one.
    let result: any = null;
    if (IS_SANDBOX) result = await tryNse(SCAN_TOP_N,rsiMin, mcapMin, volMin, start);
    if (!result && IS_SANDBOX) result = await tryLocalPython(SCAN_TOP_N,rsiMin, mcapMin, volMin, start);
    if (!result && RENDER_URL) result = await tryRenderBackend(SCAN_TOP_N,rsiMin, mcapMin, volMin, start);
    if (!result) result = await tryCsvScreen(SCAN_TOP_N,rsiMin, mcapMin, volMin, start);
    if (!result) result = await tryTypeScript(SCAN_TOP_N,rsiMin, mcapMin, volMin, start);
    if (!result) result = await tryPublishedScreen(SCAN_TOP_N,start);
    if (result && result.backend === "published") {
      // Live scan failed even on first load — flag the snapshot honestly
      // instead of serving it as if it were fresh data.
      result = { ...result, stale: true, liveBlocked: true,
        warning: "Live scan failed — showing the last published snapshot. Click Run Screen to retry." };
    }
    if (result) {
      cache.set(cacheKey, { data: result, ts: Date.now() });
      lastSuccessful = { data: result, ts: Date.now() };
      if (result.backend !== "published") await persistScreenToDisk(result);
      console.log(`[screen] sync (first-load) scan done in ${Date.now() - start}ms via ${result.backend || "?"}`);
      return NextResponse.json({
        ...sliceTopN(result, topN), sync: true,
        elapsedMs: Date.now() - start,
        topN, filters: { rsiMin, mcapMin, volMin },
      });
    }
    return NextResponse.json({
      error: "Live scan failed and no cache available. Please retry.",
      universeSize: 0, passedData: 0, passedTech: 0, passedMc: 0, top10: [],
      runAt: new Date().toISOString(),
      elapsedMs: Date.now() - start, cached: false,
      topN, filters: { rsiMin, mcapMin, volMin },
    });
  }

  // Kick off a non-blocking background refresh (90s scan) if one isn't already
  // running for this key. Updates the cache when it completes; the caller never waits.
  function triggerBackgroundRefresh() {
    if (refreshing && refreshingKey === cacheKey) return; // already refreshing this key
    refreshingKey = cacheKey;
    refreshing = (async () => {
      const rStart = Date.now();
      const tried: string[] = [];
      try {
        let result: any = null;
        // NSE backend FIRST — official bhavcopy EOD via the GitHub mirror,
        // fast and immune to Yahoo rate-limiting. Yahoo chain only if NSE fails.
        if (IS_SANDBOX) {
          result = await tryNse(SCAN_TOP_N,rsiMin, mcapMin, volMin, rStart);
          tried.push(`nse:${result ? "ok" : "fail"}`);
        }
        if (!result && IS_SANDBOX) {
          result = await tryLocalPython(SCAN_TOP_N,rsiMin, mcapMin, volMin, rStart);
          tried.push(`local-python:${result ? "ok" : "fail"}`);
        }
        if (!result && RENDER_URL) {
          result = await tryRenderBackend(SCAN_TOP_N,rsiMin, mcapMin, volMin, rStart);
          tried.push(`render:${result ? "ok" : "fail"}`);
        }
        if (!result) {
          result = await tryCsvScreen(SCAN_TOP_N,rsiMin, mcapMin, volMin, rStart);
          tried.push(`csv-typescript:${result ? "ok" : "fail"}`);
        }
        if (!result) {
          result = await tryTypeScript(SCAN_TOP_N,rsiMin, mcapMin, volMin, rStart);
          tried.push(`typescript:${result ? "ok" : "fail"}`);
        }
        let liveFailed = false;
        if (!result) {
          liveFailed = true;
          result = await tryPublishedScreen(SCAN_TOP_N,rStart);
          tried.push(`published:${result ? "ok(stale)" : "fail"}`);
        }
        if (result) {
          if (liveFailed) {
            // Every LIVE source failed — the published snapshot is all we got.
            // Do NOT record it as a fresh success: flag it so the UI can tell the
            // user the refresh didn't produce new data (the exact
            // "still 17th December even after refresh" bug).
            // Tone depends on the snapshot's age: a snapshot from earlier TODAY
            // is still current data — saying "failed ... snapshot from 29 Dec"
            // for today's own snapshot reads like an error when it isn't one.
            const ts = result.publishedAt || result.runAt;
            const t = ts ? Date.parse(ts) : NaN;
            const ageH = Number.isFinite(t) ? (Date.now() - t) / 3_600_000 : Infinity;
            let note: string;
            if (Number.isFinite(t) && ageH < 8) {
              const w = new Date(t + IST_OFFSET_MS);
              const hh = String(w.getUTCHours()).padStart(2, "0");
              const mm = String(w.getUTCMinutes()).padStart(2, "0");
              note = `Live refresh could not reach the data sources from the server just now — still showing today's snapshot taken at ${hh}:${mm} IST. Click Run Screen to retry.`;
            } else {
              const dt = ts ? new Date(t).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "the last successful scan";
              const ageTxt = Number.isFinite(t) ? ` (${Math.round(ageH)}h old)` : "";
              note = `Live scan failed (data sources are unreachable from this server right now) — still showing the snapshot from ${dt}${ageTxt}. The next load retries automatically; click Run Screen to retry now.`;
            }
            result = {
              ...result, stale: true, liveBlocked: true,
              warning: note,
            };
          }
          cache.set(cacheKey, { data: result, ts: Date.now() });
          if (!liveFailed) lastSuccessful = { data: result, ts: Date.now() };
          if (result.backend !== "published") await persistScreenToDisk(result);
          console.log(`[screen] background refresh done in ${Date.now() - rStart}ms via ${result.backend || "?"}${liveFailed ? " (LIVE FAILED — serving stale snapshot, flagged)" : ""} — tried: ${tried.join(", ")}`);
        } else {
          console.log(`[screen] background refresh found no data after ${Date.now() - rStart}ms — tried: ${tried.join(", ")}`);
        }
      } catch (e) {
        console.log(`[screen] background refresh error:`, (e as Error).message);
      } finally {
        refreshing = null;
        refreshingKey = null;
      }
    })();
  }

  // 1. Fresh cache hit → return instantly
  if (cached && cacheAge < cacheTtlMs()) {
    // If approaching staleness, proactively refresh in the background
    if (cacheAge > cacheTtlMs() / 2) triggerBackgroundRefresh();
    return NextResponse.json({
      ...sliceTopN(cached.data, topN),
      cached: true, cacheAge,
      refreshing: refreshingKey === cacheKey,
      elapsedMs: Date.now() - start,
      topN, filters: { rsiMin, mcapMin, volMin },
    });
  }

  // 2. Stale cache → return it instantly (never fail) + trigger background refresh
  if (cached) {
    triggerBackgroundRefresh();
    return NextResponse.json({
      ...sliceTopN(cached.data, topN),
      cached: true, stale: true, cacheAge,
      refreshing: true,
      elapsedMs: Date.now() - start,
      topN, filters: { rsiMin, mcapMin, volMin },
      warning: (cached.data as any)?.stale ? (cached.data as any)?.warning : undefined,
    });
  }

  // 3. No cache at all — try the FAST published fallback first (local file),
  //    return it instantly + background-refresh with live data.
  const published = await tryPublishedScreen(SCAN_TOP_N,start);
  if (published) {
    cache.set(cacheKey, { data: published, ts: Date.now() });
    lastSuccessful = { data: published, ts: Date.now() };
    triggerBackgroundRefresh();
    return NextResponse.json({
      ...sliceTopN(published, topN), refreshing: true,
      elapsedMs: Date.now() - start,
      topN, filters: { rsiMin, mcapMin, volMin },
      warning: published.stale ? published.warning : undefined,
    });
  }

  // 4. No cache AND no published data — NEVER do a synchronous 90s scan here
  //    (it would exceed Next.js maxDuration=60 and fail). Instead: kick off a
  //    background refresh and return lastSuccessful instantly, or a graceful
  //    error if we truly have nothing. The frontend polls and picks up fresh
  //    data once the background scan completes.
  triggerBackgroundRefresh();

  if (lastSuccessful) {
    const lsData = lastSuccessful.data;
    return NextResponse.json({
      ...sliceTopN(lsData, topN),
      cached: true, stale: true, fallback: true, refreshing: true,
      cacheAge: Date.now() - lastSuccessful.ts,
      elapsedMs: Date.now() - start,
      filters: { rsiMin, mcapMin, volMin },
      warning: (lsData as any)?.stale ? (lsData as any)?.warning : undefined,
    });
  }

  // 5. No data at all yet (cold start) — return a graceful, instant response.
  //    The background refresh is already running; the frontend will retry.
  return NextResponse.json({
    error: "Warming up — fetching fresh data in the background. Please retry in ~90s.",
    warning: "First load after server restart. The next Run Screen will return live data.",
    universeSize: 0, passedData: 0, passedTech: 0, passedMc: 0, top10: [],
    runAt: new Date().toISOString(),
    elapsedMs: Date.now() - start, cached: false, refreshing: true,
    topN, filters: { rsiMin, mcapMin, volMin },
  });
}

// Try reading published screen data from GitHub (published by sandbox)
async function tryPublishedScreen(topN: number, start: number) {
  const sliceToTopN = (data: any) => {
    // Published snapshots can sit frozen for days when Yahoo blocks live
    // refresh from the server IP. Surface the age honestly so the user sees a
    // "stale data" warning instead of silently serving an old snapshot as if
    // it were current (the "as of Dec 2" complaint).
    const ts = data.publishedAt || data.runAt;
    let stale = false;
    let staleAgeDays = 0;
    let staleWarning: string | undefined;
    if (ts) {
      const ageMs = Date.now() - new Date(ts).getTime();
      if (Number.isFinite(ageMs)) {
        staleAgeDays = Math.max(0, Math.round(ageMs / 86_400_000));
        if (staleAgeDays >= 2) {
          stale = true;
          const dt = new Date(ts).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
          staleWarning =
            `Published snapshot is ${staleAgeDays} days old (last refreshed ${dt}). ` +
            `Live refresh is currently blocked (NSE mirror and fallback sources unreachable), so the background retry cannot fetch fresh data. ` +
            `Connect Zerodha (Broker tab) for live data, or click "Run Screen" to retry.`;
        }
      }
    }
    return {
      ...data,
      top10: (data.top10 || []).slice(0, topN).map((s: any, i: number) => ({ ...s, rank: i + 1 })),
      elapsedMs: Date.now() - start,
      cached: true,
      backend: "published",
      stale,
      staleAgeDays,
      warning: staleWarning,
      topN,
      publishedAt: data.publishedAt,
      filters: { rsiMin: 0, mcapMin: 0, volMin: 0 },
    };
  };

  // Read the local file (instant) + the GitHub raw mirror (cache-busted) in
  // parallel, then return the NEWER snapshot. Local-first alone would serve a
  // stale baked file on Vercel; GitHub-first alone serves a stale remote mirror
  // in the sandbox right after a local refresh — so comparing timestamps is the
  // only correct choice.
  const tsOf = (d: any) => {
    const t = d?.publishedAt || d?.runAt;
    const n = t ? Date.parse(t) : 0;
    return Number.isFinite(n) ? n : 0;
  };

  const localP = (async () => {
    try {
      const fsAsync = await import("fs/promises");
      const pathAsync = await import("path");
      const filePath = pathAsync.join(process.cwd(), "data", "latest_screen.json");
      const raw = await fsAsync.readFile(filePath, "utf-8");
      const d = JSON.parse(raw);
      return d && d.top10 && d.top10.length > 0 ? d : null;
    } catch {
      return null;
    }
  })();

  const githubP = (async () => {
    try {
      const bust = Date.now().toString(36);
      const res = await fetch(
        `https://raw.githubusercontent.com/koushikr128-rgb/momentum-app/main/data/latest_screen.json?t=${bust}`,
        { cache: "no-store", signal: AbortSignal.timeout(8000) }
      ).catch(() => null);
      if (res && res.ok) {
        const d = await res.json();
        return d && d.top10 && d.top10.length > 0 ? d : null;
      }
    } catch {
      /* fall through */
    }
    return null;
  })();

  try {
    const [local, github] = await Promise.all([localP, githubP]);
    const newest = tsOf(github) > tsOf(local) ? github : local;
    if (!newest) return null;
    return sliceToTopN(newest);
  } catch {
    return null;
  }
}

async function tryRenderBackend(topN: number, rsiMin: number, mcapMin: number, volMin: number, start: number) {
  try {
    const res = await fetch(`${RENDER_URL}/screen`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topN, filters: { rsi_min: rsiMin, mcap_min_cr: mcapMin, vol_min: volMin } }),
      cache: "no-store",
      signal: AbortSignal.timeout(55000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error || !data.top10 || data.top10.length === 0) return null;
    return {
      ...data,
      elapsedMs: Date.now() - start,
      cached: false,
      topN,
      filters: { rsiMin, mcapMin, volMin },
      backend: "render",
    };
  } catch {
    return null;
  }
}

async function tryLocalPython(topN: number, rsiMin: number, mcapMin: number, volMin: number, start: number) {
  // Skip instantly when the Python backend or its vendored deps aren't present
  // (every cloud deploy). Avoids a 10s import-timeout + a doomed pip install.
  if (!LOCAL_PYTHON_READY) return null;
  try {
    // Check if yfinance is installed
    const { stdout: checkOut } = await execFileAsync(
      PYTHON, ["-c", "import yfinance; print('OK')"],
      { timeout: 10_000, env: PY_ENV }
    ).catch(() => ({ stdout: "", stderr: "import failed" }));

    if (!checkOut.includes("OK")) {
      // yfinance not installed — install to the persistent project dir, return null (will fall through to published data)
      console.log("[screen] yfinance missing — installing in background...");
      // Install into the venv site-packages (NOT pylibs): a --target install of
      // numpy into pylibs once left a broken C-extension ("No module named
      // numpy._core._multiarray_umath") that crashed every scan. The venv already
      // has numpy 2.1.3 + pandas, so pip skips them; only yfinance + curl_cffi
      // are added. 180s timeout so the install actually completes.
      execFileAsync(
        PYTHON, ["-m", "pip", "install", "--quiet", "yfinance", "curl_cffi"],
        { timeout: 180_000, env: PY_ENV }
      ).then(() => console.log("[screen] yfinance installed in background")).catch(() => {});
      return null; // Fall through to published data or CSV fallback
    }

    const filtersJson = JSON.stringify({ rsi_min: rsiMin, mcap_min_cr: mcapMin, vol_min: volMin });
    const { stdout } = await execFileAsync(
      PYTHON,
      [SCRIPT, "screen", String(topN), filtersJson],
      { timeout: 240_000, maxBuffer: 50 * 1024 * 1024, env: PY_ENV }
    );
    const lastLine = stdout.trim().split("\n").pop();
    if (!lastLine) return null;
    const data = JSON.parse(lastLine);
    if (data.error && (!data.top10 || data.top10.length === 0)) return null;
    return {
      ...data,
      elapsedMs: Date.now() - start,
      cached: false,
      topN,
      filters: { rsiMin, mcapMin, volMin },
      backend: "local-python",
    };
  } catch {
    return null;
  }
}

/**
 * CSV-backed screen — uses Nifty 750 CSV for universe + market cap + sector.
 * Only needs Yahoo for OHLCV (to compute RSI/MA/returns).
 * Eliminates the slow .info calls that caused rate-limiting.
 */
async function tryCsvScreen(topN: number, rsiMin: number, mcapMin: number, volMin: number, start: number) {
  try {
    // Load 750-stock universe + market cap + sector from CSV
    const csvSymbols = await getNifty750Symbols();
    if (csvSymbols.length === 0) return null; // CSV not available

    const csvMap = await getNifty750Map();

    // Download OHLCV via Yahoo v8 chart (only thing we still need Yahoo for)
    const dataMap = await batchFetchDailyCandles(csvSymbols, "1y", 3);
    if (dataMap.size === 0) return null; // Yahoo rate-limited

    // Compute indicators for each stock
    const metricsList: StockMetrics[] = [];
    for (const sym of csvSymbols) {
      const data = dataMap.get(sym);
      if (!data) continue;
      const m = computeMetrics(sym, data.candles);
      if (m) metricsList.push(m);
    }

    // Apply technical + volume filter
    const techPassed = metricsList.filter((m: StockMetrics) =>
      applyTechnicalFilter(m) && m.rsi14 > rsiMin && m.avgVolume30d > volMin
    );
    if (techPassed.length === 0) return null;

    // Apply market cap filter using CSV data (NO Yahoo .info calls!)
    const screened: ScreenedStock[] = [];
    for (const m of techPassed) {
      const csvData = csvMap.get(m.symbol);
      if (!csvData) continue;
      if (csvData.marketCapCr <= mcapMin) continue;
      screened.push({
        ...m,
        longName: csvData.longName,
        sector: csvData.sector,
        industry: csvData.industry,
        marketCapCr: csvData.marketCapCr,
        rank: 0,
      });
    }

    // Sort by composite Signal Score DESC (Phase 1)
    screened.sort((a, b) => (b.signalScore ?? 0) - (a.signalScore ?? 0));
    const top10 = screened.slice(0, topN).map((s, i) => ({ ...s, rank: i + 1 }));

    return {
      universeSize: csvSymbols.length,
      passedData: metricsList.length,
      passedTech: techPassed.length,
      passedMc: screened.length,
      top10,
      runAt: new Date().toISOString(),
      elapsedMs: Date.now() - start,
      cached: false,
      topN,
      filters: { rsiMin, mcapMin, volMin },
      backend: "csv-typescript",
    };
  } catch {
    return null;
  }
}

async function tryTypeScript(topN: number, rsiMin: number, mcapMin: number, volMin: number, start: number) {
  try {
    const universe = dedupUniverse;
    const dataMap = await batchFetchDailyCandles(universe, "1y", 3);
    if (dataMap.size === 0) return null;

    const metricsList: StockMetrics[] = [];
    for (const sym of universe) {
      const data = dataMap.get(sym);
      if (!data) continue;
      const m = computeMetrics(sym, data.candles);
      if (m) metricsList.push(m);
    }

    const techPassed = metricsList.filter((m: StockMetrics) =>
      applyTechnicalFilter(m) && m.rsi14 > rsiMin && m.avgVolume30d > volMin
    );
    if (techPassed.length === 0) return null;

    const techSymbols = techPassed.map((m: StockMetrics) => m.symbol);
    const quoteMap = await fetchBatchQuotes(techSymbols);

    const screened: ScreenedStock[] = [];
    for (const m of techPassed) {
      const q = quoteMap.get(m.symbol);
      if (!q?.marketCap) continue;
      const marketCapCr = q.marketCap / 1e7;
      if (marketCapCr <= mcapMin) continue;
      screened.push({
        ...m,
        longName: (q.longName && q.longName !== "N/A") ? q.longName : (q.shortName || m.symbol),
        sector: "—",
        industry: "—",
        marketCapCr,
        rank: 0,
      });
    }

    screened.sort((a, b) => (b.signalScore ?? 0) - (a.signalScore ?? 0));
    const top10 = screened.slice(0, topN).map((s, i) => ({ ...s, rank: i + 1 }));

    return {
      universeSize: universe.length,
      passedData: metricsList.length,
      passedTech: techPassed.length,
      passedMc: screened.length,
      top10,
      runAt: new Date().toISOString(),
      elapsedMs: Date.now() - start,
      cached: false,
      topN,
      filters: { rsiMin, mcapMin, volMin },
      backend: "typescript",
    };
  } catch {
    return null;
  }
}


