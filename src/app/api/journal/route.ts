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
import { existsSync as fsExists } from "fs";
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

// ---------------------------------------------------------------------------
// GitHub bridge — makes the journal survive server switches and restarts.
//
// The sandbox and the public site are DIFFERENT servers, each with its own
// data/trade_journal.json ("disappeared again" when the user moved to the
// published site). The repo mirror already published latest_screen.json this
// way: the sandbox can git-push (credentials in .git), the public site can
// read raw.githubusercontent.com without any credentials:
//
//   sandbox POST /api/journal → local file → throttled git push to the repo
//   public  GET  /api/journal → local file empty? → adopt the GitHub copy
//
// On the public cloud there is no .git (packing skips it), so pushes silently
// no-op there and the instance's own updates stay local until the next deploy
// seeds it. The repo copy is the durable cross-server backup.
// ---------------------------------------------------------------------------
const GITHUB_RAW_JOURNAL =
  "https://raw.githubusercontent.com/koushikr128-rgb/momentum-app/main/data/trade_journal.json";

function journalHasContent(d: any): boolean {
  if (!d || typeof d !== "object") return false;
  for (const k of ["positions", "closedTrades", "watchlist", "heldStocks"] as const) {
    if (Array.isArray(d[k]) && d[k].length > 0) return true;
  }
  return false;
}

let lastGithubFetchMs = 0;
async function fetchGithubJournal(): Promise<any | null> {
  // Throttle: raw is cache-busted but GitHub's CDN can lag ~30-60s behind a
  // push; don't hammer it on every cold read.
  if (Date.now() - lastGithubFetchMs < 30_000) return null;
  lastGithubFetchMs = Date.now();
  try {
    const res = await fetch(`${GITHUB_RAW_JOURNAL}?t=${Date.now().toString(36)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const d = await res.json();
    return d && typeof d === "object" ? d : null;
  } catch {
    return null;
  }
}

let lastPushedAt = 0;
let lastPushedJson = "";
let pushInFlight: Promise<void> | null = null;

// Best-effort background git push of the CURRENT journal file. Serialized and
// throttled (min 3 min between pushes; only when the content actually changed)
// because journal POSTs are debounced-but-frequent while git push is slow.
function scheduleJournalPush() {
  const gitDir = path.join(process.cwd(), ".git");
  if (!fsExists(gitDir)) return; // public cloud: no repo — local copy only
  if (pushInFlight) return;
  pushInFlight = (async () => {
    try {
      await new Promise((r) => setTimeout(r, 4000)); // let bursts of POSTs settle
      const raw = await fs.readFile(JOURNAL_PATH, "utf-8");
      if (raw === lastPushedJson) return; // nothing changed since last push
      if (Date.now() - lastPushedAt < 3 * 60_000) return; // rate-limit
      const { exec } = await import("child_process");
      const { promisify } = await import("util");
      const execAsync = promisify(exec);
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "koushikr128-rgb",
        GIT_AUTHOR_EMAIL: "koushikr128-rgb@users.noreply.github.com",
        GIT_COMMITTER_NAME: "koushikr128-rgb",
        GIT_COMMITTER_EMAIL: "koushikr128-rgb@users.noreply.github.com",
      };
      await execAsync("git add data/trade_journal.json", { cwd: process.cwd(), timeout: 15000 });
      try {
        await execAsync(`git commit -m "journal sync — ${new Date().toISOString()}"`, {
          cwd: process.cwd(), timeout: 15000, env: gitEnv,
        });
      } catch (e: any) {
        if (/nothing to commit|no changes added/i.test(String(e?.message))) return;
        throw e;
      }
      await execAsync("git push origin main", { cwd: process.cwd(), timeout: 30000 });
      lastPushedAt = Date.now();
      lastPushedJson = raw;
    } catch (e: any) {
      // Never surface push failures — the local file is already written.
      console.log("[journal] github push skipped:", String(e?.message || e).slice(0, 120));
    } finally {
      pushInFlight = null;
    }
  })();
}

export async function GET() {
  try {
    const d = await readJournal();
    // Fresh/empty server (new deploy, new origin, recycled instance): adopt the
    // GitHub mirror copy so the journal follows the user across servers.
    if (!journalHasContent(d)) {
      const remote = await fetchGithubJournal();
      if (journalHasContent(remote)) {
        try { await writeJournal(remote); } catch {}
        return NextResponse.json({ data: remote, updatedAt: remote.updatedAt || null, source: "github" });
      }
    }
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
    // Mirror the merged journal to the GitHub repo (sandbox only, throttled).
    if (journalHasContent(next)) scheduleJournalPush();
    return NextResponse.json({ ok: true, updatedAt: next.updatedAt });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: String(e?.message || e).slice(0, 140) }, { status: 200 });
  }
}
