// Unit check for src/lib/intraday.ts — run: bun scripts/check_intraday.ts
// Covers the trigger rules (close basis + buffer + VWAP filter), the state
// machine (armed/long/short/t1/t2/stopped/invalid/waiting), the entry cutoff,
// RVOL and the grouping. Numbers are asserted, not eyeballed.
import assert from "assert";
import {
  Bar, Signal, IST_OFFSET_S, orbSignal, vwap, rvolAt, splitSessions, groupSignals,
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

console.log(`\n${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
