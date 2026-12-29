// Opening Range Breakout (ORB) intraday signal engine — pure functions, no I/O.
//
// Strategy (standard NSE intraday playbook; every number is a default, not advice):
//   * Opening range = the first 15 minutes, 9:15–9:30 IST (three 5m bars).
//   * LONG when a 5m bar CLOSES above OR-high (+0.05% buffer) AND above the
//     session VWAP. SHORT when a bar closes below OR-low (−buffer) AND below VWAP.
//     Close-basis triggers filter the wick fakeouts that plague touch-basis systems.
//   * Stop = the OR midpoint (≈0.4–0.9% risk); targets = 1.5R and 2R.
//   * Whipsaw guard: if the price closes beyond BOTH sides of the range before
//     a clean trigger, the range is dead — the day is marked invalid (chop).
//   * Time guards: no fresh entries after 14:30 IST (edge decays); square-off
//     reminder at 15:15, session ends 15:30.
//   * RVOL: today's cumulative volume through the OR window ÷ the average of
//     the same-window volume over the prior sessions — the classic ORB quality
//     filter (breakouts on above-average open volume follow through).
//
// Everything runs on bar-CLOSE events (5m bars, Yahoo chart timestamps are bar
// STARTS), so signals are deterministic and replayable from the same data.

export type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };

// IST = UTC + 5h30m = +19800 SECONDS. (Written as (h*60+m)*60 on purpose —
// 5*60+30 reads like "5h30m" but equals 330 s, which silently shifts every IST
// conversion by 5h25m and empties the opening range. Guarded by a unit check.)
export const IST_OFFSET_S = (5 * 60 + 30) * 60; // 19800 s = 5h30m
export const SESSION_START_MIN = 9 * 60 + 15; // 555
export const OR_END_MIN = 9 * 60 + 30; // 570
export const ENTRY_CUTOFF_MIN = 14 * 60 + 30; // 870
export const SQUARE_OFF_MIN = 15 * 60 + 15; // 915
export const SESSION_END_MIN = 15 * 60 + 30; // 930

export const BREAKOUT_BUFFER = 0.0005; // 0.05% beyond the OR edge, close basis
export const TARGET_R1 = 1.5;
export const TARGET_R2 = 2.0;

export type SignalStatus =
  | "waiting"      // session running but the opening range is not complete yet
  | "armed"        // OR set, no clean trigger yet — watch the levels
  | "long"         // triggered long, below T1
  | "long_t1"      // long, T1 reached (book half, trail rest)
  | "long_t2"      // long, T2 reached
  | "short"
  | "short_t1"
  | "short_t2"
  | "stopped"      // triggered, then closed back through the OR mid — out
  | "invalid";     // closed beyond both sides of the OR before a trigger (chop)

export type Signal = {
  symbol: string;
  status: SignalStatus;
  direction: "long" | "short" | null;
  orHigh: number | null;
  orLow: number | null;
  orMid: number | null;
  orComplete: boolean;
  rangeWidthPct: number | null; // OR width as % of prev close
  rangeQuality: "tight" | "normal" | "wide" | null;
  vwap: number | null;
  vwapSide: "above" | "below" | null; // where the LTP sits vs VWAP
  rvol: number | null; // OR-window volume vs prior sessions' average
  orTurnover: number | null; // Σ typical×volume over the OR window (liquidity proxy)
  ltp: number; // last 5m bar close (≤5 min old when the market is open)
  prevClose: number | null;
  dayChangePct: number | null;
  triggerPrice: number | null; // bar close that fired the entry
  triggerTime: string | null; // IST HH:MM of the trigger bar
  entryPrice: number | null;
  stopPrice: number | null;
  t1: number | null;
  t2: number | null;
  rMultiple: number | null; // (ltp − entry) / risk — live mark for triggered trades
  distancePct: number | null; // armed only: % move to the nearer breakout level
  lastBarTime: string | null; // IST HH:MM of the last bar seen
  fno?: boolean; // in the NSE F&O list → shortable overnight via futures (metadata set by the route)
  extPct?: number | null; // % LTP already ran past the trigger in the trade direction (live positions)
  extended?: boolean; // extPct > 2% → the move is gone; fresh entries on this signal are skipped
};

// ---- IST helpers (Yahoo bar timestamps are epoch SECONDS at bar START) ----

export function istDayKey(tSec: number): string {
  return new Date((tSec + IST_OFFSET_S) * 1000).toISOString().slice(0, 10);
}

export function istMinuteOfDay(tSec: number): number {
  const d = new Date((tSec + IST_OFFSET_S) * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function istClock(tSec: number): string {
  const d = new Date((tSec + IST_OFFSET_S) * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

/** Split a multi-day 5m series into per-session bar lists (ascending by time). */
export function splitSessions(bars: Bar[]): Bar[][] {
  const days = new Map<string, Bar[]>();
  for (const b of bars) {
    if (!Number.isFinite(b.t) || !Number.isFinite(b.c)) continue;
    const key = istDayKey(b.t);
    const list = days.get(key) || [];
    list.push(b);
    days.set(key, list);
  }
  return [...days.values()].sort((a, b) => a[0].t - b[0].t);
}

/** Session VWAP (cumulative typical-price × volume) over the given bars. */
export function vwap(bars: Bar[]): number | null {
  let pv = 0;
  let vol = 0;
  for (const b of bars) {
    if (!Number.isFinite(b.c) || !Number.isFinite(b.v)) continue;
    pv += ((b.h + b.l + b.c) / 3) * b.v;
    vol += b.v;
  }
  return vol > 0 ? pv / vol : null;
}

/** Cumulative volume of bars whose START lies in [session start, untilMin). */
export function cumulativeVolume(bars: Bar[], untilMin: number): number {
  let vol = 0;
  for (const b of bars) {
    const m = istMinuteOfDay(b.t);
    if (m >= SESSION_START_MIN && m < untilMin) vol += Number.isFinite(b.v) ? b.v : 0;
  }
  return vol;
}

/**
 * Relative volume: today's cumulative volume through `untilMin` ÷ the average
 * of the same window across the prior sessions. null when there is no baseline.
 */
export function rvolAt(todaySession: Bar[], priorSessions: Bar[][], untilMin: number): number | null {
  const today = cumulativeVolume(todaySession, untilMin);
  if (today <= 0 || priorSessions.length === 0) return null;
  const baselines = priorSessions
    .map((s) => cumulativeVolume(s, untilMin))
    .filter((v) => v > 0);
  if (baselines.length === 0) return null;
  const avg = baselines.reduce((a, b) => a + b, 0) / baselines.length;
  return avg > 0 ? today / avg : null;
}

type Opts = {
  targetR1?: number;
  targetR2?: number;
  buffer?: number;
  entryCutoffMin?: number;
  /** override the session clock (epoch s); default = last bar start + 5m */
  nowSec?: number;
};

/**
 * Compute the ORB signal for one symbol from its 5m bars.
 * `todaySession` = today's bars only; `priorSessions` = the previous sessions
 * (oldest → newest, used for the RVOL baseline). Returns null with no bars.
 */
export function orbSignal(
  symbol: string,
  todaySession: Bar[],
  priorSessions: Bar[][],
  prevClose: number | null,
  opts: Opts = {},
): Signal | null {
  const targetR1 = opts.targetR1 ?? TARGET_R1;
  const targetR2 = opts.targetR2 ?? TARGET_R2;
  const buffer = opts.buffer ?? BREAKOUT_BUFFER;
  const cutoff = opts.entryCutoffMin ?? ENTRY_CUTOFF_MIN;

  const bars = [...todaySession].filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c)).sort((a, b) => a.t - b.t);
  if (bars.length === 0) return null;

  const lastBar = bars[bars.length - 1];
  const nowMin = opts.nowSec != null ? istMinuteOfDay(opts.nowSec) : istMinuteOfDay(lastBar.t + 300);
  const lastBarClock = istClock(lastBar.t);

  // Opening range: bar STARTS in [9:15, 9:30)
  const orBars = bars.filter((b) => {
    const m = istMinuteOfDay(b.t);
    return m >= SESSION_START_MIN && m < OR_END_MIN;
  });
  const orComplete = orBars.length >= 3;
  const orHigh = orBars.length ? Math.max(...orBars.map((b) => b.h)) : null;
  const orLow = orBars.length ? Math.min(...orBars.map((b) => b.l)) : null;
  const orMid = orHigh != null && orLow != null ? (orHigh + orLow) / 2 : null;
  const sessionVwap = vwap(bars);

  const ltp = lastBar.c;
  const dayChangePct = prevClose && prevClose > 0 ? (ltp / prevClose - 1) * 100 : null;
  const rangeWidthPct = orHigh != null && orLow != null && prevClose
    ? ((orHigh - orLow) / prevClose) * 100
    : null;
  const rangeQuality = rangeWidthPct == null ? null
    : rangeWidthPct <= 0.8 ? "tight"
    : rangeWidthPct <= 1.8 ? "normal"
    : "wide";
  const orTurnover = orBars.length
    ? orBars.reduce((a, b) => a + ((b.h + b.l + b.c) / 3) * (Number.isFinite(b.v) ? b.v : 0), 0)
    : null;

  const base: Omit<Signal, "status" | "direction"> = {
    symbol,
    orHigh, orLow, orMid,
    orComplete,
    rangeWidthPct, rangeQuality,
    vwap: sessionVwap,
    vwapSide: sessionVwap != null ? (ltp >= sessionVwap ? "above" : "below") : null,
    rvol: rvolAt(bars, priorSessions, OR_END_MIN),
    orTurnover,
    ltp,
    prevClose,
    dayChangePct,
    triggerPrice: null,
    triggerTime: null,
    entryPrice: null,
    stopPrice: null,
    t1: null,
    t2: null,
    rMultiple: null,
    distancePct: null,
    lastBarTime: lastBarClock,
  };

  // Pre-range: nothing has resolved yet.
  if (!orComplete) {
    return { ...base, status: "waiting", direction: null };
  }

  const postBars = bars.filter((b) => {
    const m = istMinuteOfDay(b.t);
    return m >= OR_END_MIN && m < SESSION_END_MIN + 5;
  });

  // Walk the day bar by bar (close basis). vwapUpTo = session VWAP including
  // the current bar's close — the filter a real trader would check at that moment.
  let cumPV = orBars.reduce((a, b) => a + ((b.h + b.l + b.c) / 3) * (Number.isFinite(b.v) ? b.v : 0), 0);
  let cumV = orBars.reduce((a, b) => a + (Number.isFinite(b.v) ? b.v : 0), 0);
  const vwapUpTo = (b: Bar): number => {
    const pv = cumPV + ((b.h + b.l + b.c) / 3) * (Number.isFinite(b.v) ? b.v : 0);
    const vol = cumV + (Number.isFinite(b.v) ? b.v : 0);
    return vol > 0 ? pv / vol : sessionVwap ?? b.c;
  };

  let sawAbove = false;
  let sawBelow = false;
  let status: SignalStatus = "armed";
  let direction: "long" | "short" | null = null;
  let entry: number | null = null;
  let stop: number | null = null;
  let t1: number | null = null;
  let t2: number | null = null;
  let triggerTime: string | null = null;

  for (const b of postBars) {
    const barMin = istMinuteOfDay(b.t);
    const closeVwap = vwapUpTo(b);
    cumPV += ((b.h + b.l + b.c) / 3) * (Number.isFinite(b.v) ? b.v : 0);
    cumV += Number.isFinite(b.v) ? b.v : 0;
    const longBreak = b.c >= orHigh! * (1 + buffer);
    const shortBreak = b.c <= orLow! * (1 - buffer);

    if (direction === null) {
      sawAbove = sawAbove || longBreak;
      sawBelow = sawBelow || shortBreak;
      if (sawAbove && sawBelow) {
        // both sides of the range closed through before a clean trigger — chop
        status = "invalid";
        break;
      }
      // fresh entries only until the cutoff (existing positions keep tracking)
      if (barMin > cutoff) continue;
      if (longBreak && b.c > closeVwap) {
        direction = "long";
        entry = b.c;
        stop = orMid!;
        t1 = entry + targetR1 * (entry - stop);
        t2 = entry + targetR2 * (entry - stop);
        triggerTime = istClock(b.t);
        status = "long";
      } else if (shortBreak && b.c < closeVwap) {
        direction = "short";
        entry = b.c;
        stop = orMid!;
        t1 = entry - targetR1 * (stop - entry);
        t2 = entry - targetR2 * (stop - entry);
        triggerTime = istClock(b.t);
        status = "short";
      }
      continue;
    }

    // in a position: exits checked on bar close, T2 before T1
    if (direction === "long") {
      if (b.c <= stop!) {
        status = "stopped";
        // the strategy exits AT the stop: R = -1 regardless of where the day
        // ends (one trade per day — no re-entry modeling)
        return {
          ...base,
          status,
          direction,
          triggerPrice: entry,
          triggerTime,
          entryPrice: entry,
          stopPrice: stop,
          t1, t2,
          rMultiple: -1,
          distancePct: null,
        };
      }
      if (b.c >= t2!) { status = "long_t2"; continue; }
      if (b.c >= t1!) status = "long_t1";
      else status = "long";
    } else {
      if (b.c >= stop!) {
        status = "stopped";
        return {
          ...base,
          status,
          direction,
          triggerPrice: entry,
          triggerTime,
          entryPrice: entry,
          stopPrice: stop,
          t1, t2,
          rMultiple: -1,
          distancePct: null,
        };
      }
      if (b.c <= t2!) { status = "short_t2"; continue; }
      if (b.c <= t1!) status = "short_t1";
      else status = "short";
    }
  }

  // Live marks from the last close.
  const rMultiple = entry != null && stop != null && entry !== stop
    ? (ltp - entry) / (entry - stop)
    : null;
  // Chase guard: how far the LTP already ran past the trigger in the trade
  // direction. >2% = the easy part of the move is gone — fresh entries on
  // this signal are skipped (UI hides them; the counts still report them).
  const extPct = entry != null && entry > 0 && (direction === "long" || direction === "short")
    ? ((direction === "long" ? ltp - entry : entry - ltp) / entry) * 100
    : null;
  let distancePct: number | null = null;
  if (status === "armed" && orHigh != null && orLow != null && ltp > 0) {
    const up = ((orHigh * (1 + buffer)) - ltp) / ltp;
    const down = (ltp - (orLow * (1 - buffer))) / ltp;
    distancePct = Math.min(up, down) * 100;
  }

  return {
    ...base,
    status,
    direction,
    triggerPrice: entry,
    triggerTime,
    entryPrice: entry,
    stopPrice: stop,
    t1,
    t2,
    rMultiple,
    distancePct,
    extPct,
    extended: extPct != null && extPct > 2,
  };
}

const LIVE_STATUSES: SignalStatus[] = ["long", "long_t1", "long_t2", "short", "short_t1", "short_t2", "stopped"];

// ---- Late entries: VWAP pullback continuation -----------------------------
//
// Why: an ORB trigger is only tradeable near its trigger bar. Hours later the
// opening range is stale — the "stop at OR mid" is meaningless far away and the
// morning edge (range expansion on institutional flow) is gone. What stays
// tradeable all day is the pullback to VWAP: fair value is institutionally
// anchored, so a morning move that stretches away from VWAP and then pulls
// back to it offers a tight, well-defined continuation entry instead of a chase.
//
//   * LONG: post-OR price stretches ≥1% above session VWAP, pulls back to a
//     touch of VWAP (low within 0.15%, close holds above), then a 5m CLOSE
//     breaks the pullback high → resume entry. Stop below the pullback low.
//   * SHORT: mirror below VWAP.
//   * Entries only from 10:30 IST (pullbacks before that are ORB territory)
//     and never after the 14:30 fresh-entry cutoff.
//   * Targets 1R / 1.5R — smaller than ORB's because the session is older.
//   * Risk floor 0.3%: if the pullback hugs VWAP so tightly that the stop is
//     microscopic, fees dominate — the setup stays armed instead of entering.
//   * Losing VWAP (a close through it against the direction) kills the thesis
//     and resets the watch.

export const LATE_START_MIN = 10 * 60 + 30; // 630 — pullback entries valid from here
const LATE_EXT_MIN_PCT = 0.01; // move must stretch ≥1% away from VWAP first
const LATE_TOUCH_TOL = 0.0015; // pullback touch: within 0.15% of VWAP
const LATE_BREAKOUT_BUFFER = BREAKOUT_BUFFER; // 0.05% beyond the pullback extreme, close basis
const LATE_STOP_PAD = 0.001; // stop sits 0.1% beyond the pullback extreme
const LATE_RISK_FLOOR = 0.003; // min 0.3% entry→stop or the setup stays armed
const LATE_T1_R = 1.0;
const LATE_T2_R = 1.5;

export type LateStatus = "waiting" | "armed" | "long" | "long_t1" | "long_t2" | "short" | "short_t1" | "short_t2" | "stopped";

export type LateSetup = {
  symbol: string;
  status: LateStatus;
  direction: "long" | "short";
  vwap: number;
  vwapExtPct: number | null; // how far the morning move stretched from VWAP, %
  pullLevel: number | null; // pullback extreme (low for long / high for short) — risk anchor
  breakLevel: number | null; // pullback structure to reclaim — the resume trigger
  triggerTime: string | null; // resume bar clock when entered; touch bar clock when armed
  entryPrice: number | null;
  stopPrice: number | null;
  t1: number | null;
  t2: number | null;
  rMultiple: number | null;
  ltp: number;
  lastBarTime: string | null;
  extPct: number | null; // chase guard, same semantics as ORB
  extended: boolean;
  fno?: boolean;
};

type LateOpts = { nowSec?: number; entryCutoffMin?: number };

/** VWAP pullback continuation for late arrivals — see the block comment above. */
export function lateSignal(symbol: string, todaySession: Bar[], opts: LateOpts = {}): LateSetup | null {
  const cutoff = opts.entryCutoffMin ?? ENTRY_CUTOFF_MIN;
  const bars = [...todaySession]
    .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c))
    .sort((a, b) => a.t - b.t);
  if (bars.length < 6) return null; // need a real morning, not 2 bars

  const v = vwap(bars);
  if (v == null || v <= 0) return null;
  const lastBar = bars[bars.length - 1];
  const lastBarClock = istClock(lastBar.t);
  const ltp = lastBar.c;

  type Dir = "long" | "short";
  const make = (dir: Dir, status: LateStatus, fields: Partial<LateSetup>): LateSetup => {
    const entry = fields.entryPrice ?? null;
    const extPct = entry != null && entry > 0
      ? ((dir === "long" ? ltp - entry : entry - ltp) / entry) * 100
      : null;
    return {
      symbol,
      status,
      direction: dir,
      vwap: v,
      vwapExtPct: null,
      pullLevel: null,
      breakLevel: null,
      triggerTime: null,
      entryPrice: null,
      stopPrice: null,
      t1: null,
      t2: null,
      rMultiple: null,
      ltp,
      lastBarTime: lastBarClock,
      extPct,
      extended: extPct != null && extPct > 2,
      ...fields,
    };
  };

  // Evaluate both sides; the side with the completed trade (or, failing that,
  // the armed setup) wins. A stock can't sensibly do both at once.
  const results: LateSetup[] = [];
  for (const dir of ["long", "short"] as Dir[]) {
    const up = dir === "long";
    let moved = false; // stretched ≥1% from VWAP
    let extExtreme: number | null = null; // furthest point of the move (high for long)
    let armed = false;
    let pullExtreme: number | null = null; // pullback anchor (low for long)
    let breakLevel: number | null = null; // pullback structure to reclaim (high for long)
    let touchTime: string | null = null;
    let entered = false;
    let entry: number | null = null;
    let stop: number | null = null;
    let t1: number | null = null;
    let t2: number | null = null;
    let status: LateStatus = "armed";
    let triggerTime: string | null = null;
    let rMultiple: number | null = null;

    // Cumulative VWAP through each bar's close — the value a trader actually
    // sees at that moment (final-session vwap is only reported, never used for
    // decisions, so closed-session replays stay causal).
    let cumPV = 0;
    let cumV = 0;
    for (const b of bars) {
      if (istMinuteOfDay(b.t) < OR_END_MIN) {
        cumPV += ((b.h + b.l + b.c) / 3) * (Number.isFinite(b.v) ? b.v : 0);
        cumV += Number.isFinite(b.v) ? b.v : 0;
      }
    }
    const typ = (b: Bar) => (b.h + b.l + b.c) / 3;
    const vwapUpTo = (b: Bar): number => {
      const pv = cumPV + typ(b) * (Number.isFinite(b.v) ? b.v : 0);
      const vol = cumV + (Number.isFinite(b.v) ? b.v : 0);
      return vol > 0 ? pv / vol : v;
    };

    for (const b of bars) {
      const m = istMinuteOfDay(b.t);
      if (m < OR_END_MIN || m >= SESSION_END_MIN + 5) continue;
      const vNow = vwapUpTo(b);
      cumPV += typ(b) * (Number.isFinite(b.v) ? b.v : 0);
      cumV += Number.isFinite(b.v) ? b.v : 0;
      const extOk = up ? b.h >= vNow * (1 + LATE_EXT_MIN_PCT) : b.l <= vNow * (1 - LATE_EXT_MIN_PCT);
      const touched = up ? b.l <= vNow * (1 + LATE_TOUCH_TOL) : b.h >= vNow * (1 - LATE_TOUCH_TOL);
      const holdsVwap = up ? b.c > vNow : b.c < vNow;
      const lostVwap = !holdsVwap;

      if (entered) {
        // manage the position on bar closes (same convention as ORB)
        if (up) {
          if (b.c <= stop!) {
            status = "stopped";
            rMultiple = -1;
            break;
          }
          if (b.c >= t2!) { status = "long_t2"; continue; }
          if (b.c >= t1!) status = "long_t1";
        } else {
          if (b.c >= stop!) {
            status = "stopped";
            rMultiple = -1;
            break;
          }
          if (b.c <= t2!) { status = "short_t2"; continue; }
          if (b.c <= t1!) status = "short_t1";
        }
        continue;
      }

      if (moved && lostVwap) {
        // thesis dead — the move failed back through fair value; start over
        moved = false;
        armed = false;
        extExtreme = null;
        pullExtreme = null;
        breakLevel = null;
        touchTime = null;
      }

      if (extOk) {
        extExtreme = up
          ? Math.max(extExtreme ?? b.h, b.h)
          : Math.min(extExtreme ?? b.l, b.l);
        moved = true;
      }

      if (!moved) continue;

      if (!armed) {
        if (touched && holdsVwap) {
          armed = true;
          pullExtreme = up ? b.l : b.h;
          breakLevel = up ? b.h : b.l;
          touchTime = istClock(b.t);
        }
        continue;
      }

      // armed: resume check first — against the structure UP TO the PRIOR bar
      // (a bar can't break its own high), then fold this bar into the structure
      const fired = up
        ? b.c >= breakLevel! * (1 + LATE_BREAKOUT_BUFFER)
        : b.c <= breakLevel! * (1 - LATE_BREAKOUT_BUFFER);
      if (fired && m >= LATE_START_MIN && m < cutoff) {
        const e = b.c;
        const s = up ? pullExtreme! * (1 - LATE_STOP_PAD) : pullExtreme! * (1 + LATE_STOP_PAD);
        const risk = Math.abs(e - s) / e;
        if (risk >= LATE_RISK_FLOOR) {
          entry = e;
          stop = s;
          const r = Math.abs(e - s);
          t1 = up ? e + LATE_T1_R * r : e - LATE_T1_R * r;
          t2 = up ? e + LATE_T2_R * r : e - LATE_T2_R * r;
          triggerTime = istClock(b.t);
          entered = true;
          status = up ? "long" : "short";
        }
        continue;
      }

      if (up) {
        pullExtreme = Math.min(pullExtreme!, b.l);
        breakLevel = Math.max(breakLevel!, b.h);
      } else {
        pullExtreme = Math.max(pullExtreme!, b.h);
        breakLevel = Math.min(breakLevel!, b.l);
      }
    }

    if (!moved && !armed && !entered) continue;
    rMultiple = entered && status !== "stopped" && entry != null && stop != null && entry !== stop
      ? (up ? ltp - entry : entry - ltp) / Math.abs(entry - stop)
      : rMultiple;
    const statusOut: LateStatus = !entered && !armed && moved ? "waiting" : status;
    results.push(make(dir, statusOut, {
      vwapExtPct: extExtreme != null ? ((extExtreme / v) - 1) * 100 * (up ? 1 : -1) : null,
      pullLevel: pullExtreme,
      breakLevel,
      triggerTime: triggerTime ?? touchTime,
      entryPrice: entry,
      stopPrice: stop,
      t1,
      t2,
      rMultiple,
    }));
  }

  if (results.length === 0) return null;
  // prefer a completed trade over an armed pullback over a stretched watch
  return results.find((s) => s.entryPrice != null && s.status !== "armed" && s.status !== "waiting")
    ?? results.find((s) => s.status === "armed")
    ?? results[0];
}

/** Group + sort a signal list for the panel: live trades, armed watchlist, chop. */
export function groupSignals(signals: Signal[]): {
  live: Signal[];
  armed: Signal[];
  invalid: Signal[];
} {
  const live = signals
    .filter((s) => LIVE_STATUSES.includes(s.status))
    .sort((a, b) => Math.abs(b.rMultiple ?? 0) - Math.abs(a.rMultiple ?? 0));
  const armed = signals
    .filter((s) => s.status === "armed")
    .sort((a, b) => (b.rvol ?? 0) - (a.rvol ?? 0) || (b.orTurnover ?? 0) - (a.orTurnover ?? 0));
  const invalid = signals
    .filter((s) => s.status === "invalid")
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
  return { live, armed, invalid };
}
