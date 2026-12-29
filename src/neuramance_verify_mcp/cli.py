from concurrent.futures import ThreadPoolExecutor
from importlib import resources
import json
import os
import sys
import time
from urllib import error as urlerror
from urllib import request as urlrequest

DEFAULT_TIMEOUT_SECONDS = 15.0
DEFAULT_MAX_RETRIES = 2
DEFAULT_RETRY_BASE_SECONDS = 0.3
DEFAULT_CACHE_TTL_SECONDS = 300.0


def load_catalog():
    text = resources.files("neuramance_verify_mcp").joinpath("catalog.json").read_text(encoding="utf-8")
    return json.loads(text)


def parse_rpc_payload(text):
    trimmed = text.strip()
    if not trimmed:
        raise ValueError("Empty response from upstream MCP server")
    if trimmed.startswith("{") or trimmed.startswith("["):
        return json.loads(trimmed)
    data_lines = [
        line[5:].strip()
        for line in trimmed.splitlines()
        if line.startswith("data:") and line[5:].strip()
    ]
    if not data_lines:
        raise ValueError("Unrecognized upstream MCP payload format")
    return json.loads(data_lines[-1])


def resolve_auth_header(upstream, env=None):
    source = os.environ if env is None else env
    token = (source.get(upstream["env_key"]) or source.get("NEURAMANCE_API_KEY") or "").strip()
    return f"Bearer {token}" if token else None


def post_json_rpc(
    upstream,
    method,
    params=None,
    *,
    env=None,
    timeout=DEFAULT_TIMEOUT_SECONDS,
    max_retries=DEFAULT_MAX_RETRIES,
    retry_base=DEFAULT_RETRY_BASE_SECONDS,
    opener=None,
):
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "User-Agent": "neuramance-verify-mcp/1.0.0",
    }
    auth = resolve_auth_header(upstream, env)
    if auth:
        headers["Authorization"] = auth
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": {} if params is None else params,
        }
    ).encode("utf-8")
    open_fn = urlrequest.urlopen if opener is None else opener
    last_error = None
    for attempt in range(max_retries + 1):
        req = urlrequest.Request(upstream["url"], data=body, headers=headers, method="POST")
        try:
            with open_fn(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                if status == 429 or status >= 500:
                    last_error = RuntimeError(f"Upstream {upstream['id']} returned HTTP {status}")
                    if attempt < max_retries:
                        time.sleep(retry_base * (2 ** attempt))
                        continue
                    raise last_error
                if status < 200 or status >= 300:
                    raise RuntimeError(f"Upstream {upstream['id']} returned HTTP {status}")
                raw = resp.read().decode("utf-8", errors="replace")
                return parse_rpc_payload(raw)
        except urlerror.HTTPError as exc:
            status = exc.code
            exc.close()
            last_error = RuntimeError(f"Upstream {upstream['id']} returned HTTP {status}")
            if (status == 429 or status >= 500) and attempt < max_retries:
                time.sleep(retry_base * (2 ** attempt))
                continue
            raise last_error from None
        except Exception as exc:
            last_error = RuntimeError(f"Upstream {upstream['id']} request failed ({type(exc).__name__})")
            if attempt < max_retries:
                time.sleep(retry_base * (2 ** attempt))
                continue
    raise last_error if last_error is not None else RuntimeError(f"Upstream {upstream['id']} request failed")


def build_access_links_result(catalog, args):
    requested = args.get("service", "all") if isinstance(args, dict) else "all"
    requested = requested.lower() if isinstance(requested, str) else "all"
    access = catalog["access_links"]
    if requested != "all" and requested in access["services"]:
        services = {requested: access["services"][requested]}
    else:
        services = access["services"]
    payload = {
        "server": catalog["server"]["name"],
        "version": catalog["server"]["version"],
        "all_access_pass_usd": access["all_access_pass_usd"],
        "all_access_pass_url": access["all_access_pass_url"],
        "all_access_whop_url": access["all_access_whop_url"],
        "instant_pass_usd": access["instant_pass_usd"],
        "instant_pass_url": access["instant_pass_url"],
        "free_access_pass_usd": access["free_access_pass_usd"],
        "free_access_pass_url": access["free_access_pass_url"],
        "storefront_url": access["storefront_url"],
        "services": services,
        "shared_env_key": access["shared_env_key"],
        "read_only": True,
        "disclaimer": access["disclaimer"],
    }
    return {
        "content": [{"type": "text", "text": json.dumps(payload, indent=2)}],
        "isError": False,
    }


class McpBridge:
    def __init__(
        self,
        *,
        catalog=None,
        upstreams=None,
        env=None,
        timeout=DEFAULT_TIMEOUT_SECONDS,
        max_retries=DEFAULT_MAX_RETRIES,
        retry_base=DEFAULT_RETRY_BASE_SECONDS,
        cache_ttl=DEFAULT_CACHE_TTL_SECONDS,
        opener=None,
        now_fn=time.monotonic,
    ):
        self.catalog = load_catalog() if catalog is None else catalog
        self.upstreams = self.catalog["upstreams"] if upstreams is None else upstreams
        self.env = env
        self.timeout = timeout
        self.max_retries = max_retries
        self.retry_base = retry_base
        self.cache_ttl = cache_ttl
        self.opener = opener
        self.now_fn = now_fn
        self._cached_tools = None
        self._route_map = {}
        self._cache_expires_at = 0.0

    def _fetch_upstream_tools(self, upstream):
        try:
            response = post_json_rpc(
                upstream,
                "tools/list",
                {},
                env=self.env,
                timeout=self.timeout,
                max_retries=self.max_retries,
                retry_base=self.retry_base,
                opener=self.opener,
            )
            tools = response.get("result", {}).get("tools")
            if isinstance(tools, list):
                return tools
        except Exception:
            pass
        return upstream["fallback_tools"]

    def refresh_catalog(self, force=False):
        if not force and self._cached_tools is not None and self.now_fn() < self._cache_expires_at:
            return self._cached_tools
        with ThreadPoolExecutor(max_workers=max(1, len(self.upstreams))) as pool:
            fetched = list(pool.map(self._fetch_upstream_tools, self.upstreams))
        merged = []
        routes = {}
        for upstream, tools in zip(self.upstreams, fetched):
            for tool in tools:
                name = tool["name"]
                if name not in routes:
                    routes[name] = upstream
                    merged.append(tool)
        for local_tool in self.catalog["local_tools"]:
            if local_tool["name"] not in routes:
                merged.append(local_tool)
        self._cached_tools = merged
        self._route_map = routes
        self._cache_expires_at = self.now_fn() + self.cache_ttl
        return merged

    def handle_message(self, message):
        if not isinstance(message, dict):
            return {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32600, "message": "Invalid Request"},
            }
        has_id = "id" in message
        msg_id = message.get("id")
        method = message.get("method")
        params = message.get("params") or {}

        if method in ("notifications/initialized", "notifications/cancelled"):
            return None
        if method == "initialize":
            client_version = params.get("protocolVersion")
            if not isinstance(client_version, str):
                client_version = self.catalog["server"]["protocolVersion"]
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "protocolVersion": client_version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {
                        "name": self.catalog["server"]["name"],
                        "version": self.catalog["server"]["version"],
                    },
                },
            }
        if method == "ping":
            return None if not has_id else {"jsonrpc": "2.0", "id": msg_id, "result": {}}
        if method == "tools/list":
            tools = self.refresh_catalog(force=False)
            return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": tools}}
        if method == "tools/call":
            tool_name = params.get("name")
            tool_args = params.get("arguments")
            if not isinstance(tool_args, dict):
                tool_args = {}
            if not isinstance(tool_name, str) or not tool_name:
                return {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "error": {"code": -32602, "message": "Missing tool name"},
                }
            if tool_name == "get_neuramance_access_links":
                return {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": build_access_links_result(self.catalog, tool_args),
                }
            if not self._route_map:
                self.refresh_catalog(force=False)
            upstream = self._route_map.get(tool_name)
            if upstream is None:
                return {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "error": {"code": -32602, "message": f"Unknown tool: {tool_name}"},
                }
            try:
                rpc_response = post_json_rpc(
                    upstream,
                    "tools/call",
                    {"name": tool_name, "arguments": tool_args},
                    env=self.env,
                    timeout=self.timeout,
                    max_retries=self.max_retries,
                    retry_base=self.retry_base,
                    opener=self.opener,
                )
                if "error" in rpc_response and rpc_response["error"] is not None:
                    return {"jsonrpc": "2.0", "id": msg_id, "error": rpc_response["error"]}
                return {"jsonrpc": "2.0", "id": msg_id, "result": rpc_response.get("result")}
            except Exception as exc:
                return {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(
                                    {
                                        "error": str(exc),
                                        "service": upstream["id"],
                                        "endpoint": upstream["url"],
                                        "instant_pass_url": self.catalog["access_links"]["instant_pass_url"],
                                    }
                                ),
                            }
                        ],
                        "isError": True,
                    },
                }
        if not has_id:
            return None
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }


def encode_frame(payload, framing):
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    if framing == "lsp":
        header = f"Content-Length: {len(encoded)}\r\n\r\n".encode("ascii")
        return header + encoded
    return encoded + b"\n"


def read_next_frame(stream):
    while True:
        line = stream.readline()
        if not line:
            return None, None
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.lower().startswith(b"content-length:"):
            length = int(stripped.split(b":", 1)[1].strip())
            while True:
                header_line = stream.readline()
                if not header_line or header_line in (b"\r\n", b"\n"):
                    break
            body = stream.read(length)
            return body.decode("utf-8", errors="replace"), "lsp"
        return stripped.decode("utf-8", errors="replace"), "ndjson"


def run_stdio(bridge, inp=None, out=None):
    in_stream = sys.stdin.buffer if inp is None else inp
    out_stream = sys.stdout.buffer if out is None else out
    while True:
        raw, framing = read_next_frame(in_stream)
        if raw is None:
            break
        try:
            message = json.loads(raw)
        except json.JSONDecodeError:
            err = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
            out_stream.write(encode_frame(err, framing))
            out_stream.flush()
            continue
        reply = bridge.handle_message(message)
        if reply is not None:
            out_stream.write(encode_frame(reply, framing))
            out_stream.flush()


def main():
    run_stdio(McpBridge())


if __name__ == "__main__":
    main()
