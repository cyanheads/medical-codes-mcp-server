---
name: medical-codes-guide
description: Use medcode_* to decode US claims, check release and code dates, read ICD-10-CM notes, trace retired codes, find billable descendants or map drugs and classes. Covers ICD-10-CM, ICD-10-PCS, HCPCS Level II modifiers and CMS package billing units, RxNorm RXCUIs, NDCs and RxClass IDs.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.6"
---

## Scope

The offline index covers one ICD-10-CM and ICD-10-PCS fiscal year, one HCPCS Level II quarter and an RxNorm snapshot. `medcode_list_systems` dates the releases, the independent CMS package crosswalk and the RxClass sources.

Check scope before looking for an equivalent.

- **CPT / HCPCS Level I and CDT.** Misses can flag five digits, four digits followed by A, F, M, T or U, two-digit CPT modifiers (all bundled HCPCS Level II modifiers contain a letter), or a dental code shaped like `D0120`. Shape alone cannot establish membership. Never substitute a Level II or PCS code for CPT.
- **SNOMED CT, LOINC, ICD-9-CM, ICD-11, the WHO ICD-10 base, MS-DRG, and ATC drug classes.** A dotted all-digit value such as `250.00`, `724.2`, or `00.1`, or an external-cause code such as `E880.9`, has ICD-9-CM form. Both `medcode_get_code` and `medcode_check_code` identify these forms as outside the bundle, including with an explicit `system`. Description search and drug-name mapping read their inputs as text.
- **ICD-9-CM V codes.** Confirm the coding system in the source record. A `notice` or miss reason flags a possible spelling overlap. It cannot establish which system the record used. For example, `V77.6` resolves to an ICD-10-CM injury header even if the record came from an older screening visit. If the record used ICD-9-CM, search the original description with `medcode_search_codes` and read each full title. A wording match can describe a narrower condition. Never present it as an equivalent code.
- **Historical claims.** Conversion and remap links cover selected retirements. The server cannot reconstruct a prior release or infer a procedure from a diagnosis.
- **Coding and payment.** The CM tabular notes give source instructions. No tool adjudicates sequencing, permitted combinations, coverage (NCD/LCD), pricing or reimbursement.
- **Drug labels and safety data.** Take the NDC or drug name to the openfda server.

## Identifiers

| Identifier | Example | Where it comes from |
|:--|:--|:--|
| ICD-10-CM code | `E11.9`, `T36.0X1A` | `medcode_search_codes`, `medcode_browse_hierarchy`, `medcode_map_codes` children |
| ICD-10-PCS code | `0DTJ4ZZ` | `medcode_browse_hierarchy`, `medcode_search_codes` or `medcode_map_codes` children of `0DT` |
| HCPCS Level II code or modifier | `J9271`, `JZ` | `medcode_search_codes` or `medcode_browse_hierarchy` |
| RXCUI | `6809` (ingredient), `861007` (product) | `medcode_map_codes` name_to_rxcui, `medcode_search_codes` in RXNORM, or an NDC decoded by `medcode_get_code` |
| NDC | `00093104801` | Package label (`0093-1048-01`), `rxcui_to_ndc` or `hcpcs_to_ndc` in `medcode_map_codes` |
| RxClass class ID | `D006973`, `CV800` | `name_to_classes` or `rxcui_to_classes` in `medcode_map_codes`. Keep the accompanying `classType`. |

## Gates

1. **Identify the original vocabulary.** Pass it when known. `A0100` is ambiguous between ICD10CM and HCPCS. The dot in `A01.00` favors ICD10CM. Check `alsoInSystems` before chaining a code.
2. **Compare dates.** `medcode_check_code` uses today in UTC. Compare the service date with `effectiveStart` and `effectiveEnd`, then read the code’s own dates. A release may be future or expired. A stale index still returns verdicts. Never apply today's verdict to another date.
3. **Read `whyNot`.** `valid_header` calls for a more specific code. `valid_not_billable` can mean a future start or an HCPCS modifier like `JZ` that needs a procedure. On `valid_billable` it names a scheduled end or a change to a header, such as `L30.8` on 2027-04-01. `valid_billable` alone cannot establish correct coding or payment.
4. **Read every page before reporting a complete set.** Pass `nextCursor` as `cursor` with the same filters and source until the token disappears. Restart without a cursor after changing the request or receiving a past-end notice.
5. **Treat missing links as unknown.** Read notices for absent data, empty classes and unmapped packages. Class coverage is uneven across types: lisinopril has no `EPC` class but does have a `MOA` class. Check the other types before saying that a drug lacks a pharmacology. A failed RxNorm package lookup cannot establish discontinuation. CMS covers only some packages.

## Workflows

### Wording a search

- Start `medcode_search_codes` with two or three words. All terms must match, except “the” beside other words. Try “diabetes kidney” for `E11.2`. Most punctuation separates terms, and trailing periods and apostrophes are stripped while decimals stay intact. `OR` is a word and `-neuropathy` still requires neuropathy. Joined forms such as `500mg`, `covid19`, `jn1`, `parkinsons`, `farmers'` and bare eponyms such as `hodgkins` or `downs` work.
- Read the full title. “type 2 diabetes mellitus” can find `E10.A2`, a type 1 diagnosis with stage 2 in its title. CM inclusion matches follow title matches. Compare `matchedTerm` and title for “kidney stone” — both `N20.0` and a personal history (`Z87.442`) can match. No general synonym expansion applies.
- Read `notice` before broadening or retrying. When a pasted code or mapped NDC is absent from the returned rows on an empty page or the first non-empty page in matching scope, `notice` points to `medcode_get_code`. For a bad `chapter` filter use a returned value. In CM this is the code’s first letter, in PCS the section character, in HCPCS a letter or `MODIFIER`, and in RxNorm the term type. Drop `billableOnly` for RxNorm, or drop date filters on systems a notice reports without those dates.
- Brand names match RxNorm only. HCPCS drug descriptors use the generic name and billing unit. For a brand's HCPCS code, take its ingredient from `rxcui_to_ingredients` (Keytruda `1657751` → pembrolizumab) and search HCPCS for that.
- For PCS, use operation and approach terms. “resection appendix percutaneous endoscopic” finds `0DTJ4ZZ`.

### Validating claim codes

1. Decode up to 50 codes with `medcode_get_code`. Inspect `notFound` even when `found` has entries. If every input fails, read `no_codes_found` or split an `ambiguous_system` batch by the source field's system.
2. For CM, `includeNotes` adds exclusions, sequencing instructions, seventh-character guidance and other tabular text. Read `from` and keep lead lines with their items. `E11.65` inherits instructions from `E11`. Only the requested code contributes `inclusionTerm` entries. A notice about unavailable notes means the index lacks that data.
3. For one level use `medcode_map_codes` with `children`. When `childrenTruncated` is true on decode, start that walk at the original code. For every currently billable code underneath, page `billable_descendants`. A text search can include other families.
4. For incomplete prefixes, use the ancestor and system in the error. `S82.66X` suggests children of `S82.66`, including `S82.66XA`. Real intermediate codes can remain (`T36.0X` → `T36.0X1` → `T36.0X1A`). Never supply missing letters or digits by guesswork.
5. To review additions or scheduled ends, search with `addedSince` or `endedSince` alone. Both bounds are inclusive and exclude unknown dates. `addedDate` covers HCPCS and FY2017+ (October 1, 2016 onward) ICD-10 conversion-table additions and midyear updates (FY2016 baseline codes and RxNorm carry none); `lastValidDate` is HCPCS-only. Check `notice` for excluded systems. `endedSince` includes future ends. HCPCS procedures remain valid through `lastValidDate`. Check `addedDate` before assuming they have started.

### Following retirement links

- For a historical CM, PCS or RxNorm miss, use `medcode_check_code`. A recorded retirement returns `terminated`. Pass `system: "RXNORM"` for a five-digit RXCUI. A bare five-digit miss names CPT first (`93000` is an ECG as well as a retired brand). Partial decodes put these values in `notFound`. A hierarchy or RXCUI mapping can return `no_mapping` with the same history.
- Check each `replacedBy` target separately in its own system. `S02.62XA` has three direct targets. A target can itself be absent or inactive. An RXCUI can be `Obsolete` or `NotCurrent` with no successor, or `Remapped` to several IDs. A retired ICD-10-PCS code marked `NoPCS` has no equivalent and omits `replacedBy`; search current procedures with `medcode_search_codes` in `ICD10PCS`. Preserve the status and any missing name.
- A code that remains as a header still resolves. Walk its children. For ended HCPCS codes search by descriptor and verify the dates of each candidate. `C9027` and `J9271` share a description, but `C9027` ended in 2015.

### Drug name → product → NDCs

1. Start with `name_to_rxcui` in `medcode_map_codes`. If the name misses, try the ingredient alone or `medcode_search_codes` in RXNORM with strength and term type. “metformin 500mg” includes `861007` (`SCD`). Check for combinations.
2. For an ingredient (`IN`, `PIN`, `MIN`) or brand (`BN`), page `rxcui_to_products`. Ingredient links can include combinations. Brand links include branded drugs and packs. Ozempic `1991307` leads to `2398842` (`SBD`).
3. Use `rxcui_to_ingredients` on the specific product to check its formulation. On a brand it gives the union across linked branded drugs, excluding packs. `rxcui_to_brands` on an ingredient collects brands across linked products.
4. Use `rxcui_to_ndc` on a product. To go back, use `ndc_to_rxcui` or omit `system` on decode. Preserve leading zeros and label segments. `NDC: 0093–1048–01` maps to `861007`. Bare ten-digit values can have multiple interpretations.

### Package → HCPCS billing units

Use `ndc_to_hcpcs` independently of RxNorm. Check the CMS quarter and all returned `ndc` / `hcpcs` pairs. In 2027 Q1, `55513-0002-04` links to both `J0881` and `J0882`. Read `hcpcsDosage` alongside `unitsPerPackage`. The units apply to the entire package, can be fractional and stay `null` when unknown.

For the reverse lookup, page `hcpcs_to_ndc`. A known HCPCS code with no rows gives an empty success. A missing crosswalk gives `direction_unavailable`.

### Drug class → member drugs

1. Try `name_to_classes` with “beta blocker” or use `rxcui_to_classes` on a known member. Keep the ID and type together. A `DISEASE` identifier such as `D006973` (Hypertension) is a MeSH descriptor. Search the disease name separately for CM codes.
2. Page `class_to_rxcuis` for direct links. Zero `memberCount` can mean drugs attach to narrower classes. No subclass walk occurs. Try a narrower class from a known drug.
3. Inspect `relation` before deduplicating by RXCUI. `ci_` marks contraindication. The distinct direct count includes those links and cannot establish treatment. A drug can appear under several sources or relations.
4. On a product, `via` names an ingredient whose class the product inherits. Map ingredients separately to check shared classes. For DEA schedules and most VA classes, check the actual product.

### Browsing ICD-10

- In `medcode_browse_hierarchy` follow CM chapter → block → category (`E00-E89` → `E08-E13` → `E11`). Pass a `range` row's code back as `node` only. Categories like `C50` appear directly under a chapter. Ranges never become a decoded category’s parent.
- For PCS append the second axis value to the section (`0` → `0D`), pick a table (`0DT`), then browse the table or a longer prefix (`0DTJ4Z`). Only the table and complete codes work in hierarchy maps. Use explicit `ICD10PCS` for a table like `B00` that defaults to CM. Decode the complete code for its title.
