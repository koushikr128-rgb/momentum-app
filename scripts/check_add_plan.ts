// Unit check for src/lib/add-plan.ts — run: bun scripts/check_add_plan.ts
// Covers every state, the zone edges, tick snapping and the re-anchor after an
// average. Numbers are asserted, not eyeballed.
import assert from "assert";
import { getAddPlan } from "../src/lib/add-plan";

const r = (n: number) => Math.round(n * 100) / 100;
let passed = 0;
const check = (name: string, cond: boolean, detail = "") => {
  if (!cond) { console.error(`FAIL  ${name} ${detail}`); process.exitCode = 1; }
  else { passed++; console.log(`ok    ${name} ${detail}`); }
};
const row = (label: string, p: ReturnType<typeof getAddPlan>) =>
  `state=${p.state} level=${r(p.level)} zoneLow=${r(p.zoneLow)} avg=${r(p.avgAfter)} risk ${r(p.riskBefore)}->${r(p.riskAfter)} dip=${r(p.dipPct)}%`;

// Base position: entry 1000, stop 950 (risk 50), 10 shares.
// Level = 975 (halfway), zone bottom = 962.50 (three-quarters).
let p = getAddPlan(1000, 950, 10, 1010);
console.log("wait      ", row("", p));
check("wait: level halfway to stop", p.level === 975);
check("wait: zone bottom at 3/4", p.zoneLow === 962.5);
check("wait: state", p.state === "wait");
check("wait: avg after add at level = 987.50", p.avgAfter === 987.5);
check("wait: risk 500 -> 750", p.riskBefore === 500 && p.riskAfter === 750);
check("wait: dip -3.47%", r(p.dipPct) === -3.47);

p = getAddPlan(1000, 950, 10, 975);
console.log("add@level ", row("", p));
check("add at the level", p.state === "add" && p.addPrice === 975 && p.avgAfter === 987.5);

p = getAddPlan(1000, 950, 10, 969);
console.log("add@mid   ", row("", p));
check("add mid-zone uses live price", p.state === "add" && p.addPrice === 969 && p.avgAfter === 984.5 && p.riskAfter === 690);

p = getAddPlan(1000, 950, 10, 962.5);
check("zone bottom edge is still add", p.state === "add");

p = getAddPlan(1000, 950, 10, 962);
console.log("noadd     ", row("", p));
check("just below the zone -> noadd", p.state === "noadd");

p = getAddPlan(1000, 950, 10, 950);
console.log("stopped   ", row("", p));
check("at the stop -> stopped", p.state === "stopped");
check("below the stop -> stopped", getAddPlan(1000, 950, 10, 940).state === "stopped");

check("no stop -> nostop", getAddPlan(1000, 0, 10, 980).state === "nostop");
check("stop above entry -> nostop", getAddPlan(100, 105, 10, 98).state === "nostop");

p = getAddPlan(723.37, 690, 13, 730);
console.log("snap      ", row("", p));
check("level snaps to 0.05 tick", r(p.level) === 706.7, `level=${p.level}`);
check("zone bottom snaps to 0.05 tick", r(p.zoneLow) === 698.35, `zoneLow=${p.zoneLow}`);

p = getAddPlan(100, 99.98, 10, 100);
check("tight stop keeps zone >= 1 tick", p.zoneLow < p.level, `level=${p.level} zoneLow=${p.zoneLow}`);

// After averaging 10 more at 975: entry 987.50, stop unchanged at 950, 20 shares.
p = getAddPlan(987.5, 950, 20, 975);
console.log("re-anchor ", row("", p));
check("re-anchored level = 968.75", r(p.level) === 968.75);
check("re-anchored zone bottom = 959.40", r(p.zoneLow) === 959.4);
check("back to wait above the new level", p.state === "wait");

console.log(`\n${passed} checks passed${process.exitCode ? " — WITH FAILURES" : ""}`);
