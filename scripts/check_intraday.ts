// Unit check for src/lib/intraday.ts — run: bun scripts/check_intraday.ts
// Covers the trigger rules (close basis + buffer + VWAP filter), the state
// machine (armed/long/short/t1/t2/stopped/invalid/waiting), the entry cutoff,
// RVOL and the grouping. Numbers are asserted, not eyeballed.
import assert from "assert";
import {
  Bar, Signal, IST_OFFSET_S, orbSignal, lateSignal, vwap, rvolAt, splitSessions, groupSignals,
} from "../src/lib/intraday";

let passed = 0;
const check = (name: string, cond: boolean, detail = "") => {
  if (!cond) { console.error(`FAIL  ${name} ${detail}`); process.exitCode = 1; }
  else { passed++; console.log(`ok    ${name} ${detail}`); }
};
const r = (n: number | null | undefined) => (n == null ? null : Math.round(n * 10000) / 10000);

// ---------- 0. offset pin (would have caught the 330s constant bug) ----------
// These assertions use TRUE UTC epochs (no IST_OFFSET_S involvement), so a
// wrong constant can no longer cancel itself out the way it did in bar().
check("IST_OFFSET_S = 5h30m in seconds", IST_OFFSET_S === 19800);
const realEpoch0915 = Math.floor(Date.UTC(2026, 11, 23, 3, 45, 0) / 1000); // 09:15 IST = 03:45 UTC
import { istMinuteOfDay, istClock, istDayKey } from "../src/lib/intraday";
check("istMinuteOfDay(true epoch) = 555", istMinuteOfDay(realEpoch0915) === 555);
check("istClock(true epoch) = 09:15", istClock(realEpoch0915) === "09:15");
check("istDayKey(true epoch) = session date", istDayKey(realEpoch0915) === "2026-12-23");

/** Build one 5m bar from an IST wall-clock start ("09:15" on "2026-12-23"). */
const bar = (date: string, hm: string, o: number, h: number, l: number, c: number, v: number): Bar => {
  const [y, mo, d] = date.split("-").map(Number);
  const [hh, mm] = hm.split(":").map(Number);
  const t = Math.floor(Date.UTC(y, mo - 1, d, hh, mm) / 1000) - IST_OFFSET_S;
  return { t, o, h, l, c, v };
};
const session = (date: string, rows: [string, number, number, number, number, number][]): Bar[] =>
  rows.map(([hm, o, h, l, c, v]) => bar(date, hm, o, h, l, c, v));

const DAY = "2026-12-23";

// ---------- 1. clean long day: breakout → T1 → T2 ----------
const longDay = session(DAY, [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 101, 101.2, 100.4, 101, 1200],
  ["09:25", 100.8, 101, 100.5, 100.8, 800],
  ["09:30", 101, 102, 101.5, 101.9, 900],
  ["09:35", 102, 102.8, 101.8, 102.5, 800],
  ["09:40", 102.5, 104, 102.4, 103.95, 1100],
  ["09:45", 104, 104.9, 103.8, 104.8, 900],
  ["09:50", 104.8, 105.2, 104.5, 105, 700],
]);
const s1 = orbSignal("LONGCO", longDay, [], 100) as Signal;
check("long: orHigh/orLow", s1.orHigh === 101.2 && s1.orLow === 99.9);
check("long: orMid (float-safe)", r(s1.orMid) === 100.55);
check("long: status + direction", s1.status === "long_t2" && s1.direction === "long");
check("long: entry = trigger close", s1.entryPrice === 101.9 && s1.triggerPrice === 101.9);
check("long: trigger time", s1.triggerTime === "09:30");
check("long: stop = OR mid", r(s1.stopPrice) === 100.55);
check("long: T1 = 1.5R", r(s1.t1) === 103.925);
check("long: T2 = 2R", r(s1.t2) === 104.6);
check("long: R multiple at last close 105", r(s1.rMultiple) === r((105 - 101.9) / 1.35));
check("long: vwap side above", s1.vwapSide === "above");
check("long: dayChangePct", r(s1.dayChangePct) === 5);

// ---------- 2. clean short day ----------
// orHigh 200.2, orLow 198 → mid 199.1; entry 197.5 → risk 1.6, T1 195.1, T2 194.3
const shortDay = session(DAY, [
  ["09:15", 200, 200.2, 199.4, 199.8, 900],
  ["09:20", 199.8, 200, 198.6, 198.9, 1100],
  ["09:25", 198.9, 199.5, 198, 198.2, 900],
  ["09:30", 198, 198.4, 197.3, 197.5, 800],
  ["09:35", 197.5, 197.8, 196, 196.2, 700],
  ["09:40", 196, 196.5, 194, 194.2, 900],
]);
const s2 = orbSignal("SHORTCO", shortDay, [], 200) as Signal;
check("short: status + direction", s2.status === "short_t2" && s2.direction === "short");
check("short: entry", s2.entryPrice === 197.5);
check("short: stop = OR mid", r(s2.stopPrice) === 199.1);
check("short: T1/T2 below", r(s2.t1) === 195.1 && r(s2.t2) === 194.3);
check("short: vwap side below", s2.vwapSide === "below");

// ---------- 2b. chase guard: LTP already ran >2% past the trigger ----------
check("ext: long run +3.04% → extended", s1.extended === true && r(s1.extPct) === r((105 - 101.9) / 101.9 * 100));
check("ext: short run −1.67% → not extended", s2.extended === false && r(s2.extPct) === r((197.5 - 194.2) / 197.5 * 100));
const shortExtDay = session(DAY, [
  ["09:15", 200, 200.2, 199.4, 199.8, 900],
  ["09:20", 199.8, 200, 198.6, 198.9, 1100],
  ["09:25", 198.9, 199.5, 198, 198.2, 900],
  ["09:30", 198, 198.4, 197.3, 197.5, 800],
  ["09:35", 197.5, 197.8, 196, 196.2, 700],
  ["09:40", 196, 196.5, 192, 192.2, 900],
]);
const s2x = orbSignal("SHORTEXT", shortExtDay, [], 200) as Signal;
check("ext: short run −2.68% → extended", s2x.extended === true && s2x.status === "short_t2" && r(s2x.extPct) === r((197.5 - 192.2) / 197.5 * 100));
const longNearDay = session(DAY, [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 101, 101.2, 100.4, 101, 1200],
  ["09:25", 100.8, 101, 100.5, 100.8, 800],
  ["09:30", 101, 102, 101.5, 101.9, 900],
  ["09:35", 102, 103.2, 102.2, 103.1, 800],
]);
const s1n = orbSignal("LONGNEAR", longNearDay, [], 100) as Signal;
check("ext: long run +1.18% → not extended", s1n.extended === false && s1n.status === "long" && r(s1n.extPct) === r((103.1 - 101.9) / 101.9 * 100));

// ---------- 3. stopped out ----------
const stopDay = session(DAY, [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 101, 101.2, 100.4, 101, 1200],
  ["09:25", 100.8, 101, 100.5, 100.8, 800],
  ["09:30", 101, 102, 101.5, 101.9, 900],
  ["09:35", 101, 101.4, 100.2, 100.4, 800],
]);
const s3 = orbSignal("STOPCO", stopDay, [], 100) as Signal;
check("stopped: status", s3.status === "stopped");
check("stopped: entry kept for the record", s3.entryPrice === 101.9 && s3.triggerTime === "09:30");
check("stopped: R = -1 (exits AT the stop)", s3.rMultiple === -1);

// ---------- 4. whipsaw: upper-wick break (below VWAP, no trigger) then a low break ----------
// The 09:30 bar has a long upper wick: close breaks the OR high but the bar's
// typical price (weighted by 20000 shares) keeps VWAP above the close → no long.
const whipsawDay = session(DAY, [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 100.5, 100.9, 100.2, 100.8, 900],
  ["09:25", 100.8, 101.1, 100.3, 100.6, 800],
  ["09:30", 101.3, 103, 101.2, 101.3, 20000],
  ["09:35", 100.8, 100.9, 99.4, 99.5, 900],
]);
const s4 = orbSignal("CHOPCO", whipsawDay, [], 100) as Signal;
check("whipsaw: both sides closed through → invalid", s4.status === "invalid");
check("whipsaw: no entry recorded", s4.entryPrice === null && s4.triggerTime === null);

// ---------- 5. VWAP-blocked break stays armed ----------
const fadeDay = session(DAY, [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 100.5, 100.9, 100.2, 100.8, 900],
  ["09:25", 100.8, 101.1, 100.3, 100.6, 800],
  ["09:30", 101.3, 103, 101.2, 101.3, 20000],
  ["09:35", 101, 101.4, 100.8, 101, 600],
  ["09:40", 101, 101.3, 100.9, 101.1, 500],
]);
const s5 = orbSignal("FADECO", fadeDay, [], 100) as Signal;
check("fade: break blocked by VWAP → armed", s5.status === "armed");
check("ext: armed has no entry → never extended", !s5.extended && s5.extPct == null);
check("fade: distance to nearer trigger", s5.distancePct !== null && s5.distancePct >= 0);

// ---------- 6. waiting: opening range not complete ----------
const earlyDay = session(DAY, [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 101, 101.2, 100.4, 101, 1200],
]);
const s6 = orbSignal("EARLYCO", earlyDay, [], 100) as Signal;
check("waiting: status before 9:30", s6.status === "waiting" && s6.orComplete === false);
check("waiting: partial range still shown", s6.orHigh === 101.2);

// ---------- 7. entry cutoff: late break does not fire ----------
const lateDay = session(DAY, [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 101, 101.2, 100.4, 101, 1200],
  ["09:25", 100.8, 101, 100.5, 100.8, 800],
  ["14:35", 101, 102.4, 100.9, 102.2, 3000],
  ["14:40", 102.2, 102.8, 102, 102.6, 2000],
]);
const s7 = orbSignal("LATECO", lateDay, [], 100) as Signal;
check("cutoff: late breakout stays armed", s7.status === "armed");
check("cutoff: no trigger recorded", s7.triggerTime === null && s7.entryPrice === null);

// ---------- 8. RVOL ----------
const prior1 = session("2026-12-22", [
  ["09:15", 100, 100.5, 99.8, 100.2, 2000],
  ["09:20", 100.2, 100.6, 100, 100.4, 2000],
  ["09:25", 100.4, 100.8, 100.1, 100.5, 2000],
]);
const prior2: Bar[] = prior1.map((b) => ({ ...b, v: 4000 }));
const todayVols = longDay.slice(0, 3); // OR vols 1000+1200+800 = 3000
check("rvol: prior1 mean 6000 → 0.5", r(rvolAt(todayVols, [prior1], 570)) === 0.5);
check("rvol: prior1+prior2 mean 9000 → 0.3333", r(rvolAt(todayVols, [prior1, prior2], 570)) === r(1 / 3));
check("rvol: no baseline → null", rvolAt(todayVols, [], 570) === null);
const s8 = orbSignal("RVOLCO", longDay, [prior1], 100) as Signal;
check("signal carries rvol", r(s8.rvol) === 0.5);

// ---------- 9. helpers ----------
check("vwap: single bar = typical price", vwap([bar(DAY, "10:00", 101, 101, 99, 100, 3)]) === 100);
check("splitSessions: 2 days", splitSessions([...longDay, ...prior1]).length === 2);
check("no bars → null", orbSignal("EMPTYCO", [], [], 100) === null);

// ---------- 10. grouping ----------
const g = groupSignals([s5, s1, s4, s3, s2]);
check("group: live = triggered + stopped", g.live.length === 3 && g.armed.length === 1 && g.invalid.length === 1);
check("group: live sorted by |R| desc", Math.abs(g.live[0].rMultiple ?? 0) >= Math.abs(g.live[1].rMultiple ?? 0));

// ---------- 6. late entries: VWAP pullback continuation ----------
// The engine decides against the CUMULATIVE vwap at each bar close; these
// fixtures replicate that number independently so every threshold is honest.
const cumVwap = (bars: Bar[], i: number): number => {
  let pv = 0, vol = 0;
  for (let k = 0; k <= i; k++) pv += ((bars[k].h + bars[k].l + bars[k].c) / 3) * bars[k].v, vol += bars[k].v;
  return pv / vol;
};

// stretch (no touch) → touch (close holds above vwap) → resume close > pullback high
const longLateBars: [string, number, number, number, number, number][] = [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 100.5, 101.2, 100.4, 101, 1200],
  ["09:25", 101, 101, 100.5, 100.8, 800],
  ["09:30", 100.8, 101.3, 100.7, 101.1, 900],  // touches vwap but no ≥1% stretch yet → ignored
  ["09:35", 101.1, 101.5, 100.9, 101.3, 900],  // same — still pre-move
  ["09:40", 101.3, 102.5, 101.4, 102.3, 1100], // stretch ≥1% above running vwap, no touch
  ["09:45", 102.3, 102.4, 101.2, 101.4, 800],  // pullback touches vwap, close holds → armed
  ["09:50", 101.4, 101.8, 101.3, 101.6, 700],  // pullback continues, structure intact
  ["10:35", 101.6, 102.7, 101.5, 102.7, 900],  // resume close > pullback high 102.4 (after 10:30)
];
const longLate = lateSignal("LATECO", session(DAY, longLateBars)) as NonNullable<ReturnType<typeof lateSignal>>;
{
  const stop = 101.2 * 0.999, risk = 102.7 - stop;
  check("late: resume entry fired at 10:35", longLate.status === "long" && longLate.direction === "long");
  check("late: entry = resume close", longLate.entryPrice === 102.7 && longLate.triggerTime === "10:35");
  check("late: stop below pullback low", r(longLate.stopPrice) === r(stop) && r(longLate.pullLevel) === 101.2);
  check("late: T1 1R / T2 1.5R", r(longLate.t1) === r(102.7 + risk) && r(longLate.t2) === r(102.7 + 1.5 * risk));
  check("late: extension magnitude recorded", r(longLate.vwapExtPct) === r((102.7 / vwap(session(DAY, longLateBars))! - 1) * 100));
  check("late: fresh entry not extended", longLate.extended === false && longLate.extPct === 0);
}

const armedLate = lateSignal("ARMEDL", session(DAY, longLateBars.slice(0, 8))) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: touch without resume → armed", armedLate.status === "armed" && armedLate.entryPrice == null && armedLate.triggerTime === "09:45" && armedLate.pullLevel === 101.2);

const preWindow = [...longLateBars.slice(0, 8).map((b) => b), ["09:55", 101.6, 102.7, 101.6, 102.7, 900] as [string, number, number, number, number, number]];
const preWinSig = lateSignal("PREWIN", session(DAY, preWindow)) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: resume before 10:30 does not enter", preWinSig.status === "armed" && preWinSig.entryPrice == null);

const cutoffBars = [...longLateBars.slice(0, 8).map((b) => b), ["14:35", 101.6, 102.7, 101.6, 102.7, 900] as [string, number, number, number, number, number]];
const cutoffSig = lateSignal("CUTL", session(DAY, cutoffBars)) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: resume after 14:30 cutoff stays armed", cutoffSig.status === "armed" && cutoffSig.entryPrice == null);

const stopBars = [...longLateBars.map((b) => b), ["10:40", 102.7, 102.7, 101.0, 101.0, 800] as [string, number, number, number, number, number]];
const stopSig = lateSignal("STOPL", session(DAY, stopBars)) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: close back through the stop → out at −1R", stopSig.status === "stopped" && stopSig.rMultiple === -1 && stopSig.entryPrice === 102.7);

const chaseBars = [...longLateBars.map((b) => b), ["10:40", 102.7, 105.0, 102.6, 105.0, 800] as [string, number, number, number, number, number]];
const chaseSig = lateSignal("CHASEL", session(DAY, chaseBars)) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: +2.24% past entry → extended (skipped)", chaseSig.status === "long_t1" && chaseSig.extended === true && r(chaseSig.extPct) === r((105.0 - 102.7) / 102.7 * 100));

// vwap loss kills the thesis: the 10:35 break must NOT enter against the OLD
// structure — it can only re-arm via a fresh touch
const resetBars: [string, number, number, number, number, number][] = [
  ...longLateBars.slice(0, 8).map((b) => b),
  ["09:55", 101.4, 101.5, 100.9, 100.9, 700],  // closes below vwap → thesis dead, reset
  ["10:35", 101.4, 102.7, 101.4, 102.7, 900],  // re-stretch + fresh touch same bar → re-armed, NOT entered
];
const resetSig = lateSignal("RESETL", session(DAY, resetBars)) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: vwap loss resets — re-arm only, no stale entry", resetSig.status === "armed" && resetSig.entryPrice == null && resetSig.triggerTime === "10:35");

const waitingSig = lateSignal("WAITL", session(DAY, longLateBars.slice(0, 6))) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: stretched but no pullback yet → waiting", waitingSig.status === "waiting" && waitingSig.entryPrice == null && waitingSig.pullLevel == null);

// risk floor: pullback hugging vwap + shallow resume → microscopic R stays armed
const tightBars: [string, number, number, number, number, number][] = [
  ["09:15", 100, 100.8, 99.9, 100.5, 1000],
  ["09:20", 100.5, 101.2, 100.4, 101, 1200],
  ["09:25", 101, 101, 100.5, 100.8, 800],
  ["09:30", 100.8, 101.5, 100.7, 101.2, 900],
  ["09:35", 101.2, 102.2, 101.1, 102, 900],
  ["09:40", 102, 102.8, 101.6, 102.6, 1100],   // stretch
  ["09:45", 102.6, 101.45, 101.28, 101.35, 800], // touch hugging vwap (low 101.28)
  ["10:35", 101.35, 101.46, 101.3, 101.456, 900], // shallow resume — risk < 0.3%
];
const tightSig = lateSignal("TIGHTL", session(DAY, tightBars)) as NonNullable<ReturnType<typeof lateSignal>>;
check("late: risk floor — microscopic stop stays armed", tightSig.status === "armed" && tightSig.entryPrice == null);

// short mirror
const shortLateBars: [string, number, number, number, number, number][] = [
  ["09:15", 100, 100.3, 99.6, 99.9, 900],
  ["09:20", 99.9, 100, 99.5, 99.7, 1000],
  ["09:25", 99.7, 99.9, 99.4, 99.6, 800],
  ["09:30", 99.6, 99.8, 98.9, 99.1, 900],
  ["09:35", 99.1, 99.3, 98.2, 98.5, 1000],  // stretch ≥1% below running vwap
  ["09:40", 98.5, 98.8, 97.9, 98.1, 800],   // still stretched, no touch yet
  ["09:45", 98.1, 99.0, 98.0, 98.6, 800],   // pullback up to vwap, close holds below → armed
  ["10:35", 98.6, 98.7, 97.4, 97.5, 900],   // resume close < pullback low 98.0 (after 10:30)
];
const shortLate = lateSignal("LATES", session(DAY, shortLateBars)) as NonNullable<ReturnType<typeof lateSignal>>;
{
  // the 09:35 bar spans vwap→−1.2% in one bar: it stretches AND touches, so the
  // engine arms immediately with that bar's high as the pullback anchor
  const stop = 99.3 * 1.001, risk = stop - 97.5;
  check("late short: resume entry fired", shortLate.status === "short" && shortLate.direction === "short");
  check("late short: entry/stop/targets", shortLate.entryPrice === 97.5 && r(shortLate.stopPrice) === r(stop) && r(shortLate.t1) === r(97.5 - risk) && r(shortLate.t2) === r(97.5 - 1.5 * risk) && r(shortLate.pullLevel) === 99.3);
}

console.log(`\n${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
