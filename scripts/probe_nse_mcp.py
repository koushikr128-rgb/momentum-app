#!/usr/bin/env python3
"""Probe the NSE MCP connectors (mcp.nseindia.in): handshake, tools/list, tools/call.

Usage:
  python3 scripts/probe_nse_mcp.py list bhavcopy|cmmkt
  python3 scripts/probe_nse_mcp.py call <server> <tool> '<json args>'

Both endpoints are public (no auth) and stateless — the initialize response
carries no Mcp-Session-Id, so tools/list and tools/call work on a bare POST.
Streamable HTTP may answer as plain JSON or as an SSE stream; both are handled.
"""
import json
import sys
import urllib.error
import urllib.request

SERVERS = {
    "bhavcopy": "https://mcp.nseindia.in/bhavcopy/cm/mcp",
    "cmmkt": "https://mcp.nseindia.in/cmmkt/mcp",
}
HEADERS = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "User-Agent": "zai-probe/1.0",
}


def post(url: str, payload: dict, timeout: int = 90):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=HEADERS, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:600]}")
        sys.exit(1)
    if body.lstrip().startswith("event:") or "\ndata:" in body:  # SSE framing
        for line in body.splitlines():
            if line.startswith("data:"):
                return json.loads(line[5:].strip())
        raise ValueError("SSE response without a data line")
    return json.loads(body)


def rpc(url: str, method: str, params=None, rid: int = 1):
    payload = {"jsonrpc": "2.0", "id": rid, "method": method}
    if params is not None:
        payload["params"] = params
    return post(url, payload)


def text_of(result: dict, limit: int = 4000) -> str:
    """Flatten an MCP tool result: content[] text blocks + structuredContent."""
    parts = []
    for item in result.get("content") or []:
        if item.get("type") == "text":
            parts.append(item.get("text", ""))
        else:
            parts.append(json.dumps(item)[:600])
    sc = result.get("structuredContent")
    if sc is not None:
        parts.append("structuredContent: " + json.dumps(sc)[:2000])
    out = "\n".join(p for p in parts if p)
    return out if len(out) <= limit else out[:limit] + f" …[+{len(out) - limit} chars truncated]"


def list_tools(server: str):
    url = SERVERS[server]
    init = rpc(url, "initialize", {
        "protocolVersion": "2024-11-05", "capabilities": {},
        "clientInfo": {"name": "zai-probe", "version": "1.0"},
    })["result"]
    info = init.get("serverInfo", {})
    print(f"# {server}: {info.get('name')} v{info.get('version')} (protocol {init.get('protocolVersion')})")
    tools = rpc(url, "tools/list", {}, rid=2).get("result", {}).get("tools", [])
    print(f"tools: {len(tools)}\n")
    for t in tools:
        schema = t.get("inputSchema", {}) or {}
        props = schema.get("properties", {}) or {}
        req = schema.get("required", []) or []
        args = ", ".join(
            f"{k}{'*' if k in req else ''}:{(v or {}).get('type', '?')}"
            + (f"({'|'.join(v['enum'])})" if isinstance(v, dict) and v.get("enum") else "")
            for k, v in props.items()
        ) or "—"
        desc = (t.get("description") or "").replace("\n", " ")
        print(f"- {t['name']}({args})")
        print(f"    {desc[:220]}")
    prompts = rpc(url, "prompts/list", {}, rid=3).get("result", {}).get("prompts", [])
    if prompts:
        print(f"\nprompts: {', '.join(p['name'] for p in prompts)}")


def call_tool(server: str, tool: str, args: dict):
    url = SERVERS[server]
    resp = rpc(url, "tools/call", {"name": tool, "arguments": args}, rid=10)
    if "error" in resp:
        print(f"JSON-RPC error: {json.dumps(resp['error'])[:600]}")
        return
    print(text_of(resp.get("result", {}), limit=6000))


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "list":
        list_tools(sys.argv[2])
    elif len(sys.argv) >= 4 and sys.argv[1] == "call":
        call_tool(sys.argv[2], sys.argv[3], json.loads(sys.argv[4]) if len(sys.argv) > 4 else {})
    else:
        print(__doc__)
        sys.exit(2)


if __name__ == "__main__":
    main()
