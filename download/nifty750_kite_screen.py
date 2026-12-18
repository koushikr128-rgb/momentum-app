# === Momentum screen cell (Kite Connect) — FIXED ===
# The only change vs. the version that errored in Colab: added `import pandas as pd`.
# Previously every symbol failed with `NameError: name 'pd' is not defined` because
# the cell called pd.DataFrame() / pd.to_datetime() without importing pandas.
#
# Depends on prior cells having defined:
#   - `kite`            : an authenticated KiteConnect client
#   - `compute_metrics` : fn(symbol, df) -> dict | None
import time, datetime as dt
import pandas as pd                         # <-- THE FIX (was missing)
from tqdm.auto import tqdm

UNIVERSE_MODE = "Nifty 750 Total Market"    # curated | all_nse | csv
APPLY_MCAP_FILTER = False    # Kite instruments don't carry market cap; enable only in csv mode
TOP_N = 10
RSI_MIN, VOL_MIN = 50, 20000

# ----- build the symbol -> instrument_token map -----
all_inst = kite.instruments("NSE")
sym2tok = {i["tradingsymbol"]: i["instrument_token"] for i in all_inst}

if UNIVERSE_MODE == "all_nse":
    universe = [i["tradingsymbol"] for i in all_inst
                if i["segment"] == "NSE" and i["exchange"] == "NSE" and i["instrument_type"] == "EQ"]
elif UNIVERSE_MODE == "csv":
    import csv as _csv, os as _os
    csv_path = "/content/nifty750.csv" if _os.path.exists("/content/nifty750.csv") else "nifty750.csv"
    universe, mc_lookup = [], {}
    with open(csv_path, encoding="utf-8-sig") as _f:
        for _r in _csv.DictReader(_f):
            _s = (_r.get("Symbol") or "").strip()
            if _s:
                universe.append(_s)
                _mc = (_r.get("Market Capital (? Cr)") or "").replace("?", "").replace(",", "").replace("₹", "").strip()
                try: mc_lookup[_s] = float(_mc)
                except ValueError: mc_lookup[_s] = 0
    APPLY_MCAP_FILTER = True
else:
    UNIVERSE = [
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
        "FORTIS", "GLENMARK", "WOCKHARMA",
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
    universe = list(dict.fromkeys(UNIVERSE))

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

print(f"\nFetched OK: {len(metrics_list)}/{len(universe)}  |  errors: {len(errors)}")
if errors[:5]:
    print("First few errors:", errors[:5])
