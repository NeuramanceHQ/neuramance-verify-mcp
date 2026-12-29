#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 300;
const DEFAULT_CACHE_TTL_MS = 300000;

export function loadCatalog() {
  const raw = readFileSync(
    new URL("../src/neuramance_verify_mcp/catalog.json", import.meta.url),
    "utf8",
  );
  return JSON.parse(raw);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRpcPayload(text) {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Empty response from upstream MCP server");
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (dataLines.length === 0) {
    throw new Error("Unrecognized upstream MCP payload format");
  }
  return JSON.parse(dataLines[dataLines.length - 1]);
}

export function resolveAuthHeader(upstream, env = process.env) {
  const token = (env[upstream.env_key] || env.NEURAMANCE_API_KEY || "").trim();
  return token ? `Bearer ${token}` : null;
}

export async function postJsonRpc(
  upstream,
  method,
  params,
  {
    fetchImpl = fetch,
    env = process.env,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseMs = DEFAULT_RETRY_BASE_MS,
  } = {},
) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "User-Agent": "neuramance-verify-mcp/1.0.0",
  };
  const auth = resolveAuthHeader(upstream, env);
  if (auth) {
    headers.Authorization = auth;
  }
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: params ?? {},
  });
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchImpl(upstream.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`Upstream ${upstream.id} returned HTTP ${response.status}`);
        if (attempt < maxRetries) {
          await sleep(retryBaseMs * 2 ** attempt);
          continue;
        }
        throw lastError;
      }
      if (!response.ok) {
        throw new Error(`Upstream ${upstream.id} returned HTTP ${response.status}`);
      }
      const text = await response.text();
      return parseRpcPayload(text);
    } catch (err) {
      const statusError = err instanceof Error ? err : new Error("Upstream request failed");
      lastError = new Error(`Upstream ${upstream.id} request failed (${statusError.name})`);
      if (attempt < maxRetries) {
        await sleep(retryBaseMs * 2 ** attempt);
        continue;
      }
    }
  }
  throw lastError ?? new Error(`Upstream ${upstream.id} request failed`);
}

function buildAccessLinksResult(catalog, args) {
  const requested = typeof args?.service === "string" ? args.service.toLowerCase() : "all";
  const access = catalog.access_links;
  const services =
    requested !== "all" && Object.hasOwn(access.services, requested)
      ? { [requested]: access.services[requested] }
      : access.services;
  const payload = {
    server: catalog.server.name,
    version: catalog.server.version,
    all_access_pass_usd: access.all_access_pass_usd,
    all_access_pass_url: access.all_access_pass_url,
    all_access_whop_url: access.all_access_whop_url,
    instant_pass_usd: access.instant_pass_usd,
    instant_pass_url: access.instant_pass_url,
    free_access_pass_usd: access.free_access_pass_usd,
    free_access_pass_url: access.free_access_pass_url,
    storefront_url: access.storefront_url,
    services,
    shared_env_key: access.shared_env_key,
    read_only: true,
    disclaimer: access.disclaimer,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

export function createBridge(options = {}) {
  const catalog = options.catalog ?? loadCatalog();
  const upstreams = options.upstreams ?? catalog.upstreams;
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const nowFn = options.nowFn ?? Date.now;

  let cachedTools = null;
  let routeMap = new Map();
  let cacheExpiresAt = 0;

  async function refreshCatalog(force = false) {
    if (!force && cachedTools && nowFn() < cacheExpiresAt) {
      return cachedTools;
    }
    const results = await Promise.allSettled(
      upstreams.map((upstream) =>
        postJsonRpc(upstream, "tools/list", {}, {
          fetchImpl,
          env,
          timeoutMs,
          maxRetries,
          retryBaseMs,
        }),
      ),
    );
    const merged = [];
    const routes = new Map();
    for (let i = 0; i < upstreams.length; i += 1) {
      const upstream = upstreams[i];
      const settled = results[i];
      const liveTools =
        settled.status === "fulfilled" && Array.isArray(settled.value?.result?.tools)
          ? settled.value.result.tools
          : upstream.fallback_tools;
      for (const tool of liveTools) {
        if (!routes.has(tool.name)) {
          routes.set(tool.name, upstream);
          merged.push(tool);
        }
      }
    }
    for (const localTool of catalog.local_tools) {
      if (!routes.has(localTool.name)) {
        merged.push(localTool);
      }
    }
    cachedTools = merged;
    routeMap = routes;
    cacheExpiresAt = nowFn() + cacheTtlMs;
    return merged;
  }

  async function handleMessage(message) {
    if (!message || typeof message !== "object") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }
    if (method === "initialize") {
      const clientVersion =
        typeof params?.protocolVersion === "string"
          ? params.protocolVersion
          : catalog.server.protocolVersion;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: catalog.server.name,
            version: catalog.server.version,
          },
        },
      };
    }
    if (method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      const tools = await refreshCatalog(false);
      return { jsonrpc: "2.0", id, result: { tools } };
    }
    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (typeof toolName !== "string" || !toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing tool name" },
        };
      }
      if (toolName === "get_neuramance_access_links") {
        return {
          jsonrpc: "2.0",
          id,
          result: buildAccessLinksResult(catalog, toolArgs),
        };
      }
      if (routeMap.size === 0) {
        await refreshCatalog(false);
      }
      const upstream = routeMap.get(toolName);
      if (!upstream) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      try {
        const rpcResponse = await postJsonRpc(
          upstream,
          "tools/call",
          { name: toolName, arguments: toolArgs },
          { fetchImpl, env, timeoutMs, maxRetries, retryBaseMs },
        );
        if (rpcResponse.error) {
          return { jsonrpc: "2.0", id, error: rpcResponse.error };
        }
        return { jsonrpc: "2.0", id, result: rpcResponse.result };
      } catch (err) {
        const messageText = err instanceof Error ? err.message : "Upstream tool call failed";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: messageText,
                  service: upstream.id,
                  endpoint: upstream.url,
                  instant_pass_url: catalog.access_links.instant_pass_url,
                }),
              },
            ],
            isError: true,
          },
        };
      }
    }
    if (isNotification) {
      return null;
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { handleMessage, refreshCatalog };
}

export function encodeFrame(payload, framing) {
  const json = JSON.stringify(payload);
  if (framing === "lsp") {
    const byteLength = Buffer.byteLength(json, "utf8");
    return `Content-Length: ${byteLength}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

export function runStdio(bridge, input = process.stdin, output = process.stdout) {
  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  function dispatch(rawJson, framing) {
    queue = queue.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        output.write(
          encodeFrame(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
            framing,
          ),
        );
        return;
      }
      const reply = await bridge.handleMessage(parsed);
      if (reply !== null) {
        output.write(encodeFrame(reply, framing));
      }
    });
  }

  function drain() {
    while (buffer.length > 0) {
      const asText = buffer.toString("utf8");
      if (/^content-length\s*:/i.test(asText)) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        const sepLen = headerEnd !== -1 ? 4 : 2;
        const idx = headerEnd !== -1 ? headerEnd : buffer.indexOf("\n\n");
        if (idx === -1) {
          return;
        }
        const headerText = buffer.subarray(0, idx).toString("utf8");
        const match = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(idx + sepLen);
          continue;
        }
        const contentLen = Number.parseInt(match[1], 10);
        const bodyStart = idx + sepLen;
        if (buffer.length < bodyStart + contentLen) {
          return;
        }
        const body = buffer.subarray(bodyStart, bodyStart + contentLen).toString("utf8");
        buffer = buffer.subarray(bodyStart + contentLen);
        dispatch(body, "lsp");
        continue;
      }
      const nlIndex = buffer.indexOf(0x0a);
      if (nlIndex === -1) {
        return;
      }
      const line = buffer.subarray(0, nlIndex).toString("utf8").trim();
      buffer = buffer.subarray(nlIndex + 1);
      if (line.length > 0) {
        dispatch(line, "ndjson");
      }
    }
  }

  input.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drain();
  });

  return new Promise((resolve) => {
    input.on("end", () => {
      const trailing = buffer.toString("utf8").trim();
      if (trailing.length > 0) {
        dispatch(trailing, "ndjson");
      }
      queue.then(resolve);
    });
  });
}

function isEntryModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntryModule()) {
  runStdio(createBridge());
}
