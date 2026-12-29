// GET /api/journal  → server-backed trade journal (cross-origin persistence)
// POST /api/journal → upsert partial journal { positions, closedTrades, watchlist,
//                       heldStocks, screenHistory, changeHistory, telegramConfig }
//
// Why: the trade journal lived ONLY in browser localStorage, which is per-origin.
// Every new domain (sandbox preview subdomain, the public site) started with an
// empty journal — "all my trades disappeared". This file is the single source of
// truth; the browser keeps a localStorage mirror for instant load.
//
// Storage: data/trade_journal.json, written atomically (tmp + rename) so a
// concurrent request can never snapshot a torn file (the bug that corrupted
// latest_shorts.json / regime_cache.json before).
//
// Durability notes:
// - Sandbox: /home/z/my-project persists across recycles → durable.
// - Public site: instance storage is temporary; if the file is ever lost, any
//   browser that still holds the localStorage mirror re-uploads it on mount
//   (self-healing push-up in Dashboard.tsx).

import { NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const JOURNAL_PATH = path.join(process.cwd(), "data", "trade_journal.json");

const ARRAY_KEYS = ["positions", "closedTrades", "watchlist", "heldStocks", "screenHistory", "changeHistory"] as const;
type ArrayKey = (typeof ARRAY_KEYS)[number];

const CAPS: Record<ArrayKey, number> = {
  positions: 2000,
  closedTrades: 2000,
  watchlist: 1000,
  heldStocks: 1000,
  screenHistory: 200,
  changeHistory: 20,
};

function sanitizeArray(key: ArrayKey, v: unknown): any[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const filtered = v.filter((x) => typeof x === "string" || (x && typeof x === "object"));
  return filtered.slice(-CAPS[key]);
}

async function readJournal(): Promise<any | null> {
  try {
    const raw = await fs.readFile(JOURNAL_PATH, "utf-8");
    const d = JSON.parse(raw);
    return d && typeof d === "object" ? d : null;
  } catch {
    return null;
  }
}

async function writeJournal(d: any): Promise<void> {
  const tmp = JOURNAL_PATH + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(d, null, 2));
  await fs.rename(tmp, JOURNAL_PATH);
}

export async function GET() {
  try {
    const d = await readJournal();
    if (!d) return NextResponse.json({ data: null });
    return NextResponse.json({ data: d, updatedAt: d.updatedAt || null });
  } catch (e: any) {
    // Never fail hard — the client treats any non-OK body as "no server data".
    return NextResponse.json({ data: null, error: String(e?.message || e).slice(0, 140) });
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ ok: false, error: "Invalid body" }, { status: 400 });
    }
    const cur = (await readJournal()) || {};
    const next: any = { ...cur, updatedAt: new Date().toISOString() };
    for (const k of ARRAY_KEYS) {
      if (k in body) {
        const v = sanitizeArray(k, body[k]);
        if (v) next[k] = v;
      }
    }
    if ("telegramConfig" in body && body.telegramConfig && typeof body.telegramConfig === "object") {
      next.telegramConfig = body.telegramConfig;
    }
    await writeJournal(next);
    return NextResponse.json({ ok: true, updatedAt: next.updatedAt });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: String(e?.message || e).slice(0, 140) }, { status: 200 });
  }
}
