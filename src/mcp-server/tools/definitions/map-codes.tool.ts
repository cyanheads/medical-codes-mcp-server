/**
 * @fileoverview medcode_map_codes — crosswalk a code or drug across systems and
 * within a hierarchy, including CMS package links and RxNorm and RxClass lookups.
 * @module mcp-server/tools/definitions/map-codes.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { CMS_MISS, cmsWindowNotice, isCmsDirection } from '@/services/code-index/cms-crosswalk.js';
import {
  type ClassNode,
  CodeIndexService,
  getCodeIndexService,
  heldElsewhere,
  ICD9CM_NOTE,
  type MapPage,
  unmappedNdcMessage,
  V_CODE_NOTE,
  withVCodeGuidance,
} from '@/services/code-index/code-index-service.js';
import { noMatch } from '@/services/code-index/code-miss.js';
import {
  isIcd9cmForm,
  isPossibleIcd9cmVCode,
  ndcCandidates,
} from '@/services/code-index/detect.js';
import {
  ECHO_MAX_CHARS,
  echoValue,
  isOverlong,
  overlongMessage,
  quoteValue,
} from '@/services/code-index/echo.js';
import {
  CLASS_DIRECTIONS,
  MAP_DIRECTIONS,
  type MapDirection,
  RXCLASS_CLASS_TYPES,
  type RxClassType,
  SYSTEM_IDS,
  SYSTEM_LABELS,
  type SystemId,
} from '@/services/code-index/types.js';
import { encodeNextCursor, resolvePage } from './_pagination.js';
import { literal, literalAtHeadingEnd, renderHcpcsDates } from './_render.js';
import { hcpcsCodeDates, nonBlankString } from './_schema.js';

const SOURCE_URL =
  'https://github.com/cyanheads/medical-codes-mcp-server/blob/main/src/mcp-server/tools/definitions/map-codes.tool.ts';

/** The directions that walk a code's hierarchy — the only ones `system` steers. */
const HIERARCHY_DIRECTIONS: ReadonlySet<MapDirection> = new Set([
  'parents',
  'children',
  'billable_descendants',
]);

/** The RxClass directions — the only ones `classType` narrows. */
const CLASS_DIRECTION_SET: ReadonlySet<MapDirection> = new Set(CLASS_DIRECTIONS);

/** Only directions with potentially large result sets take limit and cursor. */
const PAGINATED_DIRECTIONS: ReadonlySet<MapDirection> = new Set([
  'hcpcs_to_ndc',
  'children',
  'billable_descendants',
  'name_to_rxcui',
  'rxcui_to_ndc',
  'rxcui_to_products',
  ...CLASS_DIRECTIONS,
]);
const paginatedNames = [...PAGINATED_DIRECTIONS].join(', ');

type NarrowingField = 'system' | 'classType' | 'limit' | 'cursor';

/**
 * The input fields `direction` does not read, in declaration order. `system`
 * selects the hierarchy, or must agree with the requested crosswalk.
 * `classType` applies to the class directions only.
 * `limit` and `cursor` apply to the paginated directions, and an empty `cursor`
 * counts as omitted.
 */
function inapplicableFields(input: {
  classType?: RxClassType | undefined;
  cursor?: string | undefined;
  direction: MapDirection;
  limit?: number | undefined;
  system?: SystemId | undefined;
}): NarrowingField[] {
  const fields: NarrowingField[] = [];
  if (
    input.system &&
    !HIERARCHY_DIRECTIONS.has(input.direction) &&
    input.system !== (isCmsDirection(input.direction) ? 'HCPCS' : 'RXNORM')
  ) {
    fields.push('system');
  }
  if (input.classType && !CLASS_DIRECTION_SET.has(input.direction)) fields.push('classType');
  if (!PAGINATED_DIRECTIONS.has(input.direction)) {
    if (input.limit !== undefined) fields.push('limit');
    if (input.cursor) fields.push('cursor');
  }
  return fields;
}

/** A system token compared the way callers vary it: case-insensitive, `-` `.` and whitespace dropped. */
function normalizeSystemToken(value: string): string {
  return value.toLowerCase().replace(/[-.\s]/g, '');
}

/**
 * Every bundled system's id and display label, normalized, mapped to the id —
 * so `ICD10CM`, `ICD-10-CM`, and `icd 10 cm` all name ICD10CM. Built from the
 * system enum and labels so a newly bundled system joins it.
 */
const SYSTEM_TOKENS: ReadonlyMap<string, SystemId> = new Map(
  SYSTEM_IDS.flatMap((id) => [
    [normalizeSystemToken(id), id],
    [normalizeSystemToken(SYSTEM_LABELS[id]), id],
  ]),
);

/** A code from each system, for the recovery that shows where a code goes. */
const EXAMPLE_CODE: Record<SystemId, string> = {
  ICD10CM: 'E11.9',
  ICD10PCS: '0DTJ4ZZ',
  HCPCS: 'J0120',
  RXNORM: '161',
};

/**
 * Recovery for a possible CPT / HCPCS Level
 * I code, or on an rxcui_to_* direction a mistyped RXCUI, so the hint there also
 * names where an RXCUI comes from.
 */
function outOfScopeRecovery(direction: MapDirection): string {
  const cpt =
    'CPT and HCPCS Level I codes are not bundled. Find the procedure by description with medcode_search_codes instead — ICD-10-PCS covers inpatient procedures and HCPCS Level II covers supplies and services.';
  return HIERARCHY_DIRECTIONS.has(direction)
    ? cpt
    : `${cpt} ${direction} takes an RXCUI: find one from a drug name with direction name_to_rxcui.`;
}

/**
 * Recovery for a value in ICD-9-CM form no bundled system holds. On an rxcui_to_*
 * direction the code a description search finds would only miss again, so the
 * hint there names the RXCUI the direction takes.
 */
function icd9cmRecovery(direction: MapDirection): string {
  return HIERARCHY_DIRECTIONS.has(direction)
    ? 'ICD-9-CM is not bundled. Find the current ICD-10-CM diagnosis or ICD-10-PCS procedure code by description with medcode_search_codes, then map that code.'
    : `ICD-9-CM is not bundled, and ${direction} takes an RXCUI: find one from a drug name with direction name_to_rxcui. For the current diagnosis or procedure code, search by description with medcode_search_codes.`;
}

/** Recovery for an ICD-10-PCS section value sent as a code under system ICD10PCS. */
const PCS_SECTION_RECOVERY =
  'List the ICD-10-PCS sections with medcode_browse_hierarchy (system ICD10PCS, no node), and find a three-character table row or a complete 7-character code by description with medcode_search_codes. A table row walks here: its children are the complete codes that begin with it.';

/** Recovery for a hierarchy source an explicit `system` missed while another bundled system holds it. */
const HELD_ELSEWHERE_RECOVERY =
  'Re-call with system set to the system named above to walk the code there, or omit system to auto-detect it.';

/** Recovery for an NDC sent to a direction that reads `from` as a code or an RXCUI. */
const NDC_RECOVERY =
  "Map an NDC with direction ndc_to_rxcui, or decode it with medcode_get_code, to reach its RxNorm product; pass that product's RXCUI to the rxcui_to_* directions.";

/** Recovery for an `ndc_to_rxcui` source in no FDA segment configuration. */
const NDC_MALFORMED_RECOVERY =
  'Re-send the NDC in one of those FDA segment configurations or as bare 10/11 digits. One NDC label (NDC, NDC: or NDC#) and hyphens, typographic dashes or minus signs are accepted. To find a drug by name instead, use direction name_to_rxcui.';

/** Recovery for a well-formed NDC the bundled NDC map does not hold, on any direction. */
const NDC_UNMAPPED_RECOVERY =
  'The bundled RxNorm set lists no product for this package. Only current RxNorm package links are indexed. A miss does not establish discontinuation. Check the NDC against the package label, or find the drug by name with direction name_to_rxcui.';

/** Recovery for a `class_to_rxcuis` source that names no bundled class. */
const CLASS_ID_RECOVERY =
  'Pass a class ID as rxcui_to_classes returns it in each hit’s value — e.g. N0000175565 (EPC "Biguanide"), SCHEDULE2, or VA class HS502 — and narrow by type with classType. ATC, SNOMED CT, and DailyMed classes are not bundled.';

/** Recovery for a class ID sent to `rxcui_to_classes`. */
const CLASS_ID_AS_RXCUI_RECOVERY =
  'List the class’s member drugs with direction class_to_rxcuis. rxcui_to_classes takes an RXCUI — find one by drug name with direction name_to_rxcui.';

/**
 * The `class_to_rxcuis` miss. A class ID is an RxClass identifier, not a code, so
 * no code-shape reading applies — a bare integer is no CPT code here (CVX class
 * IDs are bare integers). What it can be mistaken for is named instead: a code
 * system or a class type sent where the ID belongs, or an RXCUI sent in the
 * wrong direction.
 */
function classMiss(from: string, svc: CodeIndexService): { message: string; recovery: string } {
  const named = SYSTEM_TOKENS.get(normalizeSystemToken(from));
  if (named)
    return {
      message: `${quoteValue(from)} is a code system, not a class ID.`,
      recovery: CLASS_ID_RECOVERY,
    };
  const type = RXCLASS_CLASS_TYPES.find((t) => t === from.toUpperCase());
  if (type) {
    return {
      message: `${quoteValue(from)} is a class type, not a class ID — pass it as classType alongside a class ID of that type.`,
      recovery: CLASS_ID_RECOVERY,
    };
  }
  if (svc.systemsHolding(from).includes('RXNORM')) {
    return {
      message: `${quoteValue(from)} is an RxNorm concept (RXCUI), not a class ID.`,
      recovery: 'Map an RXCUI to its classes with direction rxcui_to_classes.',
    };
  }
  return {
    message: `No bundled RxClass class has the ID ${quoteValue(from)}.`,
    recovery: CLASS_ID_RECOVERY,
  };
}

/**
 * The `ndc_to_rxcui` miss, split by the same test the lookup ran: a spelling
 * ndcCandidates() refuses is named as malformed; a well-formed one (hyphenated,
 * or bare 10/11 digits) is named as unmapped, in medcode_get_code's words — with
 * the normalized key when the spelling fixes one. Neither recovers to
 * medcode_get_code, which refuses and misses on the same values.
 */
function ndcMiss(from: string): { message: string; recovery: string } {
  const { candidates } = ndcCandidates(from);
  if (candidates.length === 0) {
    return {
      message: `${quoteValue(from)} is not an NDC spelling this server reads: an NDC is hyphenated in an FDA segment configuration (4-4-2, 5-3-2, 5-4-1, or 5-4-2) or written as bare 10 or 11 digits.`,
      recovery: NDC_MALFORMED_RECOVERY,
    };
  }
  return {
    message: unmappedNdcMessage(from, candidates.length === 1 ? (candidates[0] ?? null) : null),
    recovery: NDC_UNMAPPED_RECOVERY,
  };
}

/**
 * The one input a drug direction reads `from` as, for the recovery that tells a
 * caller what goes there — never the inputs a sibling direction takes, which would
 * only miss again. An RXCUI names the two directions that produce one.
 */
function drugInput(direction: MapDirection): string {
  switch (direction) {
    case 'name_to_rxcui':
      return 'a drug name on name_to_rxcui (e.g. metformin)';
    case 'ndc_to_rxcui':
      return 'an NDC on ndc_to_rxcui, as printed on the package (e.g. 0002-3227-30)';
    default:
      return `an RXCUI on ${direction} (e.g. 6809) — find one from a drug name with direction name_to_rxcui, or from an NDC with ndc_to_rxcui`;
  }
}

/**
 * The miss for a source that resolved nowhere, worded for the most likely cause.
 * A `class_to_rxcuis` source is read as a class ID ({@link classMiss}); an
 * `rxcui_to_classes` source that is a class ID is named as one. Otherwise a code
 * system named in `from` (letters always) is one, and an `ndc_to_rxcui`
 * source is always read as an NDC. A `name_to_rxcui` miss suggests a drug-name search.
 * A hierarchy source an explicit `system` missed
 * is named as the code of the bundled system that holds it, as medcode_check_code
 * and medcode_get_code name it, and an ICD-10-PCS section value missed under
 * ICD10PCS as that section. On a direction that reads `from` as a code or an
 * RXCUI, so are an NDC — one medcode_get_code decodes, or a well-formed one no
 * bundled drug maps to — then, on an rxcui_to_* direction, a code another bundled
 * system holds, and failing those, a bare integer or a value in ICD-9-CM form no
 * bundled system holds. Everything else keeps the generic message and the declared
 * recovery (`null` here).
 */
function sourceMiss(
  from: string,
  direction: MapDirection,
  system: SystemId | undefined,
  svc: CodeIndexService,
): { message: string; recovery: string | null } {
  if (direction === 'class_to_rxcuis') return classMiss(from, svc);
  if (direction === 'name_to_classes')
    return {
      message: `No bundled RxClass name matches ${quoteValue(from)} with these filters.`,
      recovery:
        'Try shorter word prefixes, omit classType or map a known drug RXCUI with direction rxcui_to_classes.',
    };
  if (isCmsDirection(direction)) {
    const forward = direction === 'ndc_to_hcpcs';
    if (forward && !ndcCandidates(from).candidates.length) return ndcMiss(from);
    return {
      message: `${quoteValue(from)} ${CMS_MISS}`,
      recovery: forward
        ? 'Check the package NDC against the label. For an RxNorm product, try ndc_to_rxcui.'
        : 'Check the HCPCS Level II code with medcode_get_code or find it by description with medcode_search_codes.',
    };
  }
  const named = SYSTEM_TOKENS.get(normalizeSystemToken(from));
  if (named) {
    return {
      message: `${quoteValue(from)} is a code system, not a code.`,
      recovery: HIERARCHY_DIRECTIONS.has(direction)
        ? `Put the code itself in from (e.g. ${EXAMPLE_CODE[named]}) and the system in system ("${named}"). To list a system's top-level codes, call medcode_browse_hierarchy with system and no node.`
        : `The from field takes ${drugInput(direction)}; the drug directions resolve in RxNorm without a system.`,
    };
  }
  if (direction === 'ndc_to_rxcui') return ndcMiss(from);
  // name_to_rxcui reads the value as a drug name, not a code.
  if (direction === 'name_to_rxcui') {
    return {
      message: `No bundled RxNorm drug name matches ${quoteValue(from)}.`,
      recovery:
        'Try the ingredient name alone, or use medcode_search_codes with system RXNORM. All applied search terms must match. Set chapter to SCD for clinical drugs or SBD for branded drugs.',
    };
  }
  // A class ID sent the wrong way — ahead of the bare-integer test, since a CVX
  // class ID is a bare integer that is no CPT code.
  if (direction === 'rxcui_to_classes' && svc.classNodes(from).length > 0) {
    return {
      message: `${quoteValue(from)} is an RxClass class ID, not an RXCUI.`,
      recovery: CLASS_ID_AS_RXCUI_RECOVERY,
    };
  }
  // An ICD-10-PCS section value, as medcode_browse_hierarchy lists it, passed back
  // as a code under ICD10PCS is named as the section it is, never as a CPT code.
  const section = system === 'ICD10PCS' ? svc.pcsSectionNote(from) : null;
  // Without a `system` the hierarchy lookup already searched every bundled system,
  // so only a named one can miss a code another system holds.
  const holders = system && HIERARCHY_DIRECTIONS.has(direction) ? svc.systemsHolding(from) : [];
  if (system && holders.length > 0) {
    const held = `${noMatch(system, from)} — ${heldElsewhere(holders)} to walk it there.`;
    return {
      message: section ? `${held} ${section}` : held,
      recovery: HELD_ELSEWHERE_RECOVERY,
    };
  }
  if (section) {
    return {
      message: `${noMatch('ICD10PCS', from)} in the bundled release. ${section}`,
      recovery: PCS_SECTION_RECOVERY,
    };
  }
  // A bare 10/11-digit NDC is also a bare integer, so it is named before the CPT
  // test — as the NDC it decodes as, or, when no bundled drug maps to it, in the
  // words ndc_to_rxcui gives the same value.
  const ndc = svc.ndcReading(from);
  if (ndc?.kind === 'mapped') {
    return {
      message: `${quoteValue(from)} is a National Drug Code (NDC), not ${HIERARCHY_DIRECTIONS.has(direction) ? 'a code' : 'an RXCUI'}.`,
      recovery: NDC_RECOVERY,
    };
  }
  if (ndc?.kind === 'unmapped') {
    return {
      message: unmappedNdcMessage(from, ndc.normalized),
      recovery: NDC_UNMAPPED_RECOVERY,
    };
  }
  // What remains off the hierarchy directions are the rxcui_to_* ones, which read
  // only RxNorm and missed, so any bundled system holding the value is another one.
  const codeHolders = HIERARCHY_DIRECTIONS.has(direction) ? [] : svc.systemsHolding(from);
  if (codeHolders.length > 0) {
    const quoted = codeHolders.map((sys) => `"${sys}"`).join(' or ');
    // Both steps name every holder: a string two systems hold can be ambiguous
    // without a system (A0100), and each holder has a code hierarchy to walk —
    // RxNorm, the one without, never reaches here.
    return {
      message: `${quoteValue(from)} is a code in ${codeHolders.map((sys) => SYSTEM_LABELS[sys]).join(' and ')}, not an RXCUI — ${direction} reads RxNorm concepts only.`,
      recovery: `Decode it with medcode_get_code and system ${quoted}, or walk its hierarchy with direction parents or children and system ${quoted}. To reach a drug's RXCUI, map the drug name with direction name_to_rxcui.`,
    };
  }
  const hierarchy = HIERARCHY_DIRECTIONS.has(direction);
  const detail = svc.explainCodeMiss(from, hierarchy ? system : 'RXNORM');
  if (detail?.kind === 'cpt') {
    return {
      message: `No bundled code matches ${quoteValue(from)}. ${svc.outOfScopeNote()}`,
      recovery: outOfScopeRecovery(direction),
    };
  }
  if (detail)
    return {
      message: detail.message,
      recovery: hierarchy
        ? (detail.recovery ?? null)
        : `${direction} takes a current RXCUI. Find one from a drug name with direction name_to_rxcui.`,
    };
  // No bundled system writes a code in ICD-9-CM form, so one is named as that
  // unbundled system's.
  if (isIcd9cmForm(from)) {
    return {
      message: `No bundled code matches ${quoteValue(from)}. ${ICD9CM_NOTE}`,
      recovery: icd9cmRecovery(direction),
    };
  }
  return { message: `No bundled code matches ${quoteValue(from)}.`, recovery: null };
}

/**
 * The notice for a resolvable source that has no edges in `direction`. Every
 * direction states its own cause and next move, because the causes are not
 * interchangeable facts: an ingredient concept has no ingredients of its own, an
 * ICD-10-PCS table row has no parent because nothing above it is a code (its
 * recipe names the system, since 61 table rows are also ICD-10-CM categories), an
 * RxNorm concept has no code hierarchy at all, and wording any of them as "a leaf
 * code with no children" would tell the caller something untrue about its input.
 */
function noEdgeNotice(from: string, direction: MapDirection, page: MapPage): string {
  const { resolvedSystem: system, sourceConceptType: type } = page;
  const head = `${quoteValue(from)} resolved in ${system} but has no ${direction}`;
  if (system === 'RXNORM' && HIERARCHY_DIRECTIONS.has(direction)) {
    return `${head} — RxNorm concepts have no code hierarchy in this index. For an ingredient or brand, list its drugs with direction rxcui_to_products. For a drug product, use rxcui_to_ingredients, rxcui_to_brands or rxcui_to_ndc.`;
  }
  // Concepts that name no single product, so they carry no packages.
  const ingredientOrBrand = !!type && (type === 'BN' || Object.hasOwn(INGREDIENT_CONCEPTS, type));
  switch (direction) {
    case 'hcpcs_to_ndc':
      return `${quoteValue(from)} resolved in HCPCS but ${CMS_MISS}`;
    case 'billable_descendants':
      return `${head} — it is a leaf code. Check the source itself with medcode_check_code.`;
    case 'children':
      return `${head} — it is a leaf code with no children. Decode it with medcode_get_code, or map the opposite direction.`;
    case 'rxcui_to_ndc':
      return ingredientOrBrand
        ? `${head} — ingredient and brand-name concepts carry no packages. Find linked products with direction rxcui_to_products and map a drug product's RXCUI instead.`
        : `${head} — no package in the bundled RxNorm set lists it. A missing link does not establish discontinuation.`;
    case 'rxcui_to_products':
      return ingredientOrBrand
        ? `${head} — no bundled ${type === 'BN' ? 'branded ' : ''}product links to this concept.`
        : `${head} — this RXCUI is already a product. Map it with rxcui_to_ndc or rxcui_to_classes.`;
    case 'rxcui_to_ingredients':
      return type === 'BN'
        ? `${head} — the bundled branded drugs (SBD) provide no ingredient links for this brand. Find the drug by its generic name with direction name_to_rxcui.`
        : `${head} — the snapshot has no direct ingredient links. Ingredient, precise-ingredient and multiple-ingredient concepts carry no ingredient edges. Map a drug product's RXCUI instead, or decode this one with medcode_get_code.`;
    case 'rxcui_to_brands':
      return `${head} — the bundled RxNorm product data links it to no brand names. Decode it with medcode_get_code.`;
    default:
      return system === 'ICD10PCS'
        ? `${head} — an ICD-10-PCS table row is the top of the code hierarchy, since the section and body-system characters above it are not codes. Map its children (direction children, system ICD10PCS) for the complete codes in the table, or list the sections with medcode_browse_hierarchy (system ICD10PCS, no node).`
        : `${head} — it is a top-level code with no parent. Decode it with medcode_get_code, or map the opposite direction.`;
  }
}

/** `the EPC class "Biguanide"`, joined for an ID two class types share. */
function nameClasses(nodes: ClassNode[]): string {
  return nodes.map((n) => `the ${n.classType} class "${n.className}"`).join(' and ');
}

/** The ingredient term types, named as an empty `rxcui_to_classes` notice names its source. */
const INGREDIENT_CONCEPTS: Record<string, string> = {
  IN: 'an ingredient (IN)',
  PIN: 'a precise ingredient (PIN)',
  MIN: 'a multiple-ingredient concept (MIN)',
};

/**
 * The class types RxClass records on drug products rather than on ingredients:
 * where it records them, and what their absence on an ingredient does not mean.
 */
const PRODUCT_CLASS_TYPES: Partial<Record<RxClassType, { recorded: string; absence: string }>> = {
  SCHEDULE: {
    recorded:
      'DEA schedules on drug products (clinical and branded drugs and packs), never on ingredients',
    absence: 'having no SCHEDULE class here does not mean it is unscheduled',
  },
  VA: {
    recorded:
      'VA classes on drug products (clinical and branded drugs and packs), rarely on ingredients',
    absence: "having no VA class here says nothing about its products' VA classes",
  },
};

/**
 * The notice for a class-direction source that resolved with no hits on a page
 * that starts at its first result. Each cause says what is true of the input: a
 * brand name (RxClass classifies none), an ingredient asked for a class type
 * RxClass records on products (every DEA schedule, all but a few VA classes) —
 * whose absence must never read as the drug lacking it — an RXCUI no bundled
 * source classifies, a `classType` that filtered
 * every class out, or a class whose members attach only to its subclasses — this
 * index lists direct members and does not walk the hierarchy.
 */
function classNotice(
  from: string,
  direction: MapDirection,
  classType: RxClassType | undefined,
  page: MapPage,
): string {
  if (direction === 'rxcui_to_classes') {
    if (page.sourceConceptType === 'BN') {
      return `${quoteValue(from)} resolved in RXNORM but has no rxcui_to_classes — RxClass attaches classes to ingredients and drug products, never to a brand name. Map one of the brand's products (direction rxcui_to_products) or ingredients (direction rxcui_to_ingredients).`;
    }
    const ingredient = INGREDIENT_CONCEPTS[page.sourceConceptType ?? ''];
    const productLevel = classType ? PRODUCT_CLASS_TYPES[classType] : undefined;
    if (ingredient && productLevel) {
      return `${quoteValue(from)} resolved in RXNORM as ${ingredient}, and RxClass records ${productLevel.recorded} — its ${productLevel.absence}. Find its products with direction rxcui_to_products and map one of those with classType "${classType}".`;
    }
    return classType
      ? `${quoteValue(from)} resolved in RXNORM but has no ${classType} class in the bundled RxClass sources, on itself or its ingredients. Omit classType to list its classes of every type.`
      : `${quoteValue(from)} resolved in RXNORM but has no rxcui_to_classes — no bundled RxClass source classifies it or its ingredients.`;
  }
  const nodes = page.sourceClasses ?? [];
  if (classType && !nodes.some((n) => n.classType === classType)) {
    return `${quoteValue(from)} is ${nameClasses(nodes)}, not a class of type ${classType}. Re-call with classType "${nodes[0]?.classType}", or omit classType.`;
  }
  const named = classType ? nodes.filter((n) => n.classType === classType) : nodes;
  // Only MeSH IDs are shared, by the CHEM and DISEASE types — two classes at most.
  const which = named.length > 1 ? 'neither of which has a' : 'which has no';
  return `${quoteValue(from)} resolved to ${nameClasses(named)}, ${which} direct member — its drugs attach to its subclasses, and this index lists direct members only, without walking the class hierarchy. Map a drug to its more specific classes with direction rxcui_to_classes.`;
}

export const mapCodesTool = tool('medcode_map_codes', {
  title: 'Map Medical Codes',
  description: `Crosswalk US medical codes, drugs, packages and classes. parents and children walk one level at a time. Repeat to walk a path. billable_descendants finds all currently billable codes below a source at any depth. Hierarchy hits carry dates and billing status. ICD-10-CM skips placeholder X levels without codes (S82.66XA → S82.66). HCPCS uses range buckets and MODIFIER for modifiers. ICD-10-PCS table rows group complete codes by three-character prefix. RxNorm has no code hierarchy. Auto-detected possible ICD-9-CM V codes carry a warning. alsoInSystems identifies other systems holding the same source code. Only the resolved hierarchy was walked. Each hit identifies its source. A known source with no links returns an empty list with a notice. For RxNorm, name_to_rxcui matches drug names by substring, including ingredients, combinations, brands and products. ndc_to_rxcui identifies a package’s drug product and rxcui_to_ndc lists current package links. A missing link cannot establish discontinuation. For the separate CMS quarterly Part B crosswalk, ndc_to_hcpcs and hcpcs_to_ndc link packages to HCPCS billing codes and units. CMS coverage is incomplete. Both crosswalks accept NDCs as 4-4-2, 5-3-2, 5-4-1, 5-4-2 or bare 10/11 digits, with an optional NDC label and typographic dashes. rxcui_to_products lists linked drugs and packs in numeric RXCUI order for an ingredient (IN, PIN or MIN), including combinations, or branded drugs and branded packs for a brand (BN). Products give direct rxcui_to_ingredients and rxcui_to_brands links. From an ingredient, rxcui_to_brands lists unique brands across linked products, including combinations under each linked ingredient. From a BN, rxcui_to_ingredients gives the union across branded drugs (SBD) only, excluding packs. A formulation can contain a subset. Read conceptType before counting ingredients. For RxClass, name_to_classes matches all word prefixes in any order, case-insensitive, splitting on punctuation and spaces. It lists classes by distinct direct member count descending, including zero. class_to_rxcuis lists direct drug links by class ID. rxcui_to_classes gives a drug’s classes, including those inherited via ingredients. Map a product for DEA schedules and most VA classes. Narrow any class direction with classType. A ci_ relation is a contraindication. Disease counts include contraindications and do not imply treatment. Page ${paginatedNames} with limit and the returned nextCursor as cursor. Unused fields fail with field_not_applicable.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  sourceUrl: SOURCE_URL,
  inputAliases: { code: 'from' },

  input: z.object({
    from: nonBlankString('from').describe(
      `The source code, package NDC, RXCUI, drug name, class name or class ID (class_to_rxcuis). Supply a nonblank value. Drug and class names are searched at any length. Other values over ${ECHO_MAX_CHARS} trimmed characters fail with no_mapping without lookup. Misses and notices quote at most ${ECHO_MAX_CHARS} trimmed characters plus an ellipsis and the length.`,
    ),
    direction: z
      .enum(MAP_DIRECTIONS)
      .describe(
        'What to map to. Use parents or children for one level and billable_descendants for all billable levels. Choose ndc_to_hcpcs or hcpcs_to_ndc for CMS, name_to_classes, rxcui_to_classes or class_to_rxcuis for RxClass, and the remaining directions for RxNorm.',
      ),
    system: z
      .enum(SYSTEM_IDS)
      .optional()
      .describe(
        'Select a hierarchy system or omit to auto-detect. CMS directions accept only HCPCS. RxNorm and RxClass directions accept only RXNORM.',
      ),
    classType: z
      .enum(RXCLASS_CLASS_TYPES)
      .optional()
      .describe(
        'For name_to_classes, rxcui_to_classes and class_to_rxcuis only: keep only classes of this RxClass type — EPC (FDA established pharmacologic class), MOA (mechanism of action), PE (physiologic effect), PK (pharmacokinetics), TC (therapeutic category), CHEM (chemical structure), DISEASE (diseases the drug may treat, prevent, diagnose, or induce, or is contraindicated with), VA (VA drug class, recorded almost only on drug products), SCHEDULE (DEA controlled-substance schedule, recorded on drug products only), CVX (CDC vaccine code). Omit for every type. Rejected on every other direction.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe(
        `Page size for ${paginatedNames} only. Defaults to MEDCODE_MAX_RESULTS (50), ceiling 200. Rejected on other directions.`,
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        `Pass nextCursor back on ${paginatedNames} only. Omit for the first page. An empty string counts as omitted. Rejected on other directions.`,
      ),
  }),

  output: z.object({
    from: z.string().describe('The source value, echoed back.'),
    direction: z.string().describe('The mapping direction that was applied.'),
    resolvedSystem: z
      .string()
      .nullable()
      .describe('The system the source resolved in, or null when not system-scoped.'),
    alsoInSystems: z
      .array(z.string())
      .optional()
      .describe(
        'Other bundled systems holding the same `from` code string, present only when there is at least one (hierarchy directions only — a drug name, NDC, or RXCUI is not system-scoped). The hits above were walked in `resolvedSystem` alone; the code is a DIFFERENT code with a different hierarchy in each system listed here — "B00" is the ICD-10-CM category "Herpesviral [herpes simplex] infections" and also the ICD-10-PCS table row "Imaging, Central Nervous System, Plain Radiography". Re-call with `system` set to one of these values to walk it there.',
      ),
    hits: z
      .array(
        z
          .object({
            source: z
              .string()
              .describe(
                'Which system or relationship produced this hit (e.g. "ICD10CM", "has_ingredient", "NDC"). On rxcui_to_brands, "has_tradename" is a product’s direct brand edge and "has_ingredient / has_tradename" follows the ingredient edge in reverse to a product, then its brand edge. On rxcui_to_products, the product’s incoming lookup follows has_ingredient or has_tradename in reverse. On rxcui_to_ingredients from a brand, has_tradename / has_ingredient follows SBD products. CMS identifies the Part B crosswalk, RxClass a name match. On direct class relationships, the RxClass source asserting the drug–class edge: "MEDRT" (VA MED-RT), "FDASPL" (FDA structured product labels), "FMTSME" (Federal Medication Terminologies), "VA" (VA National Formulary classes), "RXNORM" (DEA schedules as RxNorm records them), or "CDC" (CVX vaccine codes).',
              ),
            system: z
              .string()
              .nullable()
              .describe(
                'The code system of the target value, or null when the target is not a system code (an NDC, or an RxClass class ID).',
              ),
            value: z
              .string()
              .describe('The mapped target value (a code, RXCUI, NDC, or RxClass class ID).'),
            description: z
              .string()
              .optional()
              .describe(
                'The code description for hierarchy or CMS code hits, the official RxNorm name for drug concepts, or the class name on rxcui_to_classes and name_to_classes. Package identifiers have no description of their own.',
              ),
            addedDate: hcpcsCodeDates.addedDate.optional(),
            ndc: z
              .string()
              .optional()
              .describe('Matched 11-digit package NDC on CMS crosswalk hits.'),
            hcpcs: z
              .string()
              .optional()
              .describe('Matched HCPCS Level II code on CMS crosswalk hits.'),
            labeler: z
              .string()
              .nullable()
              .optional()
              .describe('CMS package labeler, null if unpublished.'),
            drugName: z
              .string()
              .nullable()
              .optional()
              .describe('CMS drug name, null if unpublished.'),
            hcpcsDosage: z
              .string()
              .nullable()
              .optional()
              .describe('CMS dosage per HCPCS billing unit, null if unpublished.'),
            unitsPerPackage: z
              .number()
              .nullable()
              .optional()
              .describe(
                'CMS billing units for the entire NDC package (BILLUNITSPKG), null if unpublished.',
              ),
            lastValidDate: hcpcsCodeDates.lastValidDate.optional(),
            billable: z
              .boolean()
              .nullable()
              .optional()
              .describe(
                'Whether the hierarchy target is billable on the current UTC date. Only on hierarchy hits.',
              ),
            header: z
              .boolean()
              .optional()
              .describe(
                'Whether the hierarchy target is a category or header. Only on hierarchy hits.',
              ),
            conceptType: z
              .string()
              .optional()
              .describe(
                'The target concept\'s RxNorm type, present on `name_to_rxcui`, `ndc_to_rxcui`, `rxcui_to_ingredients`, `rxcui_to_brands`, `rxcui_to_products`, and `class_to_rxcuis` hits only. A drug-name match or a class member may be any drug concept: an ingredient type or brand name below, or a drug product — "SCD"/"SBD" (clinical/branded drug) or "GPCK"/"BPCK" (generic/branded pack), the four an `ndc_to_rxcui` hit always takes. Otherwise "IN" (ingredient), "PIN" (precise ingredient — a specific salt, ester, or isomer of an ingredient), "MIN" (multiple ingredients — a concept naming a combination, never a substance within it), or "BN" (brand name). Ingredient hits mix the first three, so the hit count is not the substance count: a "MIN" hit is the grouping concept and never counts, and a "PIN" names a form of a substance rather than an extra one — usually alongside the "IN" it refines, though two "PIN" esters can share a single "IN". Counting the "IN" hits is the closest reading, and under-counts those shared cases.',
              ),
            classType: z
              .enum(RXCLASS_CLASS_TYPES)
              .optional()
              .describe(
                'The RxClass type on all three class directions. Use this with the ID to identify a class uniquely.',
              ),
            memberCount: z
              .number()
              .int()
              .nonnegative()
              .optional()
              .describe(
                'Distinct directly linked RXCUIs on name_to_classes. Includes contraindications and does not imply treatment.',
              ),
            relation: z
              .string()
              .optional()
              .describe(
                'The RxClass relationship between the drug and the class, on `rxcui_to_classes` and `class_to_rxcuis` hits only: has_epc, has_moa, has_pe, has_pk, site_of_metabolism, has_tc, has_ingredient / has_chemical_structure / has_active_metabolites (CHEM), may_treat / may_prevent / may_diagnose / induces (DISEASE), has_vaclass / has_vaclass_extended, has_schedule, isa_cvx. A `ci_` relation (ci_with, ci_moa, ci_pe, ci_chemclass) is a contraindication: the drug is contraindicated with that disease or class — never an indication, and never class membership.',
              ),
            via: z
              .string()
              .optional()
              .describe(
                'On `rxcui_to_classes` hits only: the ingredient RXCUI a drug product inherits this class through — RxClass attaches most classes to ingredients. Absent when the class attaches to the source RXCUI itself. When several ingredients carry the same class, names an ingredient ("IN") over its precise ingredient ("PIN"), then the lowest RXCUI.',
              ),
          })
          .describe('One crosswalk result tagged with the edge that produced it.'),
      )
      .describe('Crosswalk results, each tagged with the edge that produced it.'),
  }),

  enrichment: {
    truncated: z
      .boolean()
      .optional()
      .describe(`True when more results exist beyond this page. Only on ${paginatedNames}.`),
    shown: z
      .number()
      .optional()
      .describe('Paginated directions only: number of hits returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe('Paginated directions only: the page size that was applied.'),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Paginated directions only: opaque token to pass back as `cursor` for the next page. Present only when more results exist beyond this page.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Release and CMS effective windows when outside their dates, qualifications for brand ingredient unions and disease member counts, and a warning for a possible ICD-9-CM V code on auto-detected hierarchy walks. Also gives guidance whenever a resolvable source returns no hits, naming which of the two causes applies: it has no edge in the requested direction (a top-level code has no parent; a leaf has no children; an ICD-10-PCS table row has no parent; RxNorm concepts have no code hierarchy; no brand name is linked in the bundled RxNorm product data; no bundled class, or none of the requested `classType`, covers the RXCUI; a class has no direct member), or the `cursor` starts past the last page of a direction that does have results.',
      ),
  },

  enrichmentTrailer: {
    // structuredContent carries the notice as written; content[] reads it back the same.
    notice: { render: (notice: string) => `> ${literal(notice)}` },
  },

  errors: [
    {
      reason: 'field_not_applicable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A `system`, `classType`, `limit`, or `cursor` was sent on a direction that does not use it.',
      recovery: `Drop the named fields and re-call. The system field selects the hierarchy. CMS accepts only HCPCS, RxNorm and RxClass only RXNORM. Use classType only on name_to_classes, rxcui_to_classes or class_to_rxcuis. Use limit and cursor only on ${paginatedNames}.`,
    },
    {
      reason: 'no_mapping',
      code: JsonRpcErrorCode.NotFound,
      when: 'The source value did not resolve to a bundled code, drug, or class the direction reads. An ordinary name_to_rxcui miss suggests drug-name search. The rxcui_to_* directions read RxNorm concepts only, and their miss names any other bundled system that holds the value.',
      recovery:
        'Check the code, or decode it with medcode_get_code first. A resolvable code with no edge in the requested direction returns an empty result with a notice, not this error.',
    },
    {
      reason: 'direction_unavailable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The required RxNorm, RxClass or CMS package data is absent from this build.',
      recovery:
        'Use a hierarchy direction (parents/children), or rebuild the index with RxNorm bundled (the shipped default).',
    },
    {
      reason: 'ambiguous_system',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The source code is present in more than one system and no `system` was given.',
      recovery: 'Re-call with an explicit system to disambiguate.',
    },
  ],

  handler(input, ctx) {
    const svc = getCodeIndexService();

    // First: a direction this build cannot run fails whatever fields it carries, so
    // a field rejection here would only send the caller to re-call into this error.
    const cms = isCmsDirection(input.direction) ? svc.cmsCrosswalk() : null;
    if (isCmsDirection(input.direction) && !cms) {
      throw ctx.fail(
        'direction_unavailable',
        `The "${input.direction}" crosswalk requires the CMS NDC–HCPCS files, absent from this index.`,
        {
          recovery: {
            hint: 'Use the shipped index or rebuild with the CMS quarterly NDC–HCPCS CSV files.',
          },
        },
      );
    }
    const windowNotice = cms ? cmsWindowNotice(cms) : '';
    if (CodeIndexService.isDrugDirection(input.direction) && !svc.hasRxNorm()) {
      throw ctx.fail(
        'direction_unavailable',
        `The "${input.direction}" crosswalk needs RxNorm, which is not present in this build of the index.`,
      );
    }
    if (CLASS_DIRECTION_SET.has(input.direction) && !svc.hasClassLayer()) {
      throw ctx.fail(
        'direction_unavailable',
        `The "${input.direction}" crosswalk needs the RxClass drug-class layer, which this build of the index does not carry.`,
        {
          recovery: {
            hint: 'Use another direction — the RxNorm drug directions and parents/children still run on this build — or unset MEDCODE_DB_PATH to use the shipped index, which carries the RxClass layer.',
          },
        },
      );
    }

    // Ahead of the cursor decode and every lookup: a field this direction would
    // silently drop is a caller mistake, not a query to answer.
    const rejected = inapplicableFields(input);
    if (rejected.length > 0) {
      const named = rejected.map((field) =>
        field === 'system' || field === 'classType' ? `${field} ("${input[field]}")` : field,
      );
      throw ctx.fail(
        'field_not_applicable',
        `Not used by direction "${input.direction}": ${named.join(', ')}.`,
        { direction: input.direction, fields: rejected },
      );
    }

    const page = resolvePage(input.cursor, input.limit);
    // Name searches accept the full query. Identifier lookups stay bounded.
    if (
      input.direction !== 'name_to_rxcui' &&
      input.direction !== 'name_to_classes' &&
      isOverlong(input.from)
    ) {
      throw ctx.fail(
        'no_mapping',
        [overlongMessage(input.from), windowNotice].filter(Boolean).join(' '),
      );
    }
    const result = svc.mapCode(input.from, input.direction, input.system, page, input.classType);

    if (result.kind === 'ambiguous') {
      throw ctx.fail(
        'ambiguous_system',
        withVCodeGuidance(
          `${quoteValue(input.from.trim())} exists in multiple systems: ${result.systems.join(', ')}.`,
          input.from,
        ),
        { candidateSystems: result.systems },
      );
    }
    if (result.kind === 'source_not_found') {
      const miss = sourceMiss(input.from.trim(), input.direction, input.system, svc);
      if (windowNotice) miss.message += ` ${windowNotice}`;
      if (HIERARCHY_DIRECTIONS.has(input.direction)) {
        miss.message = [miss.message, svc.releaseNotice(input.system ? [input.system] : undefined)]
          .filter(Boolean)
          .join(' ');
      }
      throw ctx.fail(
        'no_mapping',
        HIERARCHY_DIRECTIONS.has(input.direction) || input.direction.startsWith('rxcui_to_')
          ? withVCodeGuidance(miss.message, input.from)
          : miss.message,
        miss.recovery ? { recovery: { hint: miss.recovery } } : undefined,
      );
    }

    // The source resolved in one system while the same code string exists in
    // another — the hits below walk only the resolved one, so name the other on
    // every return path rather than letting a hierarchy read as the code's only one.
    const disclosure = result.alsoIn?.length ? { alsoInSystems: result.alsoIn } : {};
    const expired =
      HIERARCHY_DIRECTIONS.has(input.direction) && result.resolvedSystem
        ? svc.releaseNotice([result.resolvedSystem])
        : windowNotice;
    const warnVCode =
      !input.system &&
      HIERARCHY_DIRECTIONS.has(input.direction) &&
      isPossibleIcd9cmVCode(input.from, result.resolvedSystem);

    // Disclose truncation + continuation for the paginated directions (even at zero
    // hits — a leaf's empty children page is still "complete"). The point directions
    // take no page and carry no continuation metadata.
    if (PAGINATED_DIRECTIONS.has(input.direction)) {
      ctx.enrich({ truncated: result.hasMore, shown: result.hits.length, cap: page.limit });
      if (result.hasMore) ctx.enrich({ nextCursor: encodeNextCursor(page) });
    }

    if (result.hits.length === 0) {
      // Resolved, but nothing on this page — a successful empty result with a
      // notice, consistent with search_codes / browse_hierarchy. Two distinct
      // causes reach here and the notice must not conflate them: a source with no
      // edge at all, or a cursor whose offset starts past the last page of a
      // source that does have edges. Only the service can tell them apart — an
      // offset alone cannot, since a childless code paged at any offset is still
      // childless — so `pastEnd` is read off the result, never re-derived here.
      const pastEnd = result.pastEnd === true;
      const from = input.from.trim();
      // A class ID resolves to a class, not into a system, so its lead names the class.
      const resolved =
        input.direction === 'name_to_classes'
          ? 'matched bundled RxClass names'
          : result.sourceClasses
            ? `resolved to ${nameClasses(result.sourceClasses)}`
            : `resolved in ${result.resolvedSystem}`;
      const notice = pastEnd
        ? `${quoteValue(from)} ${resolved}, but this page starts past the last ${input.direction} result. Re-call without a cursor to start from the first page.`
        : result.hasChildren
          ? `${quoteValue(from)} has children but no billable descendants on the current UTC date. Map children to see their status and dates.`
          : CLASS_DIRECTION_SET.has(input.direction)
            ? classNotice(from, input.direction, input.classType, result)
            : noEdgeNotice(from, input.direction, result);
      ctx.enrich.notice([notice, warnVCode && V_CODE_NOTE, expired].filter(Boolean).join(' '));
      ctx.log.info('Mapped code (no edge)', {
        from: echoValue(input.from),
        direction: input.direction,
        resolvedSystem: result.resolvedSystem,
        pastEnd,
      });
      return {
        from: input.from.trim(),
        direction: input.direction,
        resolvedSystem: result.resolvedSystem,
        hits: [],
        ...disclosure,
      };
    }

    const qualification =
      input.direction === 'rxcui_to_ingredients' && result.sourceConceptType === 'BN'
        ? 'Union across linked branded drugs (SBD), excluding packs. A specific formulation may contain only some of these ingredients.'
        : input.direction === 'name_to_classes' &&
            result.hits.some((h) => h.classType === 'DISEASE')
          ? 'Direct member counts include contraindications. A disease link does not imply treatment. Check each relation with class_to_rxcuis.'
          : '';
    if (warnVCode || expired || qualification)
      ctx.enrich.notice(
        [warnVCode && V_CODE_NOTE, expired, qualification].filter(Boolean).join(' '),
      );
    ctx.log.info('Mapped code', {
      from: echoValue(input.from),
      direction: input.direction,
      hits: result.hits.length,
    });
    return {
      from: input.from.trim(),
      direction: input.direction,
      resolvedSystem: result.resolvedSystem,
      hits: result.hits,
      ...disclosure,
    };
  },

  format: (result) => {
    const lines = [
      `## ${result.direction}: ${literalAtHeadingEnd(result.from)}`,
      result.resolvedSystem ? `**Resolved system:** ${result.resolvedSystem}` : '',
      // Text-only clients read this instead of structuredContent — without it the
      // walked hierarchy reads as the code's only one.
      result.alsoInSystems?.length
        ? `**Also in:** ${result.alsoInSystems.join(', ')} — the same code string is a different code with its own hierarchy there; re-call with that \`system\` to walk it.`
        : '',
      '',
    ].filter(Boolean);
    for (const h of result.hits) {
      // conceptType renders alongside the edge, not folded into the description —
      // a text-only client has no structuredContent to read it from, and without it
      // a combination product's `MIN` grouping hit is indistinguishable from the
      // ingredients it groups. The class fields follow for the same reason, with a
      // contraindication spelled out so a `ci_` edge never reads as an indication.
      const classFields = [
        h.hcpcs && `HCPCS ${literal(h.hcpcs)}`,
        h.ndc && `NDC ${literal(h.ndc)}`,
        h.labeler !== undefined && `labeler: ${literal(h.labeler ?? 'unknown')}`,
        h.drugName !== undefined && `drug: ${literal(h.drugName ?? 'unknown')}`,
        h.hcpcsDosage !== undefined && `HCPCS dosage: ${literal(h.hcpcsDosage ?? 'unknown')}`,
        h.unitsPerPackage !== undefined &&
          `billing units per package: ${h.unitsPerPackage ?? 'unknown'}`,
        h.billable === undefined
          ? undefined
          : `billable: ${h.billable === null ? 'n/a' : h.billable ? 'yes' : 'no'}`,
        h.header === undefined ? undefined : `header: ${h.header ? 'yes' : 'no'}`,
        h.addedDate !== undefined && h.lastValidDate !== undefined
          ? renderHcpcsDates({ addedDate: h.addedDate, lastValidDate: h.lastValidDate })
          : undefined,
        h.classType,
        h.memberCount === undefined ? undefined : `direct members: ${h.memberCount}`,
        h.relation &&
          (h.relation.startsWith('ci_')
            ? `${literal(h.relation)} (contraindication)`
            : literal(h.relation)),
        h.via && `inherited via ingredient ${literal(h.via)}`,
      ].filter(Boolean);
      lines.push(
        `- **${literal(h.value)}**${h.system ? ` (${h.system})` : ''} via ${literal(h.source)}${h.conceptType ? ` [${literal(h.conceptType)}]` : ''}${classFields.length > 0 ? ` · ${classFields.join(' · ')}` : ''}${h.description ? `: ${literal(h.description)}` : ''}`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
