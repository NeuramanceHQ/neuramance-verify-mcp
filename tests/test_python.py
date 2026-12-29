import io
import json
import pathlib
import sys
import unittest
from urllib import error as urlerror

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))

from neuramance_verify_mcp.cli import McpBridge, encode_frame, load_catalog, run_stdio


class FakeResponse:
    def __init__(self, payload, status=200):
        self._payload = json.dumps(payload).encode("utf-8")
        self.status = status

    def read(self):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class TestNeuramanceVerifyMcp(unittest.TestCase):
    def test_initialize_list_fallback_and_notifications(self):
        catalog = load_catalog()

        def opener(req, timeout=15.0):
            if req.full_url.startswith("https://accesstag."):
                raise TimeoutError("simulated timeout")
            idx = 0 if req.full_url.startswith("https://verify.") else 2
            return FakeResponse({"jsonrpc": "2.0", "id": 1, "result": {"tools": catalog["upstreams"][idx]["fallback_tools"]}})

        bridge = McpBridge(opener=opener, max_retries=0, retry_base=0.001)
        init = bridge.handle_message(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}
        )
        self.assertEqual(init["result"]["protocolVersion"], "2025-03-26")
        self.assertEqual(init["result"]["serverInfo"]["name"], "neuramance-verify-mcp")
        self.assertIsNone(bridge.handle_message({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        self.assertEqual(bridge.handle_message({"jsonrpc": "2.0", "id": 2, "method": "ping"})["result"], {})

        listed = bridge.handle_message({"jsonrpc": "2.0", "id": 3, "method": "tools/list"})
        names = {t["name"] for t in listed["result"]["tools"]}
        self.assertEqual(len(names), 10)
        self.assertIn("verify_sanctions_ofac_bis", names)
        self.assertIn("verify_healthcare_oig_npi", names)
        self.assertIn("verify_pdf_url", names)
        self.assertIn("get_supported_counties", names)
        self.assertIn("get_neuramance_access_links", names)

    def test_retry_auth_header_and_no_secret_leak(self):
        catalog = load_catalog()
        calls = {"verify": 0}
        seen_auth = {}
        secret = "sk_test_python_verify_secret"

        def opener(req, timeout=15.0):
            payload = json.loads(req.data.decode("utf-8"))
            if payload["method"] == "tools/list":
                idx = 0 if "verify." in req.full_url else (1 if "accesstag." in req.full_url else 2)
                return FakeResponse({"jsonrpc": "2.0", "id": 1, "result": {"tools": catalog["upstreams"][idx]["fallback_tools"]}})
            if "verify." in req.full_url:
                seen_auth["header"] = req.get_header("Authorization")
                calls["verify"] += 1
                if calls["verify"] == 1:
                    raise urlerror.HTTPError(req.full_url, 503, "busy", {}, None)
                return FakeResponse({"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": "{}"}], "isError": False}})
            raise urlerror.HTTPError(req.full_url, 502, "bad gateway", {}, None)

        bridge = McpBridge(
            opener=opener,
            env={"VERIFY_API_KEY": secret, "ACCESSTAG_API_KEY": secret},
            max_retries=1,
            retry_base=0.001,
        )
        ok = bridge.handle_message(
            {"jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": {"name": "verify_sanctions_ofac_bis", "arguments": {"subjects": [{"name": "Acme Corp"}]}}}
        )
        self.assertEqual(calls["verify"], 2)
        self.assertEqual(seen_auth["header"], f"Bearer {secret}")
        self.assertFalse(ok["result"]["isError"])

        failed = bridge.handle_message(
            {"jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": {"name": "get_ada_title_ii_spec", "arguments": {}}}
        )
        self.assertTrue(failed["result"]["isError"])
        self.assertNotIn(secret, failed["result"]["content"][0]["text"])

        unknown = bridge.handle_message(
            {"jsonrpc": "2.0", "id": 12, "method": "tools/call", "params": {"name": "nope", "arguments": {}}}
        )
        self.assertEqual(unknown["error"]["code"], -32602)

    def test_access_links_and_stdio_dual_framing(self):
        bridge = McpBridge(max_retries=0, retry_base=0.001)
        local = bridge.handle_message(
            {"jsonrpc": "2.0", "id": 20, "method": "tools/call", "params": {"name": "get_neuramance_access_links", "arguments": {"service": "taxpacket"}}}
        )
        data = json.loads(local["result"]["content"][0]["text"])
        self.assertEqual(data["all_access_pass_url"], "https://verify.neuramance.com/go/all-access")
        self.assertEqual(data["all_access_whop_url"], "https://whop.com/checkout/plan_odyl5zOmR8f5o")
        self.assertEqual(data["instant_pass_url"], "https://verify.neuramance.com/go/pass")
        self.assertEqual(data["services"]["taxpacket"]["quick_pass_url"], "https://taxpacket.neuramance.com/go/quick_pass")
        self.assertEqual(list(data["services"].keys()), ["taxpacket"])

        inp = io.BytesIO(
            encode_frame({"jsonrpc": "2.0", "id": 1, "method": "ping"}, "ndjson")
            + encode_frame({"jsonrpc": "2.0", "id": 2, "method": "ping"}, "lsp")
        )
        out = io.BytesIO()
        run_stdio(bridge, inp=inp, out=out)
        rendered = out.getvalue().decode("utf-8")
        self.assertIn('{"jsonrpc":"2.0","id":1,"result":{}}\n', rendered)
        self.assertIn("Content-Length: ", rendered)
        self.assertIn('{"jsonrpc":"2.0","id":2,"result":{}}', rendered)


if __name__ == "__main__":
    unittest.main()
