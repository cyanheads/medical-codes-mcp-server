/**
 * @fileoverview medcode_get_code — decode one or more codes to their official
 * descriptions across ICD-10-CM, ICD-10-PCS, HCPCS Level II, and RxNorm. The 80%
 * entry point: resolve a code seen in a claim, EHR field, or another health
 * server's output into its meaning. Auto-detects the system from each code's
 * shape; an explicit `system` disambiguates. Also decodes a National Drug Code
 * (NDC) directly to its RxNorm product via the bundled NDC↔RxNorm map. Array-in /
 * partial-success-out — one bad code never fails the rest.
 * @module mcp-server/tools/definitions/get-code.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

import {
  CodeIndexService,
  getCodeIndexService,
  heldElsewhere,
  ICD9CM_NOTE,
  NDC_COVERAGE,
  PCS_SECTION_GUIDANCE,
  unmappedNdcMessage,
  V_CODE_NOTE,
} from '@/services/code-index/code-index-service.js';
import { noMatch } from '@/services/code-index/code-miss.js';
import { isIcd9cmForm, isPossibleIcd9cmVCode, isRxcuiForm } from '@/services/code-index/detect.js';
import {
  ECHO_MAX_CHARS,
  echoValue,
  isOverlong,
  overlongReason,
  quoteValue,
} from '@/services/code-index/echo.js';
import { storageCode } from '@/services/code-index/schema.js';
import { CM_NOTE_TYPES } from '@/services/code-index/tabular.js';
import {
  type CodeRow,
  SYSTEM_IDS,
  SYSTEM_LABELS,
  type SystemId,
} from '@/services/code-index/types.js';
import { literal, renderCodeBlock, renderCodeLine, renderHcpcsDates } from './_render.js';
import { hcpcsCodeDates, nonBlankString, systemSchema } from './_schema.js';

const SOURCE_URL =
  'https://github.com/cyanheads/medical-codes-mcp-server/blob/main/src/mcp-server/tools/definitions/get-code.tool.ts';

/** Appended to the miss for an NDC a forced `system` kept from the NDC decode. */
const FORCED_NDC_NOTE =
  'It is a National Drug Code (NDC): omit system to decode it to its RxNorm product.';

const DecodedCodeSchema = z
  .object({
    ...hcpcsCodeDates,
    system: z
      .string()
      .describe(
        'System that answered. Pass it as system to medcode_check_code or to walk the same hierarchy with medcode_map_codes.',
      ),
    code: z
      .string()
      .describe('The resolved code in display form (ICD-10-CM codes carry the dot, e.g. "E11.9").'),
    description: z
      .string()
      .nullable()
      .describe(
        'Official long description (falls back to the short description when no long form exists).',
      ),
    shortDescription: z
      .string()
      .nullable()
      .describe(
        'Official short/abbreviated description, or null when none is on record. Always null for RxNorm, which publishes a single name.',
      ),
    billable: z
      .boolean()
      .nullable()
      .describe(
        'True when the code is a billable leaf. False for headers/categories, non-billable codes, modifiers, future codes and codes past their last valid date. Null when the system has no billing concept (RxNorm).',
      ),
    header: z
      .boolean()
      .describe(
        'True when the code is a non-billable header with codes below it — an ICD-10-CM category, a HCPCS range bucket, or a three-character ICD-10-PCS table row — rather than a leaf code.',
      ),
    chapter: z
      .string()
      .nullable()
      .describe(
        'First letter for ICD-10-CM, section for ICD-10-PCS, HCPCS range bucket, or RxNorm concept term type. Null when not applicable.',
      ),
  })
  .describe('A decoded code with its official descriptions and derived flags.');

/** A found code, optionally carrying its hierarchy when includeHierarchy is set. */
const FoundCodeSchema = DecodedCodeSchema.extend({
  notes: z
    .array(
      z
        .object({
          type: z.enum(CM_NOTE_TYPES).describe('Tabular instruction or inclusion term type.'),
          text: z
            .string()
            .describe(
              'Published wording, including the extension letter for seventh-character definitions.',
            ),
          from: z
            .string()
            .describe(
              'Printed code, chapter or block range. A single-category block carries the prefix "block ".',
            ),
        })
        .describe('One instruction or term with its published source.'),
    )
    .optional()
    .describe(
      'ICD-10-CM tabular instructions when includeNotes is true and the index supplies them. Includes ancestor instructions, with inclusion terms only for the requested code.',
    ),
  parent: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Immediate parent code, always one medcode_get_code decodes (present only when includeHierarchy is true): an ICD-10-CM code padded with the placeholder X names the nearest code above the padding (`S82.66XA` → `S82.66`), and a complete ICD-10-PCS code names its three-character table row (`0DTJ4ZZ` → `0DT`). Null at a root — an ICD-10-CM category, a HCPCS range bucket, an ICD-10-PCS table row — and for RxNorm.',
    ),
  children: z
    .array(DecodedCodeSchema)
    .optional()
    .describe(
      'Immediate child codes (present only when includeHierarchy is true). For an ICD-10-PCS table row, the complete codes that begin with it.',
    ),
  childrenTruncated: z
    .boolean()
    .optional()
    .describe(
      'True when the code has more immediate children than `children` carries (present only when includeHierarchy is true). Retrieve all pages with medcode_map_codes (children) or medcode_browse_hierarchy, passing the code and its system.',
    ),
  source: z
    .string()
    .optional()
    .describe(
      'Resolution provenance when the input was not a direct code: "NDC" when an NDC was decoded to its RxNorm product via the NDC↔RxNorm map. Omitted for direct code lookups.',
    ),
  alsoInSystems: z
    .array(z.string())
    .optional()
    .describe(
      'Other bundled systems holding this same code string, present only when there is at least one. The result above is the system this code resolved in; the code is a DIFFERENT code in each system listed here — "B00" is the ICD-10-CM category "Herpesviral [herpes simplex] infections" and also the ICD-10-PCS table row "Imaging, Central Nervous System, Plain Radiography". Re-call with `system` set to one of these values to decode it there.',
    ),
}).describe('A decoded code, optionally with its parent/children and resolution source.');

/** A code that did not resolve, with a per-code reason. */
const NotFoundCodeSchema = z
  .object({
    code: z
      .string()
      .describe(
        `The input code that could not be resolved, as sent — trimmed when its padding alone carries it past ${ECHO_MAX_CHARS} characters, and its first ${ECHO_MAX_CHARS} trimmed characters and "…" when it is longer than that once trimmed.`,
      ),
    reason: z
      .string()
      .describe(
        'Reason for each unresolved input, including recorded retirement, incomplete prefixes, explicit-system conflicts, ambiguous systems, possible CPT or CDT, ICD-9-CM spellings or possible V codes, PCS sections, unmapped or forced-system NDCs and overlong identifiers.',
      ),
    replacedBy: z
      .array(z.string())
      .optional()
      .describe(
        'Direct historical replacements in code order, including unavailable targets. Verify current status before use.',
      ),
    candidateSystems: z
      .array(z.string())
      .optional()
      .describe(
        'When ambiguous, the systems whose shape/content the code matched — re-call with one as `system`.',
      ),
  })
  .describe('An input code that did not resolve, with the reason it failed.');

type FoundCode = z.infer<typeof FoundCodeSchema>;
type NotFoundCode = z.infer<typeof NotFoundCodeSchema>;

/** A found code's content[] block — everything format() writes for it. */
function renderFound(c: FoundCode): string {
  const lines = renderCodeBlock(c);
  lines.push(renderHcpcsDates(c));
  if (c.notes) {
    lines.push(`**Tabular notes (${c.notes.length}):**`);
    for (const note of c.notes)
      lines.push(`- ${note.type} (from ${literal(note.from)}): ${literal(note.text)}`);
  }
  if (c.source) lines.push(`**Resolved via:** ${c.source}`);
  // A text-only client has no structuredContent to read alsoInSystems from,
  // and without this line the one meaning it was handed reads as the only one.
  if (c.alsoInSystems?.length)
    lines.push(
      `**Also in:** ${c.alsoInSystems.join(', ')} — the same code string is a different code there; re-call with that \`system\` to decode it.`,
    );
  // Each hierarchy field renders on presence, not on truthiness: an empty child
  // list and a `childrenTruncated: false` are facts the caller asked for, and
  // gating them on content would render them exactly like the absent hierarchy
  // of a plain lookup. Presence is the only signal that separates "hierarchy
  // requested, child set empty and complete" from "hierarchy not requested".
  if (c.parent !== undefined)
    lines.push(`**Parent:** ${c.parent === null ? '(none — root)' : literal(c.parent)}`);
  if (c.children !== undefined) {
    lines.push(`**Children (${c.children.length}):**`);
    for (const child of c.children) lines.push(renderCodeLine(child, renderHcpcsDates(child)));
  }
  if (c.childrenTruncated !== undefined) {
    // Name the system for PCS table rows such as B00 that also name a CM category.
    const retrieve =
      c.system === 'ICD10PCS'
        ? 'medcode_map_codes (direction children, system ICD10PCS)'
        : 'medcode_browse_hierarchy or medcode_map_codes (children)';
    lines.push(
      c.childrenTruncated
        ? `_More children exist beyond those shown — retrieve them with ${retrieve}._`
        : '_Complete: no further children exist beyond those listed._',
    );
  }
  return lines.join('\n');
}

/** A miss's line in the Not found section. */
function renderNotFound(n: NotFoundCode): string {
  const cands = n.candidateSystems?.length ? ` [${n.candidateSystems.join(', ')}]` : '';
  const links = n.replacedBy ? ` Replaced by: ${n.replacedBy.map(literal).join(', ')}` : '';
  return `- **${literal(n.code)}**: ${literal(n.reason)}${cands}${links}`;
}

export const getCodeTool = tool('medcode_get_code', {
  title: 'Get Medical Code',
  description: `Decode 1–50 US medical codes in request order across ICD-10-CM diagnoses, ICD-10-PCS inpatient procedures, HCPCS Level II procedures and modifiers, and RxNorm drugs. Omit system to auto-detect mixed values and decode a National Drug Code directly to a product (source NDC). Accepts 4-4-2, 5-3-2, 5-4-1 or 5-4-2 segments, or 10/11 bare digits. An NDC label and typographic dashes are accepted. Other segment widths do not resolve. Dotted A01.00 favors ICD-10-CM. Each result names its system for chaining, with alsoInSystems for other holders. Set includeHierarchy to attach the parent and immediate children. When childrenTruncated, page with medcode_map_codes children or medcode_browse_hierarchy in that system. PCS table rows lead to complete codes. Set includeNotes for attributed ICD-10-CM tabular instructions. A partial result separates found and notFound, with reasons and any known direct replacements. When nothing resolves, ambiguous_system lists candidateSystems if every input is ambiguous, otherwise no_codes_found explains the misses. Auto-detected possible ICD-9-CM V codes such as V77.6 carry guidance. Dotted ICD-9-CM numbers (250.00, 00.1) and external causes (E880.9) never resolve. An ICD10PCS section such as 0 is a browse axis. Misses can identify possible CPT or CDT codes, incomplete prefixes and unmapped NDCs. Check notices for expired releases.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  sourceUrl: SOURCE_URL,

  inputAliases: { code: 'codes' },

  input: z.object({
    codes: z
      .array(
        nonBlankString('Each code').describe(
          `A single code to decode (with or without dots), an RXCUI, or an NDC. Must not be blank or whitespace-only. A value longer than ${ECHO_MAX_CHARS} characters once trimmed is longer than any bundled code, so it is not looked up and lands in notFound.`,
        ),
      )
      .min(1)
      .max(50)
      .describe(
        'Codes to decode (1–50). Mixed systems are fine — each is detected independently. An NDC decodes to its RxNorm product: hyphenated as 4-4-2, 5-3-2, 5-4-1, or 5-4-2, or as bare 10/11 digits. An optional NDC label (NDC, NDC: or NDC#) and typographic hyphens are accepted.',
      ),
    system: systemSchema
      .optional()
      .describe(
        'Force every code to be looked up in this system, which also skips the NDC decode. Omit to auto-detect per code.',
      ),
    includeNotes: z
      .boolean()
      .default(false)
      .describe(
        'Attach ICD-10-CM tabular notes from each code and its ancestors, independently of includeHierarchy. These are source instructions, not a judgment about using codes together.',
      ),
    includeHierarchy: z
      .boolean()
      .default(false)
      .describe("When true, attach each found code's parent and immediate children."),
  }),

  output: z.object({
    found: z.array(FoundCodeSchema).describe('Successfully decoded codes, in request order.'),
    notFound: z
      .array(NotFoundCodeSchema)
      .describe('Codes that did not resolve, with per-code reasons.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Possible ICD-9-CM V codes, expired releases or unavailable tabular notes.'),
  },

  enrichmentTrailer: {
    notice: { render: (notice: string) => `> ${literal(notice)}` },
  },

  errors: [
    {
      reason: 'no_codes_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'None of the requested codes resolved — in any bundled system, or in the explicit `system` when one is given. The message names each code another bundled system holds and each code present in more than one system, with those systems, and each ICD-10-PCS section value, bare integer, value in ICD-9-CM form, possible ICD-9-CM V code, NDC, and value too long to be any code among the misses.',
      recovery:
        'Verify code formatting, or call medcode_search_codes with a description to find the right code.',
    },
    {
      reason: 'ambiguous_system',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Every requested code is present in more than one bundled system and no `system` was given; `candidateSystems` lists the union of those systems.',
      recovery: 'Re-call with an explicit system to disambiguate.',
    },
  ],

  handler(input, ctx) {
    const svc = getCodeIndexService();
    const decode = input.includeHierarchy
      ? (row: CodeRow) => svc.getByCodeWithHierarchy(row)
      : CodeIndexService.project;
    const found: FoundCode[] = [];
    const notFound: NotFoundCode[] = [];
    const explanations: string[] = [];
    const recoveries = new Set<string>();
    // Keep five-digit CPT candidates grouped in the all-miss response.
    const outOfScope: string[] = [];
    // NDCs a forced `system` kept from the NDC decode below.
    const forcedNdcs: string[] = [];
    // Well-formed NDCs — hyphenated, or bare 10/11 digits — no bundled drug maps to.
    const unmappedNdcs: string[] = [];
    // Codes a forced `system` missed that another bundled system holds, with the holders.
    const heldCodes: string[] = [];
    // ICD-10-PCS section values looked up as codes under ICD10PCS, with their meaning.
    const pcsSections: string[] = [];
    // Values in ICD-9-CM form that resolved nowhere — ICD-9-CM is not bundled.
    const icd9: string[] = [];
    const vHits: string[] = [];
    const vMisses: string[] = [];
    const vCodeNotice = (codes: string[]) =>
      `Possible ICD-9-CM V codes: ${codes.map(quoteValue).join(', ')}. ${V_CODE_NOTE}`;
    // Codes present in more than one bundled system, with those systems.
    const ambiguous: { code: string; systems: SystemId[] }[] = [];
    // Values too long to be any code once trimmed, never looked up.
    const overlong: string[] = [];

    /** Decode one input, adding its entries to `found` or `notFound`. */
    const decodeInto = (raw: string): void => {
      // Longer than any code, RXCUI, or NDC once trimmed: not looked up at all, and
      // echoed cut, with no second copy in the reason.
      if (isOverlong(raw)) {
        overlong.push(raw);
        notFound.push({ code: echoValue(raw), reason: overlongReason() });
        return;
      }
      // First-class offline NDC decode: an NDC (hyphenated, or bare 10/11-digit)
      // resolves to its RxNorm product via the NDC↔RxNorm map. Only when no
      // explicit `system` is forced — an explicit system means a direct lookup.
      if (!input.system) {
        const ndc = svc.getByNdc(raw);
        if (ndc.kind === 'found') {
          for (const row of ndc.rows) found.push({ ...decode(row), source: 'NDC' });
          return;
        }
        if (ndc.kind === 'no_match') {
          unmappedNdcs.push(raw.trim());
          notFound.push({ code: echoValue(raw), reason: unmappedNdcMessage(raw, ndc.ndc) });
          return;
        }
        // 'not_ndc' → fall through to the normal system-detection path below.
      }

      const result = svc.getByCode(raw, input.system);
      const possibleV = isPossibleIcd9cmVCode(
        raw,
        result.kind === 'found' ? result.row.system : undefined,
      );
      const vNote = possibleV ? ` ${V_CODE_NOTE}` : '';
      if (possibleV && result.kind !== 'found') vMisses.push(raw.trim());
      if (result.kind === 'not_found') {
        // An ICD-10-PCS section value, as medcode_browse_hierarchy lists it, passed
        // back as a code under ICD10PCS is named as the section it is.
        const section = input.system === 'ICD10PCS' ? svc.pcsSection(raw) : null;
        const sectionNote = section ? ` ${svc.pcsSectionNote(raw.trim())}` : '';
        if (section) pcsSections.push(`${quoteValue(raw.trim())} (${section})`);
        // A forced `system` can miss a code another bundled system holds — a real
        // code there, not an absent one — so that system is named, as check_code does.
        const holders = input.system ? svc.systemsHolding(raw) : [];
        if (input.system && holders.length > 0) {
          heldCodes.push(
            `${quoteValue(raw.trim())} (${holders.map((sys) => SYSTEM_LABELS[sys]).join(' and ')})`,
          );
          notFound.push({
            code: echoValue(raw),
            reason: `${noMatch(input.system, raw.trim())} — ${heldElsewhere(holders)} to decode it there.${sectionNote}${vNote}`,
          });
          return;
        }
        if (section) {
          notFound.push({
            code: echoValue(raw),
            reason: `${noMatch('ICD10PCS', raw.trim())} in the bundled release.${sectionNote}`,
          });
          return;
        }
        // Otherwise no bundled system holds the value. A well-formed NDC no bundled
        // drug maps to — bare 10/11 digits being a bare integer too — is named as
        // one, in the words ndc_to_rxcui gives it, never as a possible CPT code.
        const ndc = svc.ndcReading(raw);
        if (ndc?.kind === 'unmapped') {
          unmappedNdcs.push(raw.trim());
          notFound.push({ code: echoValue(raw), reason: unmappedNdcMessage(raw, ndc.normalized) });
          return;
        }
        // DB membership (not the shape) found the code in no bundled system; the
        // shape list is a hint about what the value looks like, never the reason it
        // failed.
        const shapes = svc.detectSystem(raw);
        const reason =
          shapes.length === 0
            ? `${quoteValue(raw)} is not present in any bundled code system, and matches no bundled code shape.`
            : `${quoteValue(raw)} is not present in the bundled release (matched shape: ${shapes.join(', ')}).`;
        // A forced `system` skips the NDC decode, so an NDC it would have decoded is
        // named as one rather than as a possible CPT code.
        if (ndc?.kind === 'mapped') {
          forcedNdcs.push(raw.trim());
          notFound.push({ code: echoValue(raw), reason: `${reason} ${FORCED_NDC_NOTE}` });
          return;
        }
        // No bundled system writes a code in ICD-9-CM form, so one is named as that
        // unbundled system's.
        if (isIcd9cmForm(raw)) {
          icd9.push(raw.trim());
          notFound.push({ code: echoValue(raw), reason: `${reason} ${ICD9CM_NOTE}` });
          return;
        }
        const detail = svc.explainCodeMiss(raw.trim(), input.system);
        if (detail?.kind === 'cpt' && isRxcuiForm(raw) && /^\d{5}$/.test(storageCode(raw))) {
          outOfScope.push(raw.trim());
          notFound.push({ code: echoValue(raw), reason: `${reason} ${svc.outOfScopeNote()}` });
          return;
        }
        if (detail) {
          explanations.push(detail.message);
          if (detail.recovery) recoveries.add(detail.recovery);
        }
        notFound.push({
          code: echoValue(raw),
          reason: `${detail?.message ?? reason}${vNote}`,
          ...(detail?.kind === 'history' && detail.replacedBy
            ? { replacedBy: detail.replacedBy }
            : {}),
        });
      } else if (result.kind === 'ambiguous') {
        ambiguous.push({ code: raw.trim(), systems: result.systems });
        notFound.push({
          code: echoValue(raw),
          reason: `${quoteValue(raw)} matches multiple systems — re-call with an explicit system to disambiguate.${vNote}`,
          candidateSystems: result.systems,
        });
      } else {
        if (possibleV && !input.system) vHits.push(raw.trim());
        found.push({
          ...decode(result.row),
          ...(input.includeNotes && result.row.system === 'ICD10CM'
            ? { notes: svc.notesFor(result.row.code) }
            : {}),
          ...(result.alsoIn.length > 0 ? { alsoInSystems: result.alsoIn } : {}),
        });
      }
    };

    for (const raw of input.codes) decodeInto(raw);

    const expiry = svc.releaseNotice(
      input.system ? [input.system] : notFound.length ? undefined : found.map((row) => row.system),
    );
    if (expiry) {
      for (const miss of notFound) miss.reason = `${miss.reason} ${expiry}`;
    }

    ctx.log.info('Decoded codes', {
      requested: input.codes.length,
      found: found.length,
      notFound: notFound.length,
    });

    if (found.length === 0) {
      const vNote = vMisses.length ? ` ${vCodeNotice(vMisses)}` : '';
      const ambiguousList = ambiguous
        .map(({ code, systems }) => `${quoteValue(code)} (${systems.join(', ')})`)
        .join(', ');
      // Every code failed on ambiguity alone, so one re-call with a `system` from
      // the union — which applies to every code — resolves the batch, as the sibling
      // tools' ambiguous_system recovers.
      if (ambiguous.length === input.codes.length) {
        throw ctx.fail(
          'ambiguous_system',
          `Every requested code exists in more than one bundled system: ${ambiguousList}.${vNote}`,
          {
            candidateSystems: SYSTEM_IDS.filter((sys) =>
              ambiguous.some(({ systems }) => systems.includes(sys)),
            ),
          },
        );
      }
      // The per-code reasons do not travel with this error, so the held-elsewhere,
      // ambiguity, section, out-of-scope, ICD-9-CM, and NDC notes do — naming their
      // inputs, since a batch can fail for mixed causes. Under a named `system`, only
      // that system was searched.
      const quoted = (codes: string[]) => codes.map(quoteValue).join(', ');
      const scope = input.system
        ? `${SYSTEM_LABELS[input.system]}, the system this call named`
        : 'any bundled system';
      const notes = [
        vNote,
        heldCodes.length > 0
          ? ` Codes another bundled system holds: ${heldCodes.join(', ')}. Re-call with that system to decode each one.`
          : '',
        ambiguous.length > 0
          ? ` Codes in more than one bundled system: ${ambiguousList}. Re-call with one of those as system to decode each one.`
          : '',
        pcsSections.length > 0
          ? ` ICD-10-PCS sections, not codes: ${pcsSections.join(', ')}. ${PCS_SECTION_GUIDANCE}`
          : '',
        ...explanations.map((message) => ` ${message}`),
        outOfScope.length > 0
          ? ` Bare integers with no match: ${quoted(outOfScope)}. ${svc.outOfScopeNote()}`
          : '',
        icd9.length > 0
          ? ` Values in ICD-9-CM form with no match: ${quoted(icd9)}. ${ICD9CM_NOTE}`
          : '',
        unmappedNdcs.length > 0
          ? ` NDCs in a valid format that no bundled drug maps to: ${quoted(unmappedNdcs)}. ${NDC_COVERAGE}`
          : '',
        forcedNdcs.length > 0
          ? ` National Drug Codes (NDC) looked up under an explicit system: ${quoted(forcedNdcs)}. Omit system to decode an NDC to its RxNorm product.`
          : '',
        overlong.length > 0
          ? ` Values longer than ${ECHO_MAX_CHARS} characters once trimmed, not looked up: ${quoted(overlong)}. No bundled code, RXCUI, or NDC is that long.`
          : '',
      ].join('');
      throw ctx.fail(
        'no_codes_found',
        [
          `None of the ${input.codes.length} requested code(s) resolved in ${scope}.${notes}`,
          expiry,
        ]
          .filter(Boolean)
          .join(' '),
        recoveries.size ? { recovery: { hint: [...recoveries].join(' ') } } : undefined,
      );
    }

    const notices = vHits.length ? [vCodeNotice(vHits)] : [];
    if (expiry) notices.push(expiry);
    if (input.includeNotes && found.some((c) => c.system === 'ICD10CM' && !c.notes)) {
      notices.push('ICD-10-CM tabular notes are unavailable in this index.');
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { found, notFound };
  },

  format: (result) => {
    const sections = result.found.map(renderFound);
    if (result.notFound.length > 0)
      sections.push(
        [`### Not found (${result.notFound.length})`, ...result.notFound.map(renderNotFound)].join(
          '\n',
        ),
      );
    return [{ type: 'text', text: sections.join('\n\n').trim() }];
  },
});
