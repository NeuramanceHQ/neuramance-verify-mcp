import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createBridge, encodeFrame, loadCatalog, runStdio } from "../bin/neuramance-verify-mcp.mjs";

function makeMockFetch(handlers) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const handler = handlers[url];
    if (!handler) {
      throw new Error(`Unexpected URL: ${url}`);
    }
    return handler(body, init);
  };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(payload);
    },
  };
}

test("initialize, ping, notifications, and tools/list merge with upstream fallback", async () => {
  const catalog = loadCatalog();
  const mockFetch = makeMockFetch({
    "https://verify.neuramance.com/mcp": () =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: { tools: catalog.upstreams[0].fallback_tools } }),
    "https://accesstag.neuramance.com/mcp": () => {
      throw new Error("Simulated timeout");
    },
    "https://taxpacket.neuramance.com/mcp": () =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: { tools: catalog.upstreams[2].fallback_tools } }),
  });

  const bridge = createBridge({
    fetchImpl: mockFetch,
    maxRetries: 0,
    retryBaseMs: 1,
  });

  const init = await bridge.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "neuramance-verify-mcp");

  assert.equal(
    await bridge.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }),
    null,
  );
  assert.deepEqual(await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" }), {
    jsonrpc: "2.0",
    id: 2,
    result: {},
  });

  const listed = await bridge.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.equal(listed.result.tools.length, 10);
  const names = new Set(listed.result.tools.map((t) => t.name));
  assert.ok(names.has("verify_sanctions_ofac_bis"));
  assert.ok(names.has("verify_healthcare_oig_npi"));
  assert.ok(names.has("verify_sec_xbrl_facts"));
  assert.ok(names.has("verify_pdf_url"));
  assert.ok(names.has("get_supported_counties"));
  assert.ok(names.has("get_neuramance_access_links"));
});

test("tools/call retries transient 503, forwards Bearer token, and never leaks secret on error", async () => {
  const catalog = loadCatalog();
  let calls = 0;
  let seenAuth = null;
  const secretToken = "sk_test_verify_secret_do_not_echo";
  const mockFetch = makeMockFetch({
    "https://verify.neuramance.com/mcp": (rpc, init) => {
      if (rpc.method === "tools/list") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { tools: catalog.upstreams[0].fallback_tools } });
      }
      seenAuth = init.headers.Authorization;
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: "busy" }, 503);
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "{\"ok\":true}" }], isError: false },
      });
    },
    "https://accesstag.neuramance.com/mcp": (rpc) => {
      if (rpc.method === "tools/list") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { tools: catalog.upstreams[1].fallback_tools } });
      }
      return jsonResponse({ error: "down" }, 502);
    },
    "https://taxpacket.neuramance.com/mcp": () =>
      jsonResponse({ jsonrpc: "2.0", id: 1, result: { tools: catalog.upstreams[2].fallback_tools } }),
  });

  const bridge = createBridge({
    fetchImpl: mockFetch,
    env: { VERIFY_API_KEY: secretToken, ACCESSTAG_API_KEY: secretToken },
    maxRetries: 1,
    retryBaseMs: 1,
  });

  const ok = await bridge.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "verify_sanctions_ofac_bis", arguments: { subjects: [{ name: "Acme Corp" }] } },
  });
  assert.equal(calls, 2);
  assert.equal(seenAuth, `Bearer ${secretToken}`);
  assert.equal(ok.result.isError, false);

  const failed = await bridge.handleMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: "get_ada_title_ii_spec", arguments: {} },
  });
  assert.equal(failed.result.isError, true);
  assert.ok(!failed.result.content[0].text.includes(secretToken));

  const unknown = await bridge.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "does_not_exist", arguments: {} },
  });
  assert.equal(unknown.error.code, -32602);
});

test("local get_neuramance_access_links and both NDJSON and Content-Length stdio framing", async () => {
  const bridge = createBridge({ maxRetries: 0, retryBaseMs: 1 });

  const localRes = await bridge.handleMessage({
    jsonrpc: "2.0",
    id: 20,
    method: "tools/call",
    params: { name: "get_neuramance_access_links", arguments: { service: "verify" } },
  });
  const parsedLocal = JSON.parse(localRes.result.content[0].text);
  assert.equal(parsedLocal.all_access_pass_url, "https://verify.neuramance.com/go/all-access");
  assert.equal(parsedLocal.all_access_whop_url, "https://whop.com/checkout/plan_odyl5zOmR8f5o");
  assert.equal(parsedLocal.instant_pass_url, "https://verify.neuramance.com/go/pass");
  assert.equal(parsedLocal.free_access_pass_url, "https://whop.com/checkout/plan_HQ1oq4wOs8yhe");
  assert.deepEqual(Object.keys(parsedLocal.services), ["verify"]);

  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (c) => chunks.push(c.toString("utf8")));

  const done = runStdio(bridge, input, output);
  input.write(encodeFrame({ jsonrpc: "2.0", id: 1, method: "ping" }, "ndjson"));
  input.write(encodeFrame({ jsonrpc: "2.0", id: 2, method: "ping" }, "lsp"));
  input.end();
  await done;

  const rawOut = chunks.join("");
  assert.ok(rawOut.includes('{"jsonrpc":"2.0","id":1,"result":{}}\n'));
  assert.ok(rawOut.includes("Content-Length: "));
  assert.ok(rawOut.includes('{"jsonrpc":"2.0","id":2,"result":{}}'));
});

test("symlinked npx bin entrypoint executes stdio server", () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-mcp-symlink-"));
  try {
    const linkPath = join(dir, "neuramance-verify-mcp");
    symlinkSync(resolve("bin/neuramance-verify-mcp.mjs"), linkPath);
    const out = execFileSync(process.execPath, [linkPath], {
      input: '{"jsonrpc":"2.0","id":99,"method":"ping"}\n',
      encoding: "utf8",
      timeout: 5000,
    });
    assert.deepEqual(JSON.parse(out.trim()), { jsonrpc: "2.0", id: 99, result: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
