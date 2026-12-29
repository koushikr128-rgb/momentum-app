// GET /api/intraday?sync=1
// Opening Range Breakout (ORB) intraday long/short signals for the Nifty 750
// total-market universe — F&O names are flagged (overnight-shortable via
// futures); cash-market shorts on the rest are intraday-only.
//
// Strategy (standard playbook, defaults not advice): 15-min opening range
// (9:15–9:30 IST); LONG on a 5m close above OR-high + 0.05% AND above VWAP;
// SHORT on a close below OR-low AND below VWAP; stop = OR mid; targets 1.5R/2R;
// no fresh entries after 14:30; both-sides-broken = chop (invalid). See
// src/lib/intraday.ts for the engine and scripts/check_intraday.ts for proof.
//
// Data: Yahoo chart 5m bars (same endpoint the regime route trusts).
//   Pass 1 — today (range=1d) for every Nifty-750 symbol: OR, VWAP, signal state.
//   Pass 2 — range=5d for the top ~48 candidates by OR-window turnover, for a
//            real RVOL baseline (same-time-of-day volume from prior sessions).
// Same market-hours TTL, background refresh and disk persistence as /api/shorts.

import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import {
  Bar, Signal, LateSetup, istDayKey, istMinuteOfDay, lateSignal, orbSignal, splitSessions, vwap,
  SESSION_START_MIN, OR_END_MIN,
} from "@/lib/intraday";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const MARKET_OPEN_TTL_MS = 3 * 60 * 1000; // intraday wants fresher than the screen's 5 min
const MARKET_CLOSED_TTL_MS = 30 * 60 * 1000;
const cacheTtlMs = () => (isNseOpen() ? MARKET_OPEN_TTL_MS : MARKET_CLOSED_TTL_MS);

function istNowParts(now = new Date()) {
  const w = new Date(now.getTime() + IST_OFFSET_MS);
  return {
    day: w.getUTCDay(),
    mins: w.getUTCHours() * 60 + w.getUTCMinutes(),
    date: w.toISOString().slice(0, 10),
    clock: `${String(w.getUTCHours()).padStart(2, "0")}:${String(w.getUTCMinutes()).padStart(2, "0")}`,
  };
}
function isNseOpen(now = new Date()): boolean {
  const p = istNowParts(now);
  return p.day >= 1 && p.day <= 5 && p.mins >= 9 * 60 && p.mins < 16 * 60;
}

const PUBLISHED_PATH = path.join(process.cwd(), "data", "latest_intraday.json");
const FO_LOTS_PATH = path.join(process.cwd(), "data", "fo_lots.json");
const NIFTY500_PATH = path.join(process.cwd(), "data", "nifty500.csv");
const NIFTY750_PATH = path.join(process.cwd(), "data", "nifty750.csv");
const REGIME_CACHE_PATH = path.join(process.cwd(), "data", "regime_cache.json");

// Scan tuning: ~750 Nifty-750 symbols × 1d at concurrency 8 (the 218-symbol
// F&O scans ran ~2-3 s, 750 ran ~6-8 s, so budget ~5-30 s); RVOL pass is 48
// more calls ≈ 5 s. SCAN_DEADLINE_MS caps the whole scan: if Yahoo starts
// throttling (every fetch timing out), the scan returns partial results with
// failed>0 instead of hanging for many minutes.
const SCAN_CONCURRENCY = 8;
const RVOL_TOP_N = 48;
const FETCH_TIMEOUT_MS = 14_000;
const SCAN_DEADLINE_MS = 100_000;

type CacheEntry = { data: any; ts: number };
const cache = new Map<string, CacheEntry>();
let lastSuccessful: CacheEntry | null = null;
let refreshing: Promise<void> | null = null;
// Even explicit (sync=1) runs reuse a scan this fresh — rapid re-clicks must
// not hammer Yahoo with back-to-back 750-symbol scans.
const MIN_RESCAN_MS = 30_000;

async function persistToDisk(data: any) {
  try {
    const payload = { ...data, publishedAt: new Date().toISOString(), publishedFrom: "sandbox" };
<<<<<<< HEAD
    // Atomic write (tmp + rename) — prevents torn published JSON.
    const tmpPath = PUBLISHED_PATH + ".tmp";
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload));
    await fs.promises.rename(tmpPath, PUBLISHED_PATH);
=======
    await fs.promises.writeFile(PUBLISHED_PATH, JSON.stringify(payload));
>>>>>>> origin/main
  } catch {}
}

function loadFoSymbols(): string[] {
  try {
    const j = JSON.parse(fs.readFileSync(FO_LOTS_PATH, "utf-8"));
    const syms: string[] = j.symbols || [];
    return syms.filter((s) => /^[A-Z0-9&\-]+$/.test(s));
  } catch {
    return [];
  }
}

// CSV symbol loader (col 3 of the NSE total-market layout, or col 1 of a
// Symbol-only layout — detected from the header).
function loadCsvSymbols(p: string): string[] {
  try {
    const lines = fs.readFileSync(p, "utf-8").split("\n");
    const header = (lines[0] || "").trim().toLowerCase();
    const col = header.startsWith("symbol") ? 0 : 2;
    const seen = new Set<string>();
    for (const row of lines.slice(1)) { // skip header
      const sym = (row.split(",")[col] || "").trim();
      if (/^[A-Z0-9&\-]+$/.test(sym) && sym !== "NSETEST") seen.add(sym);
    }
    return [...seen];
  } catch {
    return [];
  }
}

function loadNifty500Symbols(): string[] {
  return loadCsvSymbols(NIFTY500_PATH);
}

// F&O names for the futures-shortable badge (same file the old universe used).
function loadFoSet(): Set<string> {
  try {
    const j = JSON.parse(fs.readFileSync(FO_LOTS_PATH, "utf-8"));
    return new Set(((j.symbols || []) as string[]).filter((s) => /^[A-Z0-9&\-]+$/.test(s)));
  } catch {
    return new Set();
  }
}

function loadRegimeGate(): { regime: string | null; breadthPct: number | null } {
  try {
    const j = JSON.parse(fs.readFileSync(REGIME_CACHE_PATH, "utf-8"));
    const st = j?.state || {};
    return { regime: st.regime ?? null, breadthPct: st.breadthPct ?? null };
  } catch {
    return { regime: null, breadthPct: null };
  }
}

async function fetchYahooChart(symbol: string, interval: string, range: string): Promise<{ bars: Bar[]; prevClose: number | null; ok: boolean }> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=false`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        cache: "no-store",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return { bars: [], prevClose: null, ok: false };
      const j: any = await res.json();
      const r = j?.chart?.result?.[0];
      const ts: number[] = r?.timestamp || [];
      const q = r?.indicators?.quote?.[0] || {};
      const bars: Bar[] = [];
      for (let i = 0; i < ts.length; i++) {
        const c = q.close?.[i];
        if (c == null || !Number.isFinite(c)) continue;
        bars.push({
          t: ts[i],
          o: q.open?.[i] ?? c,
          h: q.high?.[i] ?? c,
          l: q.low?.[i] ?? c,
          c,
          v: q.volume?.[i] ?? 0,
        });
      }
      const prevClose = Number.isFinite(r?.meta?.previousClose) ? r.meta.previousClose : null;
      return { bars, prevClose, ok: true };
    } catch (e: any) {
      if (attempt === 1) return { bars: [], prevClose: null, ok: false };
      await new Promise((r2) => setTimeout(r2, 400));
    }
  }
  return { bars: [], prevClose: null, ok: false };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Session pulse for the index: OR band, VWAP, LTP, day change. */
function indexPulse(bars: Bar[], prevClose: number | null) {
  if (bars.length === 0) return null;
  const today = bars;
  const orBars = today.filter((b) => {
    const m = istMinuteOfDay(b.t);
    return m >= SESSION_START_MIN && m < OR_END_MIN;
  });
  const ltp = today[today.length - 1].c;
  return {
    orHigh: orBars.length ? Math.max(...orBars.map((b) => b.h)) : null,
    orLow: orBars.length ? Math.min(...orBars.map((b) => b.l)) : null,
    vwap: vwap(today),
    ltp,
    dayChangePct: prevClose ? (ltp / prevClose - 1) * 100 : null,
    lastBarTime: null as string | null,
  };
}

async function computeIntraday(): Promise<any> {
  const start = Date.now();
  const deadline = start + SCAN_DEADLINE_MS;
  const foSet = loadFoSet();
  const nifty750 = loadCsvSymbols(NIFTY750_PATH);
  const nifty500 = loadNifty500Symbols();
  const symbols = nifty750.length > 0 ? nifty750 : nifty500.length > 0 ? nifty500 : loadFoSymbols(); // 750 → 500 → F&O
  if (symbols.length === 0) {
    return { error: "Universe unavailable (data/nifty750.csv / data/nifty500.csv / data/fo_lots.json all missing)", signals: [], counts: {}, runAt: new Date().toISOString() };
  }

  // ---- Pass 1: today's 5m bars for the whole Nifty-750 universe ----
  const pass1 = await mapLimit(symbols, SCAN_CONCURRENCY, async (sym) => {
    if (Date.now() > deadline) return { sym, bars: [], prevClose: null, ok: false };
    const { bars, prevClose, ok } = await fetchYahooChart(`${sym}.NS`, "5m", "1d");
    return { sym, bars, prevClose, ok };
  });

  let failed = 0;
  const signals: Signal[] = [];
  const late: LateSetup[] = [];
  const orRanked: { sym: string; turnover: number; bars: Bar[]; priorSessions: Bar[][]; prevClose: number | null; signal: Signal }[] = [];
  let dataDate: string | null = null; // IST date of the bars actually scanned

  for (const p of pass1) {
    if (!p.ok) { failed++; continue; }
    if (p.bars.length === 0) continue; // pre-open / renamed symbol — nothing to score
    const sessions = splitSessions(p.bars);
    if (!dataDate) dataDate = istDayKey(sessions[sessions.length - 1][0].t);
    const todaySession = sessions[sessions.length - 1];
    const priorSessions = sessions.slice(0, -1);
    const sig = orbSignal(p.sym, todaySession, priorSessions, p.prevClose);
    if (!sig) continue;
    sig.fno = foSet.has(sig.symbol);
    signals.push(sig);
    // late-entry lane: VWAP pullback continuation for arrivals after the open
    const lateSig = lateSignal(p.sym, todaySession);
    if (lateSig) { lateSig.fno = foSet.has(lateSig.symbol); late.push(lateSig); }
    if ((sig.orTurnover ?? 0) > 0) {
      orRanked.push({ sym: p.sym, turnover: sig.orTurnover!, bars: p.bars, priorSessions, prevClose: p.prevClose });
    }
  }

  // ---- Pass 2: RVOL baseline from 5 days of 5m bars for the liquid leaders ----
  orRanked.sort((a, b) => b.turnover - a.turnover);
  const rvolCandidates = orRanked.slice(0, RVOL_TOP_N);
  await mapLimit(rvolCandidates, SCAN_CONCURRENCY, async (cand) => {
    if (Date.now() > deadline) return;
    const { bars, ok } = await fetchYahooChart(`${cand.sym}.NS`, "5m", "5d");
    if (!ok || bars.length === 0) return;
    const sessions = splitSessions(bars);
    const todayKey = istDayKey(cand.bars[0].t);
    const priors = sessions.filter((s) => istDayKey(s[0].t) !== todayKey);
    if (priors.length === 0) return; // no baseline yet (new listing) — keep pass-1 signal
    const todaySession = sessions.find((s) => istDayKey(s[0].t) === todayKey) || cand.bars;
    const sig = orbSignal(cand.sym, todaySession, priors, cand.prevClose);
    if (!sig) return;
    const idx = signals.findIndex((s) => s.symbol === cand.sym);
    if (idx >= 0) { sig.fno = foSet.has(sig.symbol); signals[idx] = sig; }
  });

  // ---- Index pulse + regime gate ----
  let nifty = null;
  try {
    const { bars, prevClose } = await fetchYahooChart("^NSEI", "5m", "1d");
    nifty = indexPulse(bars, prevClose);
  } catch {}
  const gate = loadRegimeGate();

  const count = (pred: (s: Signal) => boolean) => signals.filter(pred).length;
  const isLive = (s: Signal) => ["long", "long_t1", "long_t2", "short", "short_t1", "short_t2", "stopped"].includes(s.status);
  const phase = isNseOpen() ? "open" : "closed";

  return {
    runAt: new Date().toISOString(),
    source: "yahoo-5m",
    session: { date: dataDate || istNowParts().date, istClock: istNowParts().clock, phase },
    regime: gate,
    nifty,
    signals,
    lateSetups: late,
    counts: {
      scanned: symbols.length,
      withData: signals.length,
      failed,
      longs: count((s) => s.status.startsWith("long")),
      shorts: count((s) => s.status.startsWith("short")),
      stopped: count((s) => s.status === "stopped"),
      armed: count((s) => s.status === "armed"),
      invalid: count((s) => s.status === "invalid"),
      waiting: count((s) => s.status === "waiting"),
      extended: count((s) => s.extended === true),
      late: late.length,
    },
    elapsedMs: Date.now() - start,
  };
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const sync = url.searchParams.get("sync") === "1";

  try {
    // fresh cache → serve (also covers sync=1 — a scan newer than
    // MIN_RESCAN_MS is returned as-is instead of rescanning)
    const cached = cache.get("default");
    if (cached && Date.now() - cached.ts < Math.min(cacheTtlMs(), MIN_RESCAN_MS)) {
      return NextResponse.json({ ...cached.data, cached: true });
    }

    // stale cache + no sync → serve stale and refresh in the background
    if (!sync && cached) {
      if (!refreshing) {
        refreshing = computeIntraday()
          .then((data) => {
            if (!data.error) {
              cache.set("default", { data, ts: Date.now() });
              lastSuccessful = { data, ts: Date.now() };
              persistToDisk(data);
            }
          })
          .catch(() => {})
          .finally(() => { refreshing = null; });
      }
      return NextResponse.json({ ...cached.data, cached: true, refreshing: true });
    }

    // sync (explicit run / first load): wait for the real scan
    const data = await computeIntraday();
    if (data.error) {
      if (lastSuccessful) return NextResponse.json({ ...lastSuccessful.data, stale: true });
      const persisted = safeReadPublished();
      if (persisted) return NextResponse.json({ ...persisted, stale: true });
      return NextResponse.json(data, { status: 503 });
    }
    cache.set("default", { data, ts: Date.now() });
    lastSuccessful = { data, ts: Date.now() };
    persistToDisk(data);
    return NextResponse.json(data);
  } catch (e: any) {
    if (lastSuccessful) return NextResponse.json({ ...lastSuccessful.data, stale: true });
    const persisted = safeReadPublished();
    if (persisted) return NextResponse.json({ ...persisted, stale: true });
    return NextResponse.json({ error: e?.message || "intraday scan failed", signals: [] }, { status: 503 });
  }
}

function safeReadPublished(): any | null {
  try {
    const raw = fs.readFileSync(PUBLISHED_PATH, "utf-8");
    const j = JSON.parse(raw);
    return j?.signals ? j : null;
  } catch {
    return null;
  }
}
