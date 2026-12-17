#!/usr/bin/env python3
"""Refresh the momentum screen and persist fresh data to data/latest_screen.json.

Runs scripts/yfinance_backend.py (using the vendored pylibs) to scan the full
Nifty universe with the real technical + market-cap filters, then atomically
writes the result to data/latest_screen.json — so the app serves fresh data
even after a dev-server restart. The /api/screen route otherwise only caches
the scan in-memory, which is wiped on every restart (the cause of "the screen
shows stale data after a refresh").

Usage:
  python3 scripts/refresh_screen.py                    # topN=30, default filters
  python3 scripts/refresh_screen.py 50                 # topN=50
  python3 scripts/refresh_screen.py 30 55 300 30000    # topN rsiMin mcapMin volMin
"""
import json, os, sys, subprocess, datetime, tempfile

ROOT = "/home/z/my-project"
PYLIBS = os.path.join(ROOT, "pylibs")
BACKEND = os.path.join(ROOT, "scripts", "yfinance_backend.py")
OUT_PATH = os.path.join(ROOT, "data", "latest_screen.json")


def main():
    top_n = int(sys.argv[1]) if len(sys.argv) > 1 else 30
    rsi_min = float(sys.argv[2]) if len(sys.argv) > 2 else 50
    mcap_min = float(sys.argv[3]) if len(sys.argv) > 3 else 200
    vol_min = float(sys.argv[4]) if len(sys.argv) > 4 else 20000
    filters = {"rsi_min": rsi_min, "mcap_min_cr": mcap_min, "vol_min": vol_min}

    # Defensive: pin curl_cffi to the system CA bundle so yfinance SSL works even
    # if certifi's cacert.pem goes missing (it did once, breaking all downloads).
    env = {**os.environ, "PYTHONPATH": PYLIBS}
    if os.path.exists("/etc/ssl/certs/ca-certificates.crt"):
        env["CURL_CA_BUNDLE"] = "/etc/ssl/certs/ca-certificates.crt"
        env["SSL_CERT_FILE"] = "/etc/ssl/certs/ca-certificates.crt"
    # Prefer the venv Python 3.12 for the subprocess (matches pylibs' 3.12
    # wheels); sys.executable would be wrong if this script is invoked with 3.13.
    py_bin = "/home/z/.venv/bin/python3" if os.path.exists("/home/z/.venv/bin/python3") else sys.executable
    cmd = [py_bin, BACKEND, "screen", str(top_n), json.dumps(filters)]
    print(f"[refresh] running yfinance_backend.py screen topN={top_n} "
          f"filters={filters} (takes ~2-4 min)…", flush=True)
    try:
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True,
                              timeout=420, cwd=ROOT)
    except subprocess.TimeoutExpired:
        print("[refresh] backend timed out after 420s", file=sys.stderr)
        sys.exit(2)

    if proc.returncode != 0:
        print(f"[refresh] backend exited {proc.returncode}", file=sys.stderr)
        print(proc.stderr[-800:], file=sys.stderr)
        sys.exit(1)
    if proc.stderr:
        print("[refresh] backend stderr (tail):", proc.stderr[-300:], flush=True)

    # The backend prints the result as the last JSON line of stdout.
    data = None
    for line in reversed(proc.stdout.strip().split("\n")):
        line = line.strip()
        if line.startswith("{"):
            try:
                data = json.loads(line)
                break
            except Exception:
                continue
    if not data:
        print("[refresh] no JSON found in backend stdout", file=sys.stderr)
        print(proc.stdout[-400:], file=sys.stderr)
        sys.exit(1)
    if data.get("error") and not data.get("top10"):
        print(f"[refresh] backend returned error: {data['error']}", file=sys.stderr)
        sys.exit(1)

    data["publishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()

    # Atomic write so a crash mid-write never leaves a half-written file.
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(OUT_PATH), suffix=".json")
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2, default=str)
    os.replace(tmp, OUT_PATH)

    print(f"[refresh] WROTE {OUT_PATH}", flush=True)
    print(f"  runAt       : {data.get('runAt')}")
    print(f"  publishedAt : {data.get('publishedAt')}")
    print(f"  universeSize: {data.get('universeSize')}  "
          f"passedData: {data.get('passedData')}  "
          f"passedTech: {data.get('passedTech')}  "
          f"passedMc: {data.get('passedMc')}")
    syms = [s.get("symbol") for s in data.get("top10", [])[:top_n]]
    print(f"  top{top_n} symbols: {syms}")


if __name__ == "__main__":
    main()
