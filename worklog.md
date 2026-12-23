---
Task ID: momentum-screen-1
Agent: main (Super Z)
Task: Build a re-runnable momentum screener on the Nifty Total Market index applying 6 rules (Price>200DMA, Price>50DMA, 50DMA>200DMA, RSI(14)>55, MCap>500Cr, 30D Vol>50k), sorted by 6M return DESC, Top 10, output as styled Excel.

Work Log:
- Loaded xlsx skill (SKILL.md, scenes/create.md, engines/design.md, quality/pipeline.md).
- Installed yfinance 1.7.0 + openpyxl 3.1.5 into /home/z/.venv.
- Hardcoded a ~370-symbol NSE universe (covering breadth of Nifty Total Market).
- Wrote /home/z/my-project/scripts/nifty_momentum_screen.py:
  - Batch yfinance download (18mo OHLCV) with retries for transient "database locked" errors.
  - Per-stock indicator engine: 50DMA, 200DMA, RSI(14) Wilder, 1M/3M/6M returns, annualized vol (√252), Sharpe (rf=0), 52W H/L, % below high, % above 200DMA, 30D avg volume.
  - Two-stage filter: technical+volume first (cheap, no .info needed) → then fetch market cap + sector via .info on filtered set only (efficient).
  - Excel builder uses xlsx skill design system (B2 canvas origin, professional palette, alternating rows, header line, embedded bar chart of 6M returns).
- Ran screen on 2026-09-28. 312 stocks had enough data; 17 passed technical+volume filter; 17 passed market-cap filter; Top 10 selected.
- Validated Excel via xlsx.py validate → status: passed, 0 issues.

Stage Summary:
- Deliverable: /home/z/my-project/download/nifty_momentum_screen_2026-09-28.xlsx (11 KB)
  - Sheet 1 "Top 10 Momentum Stocks": ranked table with 19 metric columns + embedded bar chart of 6M returns
  - Sheet 2 "Methodology": all 6 rules + run notes
- Re-runnable script: /home/z/my-project/scripts/nifty_momentum_screen.py (re-run with `python3 /home/z/my-project/scripts/nifty_momentum_screen.py` — fetches fresh data each time, writes a date-stamped file)
- Top 3 results: RAYMOND (+245% 6M, RSI 85.6), WELCORP (+230% 6M, RSI 60.2), FILATEX (+199% 6M, RSI 74.4)
- Runtime: ~45s per run (universe download + .info on filtered set only)

---
Task ID: restore-phase1-ui
Agent: main (Super Z)
Task: Restore Phase 1 signal-platform features to /home/z/my-project/src/app/page.tsx — wire up the restored backend (regime + analyze + new ScreenedStock fields) to the dashboard UI, adding a Market Regime banner, an Analyze tab, full trade-plan cards with adjustable R:R, and setup/signal/volume badges across the screen table.

Work Log:
- Read worklog.md and existing page.tsx (2407 lines, 6 tabs: screen/alloc/stops/stress/backtest/risk) for context.
- Confirmed backend already restored: src/lib/indicators.ts has SetupType/SetupGrade/signalScore/entryPrice/addPrice/stopPrice/target1/target2/riskReward/volMult/pctAbove20dma/vsaTag/bollingerWidth/bbWidth6mPct/dma20/ret1wPct; src/lib/regime.ts exists with RegimeState + classifyRegime; /api/regime and /api/analyze routes exist; Python backend has cmd_nifty + cmd_analyze.
- Confirmed /api/zerodha/token returns { access_token } in the response body — needed for client-side localStorage + x-kite-token header.
- Imported `Search` icon from lucide-react; imported `SetupType`, `SetupGrade` from @/lib/indicators and `RegimeState` type from @/lib/regime.
- Added to Home component:
  - `kiteAccessTokenRef` ref + `regime`/`regimeLoading`/`regimeError` state
  - `analyzeSymbol`/`analyzeInput`/`analyzeData`/`analyzeLoading`/`analyzeError`/`analyzeSuggestions` state
  - `rrOverride` state (null = use per-setup presets)
  - `fetchRegime` callback that calls `/api/regime` with `x-kite-token` header from kiteAccessTokenRef
  - `runAnalyze` callback that calls `/api/analyze?symbol=X`
  - Mount useEffect: restore kite token from localStorage, check `/api/zerodha/status` (set kiteConnected or clear expired token), call fetchRegime()
  - Auto-retry useEffect: every 30s while regime.niftyClose === 0
- Updated Zerodha connection handlers (both the auto-redirect path ~line 222 and the manual paste path ~line 1180):
  - After successful POST to /api/zerodha/token, read `data.access_token` from response body
  - Store via localStorage.setItem("kite_access_token", ...) and kiteAccessTokenRef.current = ...
  - Call fetchRegime() after 500ms
- Added 7th tab "Analyze" between "alloc" and "stops" in both the desktop nav (grid-cols-6 → grid-cols-7) and mobile bottom nav (grid-cols-6 → grid-cols-7).
- Added RegimeBanner at the top of <main> before the <Tabs>:
  - If regime.niftyClose === 0 → amber "CHOP · 50% size (limited data)" card with retry button
  - Otherwise colored card (green RISK-ON / red RISK-OFF / amber CHOP / purple TRANSITION) with regime label, NIFTY price + %, position-size multiplier, breadth%, vol%, recommendation text, refresh button
  - Receives regime, regimeLoading, regimeError, fetchRegime as props
- Added new components before ScreenPanel:
  - `RR_PRESETS` constant matching indicators.ts (BREAKOUT 1.5/3.0, PULLBACK 1.5/2.5, EXTENDED 1.0/2.0, DISTRIBUTION 0.7/1.5, TIGHTENING 1.5/2.5, UPTREND 1.5/2.8)
  - `getRRForSetup(setupType, override?)` helper
  - `SetupBadge({type, grade})` — emoji + label badge + grade chip (A+/A/B/C)
  - `SignalScoreBadge({score})` — colored 0-100 number (green≥80, blue≥65, amber≥50, gray<50)
  - `VolMultBadge({mult, tag})` — volume multiplier + ACCUM/DIST/NEUTRAL tag
  - `tradePlanRationale(s)` — explains why this setup was chosen, per-setup-type text
  - `TradePlanSettings({override, setOverride})` — slider panel with T1 (0.5-3.0) and T2 (1.0-5.0) range inputs, "Override globally" / "Reset to per-setup" toggle, blended R:R + expectancy display
  - `TradePlanField({label, value, tone})` — tone-colored value cell
  - `TradePlanCard({stocks, regime, rrOverride, setRrOverride})` — grid of trade plan cards for top stocks (entry/add/stop/T1/T2/R:R/pos-size/risk-₹/T2-gain), with TradePlanSettings at top; targets recomputed client-side via getRRForSetup
  - `RegimeBanner({regime, loading, error, onRefresh})` — as described above
  - `Metric({label, value, hint})` — small metric tile
  - `ReturnRow({label, pct})` — return row with ReturnCell
  - `SetupExplanation({s})` — checklist card showing why this setup was chosen (uptrend, RSI zone, % above MAs, vol mult, VSA tag, BB width)
  - `AnalyzeResultCard({data, regime, rrOverride, setRrOverride})` — header card + Trade Plan card + Technicals grid + Returns grid + "Why this setup?" explanation card
  - `AnalyzePanel({input, setInput, onAnalyze, symbol, data, loading, error, regime, suggestions, rrOverride, setRrOverride})` — search input + quick-pick chips + error card (with suggestions) + loading state + empty state + AnalyzeResultCard
- Updated ScreenPanel to accept `regime`, `onAnalyze`, `rrOverride`, `setRrOverride` props and:
  - Added TradePlanCard section before the top-10 table showing top 5 stocks with full trade plans
  - Added new columns to the screen table: Setup (badge), Signal (score), R:R (T2 ratio), Vol (multiplier+VSA tag)
  - Added 🔍 Analyze button on each row that calls `onAnalyze(symbol)` (switches to Analyze tab and runs analysis)
  - Updated sort description to "Ranked by composite Signal Score (0-100)"
- Preserved all existing rules:
  - No auto-refresh of screen on mount (stocks only change when user clicks Run Screen, auto-refresh is on, or filters change) — verified no bare runScreen() call
  - All times in IST (existing fmtISTTime/fmtISTDateTime/fmtISTDate helpers reused)
  - Zerodha as primary data source (when connected) — kiteAccessTokenRef sent as x-kite-token header to /api/regime
  - No Holdings tab added — only the 7 tabs (screen/alloc/analyze/stops/stress/backtest/risk)
  - Change History still works (unchanged)
- Installed yfinance 1.7.0 + curl_cffi + multitasking + peewee + protobuf into /home/z/.venv so the Python backend (cmd_nifty + cmd_analyze) can actually fetch live data (the system python3 didn't have yfinance installed).
- Removed an unused eslint-disable directive flagged by ESLint.
- Lint passes with 0 errors and 0 warnings.

Stage Summary:
- Deliverable: /home/z/my-project/src/app/page.tsx — now 2686 lines (was 2407), 7 tabs (added Analyze), with full Phase 1 signal-platform UI.
- Verification:
  - Home page (GET /): HTTP 200 (SSR renders RegimeBanner + all tabs)
  - /api/analyze?symbol=RELIANCE: HTTP 200 — returns full ScreenedStock JSON with setupType=UPTREND, setupGrade=C, signalScore=51, entryPrice=1214.10, addPrice=1203.01, stopPrice=1236.63, target1/target2, volMult, vsaTag, bollingerWidth, bbWidth6mPct, dma20, ret1wPct, etc.
  - /api/regime: HTTP 200 — returns regime=RISK-OFF, niftyClose=23021.20, niftyChangePct=+1.76%, breadthPct=26.09%, volatilityPct=13.95%, sizeMultiplier=0.25 (full data, not limited)
  - `bun run lint`: 0 errors, 0 warnings
- User-visible behavior:
  - Top of every tab: RegimeBanner showing live NIFTY regime + size multiplier + breadth + volatility + recommendation (or amber "limited data" card with retry button if backend unavailable)
  - Screen tab: TradePlanCard at top showing top 5 stocks with full entry/add/stop/T1/T2/R:R/position-size/risk-₹/T2-gain cards + adjustable R:R sliders; expanded screen table with Setup badge, Signal score, R:R, Vol multiplier+VSA tag, and per-row 🔍 Analyze button
  - Analyze tab: search any NSE symbol, get header card + full trade plan + technicals grid + returns grid + "Why this setup?" explanation card; supports quick-pick chips and "Did you mean?" suggestions on failure
  - Trade Plan card and Analyze result card both honor the global R:R override (slider) and recomputes targets/position-size client-side from entryPrice + stopPrice
- Issues encountered:
  - yfinance was not installed in the venv when the sandbox was reset (worklog referenced an install from a previous session). Installed fresh — both /api/regime and /api/analyze now work end-to-end with live NIFTY + stock data.
  - Initial run had a "RegimeBanner is not defined" SSR error because the RegimeBanner was rendered before its function declaration was added in the same edit pass; resolved by inserting all Phase 1 components before ScreenPanel.

## Stage: Render backend hardening + NSE bhavcopy MCP as a data source (2026-12-23)

Goal: stop the recurring Render "health check failed (timed out after 5 seconds)" emails for momentum-python-backend, and make the backend survive Yahoo outages using the official NSE MCP connectors (mcp.nseindia.in bhavcopy/cmmkt, verified stateless JSON-RPC, no auth).

Root cause of the emails: render.yaml ran `gunicorn -w 1` (one sync worker) while every /screen, /analyze, /nifty request spawned a subprocess for 30s-4min — /health queued behind it and missed Render's 5s check. Secondary: Render's ~45s proxy limit can never pass a cold full /screen, and free-tier spin-down cold starts also blow the 5s check.

Changes:
- render.yaml: gunicorn -w 1 --worker-class gthread --threads 8 --worker-tmp-dir /tmp --graceful-timeout 25 (health served concurrently with long jobs).
- scripts/render_server.py (rewritten): cache-first endpoints — fresh (<TTL: screen/bridge 15m, analyze 5m, nifty 10m) served instantly; stale served immediately (marked stale) while a single-flight background thread recomputes; cold /screen + /bridge-screen return a tiny "computing" envelope (route falls through to published data) instead of blocking past the proxy limit; /nifty + /analyze run inline under a bounded semaphore (RENDER_MAX_CONCURRENT=2, RAM guard for 512MB); /health is zero-I/O (sub-ms); every handler returns JSON even on unexpected exceptions (errorhandler).
- scripts/nse_mcp_client.py (new, stdlib-only): tools/call against mcp.nseindia.in bhavcopy + cmmkt (plain JSON or SSE framing, retries, timeouts). Helpers: index_history, market_breadth, stock_history, bulk_quote, stock_quote.
- scripts/yfinance_backend.py: MCP as source/fallback — cmd_nifty now bhavcopy-first (index candles + WHOLE-MARKET breadth in 2 calls, ~0.8s, vs Yahoo ^NSEI + 47-ticker sample); cmd_screen/cmd_bridge_screen gap-fill tickers Yahoo returned nothing/short history for (bounded 100/80 symbols, threaded, circuit-broken; full Yahoo outage → 13s bhavcopy-backed screen, 98/100 symbols recovered); cmd_analyze/cmd_stops per-symbol fallback; analyze also works in a venv without yfinance now; yf=None skips the hopeless batch loops instead of burning 5 min in retries; circuit breaker (transport failure → 5 min MCP silence, symbol-miss does NOT trip it); data paths via ROOT (works on Render's rootDir mount, not just the sandbox).
- scripts/keepalive.sh: step 4 pings the Render service /health each tick — keeps the free instance warm (no spin-down cold starts) and logs reachability. Disable with RENDER_PING_URL=off.

Verification:
- scripts/nse_mcp_client.py self-test live: index history 42 rows, breadth 1926/3765, RELIANCE 3mo 62 rows, cm quote LTP 1235.0.
- scripts/test_mcp_fill.py: 12-month chained history = 247 rows in 1.0s → compute_metrics OK; bogus symbol → None without tripping the breaker; simulated transport failure trips it (next call 0.000s, no I/O).
- Full screen run on a yfinance-less venv (total Yahoo outage simulation): 13.3s, recovered 98/100 symbols from bhavcopy, passedData 98 → passedTech 33 → passedMc 10, top10 returned.
- scripts/test_render_server.sh (live server): /health ~1ms repeatedly; cold POST /screen 1.3ms "computing" envelope; cache filled by the background job in ~15s, next POST 1.6ms with 10 results; GET /nifty 0.78s (source nse-mcp, 246 candles, whole-market breadth); POST /analyze 1.1s; bogus symbol → clean JSON error with suggestions.
- Sandbox preview: GET / HTTP 200; /api/regime live via the NSE store (regime CHOP, sizeMultiplier 0.5). No frontend changes.

Side notes: venv gained flask==3.0.3 + flask-cors==4.0.1 (pinned, needed to run render_server locally); pylibs' vendored numpy is ABI-broken for every interpreter here (pre-existing — keepalive's repair step will reinstall it when the cron runs; the MCP fallback now covers that gap regardless). cmmkt (near-live) left out of the request paths on purpose — user accepts live overlay may fail; add cm_get_stock_quote as a refresh-prices fallback later if wanted.

## Stage: Intraday ORB long/short signals — third strategy alongside Momentum + Shorts (2026-12-24)

Goal: an intraday tab next to Momentum and Shorts running the classic Opening Range Breakout playbook (15-min opening range 9:15–9:30 IST, close-basis triggers, VWAP filter, OR-mid stop, 1.5R/2R targets, 14:30 entry cutoff, 15:15 square-off) over the 218-symbol F&O universe.

New files:
- src/lib/intraday.ts — pure ORB signal engine: per-session split, opening range, session VWAP, RVOL (today's OR-window volume vs the same window over prior sessions), and a bar-close state machine (waiting → armed → long/short → t1/t2/stopped; close beyond BOTH range sides before a clean trigger = invalid/chop; one trade per day, stopped trades report R = −1 because the strategy exits at the stop). groupSignals() sorts live/armed/chop for the panel.
- src/app/api/intraday/route.ts — two-pass Yahoo 5m scan (same chart endpoint the regime route trusts): pass 1 = range=1d for all 218 F&O symbols (OR + VWAP + signal state, concurrency 8); pass 2 = range=5d for the top 48 by OR-window turnover (real RVOL baseline). ^NSEI session pulse, regime gate from data/regime_cache.json, market-hours TTL (3 min open / 30 min closed) + MIN_RESCAN_MS=30s even for sync runs, 100 s scan deadline (throttle → partial results + failed count, never a hang), stale/disk fallback via data/latest_intraday.json.
- scripts/check_intraday.ts — 36 bun asserts: trigger math (buffer + VWAP), T1/T2 R levels, stopped = −1R, whipsaw via upper-wick VWAP-blocked break, entry cutoff, RVOL baselines, grouping.
- scripts/visual_check_intraday.py — Playwright: real scan on the live dev server, asserts sections + NIFTY pulse + rules chips, screenshots at 1440/820/390, fails on any page-level horizontal overflow or pageerror.

Dashboard.tsx: new Intraday tab (amber accent) + IntradayPanel — strategy chips, session/phase banner (market closed shows the last completed session played to its final states), CHOP/BEAR/BULL sizing gate, NIFTY pulse strip (OR band, VWAP, above/below OR badge), Long/Short signal cards (status badge, LTP, day %, R chip, entry/stop/T1/T2, VWAP side, RVOL, range quality, risk ₹/share), Armed watchlist table sorted by RVOL, chop-days footnote, disclaimer. Auto-loads on first open, 60 s silent refresh while open during market hours. TabsList switched from grid-cols-7 (8 triggers already wrapped/clipped) to flex-wrap — the new 9-tab bar fits desktop in one row and wraps cleanly on phones. Fixed a pre-existing page-header overflow (429 px at 820 px, present on the untouched Screen tab too): header button toolbar now wraps.

Verification:
- bun scripts/check_intraday.ts → 36/36 ok.
- GET /api/intraday?sync=1 → HTTP 200, 218/218 symbols scanned in ~2.2 s: 74 long · 31 short · 97 stopped · 16 armed · 0 chop; session date 2026-12-23 (data's date, not wall clock); stopped R all exactly −1.
- visual_check_intraday.py → OK: all sections render, 0 px overflow at 1440/820/390, no page errors; screenshots in /tmp/render/intraday_*.png.
- eslint: no new issues (the 3 errors in scripts/generate_momentum_doc.js + 2 warnings are pre-existing, untouched by this stage).
