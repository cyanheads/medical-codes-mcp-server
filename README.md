<div align="center">
  <h1>@cyanheads/medical-codes-mcp-server</h1>
  <p><b>Decode, search, validate, and crosswalk US medical codes — ICD-10-CM, ICD-10-PCS, HCPCS Level II, RxNorm — over a bundled offline index via MCP. STDIO or Streamable HTTP.</b>
  <div>6 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.7.2-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/medical-codes-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/medical-codes-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/medical-codes-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/medical-codes-mcp-server/releases/latest/download/medical-codes-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22medical-codes-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fmedical-codes-mcp-server%22%5D%7D)

</div>

<div align="center">

**Public Hosted Server:** [https://medical-codes.caseyjhand.com/mcp](https://medical-codes.caseyjhand.com/mcp)

</div>

<div align="center">

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

---

> [!NOTE]
> **Informational, not clinical or coding advice.** This server returns official code descriptions and billable/validity flags from public-domain federal releases to help you decode and look up codes. It is **not** medical advice, and a `valid_billable` result is **not** a coding or reimbursement decision. Always verify codes against the official source releases (CMS, CDC/NCHS, NLM) and your payer's rules before submitting a claim. The bundled data is only as current as the release baked into the build — call `medcode_list_systems` to see exactly which releases are active.

## Overview

US medical codes — ICD-10-CM, ICD-10-PCS, HCPCS Level II, and RxNorm with RxClass drug classes — searchable offline from official federal releases. Decode, search, check billability, and crosswalk codes, drugs, NDCs, and drug classes.

### Tools

| Tool | Description |
|:---|:---|
| `medcode_get_code` | Decode 1–50 codes or package NDCs with optional hierarchy and ICD-10-CM tabular notes. |
| `medcode_search_codes` | Find codes by description, inclusion term, added date or last valid date. |
| `medcode_check_code` | Check validity and billability today, including recorded retirements and direct replacement links. |
| `medcode_map_codes` | Walk a hierarchy, collect billable descendants, link NDCs to HCPCS billing units, or map drugs, products, packages and classes. |
| `medcode_browse_hierarchy` | Explore ICD-10-CM chapters and blocks, ICD-10-PCS sections and tables, or HCPCS ranges and modifiers. |
| `medcode_list_systems` | Check releases, dates, code counts, the CMS crosswalk quarter and RxClass source versions. |

## How it works

Only freely-redistributable, public-domain US federal code sets are bundled, baked into a single SQLite + FTS5 database at package-build time and opened read-only at startup.

### Bundled code systems

| System | Source | Covers |
|:---|:---|:---|
| **ICD-10-CM** | [CDC/NCHS](https://www.cdc.gov/nchs/icd/icd-10-cm/index.html) | Diagnoses, tabular instructions and conversion links (FY2027 April update) |
| **ICD-10-PCS** | [CMS](https://www.cms.gov/medicare/coding-billing/icd-10-codes) | Inpatient procedures, tables and conversion links (FY2027 April update) |
| **HCPCS Level II** | [CMS](https://www.cms.gov/medicare/coding-billing/healthcare-common-procedure-system) | Supplies, drugs, services and modifiers (January 2027) |
| **CMS NDC–HCPCS crosswalk** | [CMS quarterly files](https://www.cms.gov/medicare/payment/part-b-drugs/asp-pricing-files) | Package identifiers and billing units (2027 Q1) |
| **RxNorm** | [NLM RxNav](https://rxnav.nlm.nih.gov/) | Current drug concepts, package links and selected concept history |
| **RxClass drug classes** | [NLM RxClass](https://lhncbc.nlm.nih.gov/RxNav/applications/RxClassIntro.html) — US government sources only | Classes of the RxNorm drugs: pharmacologic class, mechanism of action, physiologic effect, pharmacokinetics, therapeutic category, chemical structure, diseases treated/prevented and contraindications, VA class, DEA schedule, CVX vaccine code |

**RxNorm** uses the keyless [RxNav REST API](https://rxnav.nlm.nih.gov/) at build time. Search covers current ingredients, brands, clinical and branded drugs, and packs. The index keeps obsolete, remapped and noncurrent RXCUIs separately and excludes the full UMLS-licensed release.

**RxClass** links those drugs to classes from six [RxClass API](https://rxnav.nlm.nih.gov/REST/rxclass/) sources. `MEDRT` covers VA MED-RT relations, `FDASPL` FDA product labels, `FMTSME` therapeutic categories, `VA` National Formulary classes, `RXNORM` DEA schedules, and `CDC` CVX vaccine codes. The build excludes `ATC`, `ATCPROD` and `SNOMEDCT` for licensing reasons and `DAILYMED` because it largely duplicates FDASPL and lacks a version.

> This product uses publicly available data courtesy of the U.S. National Library of Medicine (NLM), National Institutes of Health, Department of Health and Human Services; NLM is not responsible for the product and does not endorse or recommend this or any other product.

CPT / HCPCS Level I, dental CDT, SNOMED CT and LOINC are outside the bundle. A possible CPT or CDT spelling in a miss is a hint only.

**US scope.** ICD-10-CM and ICD-10-PCS are the US clinical modifications, not the WHO ICD-10/ICD-11 base or another country's national modification.

**V codes in older records.** Check the original coding system before interpreting a result such as `V77.6`. The bundled ICD-10-CM header describes a bus passenger injury. The same spelling has a different meaning in ICD-9-CM. Auto-detected lookups in `medcode_get_code`, `medcode_check_code` and `medcode_map_codes` hierarchy walks can return a `notice` alongside the result. A successful lookup with an explicit `system` skips this warning. For an ICD-9-CM record, search the original description with `medcode_search_codes` to find current candidates.

## Capability reference

For paged results, keep the request unchanged and pass `nextCursor` as `cursor` until no token remains. `limit` defaults to `MEDCODE_MAX_RESULTS` (50, maximum 200). Identifiers longer than 64 trimmed characters miss without a lookup. Misses quote at most 64 trimmed characters plus `…`. Search text, drug names and class names are exempt from the identifier limit.

### `medcode_get_code` <sub>tool</sub>

- Send 1–50 values in `codes` or one as `{"code":"G47.33"}`. Omit `system` for mixed codes and NDCs. An explicit system applies to the whole batch and skips NDC decoding.
- NDCs decode to RxNorm products with `source: "NDC"`. Here and in `medcode_map_codes`, use 4-4-2, 5-3-2, 5-4-1 or 5-4-2 segments or bare 10/11 digits. One leading `NDC`, `NDC:` or `NDC#` label and typographic dashes are accepted.
- `includeHierarchy` adds the parent and immediate children. If `childrenTruncated`, page `children` with `medcode_map_codes` from the original code and resolved system.
- `includeNotes` independently adds ICD-10-CM `notes` with `type`, `text` and `from` for the code and its ancestors. Only the requested code contributes `inclusionTerm` entries.
- Read both `found` and `notFound`. Misses can carry `candidateSystems`, direct `replacedBy` links or guidance for incomplete prefixes.
- If every input is ambiguous, `ambiguous_system` lists the candidate systems. Other batches with no successful decodes return `no_codes_found`.
- RxNorm has a single name and no billing concept. Both `shortDescription` and `billable` are `null`.

---

### `medcode_search_codes` <sub>tool</sub>

- Supply `query`, `addedSince` or `endedSince`. Both dates are inclusive lower bounds (`YYYY-MM-DD`) on known dates, combine with each other and text, and include future dates. ICD-10 `addedDate` covers FY2017+ (October 1, 2016 onward) conversion-table additions and midyear updates (FY2016 baseline codes are `null`); `lastValidDate` is HCPCS-only; RxNorm carries neither.
- Without text, results sort by added date if requested, otherwise by last valid date, then system and code. With text, title prefixes rank before substring matches, followed by direct ICD-10-CM inclusion matches with `matchedTerm`.
- All terms must match. Punctuation generally separates words, trailing sentence periods and apostrophes are stripped while decimals stay intact, “the” drops beside other terms, and variants like `500mg`, `covid19`, `jn1`, `parkinsons`, `farmers'` and bare eponyms such as `hodgkins` or `downs` work. At most 1,000 distinct terms apply, counting each word in a term like `2.5`. A notice discloses the rest.
- Filter by `system`, `billableOnly` or `chapter` (CM first letter, PCS section, HCPCS letter or `MODIFIER`, RxNorm term type). `billableOnly` excludes headers, modifiers, future and ended codes and all RxNorm concepts.
- Check `effectiveQuery`, `appliedFilters` and any `notice` (systems excluded by date filters, expired releases, invalid chapters, pasted codes or mapped NDCs absent from returned rows, or term limits). The chapter echo is limited to 64 characters plus `…`. Search results paginate.

---

### `medcode_check_code` <sub>tool</sub>

- `status` is `valid_billable`, `valid_header`, `valid_not_billable`, `valid` (current RxNorm) or `terminated`. Read `whyNot` for future starts, modifiers, headers, scheduled changes and retirements. RxNorm always has `billable: null`.
- `releaseId`, `effectiveStart` and `effectiveEnd` describe the release. Individual dates govern the verdict on the current UTC day. The HCPCS `lastValidDate` is inclusive. A modifier is never billable alone.
- A recorded ICD-10 retirement or inactive RXCUI checks as `terminated`. A five-digit RXCUI needs `system: "RXNORM"`, since a bare one is usually a CPT code. Verify every `replacedBy` target individually, including absent or inactive ones; retired codes with no equivalent (`NoPCS` or obsolete RXCUIs) omit `replacedBy`. Current membership takes precedence.
- For `ambiguous_system` retry with `system`. An `unknown_code` message may point to another system, an incomplete code’s ancestor, or an out-of-scope spelling. Decode NDCs with `medcode_get_code` instead.

---

### `medcode_map_codes` <sub>tool</sub>

Send `from` (alias `code`, never both) and `direction`. Each hit identifies its `source` and target `value`.

| Direction | Result | Paged |
|:---|:---|:---|
| `parents` / `children` | One level, skipping missing padding codes (`S82.66XA` → `S82.66`) | `children` only |
| `billable_descendants` | All billable codes strictly below a code, PCS table or HCPCS bucket | Yes |
| `ndc_to_hcpcs` / `hcpcs_to_ndc` | CMS package links, `hcpcsDosage` and `unitsPerPackage` for the entire package, including fractions | `hcpcs_to_ndc` only |
| `name_to_rxcui` | RxNorm drug name substring matches, with `conceptType` | Yes |
| `ndc_to_rxcui` / `rxcui_to_ndc` | Current RxNorm package links | `rxcui_to_ndc` only |
| `rxcui_to_products` | Linked drugs and packs for an ingredient, branded drugs and packs for a brand | Yes |
| `rxcui_to_ingredients` / `rxcui_to_brands` | Product links, brands across an ingredient’s products or ingredients across a brand’s branded drugs (packs excluded from that union) | No |
| `name_to_classes` | All word prefixes in any order, ranked by distinct direct `memberCount` including contraindications | Yes |
| `rxcui_to_classes` / `class_to_rxcuis` | A drug’s classes, including those inherited `via` an ingredient, or a class ID’s direct drug links | Yes |

- `system` selects the hierarchy. CMS directions accept only `HCPCS` if supplied, RxNorm and RxClass only `RXNORM`. CMS coverage is partial and independent of RxNorm. Check all returned NDC/code pairs and the crosswalk quarter.
- Only the three class directions accept `classType` (`EPC`, `MOA`, `PE`, `PK`, `TC`, `CHEM`, `DISEASE`, `VA`, `SCHEDULE`, `CVX`). Class IDs ignore case and a one-digit CVX ID is zero-padded.
- Read each `relation` before counting drugs. `ci_` means contraindication. Use products for DEA schedules and most VA classes. Class membership excludes subclasses.
- A known source without links returns an empty result with a notice. `no_mapping` means an unresolved source or no matching name, `direction_unavailable` a missing data layer, `field_not_applicable` an unused filter or paging field, and `ambiguous_system` a hierarchy source needing `system`.

---

### `medcode_browse_hierarchy` <sub>tool</sub>

- Supply `system` and omit `node` to start. Page each level independently. An unrecognized node gives `unknown_node`, while a leaf returns an empty page. RxNorm has no hierarchy.
- `ICD10CM` now starts at chapters. Follow `codes[].code` through blocks to categories and children (`E00-E89` → `E08-E13` → `E11`). Rows marked `range` are browse-only. Single-category blocks can lead straight to a category.
- `ICD10PCS` starts with `axes`. Append each `value` to build a two-character prefix (`0` → `0D`), then select a table from `codes` (`0DT`). A table or longer partial prefix lists matching complete codes.
- `HCPCS` starts with procedure letters and `MODIFIER`. Browse and hierarchy map code rows include `header`, `billable`, `addedDate` and `lastValidDate`, with missing dates set to `null`.

---

### `medcode_list_systems` <sub>tool</sub>

- Takes no input. Each system reports `releaseId`, `effectiveStart`, `effectiveEnd`, `codeCount`, `sourceUrl` and `builtAt`. RxNorm uses the RxNav snapshot time for `builtAt`, other systems the index build time.
- `cmsCrosswalk` reports its quarter and inclusive dates. `classLayer` gives class and edge counts plus versions, counts and fetch dates per source. A missing layer returns `null`.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

ICD-10 / HCPCS / RxNorm-specific:

- Local SQLite + FTS5 lookups require no API key or upstream connection.
- Auto-detection uses code shape and membership in the bundled systems. A dot after the third character favors ICD-10-CM when it holds the code. A dot between digits rules out an RXCUI. Exclusive ICD-9-CM spellings (`250.00`, `00.1`, `E880.9`) never resolve. Pass `system` to disambiguate collisions.
- Code dates and release dates are independent. After a release ends, check, decode, search, browse and hierarchy maps warn about expired data while retaining the indexed verdict. CMS package maps also warn before their payment quarter begins.

Agent-friendly output:

- Provenance on every response — the resolved `system` is echoed for chaining, `alsoInSystems` flags a code string that means something different in another bundled system, and `medcode_list_systems` reports exactly which release is baked into the build
- Partial results preserve successful decodes alongside per-code misses.
- Discriminated output contracts — `medcode_check_code`'s typed `status` and `medcode_map_codes`' `source` let callers branch on data, not string parsing

## Getting started

The code database ships with the server — there is no API key to obtain and nothing to download at runtime.

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http medical-codes-mcp-server https://medical-codes.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add medical-codes-mcp-server -- npx -y @cyanheads/medical-codes-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "medical-codes-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/medical-codes-mcp-server"]
    }
  }
}
```

For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

The server is offline and keyless — there are no required variables. Two server-specific knobs and the standard framework vars apply:

| Variable | Description | Default |
|:---|:---|:---|
| `MEDCODE_DB_PATH` | Absolute path override for the bundled SQLite index. Set only to point at a custom-built or externally-mounted database. | packaged `data/medical-codes.db` |
| `MEDCODE_MAX_RESULTS` | Default page size when a call sends no `limit` — `medcode_search_codes`, `medcode_browse_hierarchy`, and the paginated `medcode_map_codes` directions — and the number of children `medcode_get_code` attaches with `includeHierarchy`. | `50` (ceiling `200`) |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for the HTTP server. | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | Endpoint path where the MCP server is mounted. | `/mcp` |
| `MCP_SESSION_MODE` | HTTP session handling: `stateless`, `stateful`, or `auto` (which resolves to `stateful`). `src/index.ts` declares `stateless` — no tool asks the caller for input mid-call — and this variable overrides that declaration. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result (key-name redaction only), capped by `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES`. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | Opt in to daily tool-call counts, failure types, and latency summaries. Respects `DO_NOT_TRACK`. | unset (off) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP base URL; traces export to `/v1/traces` and metrics to `/v1/metrics`. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Opt-in OTLP log export; the base endpoint never enables it. | — |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports are **off by default**. Set `MCP_USAGE_REPORTING=true` to enable them. Setting `DO_NOT_TRACK` to any value other than `0`, `false`, `no`, or `off` keeps reports off.

When enabled, the server sends tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown. A keyed hash of a random ID identifies the install. Reports omit argument values, results, error messages, environment values, and hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+ — the server falls back to the `better-sqlite3` optional dependency when not run under Bun).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/medical-codes-mcp-server.git
  cd medical-codes-mcp-server && bun install
  cp .env.example .env   # optional — every runtime var has a default
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Building the bundled index

The bundled `data/medical-codes.db` ships in the npm package and Docker image but, at over 100 MB, is not committed to git; a clone gets a prebuilt copy from the npm package or the `.mcpb` attached to each [GitHub Release](https://github.com/cyanheads/medical-codes-mcp-server/releases). Rebuilding is only needed to refresh to a new federal release, and runs offline from source files you download first. The steps are in [docs/building-the-index.md](./docs/building-the-index.md).

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/medical-codes-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/medical-codes-mcp-server`, and carries the bundled `data/medical-codes.db`, so it is fully self-contained. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/medical-codes-mcp-server:latest"]`. To build locally, `docker build -t medical-codes-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers the six tools and opens the bundled index in `setup()`. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). |
| `src/services/code-index` | The code-index service — read-only SQLite handle, code-shape detection, FTS5 query translation. |
| `scripts/build-index.ts` | Build-time ingest pipeline that bakes the federal source files into `data/medical-codes.db`. |
| `data/medical-codes.db` | The bundled SQLite + FTS5 code index, opened read-only at runtime. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`/`AGENTS.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging; the code index is a read-only global, not tenant state
- Register new tools via the `createApp()` array in `src/index.ts`
- The bundled DB is the source of truth — surface real billable/validity flags from the source releases; never fabricate a code or a billability decision

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.
