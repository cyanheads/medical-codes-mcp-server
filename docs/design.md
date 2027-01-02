# medical-codes-mcp-server — Design

US healthcare code systems as one offline lookup-and-crosswalk server. Decode a code, find the code for a described condition/procedure/drug, validate billability, and crosswalk across systems — keyless, offline, no rate limit. Backed by a SQLite + FTS5 index built at package-build time from public-domain federal code sets.

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `medcode_get_code` | Decode codes or NDCs. Attach immediate relatives or attributed CM notes on request. | `codes` (1–50), `system?`, `includeHierarchy?`, `includeNotes?` | `readOnlyHint`, `idempotentHint`, `openWorldHint:false` |
| `medcode_search_codes` | Search titles and direct CM inclusion lines or list changes by date. At least one text or date selector is required. | `query?`, `addedSince?`, `endedSince?`, `system?`, `billableOnly?`, `chapter?`, `limit?`, `cursor?` | `readOnlyHint`, `idempotentHint`, `openWorldHint:false` |
| `medcode_check_code` | Check a code against the indexed release today in UTC. Return the release window and direct historical replacements when recorded. | `code`, `system?` | `readOnlyHint`, `idempotentHint`, `openWorldHint:false` |
| `medcode_map_codes` | Walk a hierarchy, return billable descendants, crosswalk CMS packages or follow RxNorm and RxClass links. | `from` (alias `code`), `direction`, `system?`, `classType?`, `limit?`, `cursor?` | `readOnlyHint`, `idempotentHint`, `openWorldHint:false` |
| `medcode_browse_hierarchy` | Start at the root or expand a code, CM range or PCS prefix. | `system`, `node?`, `limit?`, `cursor?` | `readOnlyHint`, `idempotentHint`, `openWorldHint:false` |
| `medcode_list_systems` | Report releases, dates, counts, the CMS package quarter and RxClass source metadata. | _(none)_ | `readOnlyHint`, `idempotentHint`, `openWorldHint:false` |

All six tools are read-only and require no elicitation or per-tool auth scopes.

### Resources

The SDK lists the [published guide](../skills/medical-codes-guide/SKILL.md) as a skill resource. All code data is accessible through tools.

### Prompts

None — see Design Decisions §7.

## Overview

**What it does.** Indexes four US federal healthcare code systems from disk and exposes lookup, search, validation, crosswalk, and hierarchy-browse over them. Every tool is a local SQLite query; there is **no runtime API, no network call, no API key, no rate limit**.

**What it wraps.** Bulk public-domain file releases, built into a bundled SQLite + FTS5 database at package-build time:

| System | Owner / license | Covers | Update cadence |
|:-------|:----------------|:-------|:---------------|
| ICD-10-CM | CDC/NCHS — US federal public domain | Diagnoses, tabular instructions, chapter and block navigation, conversion links | Oct 1 and Apr 1 |
| ICD-10-PCS | CMS — US federal public domain | Inpatient procedures, sections, second-axis labels, tables, conversion links | Oct 1 and Apr 1 |
| HCPCS Level II | CMS — US federal public domain | Procedures, supplies, drugs, services and modifiers | Quarterly |
| CMS package crosswalk | CMS | NDC to Level II billing code and whole-package units | Quarterly |
| RxNorm | NLM RxNav | Current normalized drug concepts, NDC and ingredient/brand links, inactive concept history | Snapshot at build time |
| RxClass | Selected US government sources | Drug classes and their direct relations to bundled RxNorm concepts | Source-specific versions |

`medcode_list_systems` reports actual counts from the running index. The CMS package crosswalk and RxClass are additional layers outside the four-system enum.

**Audience.** Coders, billers, claims engineers and researchers can resolve codes from claims, EHR fields or other health data sources without querying those sources at runtime.

**US scope.** ICD-10-CM/PCS are the US clinical modifications; the name doesn't say "US" but the code sets do. The server description and `medcode_list_systems` output flag this so an agent doesn't mistake it for ICD-10/ICD-11 base or another country's modification.

## User Goals

The surface is designed goal-first. The outcomes an agent (and its human) will accomplish:

1. **Decode** a code to its official description, category, and hierarchy → `medcode_get_code`
2. **Find** the code(s) matching a described diagnosis, procedure, supply, or drug → `medcode_search_codes`
3. **Validate** whether a code exists, is current, and is billable — with a why-not → `medcode_check_code`
4. **Map** codes to relatives and billable descendants, NDCs to HCPCS billing units, drugs to products, ingredients, brands and classes, or classes to drugs → `medcode_map_codes`
5. **Browse** a system's hierarchy without a search term → `medcode_browse_hierarchy`
6. **Ground** a code referenced by another health server (`openfda` NDC, `clinicaltrials` condition) into its meaning → `medcode_get_code` + `medcode_map_codes`
7. **Confirm provenance** — which release/fiscal-year is active before acting on a result → `medcode_list_systems`

Goals 1–7 are fully covered by the six tools. A tool-only agent can accomplish everything the server is for.

## Requirements

- **Offline and keyless.** Tool results depend on the indexed data, request and UTC day. They require no upstream API or credentials.
- **Bundled corpus.** The SQLite DB ships inside the package and Docker image — the server reads it read-only at startup. No fetch-at-install, no first-run download. (Build-time ingest; see Services + Design Decisions §2.)
- **Resolution.** Code shape narrows the candidates. Membership decides. If none of the shaped candidates hold the code, try all bundled systems so HCPCS modifiers, letter buckets and PCS tables still resolve. `A0100` can be CM or HCPCS. `A01.00` selects CM. `B00` defaults to CM even though it also names a PCS table. Explicit `system` restricts the lookup. Disclose other holders in `alsoInSystems`.
- **Dots and prior vocabularies.** A dot between digits excludes RXCUIs even under an explicit system. Outer dots from prose (`6809.`) are accepted. Reject exclusive ICD-9-CM spellings before dot removal — numeric diagnoses (`250.00`), procedures (`00.1`) and external causes (`E880.9`) could otherwise become unrelated codes. A dot elsewhere can be normalized (`E116.5` → `E11.65`).
- **V codes.** Auto-detected hits such as `V77.6` can describe an entirely different condition in an older record. Preserve the answer and flag possible ICD-9-CM readings in notices and miss reasons. Explicit-system hits skip the warning. Recheck HCPCS intersections with the [CMS version 32 diagnosis list](https://www.cms.gov/medicare/coding-billing/icd-10-codes/icd-9-cm-diagnosis-procedure-codes-abbreviated-and-full-code-titles) on refresh.
- **Dates.** The release window describes coverage. A code’s own validity controls its billability. Read the clock at query time and apply the same rules before SQL pagination and during projection.
- **Licensing posture.** Only freely-redistributable public-domain sets are bundled. RxNorm is the public-domain normalized vocabulary, fetched at build time over the keyless RxNav API — never the full monthly RRF release, which would drag in UMLS-licensed source vocabularies and break redistribution. See Design Decisions §1.

## Services

One service. The server *is* the source of truth (server-as-service pattern) — there is no upstream to retry, no resilience/backoff layer, no API-efficiency table. The design questions are storage-shaped, not network-shaped.

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `code-index` | The bundled SQLite + FTS5 database (read-only handle, opened once in `setup()`) | all six tools |

**`code-index-service`** responsibilities:
- Open the bundled DB read-only at startup (`bun:sqlite`, `readonly: true`), assert the build-metadata table exists and is non-empty (fail-fast on a missing/empty DB — a broken bundle should crash loudly, not serve empty results).
- Expose typed lookup, search, validation, mapping, browsing and provenance methods. Gate optional layers with `hasRxNorm()`, `hasClassLayer()` and `cmsCrosswalk()`.
- Own code-shape detection (`detectSystem(code): SystemId[]`) and the FTS5 query translation (sanitize user text → FTS5 `MATCH` expression).
- No `ctx.state` — the corpus is global and read-only, not tenant-scoped. (No per-tenant data exists; `ctx.state` would be the wrong tool.)

**Schema (one DB, a handful of tables):**

- `codes` has a primary key of `(system, code)`. It stores short and long descriptions, billing and header flags, chapter, parent, effective and termination dates, and the optional `header_from` date of a leaf-to-header transition. Parentage is resolved at query time (Design Decisions, part 9).
- `codes_fts` stores short and long descriptions. A one-character FTS5 prefix index speeds up broad searches. Longer prefixes use the regular term index to limit database size. Ranking and substring fallback apply at every length.
- `cm_navigation` stores ordered chapters, blocks and category membership. `cm_scopes` includes summary sections for instruction lookup. `cm_notes` preserves source, type, text and publication order. `cm_terms` indexes individual direct inclusion lines.
- `pcs_axes` stores position 1. `pcs_second_axis` keys position 2 by section and value because its meaning depends on the section.
- `icd_conversion` stores directed, dated predecessor links. `rx_history` stores inactive concepts separately from `codes`, and `rx_remap` retains each direct target with its activity flag.
- `cms_crosswalk` indexes both NDC and HCPCS, independent of `ndc_map`. `cms_crosswalk_meta` records the payment quarter.
- `rxnorm_rel` stores directed product links to ingredients and brands, including the target term type.
- `ndc_map` — `ndc TEXT, rxcui TEXT` (built from the RxNav `ndcs.json` cache), the NDC ↔ RXCUI index that composes with `openfda`.
- `build_meta` stores each system's release identifier, effective bounds, code count, source URL and timestamp. RxNorm uses the `rxnav/meta.json` fetch timestamp so a rebuild cannot make an unchanged snapshot look newer. Other systems use the index build time.
- `rxclass_class` — `class_type TEXT, class_id TEXT, class_name TEXT`, PK `(class_type, class_id)` — every class node of the bundled class types, hierarchy nodes with no direct member included. A class ID is unique within its type only (a few MeSH IDs are both `CHEM` and `DISEASE`).
- `rxclass_edge` keys each direct assertion by RXCUI, class type, class ID, source and relation. The build lowercases relations to the RxClass `relas` vocabulary. The service derives inherited links from `rxnorm_rel`.
- `rxclass_source` stores the version when published, class and edge counts, and the fetch time from `rxclass/meta.json`. The class layer is separate from `build_meta`. Missing or empty class tables yield `classLayer: null` and `direction_unavailable` on class directions.

**Ingest.** [Building the index](./building-the-index.md) describes acquisition. `scripts/build-index.ts` reads extracted files and completed API caches offline, writes the system and auxiliary tables, then ships one database in npm, Docker and the MCP bundle. The database is outside git.

## Config

Runtime config is nearly empty — the server reads a bundled file and serves it. Server-specific env vars live in `src/config/server-config.ts` (separate Zod schema, `parseEnvConfig`).

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `MEDCODE_DB_PATH` | no | Absolute path override for the bundled SQLite DB. Defaults to the packaged `data/medical-codes.db` resolved relative to the build output. Override only for a custom-built or externally-mounted index. |
| `MEDCODE_MAX_RESULTS` | no | Default page size when a call sends no `limit` — `medcode_search_codes`, `medcode_browse_hierarchy`, and the paginated `medcode_map_codes` directions — and the number of children `medcode_get_code` attaches with `includeHierarchy` (default 50, hard ceiling 200). Bounds context budget. |

Build-time inputs belong to the ingest scripts. Runtime tools never download missing data.

## Domain Mapping

Four systems (nouns) × the operations each supports. Operations are raw material; not all become distinct tools — most fold into the six workflow/lookup tools via the `system` parameter.

| System (noun) | Operations the index supports | Served by |
|:--------------|:------------------------------|:----------|
| ICD-10-CM | Diagnoses, instructions, inclusions, chapter → block → category → code, history | get / search / check / browse / map |
| ICD-10-PCS | Section → second axis → table → complete codes, history | get / search / check / browse / map |
| HCPCS Level II | Procedure letters, modifiers, dates and CMS package links | get / search / check / browse / map |
| RxNorm | Name, RXCUI, inactive status, products, ingredients, brands, NDCs and RxClass | get / search / check / map |

The `system` enum on each tool is what collapses 4 nouns × ~5 operations into 6 tools instead of ~20 — one `medcode_get_code` decodes all four systems, not `medcode_get_icd10cm` + `medcode_get_pcs` + … (Design Decisions §5).

## Design Decisions

### 1. Source selection

A bundled database travels with every installation. Keep the federal code files separate from any licensed terminology that cannot ship with them. Exclude CPT, CDT, SNOMED CT and LOINC. Use the normalized RxNorm data from RxNav, never the full monthly RRF release with UMLS-licensed source vocabularies.

RxClass aggregates multiple owners. Explicitly select `MEDRT` (VA MED-RT), `FDASPL` (FDA labels), `FMTSME` (therapeutic categories), `VA` (National Formulary), `RXNORM` (DEA schedules) and `CDC` (CVX). Exclude `ATC`, `ATCPROD` and `SNOMEDCT` for licensing reasons and `DAILYMED` because it overlaps FDASPL and publishes no version. MeSH IDs identify chemical and disease classes.

### 2. Source files and parse points

| System | Canonical source | File | Format / parse |
|:-------|:-----------------|:-----|:---------------|
| ICD-10-CM | [CDC/NCHS](https://ftp.cdc.gov/pub/Health_Statistics/NCHS/Publications/ICD10CM/) and [CMS](https://www.cms.gov/medicare/coding-billing/icd-10-codes) | `icd10cm_order_2027.txt`, `icd10cm_tabular_2027.xml` and FY2027 conversion CSV | Order file positions 1–5 give order, 7–13 code, 15 billing flag, 17–76 short description and 78 onward long description. Parse explicit predecessor codes separately from ranges and read FY2017+ start dates for current codes from the CSV. Enforce an explicit parent→child element allowlist on tabular XML, attaching `<visualImpairment>` and its three preceding WHO notes in `H54.8` to category `H54`. |
| ICD-10-PCS | CMS ICD-10 | `icd10pcs_order_2027.txt`, `icd10pcs_tables_2027.xml`, `icd10pcs_conversion_table.txt` | Same columns. Position 15 distinguishes complete codes from three-character tables. Read FY2017+ start dates for current codes from `New` rows (including rows without a comment) and retirement links from `Deleted` rows (storing `NoPCS` as an empty target). Enforce an explicit parent→child element allowlist on tables XML. |
| HCPCS Level II | [CMS quarterly updates](https://www.cms.gov/medicare/coding-billing/healthcare-common-procedure-system) | `HCPC2027_JAN_ANWEB.txt` | Fixed width, optionally right-trimmed. Positions 1–5 hold the procedure or 4–5 a modifier. Position 11 gives primary/continuation record IDs (3/4 or 7/8). Join long descriptions at 12–91 and read short descriptions at 92–119. Code Added Date is at 269–276, Termination Date at 285–292. Keep Action Effective Date at 277–284 out of both. |
| CMS packages | [CMS ASP pricing files](https://www.cms.gov/medicare/payment/part-b-drugs/asp-pricing-files) | January 2027 Section 508 Part B, OPPS, AWP and PrEP NDC–HCPCS CSVs | Locate columns by name. Skip numeric CPT and alternate non-NDC identifiers. Retain distinct records from one quarter and read `BILLUNITSPKG` for whole-package units. |
| RxNorm history | NLM RxNav | `allstatus.json` for `Obsolete`, `NotCurrent` and `Remapped`, then `historystatus.json` per remapped source | `fetch-rxhistory.ts` collects the same eight term types as current RxNorm. Preserve unavailable names and inactive remap targets. |
| RxNorm | NLM RxNav REST API (`rxnav.nlm.nih.gov/REST/`), keyless — fetched at build time by `scripts/ingest/fetch-rxnav.ts` into `.sources/rxnav/`, never at runtime | `allconcepts.json?tty=…` (the concept set), then per drug product `ndcs.json` and `related.json?tty=IN+PIN+MIN+BN` | JSON. `parseRxNav()` turns the cache into `codes(RXNORM)` rows, `ndc_map` (11-digit NDC ↔ RXCUI), and `rxnorm_rel` (ingredient/brand edges). |
| RxClass | NLM RxClass REST API (`rxnav.nlm.nih.gov/REST/rxclass/`), keyless — fetched at build time by `scripts/ingest/fetch-rxclass.ts` into `.sources/rxclass/`, after the RxNav cache it keys on, never at runtime | `version/<SRC>.json` per bundled source (the documented `version/relaSource.json?relaSource=` form returns 404), `allClasses.json?classTypes=<T>` per class type, then `class/byRxcui.json?rxcui=<id>` per bundled `IN`/`MIN` — RxClass answers an ingredient with its own edges and those of its precise ingredients, multi-ingredients, and products | JSON. `parseRxClass()` keeps the bundled sources and bundled RXCUIs and lowercases each rela (`byRxcui` spells VA's `has_VAClass`; RxClass's `relas` vocabulary spells `has_vaclass`), producing `rxclass_class`, `rxclass_edge`, and `rxclass_source`. |

Use the complete April orders and corresponding tabular XML. The separate order addenda are change lists with different layouts. Compare against the October orders in `october/`. A missing October code in April stops the build for reconciliation. The paired releases report FY2027 (April update), October 1, 2026 through September 30, 2027. Midyear CM additions absent from October start April 1; FY2017+ CM and PCS additions take their start date from the conversion tables (`XW0U3CC` and `XW0U4CC` on October 1, 2026 despite their absence from the October order). The January HCPCS filename establishes January 1 through March 31, 2027, independently of later dates on individual codes.

### 3. Build-time SQLite and FTS5

The sources change on release schedules. Building once keeps the first lookup offline and avoids parsing bulk files at each startup. SQLite supplies indexed code lookups and full-text search without a separate database service.

### 4. Current and historical membership

Current rows win even when the conversion files also name them as predecessors. Only consult history after a miss, respecting the explicit system, other current holders and ICD-9-CM exclusions. Historical links never introduce searchable codes. Older custom indexes may lack these tables.

### 5. One tool per action

A shared `system` enum keeps batches and cross-system searches in one call. CMS package maps accept `HCPCS` and drug and class directions accept `RXNORM` when a system is provided. `classType` applies to all three RxClass directions. Supply either `from` or its `code` alias. The advertised schema uses `from`.

### 6. Tool access

All data is reachable through tools, so clients without resource support can perform the same lookups.

### 7. No prompts

The published guide covers identifier chains and interpretation without adding a prompt template.

### 8. Inline results

Search and browse use `limit` and `cursor`. So do `children`, `billable_descendants`, `hcpcs_to_ndc`, `name_to_rxcui`, `rxcui_to_products`, `rxcui_to_ndc`, `name_to_classes`, `rxcui_to_classes` and `class_to_rxcuis`. An explicit page size overrides the one carried in a cursor, then the configured default applies. Keep the original request and pass `nextCursor` until absent.

### 9. Output and interpretation

**Decode and navigate.** `medcode_get_code` returns `system`, display `code`, `description`, `shortDescription`, `chapter`, `header`, `billable`, `addedDate` and `lastValidDate`. Dates use `YYYY-MM-DD` and missing dates stay `null`. RxNorm has no billing concept or short description, so both fields are `null`. Its term type occupies `chapter`. In CM the field is the first letter, in PCS the section and in HCPCS a letter or `MODIFIER`.

- `includeHierarchy` attaches the immediate parent and children, capped per decoded row. When `childrenTruncated` is true, start `children` at that code with its resolved system. Hierarchy map hits and browse code rows include billing, header and date fields.
- CM browse starts at chapters. Clients expecting categories at the root should follow `range` rows through blocks first. Single-category sections such as `B20` and `C50` expose the category directly. Use XML membership and publication order because lexical ranges miss `M1A` under `M05-M14`. Summary sections supply notes only. Ranges never enter the code table or become category parents.
- For CM codes, walk the nearest real ancestor, skipping missing padding levels (`S82.66XA` → `S82.66`) while keeping real intermediate codes (`T36.0X`). The parent index avoids scanning the full CM partition.
- `includeNotes` works independently. Preserve source order, lead lines, extension meanings and attribution (`from`, including `block B20` for a single-category block when applicable). Match printed diagnosis prefixes and actual chapter, block and summary scopes. This reaches instructions for unprinted extensions without inheriting unrelated XML nesting for `J4B` or `K6A`. Attach the `<visualImpairment>` table and its three preceding WHO notes (nested under `H54.8` in CDC XML) to category `H54` as `note` entries. Include `includes`, `excludes1`, `excludes2`, `codeFirst`, `useAdditionalCode`, `codeAlso`, `seventhCharacter` and `note`. Keep `inclusionTerm` local to the requested diagnosis.
- PCS browse lists sections, then second-axis values under the selected section. Append the value to browse tables (`0` → `0D` → `0DT`). Tables and longer partial prefixes list matching complete codes. Only tables and complete codes belong to the parent/child hierarchy. A complete code's parent is its table. Older indexes without second-axis labels disclose that gap, and CM indexes without ranges start at categories.
- `parents` and `children` walk one level. `billable_descendants` filters strict code prefixes in the resolved ICD system or direct children of an HCPCS bucket before paging. Exclude the source itself and distinguish leaves, branches without eligible codes and exhausted pages.

**Check.** The wire statuses are `valid_billable`, `valid_header`, `valid_not_billable`, `valid` and `terminated`. Read `whyNot` even on a billable code with a scheduled end or change to a header. An HCPCS procedure can be billable from its added date through its last valid day inclusive. A future code or active modifier is `valid_not_billable`. Ended modifiers and procedures are `terminated`. For CM, only an October leaf that becomes a header gets a transition date. `L30.8` remains billable through March 31, 2027 and becomes a header when `L30.81` and `L30.89` start on April 1.

A current RXCUI checks as `valid`. Historical RXCUIs and retired ICD-10 codes recognized from conversion links check as `terminated`, with `billable: null` for RxNorm. A retired five-digit RXCUI needs `system: "RXNORM"` for that verdict. Without it the value stays a miss that names both readings, because hundreds of those numbers are also CPT codes in everyday use (`93000`). Preserve the status, available name and every direct `replacedBy` target. Identify absent or inactive targets without following them. Retired PCS codes marked `NoPCS` omit `replacedBy` and state that no PCS equivalent exists. Partial decodes report historical misses under `notFound`. All-miss decodes and unresolved hierarchy or RXCUI mappings carry the explanation in the error.

`releaseId`, `effectiveStart` and `effectiveEnd` on check describe the release. After its last UTC day, check, decode, search, browse and hierarchy maps disclose expiry without changing a code verdict. CMS package maps separately warn both before and after the crosswalk quarter. RxNorm carries no expiry.

**Search.** Apply `system`, `chapter`, `billableOnly` and date filters before paging. `addedSince` and `endedSince` are inclusive lower bounds on known dates and combine by intersection. ICD-10 `addedDate` covers FY2017+ (October 1, 2016 onward) conversion-table additions and midyear updates (FY2016 baseline codes stay `null`); `lastValidDate` is HCPCS-only, and RxNorm carries neither. Future last-valid dates count. Without `query`, sort by addition if requested, otherwise termination, then system and code. Echo `effectiveQuery` as an empty string on date-only calls and return `appliedFilters`. DB-driven notices disclose systems lacking a requested date field on explicit-system misses and cross-system searches (empty and non-empty pages alike).

Text ranking favors title prefixes, then title substrings, then direct CM `includes` and `inclusionTerm` lines. Choose one matching line in source order within the best tier and return `matchedTerm` only for inclusion-only hits. Do not combine lines or inherit search terms. RxNorm text searches use drug names only. Preserve decimals (`.5`, `2.5`), internal dots (`e11.9`, `u.s`), numeric commas and leading/internal apostrophes, strip trailing periods and apostrophes and leading non-decimal periods per token before deduplication and stopword removal, split most other punctuation, ignore “the” alongside other terms, and deduplicate. Apply terms until their words, as the FTS tokenizer splits them, total 1,000, and disclose the rest: lookup cost follows words, not terms. A single term over that limit matches nothing. Look up a long query in growing parts and stop at the first that matches nothing, because FTS5 reads every phrase before it joins any. Accept joined strengths (`500mg`), boundary-guarded numbered forms (`covid19`, `stage3`, `type2`, and dotted forms `jn1`/`JN.1`, `kp2`/`KP.2`, `ba5`/`BA.5` alongside hyphen/space forms — left alphanumeric and right digit boundaries across all tiers so pasted categories like `E11` do not match mid-word and `I-1079`/`Pd-103`/`LP.80` are excluded while `stage 3a`/`type 2A` stay in Tier 0), possessives (`parkinsons`, `farmers'`, and explicit `'s` with plain `LIKE` so compound occupational titles like `Coalworker's`, `Maltworker's`, and `Ragpicker's` resolve), and corpus-verified bare eponym stems (`hodgkins`/`hodgkin's`, `downs`, `sjogrens`, `marfans`, whole-word only so ordinary plurals keep unchanged results; recheck the stem set on index refresh). A query with no usable terms never expands to every dated row.

**Packages.** Accept bare 10/11 digits or segments of 4-4-2, 5-3-2, 5-4-1 or 5-4-2 after normalizing typographic dashes and one optional `NDC`, `NDC:` or `NDC#` label. Only an unforced decode resolves an NDC directly to a product. `ndc_to_rxcui` and `rxcui_to_ndc` use current RxNorm links. `ndc_to_hcpcs` and `hcpcs_to_ndc` use CMS independently and carry both identifiers, labeler, drug name, `hcpcsDosage` and `unitsPerPackage`. Retain fractions, missing values and multiple matches.

**Products.** `name_to_rxcui` searches name substrings with variants for whitespace, trademarks, apostrophes and ingredient slashes. Each drug target includes `conceptType`. `rxcui_to_products` follows explicit links in reverse, listing products and packs by numeric RXCUI for ingredients (`IN`, `PIN`, `MIN`) and only branded drugs and packs (`SBD`, `BPCK`) for brands (`BN`). Product sources expose direct `rxcui_to_brands` and `rxcui_to_ingredients` links. From an ingredient, collect distinct brands across linked products, combinations included. From a brand, collect the union of ingredients across branded drugs alone. Exclude packs here because they can introduce unrelated ingredients.

**Classes.** `name_to_classes` matches all word prefixes in any order and ranks by distinct direct `memberCount` descending, then class type, name and ID. Counts include contraindications and zero-member classes. `class_to_rxcuis` reads case-insensitive IDs and zero-pads a single-digit CVX ID. Keep the class type with the ID. `rxcui_to_classes` returns one hit per class, source and relation. Direct assertions win over inherited ones, then a base ingredient over its precise form, then the lowest RXCUI. `via` names the chosen ingredient. Ingredients never inherit product schedules. Read `ci_` relations as contraindications.

**Echo and rendering.** Keep identifier lookups and caller echoes in misses, notices, `notFound` and logs bounded at 64 trimmed characters, adding `…` for long echoes. Reject an overlong identifier as a miss without losing the rest of a batch. The bound does not limit description, drug name or class name searches. Preserve `effectiveQuery` in full and bound the `appliedFilters.chapter` echo.
- `alsoInSystems` appears on successful decodes, checks and hierarchy maps when another system holds the same string. Retry in that system for its own verdict or hierarchy.
- Every value a tool did not author (codes, descriptions, RxNorm and RxClass names, release metadata, echoed caller input) reaches `content[]` through `literal()` / `literalAtHeadingEnd()` / `tableRow()` in `_render.ts`, so a CommonMark parse reads it back exactly as `structuredContent` carries it, while tool-written Markdown (headings, bold labels, bullets, table syntax) still renders; a source URL renders as a link through the framework's `markdownLink()`. Notices are escaped whole by each tool's `enrichmentTrailer.render`, so `structuredContent.notice` carries the echoed input as written (within the echo bound above) and only `content[]` gets the escapes. Error messages, recovery hints, and notices are plain text, escaped on the way into `content[]` (error text by the framework, notices by that trailer), so they name fields without backticks.

### 10. Typed error contracts (per tool, inline)

Domain failure modes declared as `errors: [{ reason, code, when, recovery }]` so `ctx.fail` is type-checked and capable clients preview failures via `tools/list`. Baseline codes (`InternalError`, `ValidationError`, …) bubble without declaration.

| Tool | reason | code | when | recovery (agent's next move) |
|:-----|:-------|:-----|:-----|:-----------------------------|
| `medcode_get_code` | `ambiguous_system` | `InvalidParams` | All inputs ambiguous | Check the union in `candidateSystems` and split the batch by source system. |
| `medcode_get_code` | `no_codes_found` | `NotFound` | Nothing resolved and at least one miss was unambiguous | Inspect each cause, including history, wrong system or NDC under an explicit system. |
| `medcode_check_code` | `unknown_code` | `NotFound` | No applicable row or known retirement | Decode NDCs, check other holders or use the ancestor suggested for an incomplete prefix. |
| `medcode_check_code` | `ambiguous_system` | `InvalidParams` | Unresolved collision | Retry with the original record’s system. |
| `medcode_map_codes` | `field_not_applicable` | `InvalidParams` | Direction does not use the supplied `system`, `classType`, `limit` or `cursor` | Drop the named fields. Check layer availability first, then applicability before decoding a cursor. |
| `medcode_map_codes` | `no_mapping` | `NotFound` | Unresolved source or no matching name | Check the identifier type. Try an ingredient name, a known class member or the original package label. |
| `medcode_map_codes` | `ambiguous_system` | `InvalidParams` | Unresolved hierarchy collision | Retry with `system`. |
| `medcode_map_codes` | `direction_unavailable` | `InvalidParams` | Required CMS, RxNorm or RxClass data missing | Use the bundled database or rebuild with the required layer. |
| `medcode_browse_hierarchy` | `unknown_node` | `NotFound` | the `node` doesn't exist in the system, including a node written as an ICD-9-CM code (`E880.9`, `00.1`) and, outside RxNorm, one longer than 64 characters once trimmed — for ICD-10-PCS, also a node carrying a character outside the axis alphabet (digits plus A-Z without `I`/`O`) or one no bundled code begins with | Omit node to list top-level entries, or verify the node code. |

Across all five `system`-taking tools, `system` folds display labels (`ICD-10-CM`, `ICD-10-PCS`, `HCPCS Level II`, `RxNorm`) and case/separator variants to canonical `SystemId` ahead of enum validation while keeping advertised JSON Schemas canonical. An empty string or `null` for optional `system` or `classType` counts as omitted. Whitespace-only enum values still fail and browse requires `system`. A known source with no links returns a successful empty result with a notice. A search can suggest valid chapter values on empty pages, or direct decoding of a known code or mapped NDC on empty pages and on the first non-empty page when the pasted code is in the requested scope and absent from the returned rows. A cursor past the end gets its own notice.

On a genuine miss, five digits (including trailing-dot forms like `99213.`) or four digits followed by A, F, M, T or U can suggest CPT. Two-digit misses with omitted `system` or `HCPCS` can suggest a CPT modifier (all bundled HCPCS Level II modifiers contain a letter). A D followed by four digits can suggest CDT. Other integer misses point to RxNorm only when `system` is omitted or `RXNORM`. A four- to six-character ICD prefix containing a letter can yield a completion count and nearest real ancestor. These hints never convert an incomplete value into a code.

## Known Limitations

- **US-only.** ICD-10-CM/PCS are US clinical modifications; no ICD-10/ICD-11 base or other national mods. Flagged in the description and `medcode_list_systems`.
- **No CPT / SNOMED CT / LOINC.** Excluded by license (§1) — a crosswalk *into* CPT or SNOMED is out of scope and can't be added without a redistributable source.
- **Release lag.** The bundled DB is as current as its last build. `medcode_list_systems` exposes exactly which release is active so a caller can detect staleness; there is no live-API fallback (by design — the whole server is offline).
- **Incomplete history.** No date-of-service simulation or reconstruction of earlier releases. A conversion or remap is a historical link, never a recommendation. RxNorm history covers the bundled term types only.
- **Partial package coverage.** Neither an absent CMS row nor a missing current RxNorm link establishes discontinuation. The billing units apply to the whole package. No tool determines pricing, coverage or payment.
- **Class membership.** Direct links only, without a subclass walk. Product inheritance gives one `via` per assertion. Map individual ingredients to find all shared links. Use products for DEA schedules and most VA classes. Drug interactions are outside this layer.
- **PCS axis context.** Later positions can have several meanings for one table and value. Browse matching complete codes and decode the title instead of inferring position-by-position meanings.

## API Reference

The [capability reference](../README.md#capability-reference) lists the supported directions and paging contract. SQLite opens read-only via `bun:sqlite` on Bun or `better-sqlite3` on Node.
