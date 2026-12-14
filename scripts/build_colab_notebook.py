#!/usr/bin/env python3
"""Build the self-contained Google Colab notebook for the NSE momentum screen
using the Zerodha Kite API. Mirrors the app's compute_metrics formula, screen
filters (sort by signalScore), and dashboard (candlestick + DMAs + volume + RSI
+ trade plan + setup badge)."""
import json

OUT = "/home/z/my-project/download/momentum_screen_colab.ipynb"

# Curated NSE universe (same list the app's yfinance_backend.py uses by default).
CURATED = """UNIVERSE = [
    "ABFRL", "ADANIENT", "ADANIPORTS", "ATGL", "AWL",
    "ASHOKLEY", "BOSCHLTD", "BHEL", "EICHERMOT", "EXIDEIND",
    "MRF", "MOTHERSON", "TATAELXSI", "TIINDIA", "ENDURANCE", "OLECTRA",
    "SBIN", "HDFCBANK", "ICICIBANK", "AXISBANK", "KOTAKBANK", "INDUSINDBK",
    "PNB", "BANKBARODA", "CANBK", "IDFCFIRSTB", "FEDERALBNK", "AUBANK",
    "BANDHANBNK", "SBICARD", "LICHSGFIN", "PFC", "RECLTD",
    "MUTHOOTFIN", "CHOLAFIN", "BAJFINANCE", "BAJAJFINSV", "BAJAJHLDNG",
    "SHRIRAMFIN", "IIFL", "LTF", "MANAPPURAM",
    "HDFCLIFE", "SBILIFE", "ICICIPRULI", "ICICIGI", "NIACL", "STARHEALTH",
    "ULTRACEMCO", "SHREECEM", "AMBUJACEM", "ACC", "GRASIM", "RAMCOCEM",
    "DALBHARAT", "JKCEMENT", "HEIDELBERG",
    "PIDILITIND", "SRF", "TATACHEM", "AARTIIND", "PIIND",
    "LINDEINDIA", "NAVINFLUOR", "TANLA", "ATUL", "BHARATRAS",
    "DEEPAKNTR", "CHAMBLFERT", "COROMANDEL", "FACT", "GMMPFAUDLR",
    "HINDUNILVR", "NESTLEIND", "ITC", "BRITANNIA", "DABUR", "GODREJCP",
    "MARICO", "TATACONSUM", "COLPAL", "EMAMILTD", "PGHH", "VSTIND",
    "RADICO", "MCDOWELL-N", "HATSUN", "KRBL",
    "RELIANCE", "ONGC", "NTPC", "POWERGRID", "IOC", "BPCL", "HINDPETRO",
    "GAIL", "COALINDIA", "TATAPOWER", "ADANIPOWER", "THERMAX",
    "NHPC", "SJVN", "SUZLON", "KEI", "JSWENERGY", "CESC", "IGL", "MGL", "GUJGASLTD",
    "HDFCAMC", "UTIAMC", "ABCAPITAL",
    "SUNPHARMA", "DRREDDY", "CIPLA", "DIVISLAB", "LUPIN", "AUROPHARMA",
    "BIOCON", "TORNTPHARM", "ALKEM", "ABBOTINDIA", "IPCALAB",
    "LAOPALA", "SYNGENE", "MAXHEALTH", "POLYMED", "LAURUSLABS", "JBCHEPHARM",
    "FORTIS", "GLENMARK", "WOCKPHARMA",
    "TCS", "INFY", "WIPRO", "HCLTECH", "TECHM", "LTIM", "PERSISTENT",
    "COFORGE", "MPHASIS", "OFSS", "BSOFT", "LTTS", "SASKEN", "KERNEX", "INTELLECT", "ECLERX",
    "LT", "ABB", "SIEMENS", "CUMMINSIND", "CGPOWER", "ENIL", "SUPREMEIND", "PNCINFRA", "KNRCON", "HUDCO", "IRB",
    "PRESTIGE", "GODREJPROP", "OBEROIRLTY", "DLF", "LODHA", "ANANTRAJ", "SUNTECK",
    "TATASTEEL", "JSWSTEEL", "HINDALCO", "VEDL", "JINDALSTEL", "SAIL",
    "NMDC", "NATIONALUM", "APLAPOLLO", "JSL", "RATNAMANI", "WELCORP", "HINDZINC",
    "BHARTIARTL", "IDEA", "INDUSTOWER", "SUNTV", "NETWORK18", "TVTODAY", "PVRINOX", "ZEEL", "SOBHA",
    "TRENT", "DMART", "TITAN", "JUBLFOOD", "INDHOTEL", "INDIGO", "EIHOTEL",
    "ASIANPAINT", "BERGERPAINT", "HAVELLS", "BAJAJELEC", "VOLTAS", "BLUESTAR",
    "CROMPTON", "POLYCAB", "FINCABLES", "KSB", "WHIRLPOOL", "TTKPRESTIG", "HONAUT", "TATACOMM",
    "BAJAJ-AUTO", "M&M", "M&MFIN", "HEROMOTOCO", "MARUTI", "TATAMOTORS", "TATAINVEST", "TVSMOTOR",
    "CDSL", "CAMS", "MCX", "IEX", "TEJASNET", "MAZDOCK", "HAL", "BEL", "BDL",
    "ASTRAL", "PRINCEPIPE", "MASTEK", "TARSONS",
    "ZOMATO", "PAYTM", "POLICYBZR", "NAUKRI", "INDIAMART", "DELHIVERY", "CONCOR", "TCI", "TCIEXP", "BLUEJET", "ANGELONE",
    "RAYMOND", "GICRE", "VIPIND", "MINDACORP", "TALBROAUTO", "BATAINDIA", "FILATEX",
    "TIMKEN", "SKFINDIA", "SCHAEFFLER", "MFSL", "AETHER",
]
UNIVERSE = list(dict.fromkeys(UNIVERSE))"""

# compute_metrics — verbatim port from scripts/yfinance_backend.py (pure pandas/numpy).
COMPUTE = '''def compute_metrics(symbol, candles_df):
    """Compute the full momentum/indicator/metric set. Ported verbatim from the
    app's yfinance_backend.compute_metrics so Kite-sourced data yields identical
    numbers to the Yahoo-backed screen."""
    if candles_df is None or len(candles_df) < 220:
        return None
    close = candles_df["Close"].squeeze().dropna()
    volume = candles_df["Volume"].squeeze().dropna()
    if len(close) < 220 or len(volume) < 30:
        return None
    current = float(close.iloc[-1])
    if not np.isfinite(current) or current <= 0:
        return None
    dma50 = float(close.tail(50).mean())
    dma200 = float(close.tail(200).mean())
    dma20 = float(close.tail(20).mean())
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = -delta.clip(upper=0.0)
    avg_gain = gain.ewm(alpha=1.0/14, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1.0/14, adjust=False).mean().replace(0.0, np.nan)
    rs = avg_gain / avg_loss
    rsi = (100.0 - 100.0 / (1.0 + rs)).iloc[-1]
    if not np.isfinite(rsi):
        rsi = 50.0
    avg_vol = float(volume.tail(30).mean())

    def ret(n):
        if len(close) <= n:
            return None
        p = float(close.iloc[-1 - n])
        return None if p <= 0 else (current / p - 1.0) * 100.0

    daily_ret = close.pct_change().dropna().tail(126)
    if len(daily_ret) > 20:
        vol_d = float(daily_ret.std(ddof=1))
        ann_vol = vol_d * np.sqrt(252) * 100
        mean_d = float(daily_ret.mean())
        sharpe = (mean_d / vol_d) * np.sqrt(252) if vol_d > 0 else 0.0
    else:
        ann_vol = None
        sharpe = None
    win = close.tail(252) if len(close) >= 252 else close
    high = float(win.max())
    low = float(win.min())
    pct_above_20dma = (current / dma20 - 1) * 100 if dma20 > 0 else 0.0

    r6 = max(-50, min(200, ret(126) or 0))
    r3 = max(-30, min(120, ret(63) or 0))
    r1 = max(-20, min(80, ret(21) or 0))
    rsi_val = float(rsi)
    if rsi_val > 80:
        rsi_score = 50 - (rsi_val - 80) * 2
    elif rsi_val < 50:
        rsi_score = rsi_val
    else:
        rsi_score = 50 + (rsi_val - 50) * 1.5
    sharpe_val = sharpe or 0
    sharpe_score = max(0, min(100, sharpe_val * 30))
    momentum_score = max(0, min(100,
        0.40 * (r6 / 2 + 25) +
        0.20 * (r3 / 2.4 + 25) +
        0.15 * (r1 / 1.6 + 25) +
        0.15 * rsi_score +
        0.10 * sharpe_score
    ))

    # ===== Setup Classification =====
    last50_vols = volume.tail(50)
    avg_vol_50 = float(last50_vols.mean()) if len(last50_vols) > 0 else 1.0
    last_vol = float(volume.iloc[-1]) if len(volume) > 0 else 0.0
    vol_mult = (last_vol / avg_vol_50) if avg_vol_50 > 0 else 1.0

    last20_close = close.tail(20)
    mean20 = float(last20_close.mean())
    std20 = float(last20_close.std(ddof=1)) if len(last20_close) > 1 else 0.0
    bb_width = (4 * std20 / mean20 * 100) if mean20 > 0 else 0.0

    lookback = min(len(close) - 20, 126)
    bb_widths_6m = []
    for i in range(0, lookback, 5):
        start = len(close) - 20 - lookback + i
        if start < 0:
            break
        w = close.iloc[start:start + 20]
        if len(w) == 20:
            m = float(w.mean())
            s = float(w.std(ddof=1)) if len(w) > 1 else 0.0
            if m > 0:
                bb_widths_6m.append(4 * s / m * 100)
    bb_width_6m_pct = (
        sum(1 for w in bb_widths_6m if w <= bb_width) / len(bb_widths_6m) * 100
    ) if bb_widths_6m else 50.0

    if len(close) >= 21:
        last20_high = float(close.iloc[-21:-1].max())
        last20_low = float(close.iloc[-21:-1].min())
    else:
        last20_high = high
        last20_low = low

    last_open = float(candles_df["Open"].squeeze().iloc[-1]) if "Open" in candles_df.columns else current
    is_up_day = current >= last_open
    if vol_mult > 1.3 and is_up_day:
        vsa_tag = "ACCUM"
    elif vol_mult > 1.3 and not is_up_day:
        vsa_tag = "DIST"
    else:
        vsa_tag = "NEUTRAL"

    is_uptrend = current > dma50 and dma50 > dma200
    is_extended = rsi_val > 75 or pct_above_20dma > 12
    is_pullback = is_uptrend and -2 <= pct_above_20dma <= 4 and 40 <= rsi_val <= 60
    is_breakout = current > last20_high * 1.005 and vol_mult > 1.5
    is_tightening = bb_width_6m_pct < 15 and not is_breakout
    is_distribution = vsa_tag == "DIST" and rsi_val > 65

    if is_distribution:
        setup_type = "DISTRIBUTION"
    elif is_breakout:
        setup_type = "BREAKOUT"
    elif is_extended:
        setup_type = "EXTENDED"
    elif is_pullback:
        setup_type = "PULLBACK"
    elif is_tightening:
        setup_type = "TIGHTENING"
    else:
        setup_type = "UPTREND"

    # ===== Signal Score =====
    if is_uptrend:
        trend_score = max(0, min(100, 60 + (20 if pct_above_20dma > 0 else 0) + (20 if 0 < pct_above_20dma < 8 else 10)))
    else:
        trend_score = max(0, min(100, 30 + (20 if current > dma50 else 0)))

    mom_score = max(0, min(100,
        0.5 * (rsi_val if rsi_val < 80 else 80 - (rsi_val - 80) * 1.5) +
        0.5 * max(0, min(100, r1 * 1.5 + 40))
    ))
    vol_score = max(0, min(100, vol_mult * 30 + 20))
    pct_above_200 = (current / dma200 - 1) * 100 if dma200 > 0 else 0
    rs_proxy = min(pct_above_200 * 2 + 30, 100) if pct_above_200 > 0 else 20

    if -2 <= pct_above_20dma <= 5:
        timing_score = 90 + (5 - abs(pct_above_20dma - 1.5)) * 2
    elif 5 < pct_above_20dma <= 12:
        timing_score = 70 - (pct_above_20dma - 5) * 4
    elif pct_above_20dma > 12:
        timing_score = 30
    else:
        timing_score = 60

    setup_quality = {
        "BREAKOUT": 95, "PULLBACK": 88, "UPTREND": 70,
        "TIGHTENING": 55, "EXTENDED": 35, "DISTRIBUTION": 20,
    }
    signal_score = max(0, min(100, round(
        0.35 * trend_score +
        0.25 * mom_score +
        0.15 * vol_score +
        0.15 * rs_proxy +
        0.10 * timing_score +
        0.10 * setup_quality[setup_type]
    )))

    # ===== Trade Plan with per-setup R:R =====
    entry_price = current
    add_price = dma20
    if setup_type == "BREAKOUT":
        stop_price = min(last20_low, last20_high * 0.97)
    elif setup_type == "PULLBACK":
        stop_price = dma20 * 0.985
    elif setup_type == "EXTENDED":
        stop_price = dma20 * 1.02
    elif setup_type == "DISTRIBUTION":
        stop_price = min(last20_low, current * 0.96)
    elif setup_type == "TIGHTENING":
        stop_price = last20_low * 0.98
    else:
        stop_price = dma50 * 0.98

    RR_PRESETS = {
        "BREAKOUT":     {"t1": 1.5, "t2": 3.0},
        "PULLBACK":     {"t1": 1.5, "t2": 2.5},
        "EXTENDED":     {"t1": 1.0, "t2": 2.0},
        "DISTRIBUTION": {"t1": 0.7, "t2": 1.5},
        "TIGHTENING":   {"t1": 1.5, "t2": 2.5},
        "UPTREND":      {"t1": 1.5, "t2": 2.8},
    }
    rr_preset = RR_PRESETS.get(setup_type, {"t1": 1.5, "t2": 2.8})
    risk_per_share = entry_price - stop_price
    target1 = entry_price + risk_per_share * rr_preset["t1"]
    target2 = entry_price + risk_per_share * rr_preset["t2"]
    risk_reward = max(0, min(10, (target2 - entry_price) / risk_per_share)) if risk_per_share > 0 else 0.0

    if signal_score >= 85 and risk_reward >= 2.5:
        setup_grade = "A+"
    elif signal_score >= 75 and risk_reward >= 2:
        setup_grade = "A"
    elif signal_score >= 60:
        setup_grade = "B"
    else:
        setup_grade = "C"

    return {
        "symbol": symbol,
        "lastDate": close.index[-1].strftime("%Y-%m-%d"),
        "currentPrice": current,
        "dma50": dma50, "dma200": dma200, "dma20": dma20,
        "rsi14": float(rsi), "avgVolume30d": avg_vol,
        "ret1wPct": ret(5), "ret1mPct": ret(21), "ret3mPct": ret(63), "ret6mPct": ret(126),
        "annVolPct": ann_vol, "sharpe": sharpe,
        "high52w": high, "low52w": low,
        "pctBelowHigh": (current / high - 1) * 100 if high > 0 else None,
        "pctAboveLow": (current / low - 1) * 100 if low > 0 else None,
        "pctAbove200dma": (current / dma200 - 1) * 100 if dma200 > 0 else None,
        "momentumScore": float(momentum_score), "signalScore": float(signal_score),
        "setupType": setup_type, "setupGrade": setup_grade,
        "entryPrice": entry_price, "addPrice": add_price,
        "stopPrice": stop_price, "target1": target1, "target2": target2,
        "riskReward": float(risk_reward), "volMult": float(vol_mult),
        "pctAbove20dma": float(pct_above_20dma), "vsaTag": vsa_tag,
        "bollingerWidth": float(bb_width), "bbWidth6mPct": float(bb_width_6m_pct),
    }'''

cells = []
_cid = [0]
def _nid():
    _cid[0] += 1
    return f"cell-{_cid[0]:02d}"
def md(src):
    cells.append({"id": _nid(), "cell_type": "markdown", "metadata": {}, "source": src})
def code(src):
    cells.append({"id": _nid(), "cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": src})

md("""# NSE Momentum Screen — Zerodha Kite (Google Colab)

This notebook runs the **same momentum screen + dashboard as the Momentum app**, but entirely inside Google Colab using your **Zerodha Kite API** for live NSE OHLCV data — so there's no Yahoo rate-limiting, and you get the app's exact metrics:

- **momentumScore** (0.40·6M + 0.20·3M + 0.15·1M + 0.15·RSI + 0.10·Sharpe)
- **signalScore**, **setupType** (UPTREND / BREAKOUT / PULLBACK / EXTENDED / TIGHTENING / DISTRIBUTION), **setupGrade** (A+/A/B/C)
- **Trade plan** — entry / add / stop / target1 / target2 / reward:risk (per-setup presets)
- **RSI14, DMA20/50/200, 52w range, annualised vol, Sharpe, VSA tag, Bollinger width**

The `compute_metrics` function below is ported **verbatim** from the app's `yfinance_backend.py`, so numbers match what the deployed app produces.

**To use it:** Run cells top-to-bottom. You'll paste your Kite API key/secret + the request token from the Kite login redirect (Colab can't receive the redirect itself).""")

code("""# Colab ships pandas/numpy/plotly — only kiteconnect + tqdm need installing
!pip install -q kiteconnect tqdm""")

md("""## Step 1 — Zerodha Kite authentication

Zerodha uses OAuth: you log in on Kite's site, it redirects to your redirect URL with a `request_token`, and you exchange that token + your API secret for an `access_token`.

1. Fill in `API_KEY` and `API_SECRET` below (from https://developers.kiteconnect.com/apps).
2. Run the cell — it prints a login URL.
3. Open the URL, log in with your Zerodha account, approve.
4. After the redirect, copy the `request_token` value from the URL bar (or the redirect landing) into `REQUEST_TOKEN`.
5. Re-run the cell. The session is generated and the access token is set on the `kite` client.""")

code("""from kiteconnect import KiteConnect

API_KEY = "your_api_key_here"
API_SECRET = "your_api_secret_here"
REQUEST_TOKEN = "paste_request_token_here"

kite = KiteConnect(api_key=API_KEY)

# Step A: print the login URL (open it, log in, grab request_token from the redirect)
print("LOGIN URL (open in a browser):")
print(kite.login_url())

# Step B: exchange request_token for access_token
assert REQUEST_TOKEN != "paste_request_token_here", "Fill in REQUEST_TOKEN first."
session = kite.generate_session(REQUEST_TOKEN, api_secret=API_SECRET)
kite.set_access_token(session["access_token"])
profile = kite.profile()
print(f"\\nConnected as: {profile['user_name']} ({profile['email']})")
print("Access token set for this session. Re-run fetch cells any time today without logging in again.")""")

md("""## Step 2 — Indicator engine (ported from the app)

`compute_metrics` is a verbatim Python port of the app's formula. It takes a DataFrame with `Open/High/Low/Close/Volume` columns (DatetimeIndex) and returns the full metric dict. Kite's `historical_data` returns lowercase dicts which we rename to match.""")

code("""import numpy as np
import pandas as pd

""" + COMPUTE)

md("""## Step 3 — Universe + fetch 1-year daily OHLCV

**Universe modes** (set `UNIVERSE_MODE`):
- `"curated"` *(default)* — ~200 high-quality NSE names (fast, ~2 min).
- `"all_nse"` — every NSE equity instrument (~1500, ~8 min).
- `"csv"` — if you upload `nifty750.csv` (use the app's file), scans all 750 + applies the market-cap filter from it.

**Rate limit:** Kite allows ~3 historical-data requests/sec. We sleep ~0.35s between calls to stay under it.""")

code("""import time, datetime as dt
from tqdm.auto import tqdm

UNIVERSE_MODE = "curated"   # "curated" | "all_nse" | "csv"
APPLY_MCAP_FILTER = False   # Kite instruments don't carry market cap; enable only in csv mode
TOP_N = 10
RSI_MIN, VOL_MIN = 50, 20000

# ----- build the symbol -> instrument_token map -----
all_inst = kite.instruments("NSE")
sym2tok = {i["tradingsymbol"]: i["instrument_token"] for i in all_inst}

""" + CURATED + """

if UNIVERSE_MODE == "all_nse":
    universe = [i["tradingsymbol"] for i in all_inst
                if i["segment"] == "NSE" and i["exchange"] == "NSE" and i["instrument_type"] == "EQ"]
elif UNIVERSE_MODE == "csv":
    # Upload nifty750.csv to /content/ first (Colab Files panel on the left)
    import csv as _csv, os as _os
    csv_path = "/content/nifty750.csv" if _os.path.exists("/content/nifty750.csv") else "nifty750.csv"
    universe, mc_lookup = [], {}
    with open(csv_path, encoding="utf-8-sig") as _f:
        for _r in _csv.DictReader(_f):
            _s = (_r.get("Symbol") or "").strip()
            if _s:
                universe.append(_s)
                _mc = (_r.get("Market Capital (? Cr)") or "").replace("?", "").replace(",", "").replace("\u20b9", "").strip()
                try: mc_lookup[_s] = float(_mc)
                except ValueError: mc_lookup[_s] = 0
    APPLY_MCAP_FILTER = True
else:
    universe = UNIVERSE

# keep only symbols that actually exist on NSE per Kite
universe = [s for s in universe if s in sym2tok]
print(f"Universe: {len(universe)} symbols  (mode={UNIVERSE_MODE})")

to_date = dt.datetime.today()
from_date = to_date - dt.timedelta(days=400)   # 1y+ buffer for 200 DMA

metrics_list, dfs, errors = [], {}, []
for i, sym in enumerate(tqdm(universe)):
    try:
        candles = kite.historical_data(sym2tok[sym], from_date, to_date, "day")
        if len(candles) < 220:
            errors.append((sym, f"<220 candles ({len(candles)})"))
            continue
        df = pd.DataFrame(candles)
        df["date"] = pd.to_datetime(df["date"])
        df = df.set_index("date")
        df.columns = [c.capitalize() for c in df.columns]   # open->Open ... volume->Volume
        m = compute_metrics(sym, df)
        if m:
            df.attrs["metrics"] = m
            dfs[sym] = df
            metrics_list.append(m)
        else:
            errors.append((sym, "compute_metrics returned None"))
    except Exception as e:
        errors.append((sym, f"{type(e).__name__}: {str(e)[:60]}"))
    if i % 3 == 0:
        time.sleep(1.05)   # stay under ~3 req/s

print(f"\\nFetched OK: {len(metrics_list)}/{len(universe)}  |  errors: {len(errors)}")
if errors[:5]:
    print("First few errors:", errors[:5])""")

md("""## Step 4 — Screen + summary table

Applies the app's technical filter (price > DMA200, price > DMA50, DMA50 > DMA200, RSI > min, 30-day avg volume > min, 6M return present), optionally the market-cap filter (csv mode), then **ranks by `signalScore`** and takes the top N — exactly like `cmd_screen` in the app.""")

code("""# Apply technical + volume filter (identical to the app's cmd_screen)
passed = [m for m in metrics_list
          if m["currentPrice"] > m["dma200"]
          and m["currentPrice"] > m["dma50"]
          and m["dma50"] > m["dma200"]
          and m["rsi14"] > RSI_MIN
          and m["avgVolume30d"] > VOL_MIN
          and m["ret6mPct"] is not None]

# Optional market-cap filter (only meaningful in csv mode)
if APPLY_MCAP_FILTER:
    MCAP_MIN = 200
    for m in passed:
        m["marketCapCr"] = mc_lookup.get(m["symbol"], 0)
    passed = [m for m in passed if m["marketCapCr"] > MCAP_MIN]
else:
    for m in passed:
        m["marketCapCr"] = 0

passed.sort(key=lambda x: x.get("signalScore", 0), reverse=True)
top = passed[:TOP_N]
for i, s in enumerate(top):
    s["rank"] = i + 1

cols = ["rank","symbol","currentPrice","momentumScore","signalScore","rsi14","setupType","setupGrade","ret1mPct","ret3mPct","ret6mPct","riskReward"]
labels = ["#","Symbol","Price","Mom","Signal","RSI","Setup","Grade","1M%","3M%","6M%","R:R"]
summary = pd.DataFrame([{c: s.get(c) for c in cols} for s in top])
summary.columns = labels

print(f"Universe {len(universe)} -> data OK {len(metrics_list)} -> passed tech {len(passed)} -> top {len(top)}")
summary.style.format({"Price":"{:,.2f}","Mom":"{:,.1f}","Signal":"{:,.0f}","RSI":"{:,.0f}",
                      "1M%":"{:+.1f}%","3M%":"{:+.1f}%","6M%":"{:+.1f}%","R:R":"{:.2f}"}) \\
    .background_gradient(cmap="YlGn", subset=["Mom","Signal"]) \\
    .hide(axis="index")""")

md("""## Step 5 — Interactive dashboard

Pick a stock from the dropdown. The dashboard mirrors the app's stock-detail view:

- **Price pane** — candlestick + DMA20 (gold) / DMA50 (blue) / DMA200 (red)
- **Volume pane** — daily volume bars
- **RSI pane** — RSI(14) with 70/30 reference lines
- **Trade plan + setup badge** — entry / add / stop / targets / R:R, setup type & grade, momentum & signal scores

You can also screen for *any* symbol (not just the top N) by changing the dropdown source to `all_passed` below.""")

code('''import ipywidgets as widgets
from IPython.display import display, HTML
import plotly.graph_objects as go
from plotly.subplots import make_subplots

metrics_by_sym = {m["symbol"]: m for m in top}
df_by_sym = {s: dfs[s] for s in metrics_by_sym if s in dfs}
# to browse all qualifiers (not just top N), swap `top` for `passed` here:
options = list(metrics_by_sym.keys())

GRADE_COLORS = {"A+": "#10b981", "A": "#22c55e", "B": "#fbbf24", "C": "#ef4444"}
SETUP_COLORS = {"BREAKOUT": "#22c55e", "PULLBACK": "#3b82f6", "UPTREND": "#60a5fa",
                "TIGHTENING": "#a78bfa", "EXTENDED": "#fbbf24", "DISTRIBUTION": "#ef4444"}

def rsi_series(df, period=14):
    delta = df["Close"].diff()
    gain = delta.clip(lower=0.0)
    loss = -delta.clip(upper=0.0)
    ag = gain.ewm(alpha=1.0/period, adjust=False).mean()
    al = loss.ewm(alpha=1.0/period, adjust=False).mean().replace(0.0, np.nan)
    return 100.0 - 100.0 / (1.0 + ag / al)

def render(symbol):
    if symbol not in metrics_by_sym or symbol not in df_by_sym:
        print("No data for", symbol); return
    m = metrics_by_sym[symbol]
    df = df_by_sym[symbol]
    fig = make_subplots(
        rows=3, cols=1, shared_xaxes=True,
        row_heights=[0.55, 0.18, 0.27], vertical_spacing=0.04,
        subplot_titles=("Price & DMAs", "Volume", "RSI (14)"),
    )
    fig.add_trace(go.Candlestick(x=df.index, open=df["Open"], high=df["High"],
                                 low=df["Low"], close=df["Close"], name="OHLC",
                                 increasing_line_color="#10b981", decreasing_line_color="#ef4444"),
                  row=1, col=1)
    for period, color, name in [(20, "#fbbf24", "DMA20"), (50, "#3b82f6", "DMA50"), (200, "#ef4444", "DMA200")]:
        if len(df) >= period:
            fig.add_trace(go.Scatter(x=df.index, y=df["Close"].rolling(period).mean(),
                                     name=name, line=dict(color=color, width=1.4)), row=1, col=1)
    fig.add_trace(go.Bar(x=df.index, y=df["Volume"], name="Vol", marker_color="#64748b",
                         opacity=0.6), row=2, col=1)
    rsi = rsi_series(df)
    fig.add_trace(go.Scatter(x=df.index, y=rsi, name="RSI", line=dict(color="#8b5cf6", width=1.4)),
                  row=3, col=1)
    fig.add_hline(y=70, line_dash="dot", line_color="#ef4444", row=3, col=1)
    fig.add_hline(y=30, line_dash="dot", line_color="#10b981", row=3, col=1)
    fig.update_layout(height=720, template="plotly_dark", xaxis_rangeslider_visible=False,
                      margin=dict(t=60, b=20), showlegend=True,
                      legend=dict(orientation="h", yanchor="bottom", y=1.02, x=0))
    fig.show()

    gc = GRADE_COLORS.get(m["setupGrade"], "#94a3b8")
    sc = SETUP_COLORS.get(m["setupType"], "#94a3b8")
    badge = f"""<div style='font-family:system-ui;padding:10px 14px;border-radius:8px;
      background:#0f172a;color:#e2e8f0;display:inline-block;margin:8px 0'>
      <b style='color:{sc};font-size:15px'>{m['setupType']}</b>
      <span style='color:{gc};font-weight:700;font-size:15px'>&nbsp;{m['setupGrade']}</span>
      &nbsp;|&nbsp; Signal <b>{m['signalScore']:.0f}</b>
      &nbsp;|&nbsp; Momentum <b>{m['momentumScore']:.1f}</b>
      &nbsp;|&nbsp; RSI <b>{m['rsi14']:.0f}</b>
      &nbsp;|&nbsp; VSA <b>{m['vsaTag']}</b>
      &nbsp;|&nbsp; Returns 1M {m['ret1mPct']:+.1f}% / 3M {m['ret3mPct']:+.1f}% / 6M {m['ret6mPct']:+.1f}%
      </div>"""
    display(HTML(badge))

    tp = pd.DataFrame([
        ["Entry", m["entryPrice"]], ["Add (DMA20)", m["addPrice"]], ["Stop", m["stopPrice"]],
        ["Target 1", m["target1"]], ["Target 2", m["target2"]], ["Reward : Risk", round(m["riskReward"], 2)],
    ], columns=["Level", "Price (\u20b9)"])
    display(tp.style.format({"Price (\u20b9)": "{:,.2f}"}).hide(axis="index"))

widgets.interact(render, symbol=widgets.Dropdown(options=options, value=options[0],
                                                 description="Stock:", layout=widgets.Layout(width="320px")));''')

md("""## Notes

- **Access token lifetime**: a Kite access token is valid for the trading day (until ~6 AM IST the next day). Re-run Step 1 each day you want to refresh.
- **Rate limits**: 3 historical-data requests/sec (free tier) — the fetch cell already throttles. Scanning the full NSE (`all_nse`) takes ~8 min; `curated` takes ~2 min.
- **Market cap**: Kite instruments don't include market cap, so the market-cap filter is only applied in `csv` mode (upload the app's `nifty750.csv`). In `curated`/`all_nse` mode the screen relies on the technical + volume filter only.
- **Sorting**: like the app's `cmd_screen`, qualifiers are ranked by `signalScore` descending.
- This is a research tool, not investment advice. Verify prices, corporate actions and your risk parameters before acting.""")

nb = {
    "cells": cells,
    "metadata": {
        "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        "language_info": {"name": "python", "version": "3.10"},
        "colab": {"name": "NSE Momentum Screen — Zerodha Kite", "provenance": []},
    },
    "nbformat": 4,
    "nbformat_minor": 5,
}

with open(OUT, "w", encoding="utf-8") as f:
    json.dump(nb, f, indent=1, ensure_ascii=False)
print("WROTE", OUT, "with", len(cells), "cells")
