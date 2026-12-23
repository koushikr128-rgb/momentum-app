// Add / average-down plan for an open long position.
//
// One pre-committed add, no larger than the original lot, at the halfway point
// between the entry and the stop. Deeper than that — once price has travelled
// three-quarters of the way to the stop — the setup is failing and adding is
// just catching a falling knife, so the plan switches to "hands off". The stop
// itself never moves.
//
// Everything is derived from the position's own entry and stop, so after an
// average the plan re-anchors on the new average and the same stop.

export type AddPlanState = "wait" | "add" | "noadd" | "stopped" | "nostop";

export interface AddPlan {
  /** wait: level not reached yet · add: inside the add zone · noadd: too close to the stop · stopped: at/below the stop · nostop: no usable stop below the entry */
  state: AddPlanState;
  /** level to add at — halfway between entry and stop, snapped to the ₹0.05 tick */
  level: number;
  /** bottom of the add zone — three-quarters of the way from entry to stop; no adds below it */
  zoneLow: number;
  /** price the add is costed at: the level, or the live price once inside the zone */
  addPrice: number;
  /** average entry after adding the same quantity at addPrice */
  avgAfter: number;
  /** money at risk if the stop is hit, before / after that add */
  riskBefore: number;
  riskAfter: number;
  /** fall from the current price down to the level (negative while the level is below it) */
  dipPct: number;
}

const TICK = 0.05; // NSE tick size — the level has to be a price an order can sit at
const snapTick = (n: number) => Math.round(n / TICK) * TICK;

export function getAddPlan(entry: number, stop: number, shares: number, currentPrice: number): AddPlan {
  const risk = entry - stop;
  // A blank stop is stored as 0 — without a real stop below the entry there is
  // nothing to anchor an add level to.
  if (!(entry > 0) || !(stop > 0) || !(risk > 0) || !(shares > 0) || !(currentPrice > 0)) {
    return { state: "nostop", level: 0, zoneLow: 0, addPrice: 0, avgAfter: 0, riskBefore: 0, riskAfter: 0, dipPct: 0 };
  }

  const level = snapTick(entry - risk / 2);
  let zoneLow = snapTick(entry - (risk * 3) / 4);
  if (zoneLow >= level) zoneLow = level - TICK; // very tight stop: keep the zone at least one tick wide

  let state: AddPlanState;
  if (currentPrice <= stop) state = "stopped";
  else if (currentPrice < zoneLow) state = "noadd";
  else if (currentPrice <= level) state = "add";
  else state = "wait";

  // Inside the zone the add happens at the live price (better than the level);
  // before it, at the level itself.
  const addPrice = state === "add" ? currentPrice : level;
  const avgAfter = (entry + addPrice) / 2;

  return {
    state,
    level,
    zoneLow,
    addPrice,
    avgAfter,
    riskBefore: risk * shares,
    riskAfter: (avgAfter - stop) * shares * 2,
    dipPct: ((level - currentPrice) / currentPrice) * 100,
  };
}
