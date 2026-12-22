"""
Flask wrapper for the yfinance backend — persistent HTTP service on Render
(see render.yaml) and alongside Next.js on the VPS. Next.js API routes call
this over HTTP instead of exec(), which is faster and more reliable.

Reliability contract (why this file looks the way it does — this service used
to trigger Render's recurring "health check failed (timed out after 5
seconds)" alert emails):
  * Render free tier = 512 MB RAM and a 5 s HTTP health check against /health.
    A single sync worker blocked by a 3-4 min screen subprocess never got
    around to /health, so any in-flight scan failed the check and Render
    replaced the instance mid-request.
  * Render's proxy also cuts requests at ~45 s, so a cold full /screen can
    never complete synchronously (it needs minutes of Yahoo downloads).

Fixes baked in here:
  1. gthread workers (render.yaml: --worker-class gthread --threads 8) so
     /health — which does zero I/O — is always servable while other threads
     run backend subprocesses.
  2. Every heavy endpoint is cache-first: results younger than the TTL are
     served instantly; stale results are served immediately (marked "stale")
     while a single-flight background thread recomputes. Cold /screen and
     /bridge-screen return a tiny "computing" envelope instead of blocking,
     so no request ever trips the 45 s proxy limit.
  3. A bounded semaphore caps concurrent backend subprocesses (RAM guard for
     the 512 MB free tier); inline calls wait up to ~20 s, then fall back to
     stale cache or a JSON error — never a hang, never a non-JSON 500.
  4. Every handler returns JSON even on unexpected exceptions.

Endpoints (contract unchanged for callers):
  GET  /health          → instant status JSON
  POST /screen          → momentum screen (body: {topN, filters})
  POST /bridge-screen   → pullback bridge screen (body: {topN, filters})
  POST /analyze         → single stock analysis (body: {symbol})
  GET  /nifty           → NIFTY 50 + breadth data for regime detector

Run locally:
  python3 scripts/render_server.py            (port 5001)
Render (render.yaml):
  gunicorn -w 1 --worker-class gthread --threads 8 -b 0.0.0.0:$PORT \
      --timeout 300 scripts.render_server:app
"""
import os
import sys
import json
import time
import subprocess
import threading

from flask import Flask, request, jsonify
from flask_cors import CORS

app = Flask(__name__)
CORS(app)

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
BACKEND_SCRIPT = os.path.join(SCRIPT_DIR, "yfinance_backend.py")
# "python3" on Render/VPS; the sandbox needs the 3.12 venv (pylibs' numpy is
# built for it), so tests set BACKEND_PYTHON explicitly.
BACKEND_PYTHON = os.environ.get("BACKEND_PYTHON", "python3")

# Max backend subprocesses running at once. Each pandas/yfinance process peaks
# around 100-150 MB; 2 fits comfortably in the free tier's 512 MB while still
# letting a background screen refresh and a foreground analyze overlap.
MAX_CONCURRENT = max(1, int(os.environ.get("RENDER_MAX_CONCURRENT", "2")))
_SUBPROC_SLOTS = threading.BoundedSemaphore(MAX_CONCURRENT)

# Fresh-serving windows (seconds). Daily OHLCV only changes once a day and LTP
# overlays every few minutes, so these are generous on purpose: most calls are
# instant cache hits and Yahoo/MCP quota is burned only on real refreshes.
FRESH_TTL = {
    "screen": 15 * 60,
    "bridge_screen": 15 * 60,
    "analyze": 5 * 60,
    "nifty": 10 * 60,
}
JOB_TIMEOUT = 280  # background jobs — under gunicorn's --timeout 300

_cache: dict = {}  # key → {"payload": dict|None, "at": float, "updating": bool}
_cache_lock = threading.Lock()
_started = time.time()


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _cache_get(key: str):
    """The usable payload for a key, or None (cold or job still running)."""
    with _cache_lock:
        entry = _cache.get(key)
        if entry and entry.get("payload") is not None:
            return dict(entry)
        return None


def _cache_put(key: str, payload: dict) -> None:
    with _cache_lock:
        _cache[key] = {"payload": payload, "at": time.time(), "updating": False}
        if len(_cache) > 16:  # one entry per distinct filter set — keep it small
            oldest = min(_cache, key=lambda k: _cache[k]["at"])
            if oldest != key:
                _cache.pop(oldest, None)


def _cache_mark_updating(key: str) -> bool:
    """Claim the refresh slot for a key (single-flight). Creates the entry."""
    with _cache_lock:
        entry = _cache.get(key)
        if entry is None:
            _cache[key] = {"payload": None, "at": 0.0, "updating": True}
            return True
        if entry["updating"]:
            return False
        entry["updating"] = True
        return True


def _cache_mark_done(key: str) -> None:
    with _cache_lock:
        entry = _cache.get(key)
        if entry:
            entry["updating"] = False


def _run_python(cmd: str, args: list = None, timeout: int = JOB_TIMEOUT) -> dict:
    """Run yfinance_backend.py with the given command + args, return parsed JSON."""
    full_cmd = [BACKEND_PYTHON, BACKEND_SCRIPT, cmd]
    if args:
        full_cmd.extend(args)
    try:
        result = subprocess.run(
            full_cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=SCRIPT_DIR,
        )
        if result.returncode != 0:
            return {"error": f"backend exited {result.returncode}: {(result.stderr or '')[-300:]}"}
        return json.loads(result.stdout)
    except subprocess.TimeoutExpired:
        return {"error": f"backend '{cmd}' timed out after {timeout}s"}
    except json.JSONDecodeError:
        return {"error": "Invalid JSON from Python"}
    except Exception as e:
        return {"error": str(e)}


def _background_refresh(key: str, cmd: str, args: list) -> None:
    """Recompute a cache entry in the background (single-flight per key).

    A failed refresh keeps the previous (stale) payload; a cold key that fails
    stays cold so the next request retries."""
    if not _cache_mark_updating(key):
        return  # another thread is already on it
    try:
        with _SUBPROC_SLOTS:
            result = _run_python(cmd, args)
        if result.get("error"):
            print(f"[render_server] background refresh of {key} failed: {result['error']}", file=sys.stderr)
        else:
            _cache_put(key, result)
    except Exception as e:
        print(f"[render_server] background refresh of {key} crashed: {e}", file=sys.stderr)
    finally:
        _cache_mark_done(key)


def _spawn_refresh(key: str, cmd: str, args: list) -> None:
    threading.Thread(target=_background_refresh, args=(key, cmd, args),
                     daemon=True, name=f"refresh:{key}").start()


_COMPUTING = {
    "status": "computing",
    "universeSize": 0,
    "passedData": 0,
    "passedTech": 0,
    "passedMc": 0,
    "top10": [],
}


def _serve_cached(key: str, cmd: str, args: list, inline_max_wait: float = 20.0):
    """Cache-first serving with single-flight background refresh.

    Returns (payload, http_status). Never blocks long enough to trip Render's
    ~45 s proxy limit: heavy jobs (screen/bridge_screen) always run in the
    background; light jobs (nifty/analyze, ~2-15 s) run inline under the slot
    semaphore and fall back to a JSON error instead of hanging."""
    now = time.time()
    entry = _cache_get(key)
    if entry and now - entry["at"] < FRESH_TTL[cmd]:
        return entry["payload"], 200

    # stale or missing → (re)compute in the background, serve what we have
    if entry and not entry["updating"]:
        _spawn_refresh(key, cmd, args)
    if entry:
        payload = dict(entry["payload"])
        payload["stale"] = True
        payload["staleAgeSeconds"] = int(now - entry["at"])
        return payload, 200

    # cold cache
    if cmd in ("screen", "bridge_screen"):
        _spawn_refresh(key, cmd, args)
        envelope = dict(_COMPUTING)
        envelope["message"] = f"{cmd} refresh started — first result in ~3-4 min; retry shortly."
        envelope["runAt"] = _now_iso()
        return envelope, 200

    # light jobs: inline, bounded by the semaphore + a hard wait cap
    got = _SUBPROC_SLOTS.acquire(timeout=inline_max_wait)
    try:
        if not got:
            return {"error": f"backend busy — all {MAX_CONCURRENT} slots in use; retry shortly"}, 503
        result = _run_python(cmd, args)
    finally:
        if got:
            _SUBPROC_SLOTS.release()
    if not result.get("error"):
        _cache_put(key, result)
    return result, 200


@app.route("/health", methods=["GET"])
def health():
    """Render health check — zero I/O, always instant."""
    now = time.time()
    with _cache_lock:
        cache_view = {
            k: {"ageS": int(now - v["at"]) if v.get("payload") is not None else None,
                "updating": v["updating"]}
            for k, v in _cache.items()
        }
    return jsonify({
        "status": "ok",
        "service": "yfinance-backend",
        "uptimeS": int(now - _started),
        "slots": {"max": MAX_CONCURRENT},
        "cache": cache_view,
    })


@app.route("/screen", methods=["POST"])
def screen():
    data = request.json or {}
    top_n = int(data.get("topN", 10) or 10)
    filters = data.get("filters") or {}
    key = f"screen:{top_n}:{json.dumps(filters, sort_keys=True)}"
    payload, status = _serve_cached(key, "screen", [str(top_n), json.dumps(filters)])
    return jsonify(payload), status


@app.route("/bridge-screen", methods=["POST"])
def bridge_screen():
    data = request.json or {}
    top_n = int(data.get("topN", 10) or 10)
    filters = data.get("filters") or {}
    key = f"bridge_screen:{top_n}:{json.dumps(filters, sort_keys=True)}"
    payload, status = _serve_cached(key, "bridge_screen", [str(top_n), json.dumps(filters)])
    return jsonify(payload), status


@app.route("/analyze", methods=["POST"])
def analyze():
    data = request.json or {}
    symbol = str(data.get("symbol", "")).strip()
    if not symbol:
        return jsonify({"error": "symbol is required"}), 400
    payload, status = _serve_cached(f"analyze:{symbol.upper()}", "analyze", [symbol])
    return jsonify(payload), status


@app.route("/nifty", methods=["GET"])
def nifty():
    payload, status = _serve_cached("nifty", "nifty", [])
    return jsonify(payload), status


@app.errorhandler(Exception)
def _json_error(e):
    """Never leak an HTML error page — the Next.js routes parse JSON only."""
    from werkzeug.exceptions import HTTPException
    if isinstance(e, HTTPException):
        return jsonify({"error": e.description}), e.code
    return jsonify({"error": f"server error: {e}"}), 500


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5001, debug=False)
