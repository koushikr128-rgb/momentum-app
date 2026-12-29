// Market Regime API — multi-source fallback chain:
// 1. Kite historical (if connected — MOST RELIABLE; real broker data, no rate limits)
// 2. Yahoo direct (Node chart endpoint — best keyless source; rate-limited 429 at times)
// 3. Python yfinance (last resort; broken on most envs — crumb 401 + numpy error)
// 4. Kite OHLC quote (degraded — live price only)
// 5. Stale cache (30 min)
// 6. Graceful fallback (CHOP / 0.5)
//
// Every response carries a `sources` map + `status` + `dataSource` so the client
// can tell live data apart from a degraded/fallback default. On total failure
// (source 6) the route returns HTTP 503 with a descriptive error listing which
// sources failed and why — so the dashboard's amber error card shows the REAL
// reason (e.g. "Yahoo rate-limited (429); Python crumb invalid (401)") instead
// of a generic "could not fetch" message.

import { NextResponse } from "next/server";
import { batchFetchDailyCandles } from "@/lib/yahoo";
import { computeMetrics } from "@/lib/indicators";
import { classifyRegime, RegimeState, MarketRegime } from "@/lib/regime";
import { fetchHistoricalData, fetchOHLCQuote } from "@/lib/kite";
import type { Candle } from "@/lib/yahoo";
import { exec, execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const RENDER_URL = process.env.RENDER_URL || "";
const IS_SANDBOX = !RENDER_URL && process.env.VERCEL !== "1";

type SourceName = "kite" | "yahoo" | "nse" | "python" | "kite_ohlc" | "cache";
type SourceResult = { tried: boolean; ok: boolean; reason?: string; candles?: number };
type SourcesMap = Record<SourceName, SourceResult>;

function freshSources(): SourcesMap {
  return {
    kite: { tried: false, ok: false },
    yahoo: { tried: false, ok: false },
    nse: { tried: false, ok: false },
    python: { tried: false, ok: false },
    kite_ohlc: { tried: false, ok: false },
    cache: { tried: false, ok: false },
  };
}

/** Human-readable list of which sources were tried and what happened.
 *  Reasons are truncated so the dashboard error card stays readable; the full
 *  detail remains in the structured `sources` map + server logs. */
function summarizeSources(sources: SourcesMap): string {
  const parts: string[] = [];
  for (const [name, s] of Object.entries(sources)) {
    if (!s.tried) {
      if (s.reason) parts.push(`${name}: not tried (${s.reason})`);
      continue;
    }
    if (s.ok) {
      parts.push(`${name}: ok${s.candles ? ` (${s.candles} candles)` : ""}`);
    } else {
      const reason = s.reason ? ` — ${s.reason.slice(0, 100)}` : "";
      parts.push(`${name}: failed${reason}`);
    }
  }
  return parts.join("; ");
}

async function fetchNiftyViaPython(): Promise<{
  candles: Candle[] | null;
  breadth: { advancing: number; total: number };
  reason?: string;
  via?: "nse" | "python";
}> {
  // 1. Try Render backend (Vercel deployment)
  if (RENDER_URL) {
    try {
      const res = await fetch(`${RENDER_URL}/nifty`, {
        cache: "no-store",
        signal: AbortSignal.timeout(25000),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.nifty_candles && data.nifty_candles.length >= 220) {
          return {
            candles: data.nifty_candles as Candle[],
            breadth: {
              advancing: data.breadth?.advancing || 0,
              total: data.breadth?.total || 0,
            },
          };
        }
      }
    } catch (e: any) {
      console.error("[regime] Render fetch failed:", e.message);
      return { candles: null, breadth: { advancing: 0, total: 0 }, reason: `Render fetch failed: ${e.message}` };
    }
    return { candles: null, breadth: { advancing: 0, total: 0 }, reason: "Render backend returned no data" };
  }

  // 2. NSE backend (sandbox): index candles via one ^NSEI chart call + breadth
  //    from the LOCAL bhavcopy store (whole universe, zero extra downloads).
  //    Falls back below if the script/store isn't present.
  const nseScript = path.join(process.cwd(), "scripts", "nse_backend.py");
  const nseReady = IS_SANDBOX
    && fs.existsSync(nseScript)
    && fs.existsSync(path.join(process.cwd(), "data", "nse_history.csv.gz"));
  let nseFailReason = "";
  if (!nseReady) {
    nseFailReason = "NSE backend unavailable (not sandbox or missing store)";
  }
  try {
    const python = process.env.PYTHON
      || (fs.existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "python3");
    const { stdout, stderr } = await execFileAsync(
      python, [nseScript, "nifty"],
      { timeout: 25_000, maxBuffer: 10 * 1024 * 1024, env: { ...process.env, PYTHONPATH: process.env.PYTHONPATH || "" } }
    );
    if (stderr) console.error("[regime] NSE stderr:", stderr.slice(0, 200));
    const data = JSON.parse(stdout.trim().split("\n").pop() || "{}");
    if (data.error || !data.nifty_candles || data.nifty_candles.length < 220) {
      const baseReason = data.error || "insufficient candles returned";
      console.error("[regime] NSE nifty failed:", baseReason);
      nseFailReason = `NSE backend: ${baseReason}`;
    } else {
      return {
        candles: data.nifty_candles as Candle[],
        breadth: {
          advancing: data.breadth?.advancing || 0,
          total: data.breadth?.total || 0,
        },
        via: "nse",
      };
    }
  } catch (e: any) {
    console.error("[regime] NSE exec failed:", e.message);
    const flat = String(e.message || "").replace(/\s+/g, " ").trim();
    nseFailReason = `NSE exec failed: ${flat.slice(0, 300)}`;
  }
  // 3. yfinance backend — legacy fallback when the NSE path failed above.
  const pyScript = path.join(process.cwd(), "scripts", "yfinance_backend.py");
  if (!fs.existsSync(pyScript)) {
    return { candles: null, breadth: { advancing: 0, total: 0 }, reason: nseFailReason || "No NIFTY source available (no NSE store, no yfinance backend)" };
  }
  let pyStderr = "";
  try {
    // Prefer the venv Python 3.12 — pylibs' numpy is built for 3.12, but the
    // system /usr/bin/python3 is 3.13 here and can't load the 3.12 .so. Letting
    // "python3" resolve to 3.13 was the cause of the CHOP/50% fallback.
    const python = process.env.PYTHON
      || (fs.existsSync("/home/z/.venv/bin/python3") ? "/home/z/.venv/bin/python3" : "python3");
    const { stdout, stderr } = await execAsync(`${python} ${pyScript} nifty`, {
      timeout: 25000,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        // No PYTHONPATH=pylibs: pylibs' numpy is a 3.13 wheel that shadows
        // the venv numpy under python3.12 and breaks the import. The venv
        // carries the full stack now.
        PYTHONPATH: process.env.PYTHONPATH || "",
        ...(SYSTEM_CA ? { CURL_CA_BUNDLE: SYSTEM_CA, SSL_CERT_FILE: SYSTEM_CA } : {}),
      },
    });
    if (stderr) {
      pyStderr = stderr.slice(0, 200);
      console.error("[regime] Python stderr:", pyStderr);
    }
    const data = JSON.parse(stdout);
    if (data.error || !data.nifty_candles || data.nifty_candles.length < 220) {
      const baseReason = data.error || "insufficient candles returned";
      console.error("[regime] Python nifty failed:", baseReason);
      return {
        candles: null,
        breadth: { advancing: 0, total: 0 },
        reason: pyStderr ? `${baseReason} (stderr: ${pyStderr.replace(/\s+/g, " ").trim()})` : baseReason,
      };
    }
    return {
      candles: data.nifty_candles as Candle[],
      breadth: {
        advancing: data.breadth?.advancing || 0,
        total: data.breadth?.total || 0,
      },
      via: "python",
    };
  } catch (e: any) {
    console.error("[regime] Python exec failed:", e.message);
    // execAsync's Error.message already embeds stdout+stderr (often a numpy/yfinance
    // traceback); flatten whitespace + cap so the reason stays on one readable line.
    // The full traceback remains in the server log above for debugging.
    const flat = String(e.message || "").replace(/\s+/g, " ").trim();
    const reason = `Python exec failed: ${flat.slice(0, 300)}`;
    return { candles: null, breadth: { advancing: 0, total: 0 }, reason };
  }
}

async function fetchNiftyViaKite(accessToken: string): Promise<Candle[] | null> {
  try {
    const today = new Date();
    const oneYearAgo = new Date(today);
    oneYearAgo.setFullYear(today.getFullYear() - 1);
    const fromDate = oneYearAgo.toISOString().slice(0, 10);
    const toDate = today.toISOString().slice(0, 10);
    const candles = await fetchHistoricalData(accessToken, 256265, fromDate, toDate);
    if (!candles || candles.length < 220) return null;
    return candles.map((c) => ({
      timestamp: Math.floor(new Date(c.date).getTime() / 1000),
      open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume,
    }));
  } catch (e: any) {
    console.error("[regime] Kite NIFTY fetch failed:", e.message);
    return null;
  }
}

async function fetchNiftyViaYahoo(): Promise<Candle[] | null> {
  try {
    // Race the Yahoo fetch against a 12s cap. The Node chart endpoint works reliably
    // (^NSEI returns ~247 candles), but a single fetch can take a few seconds; the old
    // 6s cap was making it fall through to CHOP even when Yahoo would have succeeded.
    // 12s keeps the whole regime call well under the 60s Hobby timeout.
    const result = await Promise.race([
      batchFetchDailyCandles(["^NSEI"], "1y", 1),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 12000)),
    ]);
    const d = result instanceof Map ? result.get("^NSEI") : null;
    if (d && d.candles.length >= 220) return d.candles;
  } catch (e: any) {
    console.error("[regime] Yahoo fetch failed:", e.message);
  }
  return null;
}

async function computeBreadthViaYahoo(): Promise<{ advancing: number; total: number }> {
  const BREADTH_SAMPLE = [
    "RELIANCE", "TCS", "HDFCBANK", "INFY", "ICICIBANK", "HINDUNILVR",
    "ITC", "SBIN", "LT", "BHARTIARTL", "KOTAKBANK", "AXISBANK",
    "ASIANPAINT", "MARUTI", "SUNPHARMA", "TITAN", "ULTRACEMCO", "NESTLEIND", "WIPRO",
    "ONGC", "NTPC", "POWERGRID", "TATAMOTORS", "TATASTEEL", "JSWSTEEL", "HCLTECH",
    "BAJFINANCE", "TECHM", "GRASIM", "COALINDIA", "DRREDDY", "CIPLA", "DIVISLAB",
    "HDFCLIFE", "SBILIFE", "BRITANNIA", "EICHERMOT", "ADANIENT", "ADANIPORTS",
    "BPCL", "IOC", "TATACONSUM", "HEROMOTOCO", "BAJAJFINSV",
    "INDUSINDBK", "BAJAJ-AUTO", "SHRIRAMFIN",
  ];
  const breadthSymbols = BREADTH_SAMPLE.map((s) => `${s}.NS`);
    // Cap breadth at 12s — 47 symbols can be slow on Vercel; failing fast keeps
    // the whole regime call under the 60s Hobby timeout.
    const breadthMap = await Promise.race([
      batchFetchDailyCandles(breadthSymbols, "3mo", 2),
      new Promise<Map<string, any>>((resolve) => setTimeout(() => resolve(new Map()), 12000)),
    ]);
  let advancing = 0;
  let total = 0;
  for (const [sym, data] of breadthMap.entries()) {
    if (!data || data.candles.length < 60) continue;
    const m = computeMetrics(sym, data.candles);
    if (!m) continue;
    total++;
    if (m.currentPrice > m.dma50) advancing++;
  }
  return { advancing, total };
}

let cachedRegime: { state: RegimeState; at: number } | null = null;
const FRESH_TTL_MS = 5 * 60 * 1000;
const STALE_TTL_MS = 30 * 60 * 1000;
let lastRegime: MarketRegime | null = null;
let regimeHistory: MarketRegime[] = [];

// Durable regime cache: persist the last successful regime to disk so a
// dev-server restart (which wipes the in-memory cache) still serves recent
// regime data instead of defaulting to CHOP/50% when live sources are briefly
// unavailable (Yahoo 429 / Kite not connected / certifi CA bundle missing).
const REGIME_CACHE_PATH = path.join(process.cwd(), "data", "regime_cache.json");
const DISK_STALE_TTL_MS = 24 * 60 * 60 * 1000; // serve disk cache up to 24h old
// System CA bundle — defensive fallback for curl_cffi if certifi's cacert.pem
// ever goes missing again (it did once, breaking all yfinance SSL handshakes).
const SYSTEM_CA = fs.existsSync("/etc/ssl/certs/ca-certificates.crt")
  ? "/etc/ssl/certs/ca-certificates.crt"
  : undefined;

function loadRegimeFromDisk() {
  try {
    if (!fs.existsSync(REGIME_CACHE_PATH)) return;
    const raw = fs.readFileSync(REGIME_CACHE_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.state && typeof parsed.at === "number") {
      cachedRegime = { state: parsed.state as RegimeState, at: parsed.at };
      console.log(`[regime] loaded disk cache (age ${Math.round((Date.now() - parsed.at) / 60000)} min)`);
    }
  } catch (e: any) {
    console.log("[regime] disk cache load failed:", e.message);
  }
}
loadRegimeFromDisk();

async function persistRegimeToDisk(state: RegimeState) {
  try {
    const fsAsync = await import("fs/promises");
    // Atomic write (tmp + rename) — prevents torn cache JSON.
    const tmpPath = REGIME_CACHE_PATH + ".tmp";
    await fsAsync.writeFile(tmpPath, JSON.stringify({ state, at: Date.now() }, null, 2));
    await fsAsync.rename(tmpPath, REGIME_CACHE_PATH);
  } catch (e: any) {
    console.log("[regime] disk persist failed:", e.message);
  }
}

export async function GET(req: Request) {
  const sources = freshSources();
  try {
    if (cachedRegime && Date.now() - cachedRegime.at < FRESH_TTL_MS) {
      return NextResponse.json({ ...cachedRegime.state, sources });
    }

    const cookieHeader = req.headers.get("cookie") || "";
    let accessToken = cookieHeader.match(/kite_access_token=([^;]+)/)?.[1] || "";
    if (!accessToken) {
      accessToken = req.headers.get("x-kite-token") || "";
    }

    let niftyCandles: Candle[] | null = null;
    let dataSource: RegimeState["dataSource"] = "none";
    let kiteError: string | null = null;
    let breadth = { advancing: 0, total: 0 };

    // Source 1: Kite historical — MOST RELIABLE when the user is connected to Zerodha
    // (real broker data, no rate limits). Yahoo is the best keyless fallback but
    // aggressively rate-limits (429); Python yfinance is broken (crumb 401 + numpy error).
    if (accessToken) {
      sources.kite.tried = true;
      niftyCandles = await fetchNiftyViaKite(accessToken);
      if (niftyCandles) {
        dataSource = "kite";
        sources.kite = { tried: true, ok: true, candles: niftyCandles.length };
      } else {
        kiteError = "Kite historical fetch failed (insufficient permission or token expired)";
        sources.kite = { tried: true, ok: false, reason: kiteError };
      }
    } else {
      sources.kite = { tried: false, ok: false, reason: "not connected to Zerodha" };
    }

    // Source 2: Yahoo direct (Node chart endpoint — best keyless source; ^NSEI returns
    // ~247 candles when Yahoo isn't rate-limiting)
    if (!niftyCandles) {
      sources.yahoo.tried = true;
      niftyCandles = await fetchNiftyViaYahoo();
      if (niftyCandles) {
        dataSource = "yahoo";
        sources.yahoo = { tried: true, ok: true, candles: niftyCandles.length };
      } else {
        sources.yahoo = { tried: true, ok: false, reason: "chart endpoint returned no data (rate-limited HTTP 429 or blocked)" };
      }
    }

    // Source 3: Python yfinance (last resort — broken on most environments;
    // only runs in the sandbox when scripts/ + pylibs/ exist)
    if (!niftyCandles) {
      sources.python.tried = true;
      const pyResult = await fetchNiftyViaPython();
      if (pyResult.candles && pyResult.candles.length >= 220) {
        niftyCandles = pyResult.candles;
        breadth = pyResult.breadth;
        // "nse" = nse_backend.py (index + store breadth); "python" = legacy
        // yfinance backend. Label the actual winner, not the umbrella step.
        dataSource = pyResult.via === "nse" ? "nse" : "python";
        sources[pyResult.via === "nse" ? "nse" : "python"] = { tried: true, ok: true, candles: pyResult.candles.length };
      } else {
        sources.python = { tried: true, ok: false, reason: pyResult.reason || "insufficient candles" };
      }
    }

    // Source 4: Kite OHLC quote (degraded)
    if (!niftyCandles && accessToken) {
      sources.kite_ohlc.tried = true;
      try {
        const ohlc = await fetchOHLCQuote(accessToken, "NSE:NIFTY 50");
        if (ohlc && ohlc.last_price > 0) {
          sources.kite_ohlc = { tried: true, ok: true, candles: 0 };
          const changePct = ohlc.previous_close > 0
            ? (ohlc.last_price / ohlc.previous_close - 1) * 100 : 0;
          let degradedRegime: MarketRegime = "CHOP";
          if (changePct > 0.7) degradedRegime = "RISK-ON";
          else if (changePct < -0.7) degradedRegime = "RISK-OFF";

          const degradedState: RegimeState = {
            regime: degradedRegime,
            sizeMultiplier: degradedRegime === "RISK-ON" ? 0.75 : degradedRegime === "RISK-OFF" ? 0.35 : 0.5,
            niftyClose: ohlc.last_price,
            niftyChangePct: changePct,
            niftyAbove50dma: changePct > 0,
            niftyAbove200dma: changePct > 0,
            nifty50dma: ohlc.previous_close,
            nifty200dma: ohlc.previous_close,
            breadthPct: 50,
            breadthAdvancing: 0,
            breadthTotal: 0,
            volatilityPct: 0,
            description: `Live NIFTY: ${changePct.toFixed(2)}% today (degraded — historical data unavailable)`,
            recommendation: degradedRegime === "RISK-ON"
              ? "Market up strongly today — lean long but verify with full regime later"
              : degradedRegime === "RISK-OFF"
                ? "Market down strongly today — defensive posture, reduce sizes"
                : "Market choppy today — selective deployment only",
            flippedSessionsAgo: 0,
            previousRegime: lastRegime,
            asOf: new Date().toISOString(),
            dataSource: "kite_ohlc",
            status: "degraded",
            sources,
          };
          cachedRegime = { state: degradedState, at: Date.now() };
          await persistRegimeToDisk(degradedState);
          return NextResponse.json(degradedState);
        } else {
          sources.kite_ohlc = { tried: true, ok: false, reason: "OHLC quote returned no last_price" };
        }
      } catch (e: any) {
        console.error("[regime] Kite OHLC fallback failed:", e.message);
        sources.kite_ohlc = { tried: true, ok: false, reason: `OHLC fetch failed: ${e.message}` };
      }
    }

    // Source 5: Stale cache (in-memory, backed by disk — loaded on startup).
    // Serve up to 24h-old regime data as stale/degraded rather than falling to
    // CHOP; the disk backing means a dev-server restart doesn't lose it.
    if (!niftyCandles) {
      sources.cache.tried = true;
      const cacheAgeMs = cachedRegime ? Date.now() - cachedRegime.at : Infinity;
      if (cachedRegime && cacheAgeMs < DISK_STALE_TTL_MS) {
        sources.cache = { tried: true, ok: true };
        const ageMin = Math.round(cacheAgeMs / 60000);
        const staleState: RegimeState = {
          ...cachedRegime.state,
          stale: true,
          status: "degraded",
          dataSource: "stale",
          sources,
          description: `${cachedRegime.state.description} (cached ${ageMin} min ago — live data sources unavailable)`,
        } as RegimeState;
        return NextResponse.json(staleState);
      } else {
        sources.cache = { tried: true, ok: false, reason: cachedRegime ? `cache ${Math.round(cacheAgeMs / 60000)} min old (>24h)` : "no cache on disk" };
      }
    }

    // Source 6: Graceful fallback — ALL sources failed. Return HTTP 503 so the
    // dashboard's `!res.ok` branch fires + the amber error card shows the real
    // reason. Body still carries the safe CHOP/50% default so any caller that
    // ignores status keeps working.
    if (!niftyCandles) {
      const failureSummary = summarizeSources(sources);
      const reason = !accessToken
        ? `Not connected to Zerodha and all keyless sources unavailable. `
        : kiteError
          ? `${kiteError}. `
          : "";
      const fullError = `${reason}All regime data sources failed — ${failureSummary}. Defaulting to CHOP / 50% size as a safety posture. Connect Zerodha for reliable data, or retry in a minute.`;
      console.error("[regime] All sources failed:", failureSummary);
      return NextResponse.json({
        error: fullError,
        regime: "CHOP",
        sizeMultiplier: 0.5,
        niftyClose: 0,
        niftyChangePct: 0,
        niftyAbove50dma: false,
        niftyAbove200dma: false,
        nifty50dma: 0,
        nifty200dma: 0,
        breadthPct: 50,
        breadthAdvancing: 0,
        breadthTotal: 0,
        volatilityPct: 0,
        description: "Data unavailable — defaulting to CHOP / 50% size as a safety posture",
        recommendation: fullError,
        flippedSessionsAgo: 0,
        previousRegime: null,
        asOf: new Date().toISOString(),
        dataSource: "none",
        status: "fallback",
        sources,
      }, { status: 503 });
    }

    // Fetch breadth if still 0
    if (breadth.total === 0) {
      try {
        breadth = await computeBreadthViaYahoo();
      } catch (e: any) {
        console.error("[regime] Breadth fetch failed:", e.message);
      }
    }

    const state = classifyRegime(niftyCandles, breadth.advancing, breadth.total, lastRegime, regimeHistory);
    if (!state) {
      return NextResponse.json(
        { error: "Could not classify regime", regime: "CHOP", sizeMultiplier: 0.5, status: "fallback", dataSource: "none", sources },
        { status: 500 }
      );
    }

    state.dataSource = dataSource;
    state.status = "live";
    state.sources = sources;

    if (state.regime !== lastRegime) {
      regimeHistory.push(state.regime);
      if (regimeHistory.length > 30) regimeHistory = regimeHistory.slice(-30);
      lastRegime = state.regime;
    }

    cachedRegime = { state, at: Date.now() };
    await persistRegimeToDisk(state);
    return NextResponse.json(state);
  } catch (e: any) {
    console.error("[regime] Error:", e.message);
    if (cachedRegime && Date.now() - cachedRegime.at < STALE_TTL_MS) {
      return NextResponse.json({ ...cachedRegime.state, stale: true, status: "degraded", dataSource: "stale", sources });
    }
    return NextResponse.json(
      { error: e.message || "Unknown error", regime: "CHOP", sizeMultiplier: 0.5, status: "fallback", dataSource: "none", sources },
      { status: 503 }
    );
  }
}
