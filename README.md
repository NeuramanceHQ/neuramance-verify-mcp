# Neuramance Verify & Public-Record Compliance MCP Bridge

Zero-dependency read-only MCP stdio bridge (`npx` and `uvx`) unifying **10 deterministic compliance & public-record verification tools** backed by zero-GMP `0BSD` `%default total` Idris 2 `0`-import Wasm64 kernels (`idris-llvm f78178b2`) across three live Neuramance endpoints with canonical SHA-256 audit receipts:

- **Neuramance Verify** (`https://verify.neuramance.com/mcp`) — US Treasury OFAC SDN/ALT & Commerce BIS 13-List sanctions screening, HHS OIG LEIE + CMS NPPES NPI provider checks, exact-cent SEC EDGAR Inline-XBRL financial fact verification, FDA openFDA NDC/recalls/510(k), and Federal Register / CFR citations.
- **AccessTag** (`https://accesstag.neuramance.com/mcp`) — ADA Title II (28 CFR Part 35) & ISO 14289-1 (PDF/UA-1) compliance scanner and statutory deadline spec.
- **TaxPacket** (`https://taxpacket.neuramance.com/mcp`) — Public US property assessor lookup & over-assessment appeal evidence estimator (Cook County IL, NYC, TX, Universal US).

## Quick Start

### Node.js (`npx`, Node >= 18, 0 runtime dependencies)

```bash
npx -y github:NeuramanceHQ/neuramance-verify-mcp
```

### Python (`uvx`, Python >= 3.10, 0 runtime dependencies)

```bash
uvx --from git+https://github.com/NeuramanceHQ/neuramance-verify-mcp neuramance-verify-mcp
```

### Claude Desktop / Cursor / Windsurf / Claude Code (`mcpServers`)

```json
{
  "mcpServers": {
    "neuramance-verify": {
      "command": "npx",
      "args": ["-y", "github:NeuramanceHQ/neuramance-verify-mcp"]
    }
  }
}
```

## Keyless Free Tier & Optional Instant Pass

All 10 tools work immediately with **zero API keys** (Verify keyless tier: `30 req/min`, up to `3` subjects per batch with SHA-256 audit receipts). For higher throughput (`300 req/min`, `25`-item batches, `250`-row CSV screening):

- **Verify $19 30-Day Instant Pass (Stripe one-time, zero auto-renewal — unlocks all 9 live Neuramance services & 14 OpenVSX extensions):** https://verify.neuramance.com/go/pass
- **Unified $19 Neuramance All-Access Pass (Whop one-time, 1 Bearer key across all 9 live Neuramance services):** https://verify.neuramance.com/go/all-access (Whop checkout: https://whop.com/checkout/plan_odyl5zOmR8f5o)
- **Verify Pro / Team / Enterprise Pricing:** https://verify.neuramance.com/#pricing
- **AccessTag Instant Pass:** https://accesstag.neuramance.com/go/pass (Whop: https://accesstag.neuramance.com/go/whop_pass)
- **TaxPacket $19 7-Day Quick Appeal Pass:** https://taxpacket.neuramance.com/go/quick_pass (Whop: https://taxpacket.neuramance.com/go/whop_pass)
- **Neuramance $0 Free Access Pass:** https://whop.com/checkout/plan_HQ1oq4wOs8yhe

Optional environment variables (`Authorization: Bearer <token>`):

- `VERIFY_API_KEY`
- `ACCESSTAG_API_KEY`
- `TAXPACKET_API_KEY`
- `NEURAMANCE_API_KEY` (shared fallback across services)

## Available Tools (10)

| Service | Tool | Description |
|---|---|---|
| Verify | `verify_sanctions_ofac_bis` | OFAC SDN/ALT & Commerce BIS 13-list screening + optional GLEIF LEI & SHA-256 receipt |
| Verify | `verify_healthcare_oig_npi` | HHS OIG LEIE exclusions + CMS NPPES NPI v2.1 check with SHA-256 receipt |
| Verify | `verify_sec_xbrl_facts` | Exact integer-cent US-GAAP/IFRS SEC EDGAR Inline-XBRL fact & claim verification |
| Verify | `verify_fda_ndc_510k` | FDA openFDA NDC, recalls, and 510(k) verification |
| Verify | `verify_federal_register_cfr` | Federal Register & CFR statutory citation verification |
| AccessTag | `verify_pdf_url` | ADA Title II / ISO 14289-1 (PDF/UA-1) PDF URL accessibility audit |
| AccessTag | `get_ada_title_ii_spec` | DOJ ADA Title II (28 CFR Part 35) deadlines & conformance requirements |
| TaxPacket | `estimate_property_tax_appeal` | Public assessor over-assessment & uniform-and-equal comp estimator |
| TaxPacket | `get_supported_counties` | Supported US property-tax jurisdictions, deadlines, and statutory standards |
| Local | `get_neuramance_access_links` | Keyless free-tier details, env vars, and Instant Pass / pricing links |

## Architecture & Guarantees

- **Zero runtime dependencies** in both Node.js (`>= 18`) and Python (`>= 3.10`).
- **Dual stdio framing:** supports both NDJSON and `Content-Length` (LSP) JSON-RPC framing.
- **Resilient networking:** 15-second per-request timeouts, bounded exponential backoff on HTTP `429`/`5xx`, automatic fallback to cached tool schemas if an upstream is unreachable, and zero secret echoing in error responses.
- **Strictly read-only:** never executes transactions, filings, or state mutations.

## Verification

```bash
node --test tests/test_node.mjs
python3 -W error -m unittest discover -s tests -v
```

## Disclaimer

Read-only deterministic verification against official public-domain US government registries and public property rolls. Informational compliance software only; not legal, medical, tax, or investment advice.

## License

MIT — Neuramance, LLC (`austin@neuramance.com`)
