/**
 * @fileoverview medcode_check_code — validate whether a code exists, is current,
 * and is billable in the active release. Returns a discriminated status with a
 * why-not for non-billable or terminated codes. Validity vs. existence is split:
 * a non-billable or terminated code is a SUCCESS result with a whyNot (the
 * recovery detail a coder needs), not an error. A current RxNorm concept is
 * `valid` with `billable: null` — RxNorm has no billing concept. Only a code
 * absent from the named system, or from every bundled system, is an
 * `unknown_code` failure, and a National Drug Code that lands there recovers to
 * the tools that decode it.
 * @module mcp-server/tools/definitions/check-code.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

import {
  getCodeIndexService,
  V_CODE_NOTE,
  withVCodeGuidance,
} from '@/services/code-index/code-index-service.js';
import { isPossibleIcd9cmVCode } from '@/services/code-index/detect.js';
import {
  ECHO_MAX_CHARS,
  isOverlong,
  overlongMessage,
  quoteValue,
} from '@/services/code-index/echo.js';
import { SYSTEM_IDS, SYSTEM_LABELS, SYSTEM_TRAITS } from '@/services/code-index/types.js';
import { literal } from './_render.js';
import { lastValidDateSchema, nonBlankString } from './_schema.js';

const SOURCE_URL =
  'https://github.com/cyanheads/medical-codes-mcp-server/blob/main/src/mcp-server/tools/definitions/check-code.tool.ts';

/**
 * Recovery for an `unknown_code` whose value is a National Drug Code. It replaces
 * the contract's generic hint, which points at a description search — the wrong
 * next step for a package identifier the other tools decode directly.
 */
const NDC_RECOVERY =
  'Decode the NDC to its RxNorm product with medcode_get_code, or crosswalk it with medcode_map_codes (direction ndc_to_rxcui); the resulting RXCUI can be checked here.';

export const checkCodeTool = tool('medcode_check_code', {
  title: 'Check Medical Code',
  description:
    'Check a US medical code against its bundled release on the current UTC date. Returns valid_billable, valid_not_billable, valid_header, valid or terminated with the release window and a whyNot for non-billable and terminated codes. Known future codes and HCPCS modifiers cannot be billed alone. A procedure stays billable through its last valid date. whyNot names a scheduled end or a scheduled change to a header. A current RxNorm concept is valid with billable null. Known retired ICD-10 codes and RXCUIs return terminated with direct replacements where recorded (a five-digit RXCUI only with system RXNORM, since CPT uses that shape). These are historical links, not claim recommendations. Check the notice for expired data. Omit system to auto-detect or supply it to disambiguate. Dotted A01.00 favors ICD-10-CM. alsoInSystems names other holders. Possible ICD-9-CM V codes such as V77.6 carry a notice on auto-detection. Dotted ICD-9-CM numbers (250.00, 00.1) and external causes (E880.9) never resolve. A PCS section such as 0 under ICD10PCS is a section, not a code. An unknown_code error distinguishes incomplete codes, NDCs, likely CPT or CDT formats, codes another system holds and unmatched shapes when recognized.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  sourceUrl: SOURCE_URL,

  input: z.object({
    code: nonBlankString('code').describe(
      `The code to validate, with or without dots. Must not be blank or whitespace-only. A value longer than ${ECHO_MAX_CHARS} characters once trimmed is longer than any bundled code, so it is not looked up and fails with unknown_code, which echoes its first ${ECHO_MAX_CHARS} trimmed characters and "…" with its length.`,
    ),
    system: z
      .enum(SYSTEM_IDS)
      .optional()
      .describe("Force the lookup into this system. Omit to auto-detect from the code's shape."),
  }),

  output: z.object({
    system: z.string().describe('The system the code was resolved in, echoed for chaining.'),
    code: z.string().describe('The code in display form (ICD-10-CM carries the dot).'),
    status: z
      .enum(['valid_billable', 'valid_not_billable', 'valid_header', 'valid', 'terminated'])
      .describe(
        'valid_billable means billable in the indexed data. valid_header requires a more specific code. valid_not_billable includes future codes and modifiers. valid is a current RxNorm concept. terminated indicates a past last-valid date or recorded retirement.',
      ),
    billable: z
      .boolean()
      .nullable()
      .describe(
        'True only for valid_billable. Null for RxNorm, which has no billing concept, including retired concepts.',
      ),
    lastValidDate: lastValidDateSchema,
    releaseId: z
      .string()
      .nullable()
      .describe('Release that supplied the verdict, or null when unavailable.'),
    effectiveStart: z.iso
      .date()
      .nullable()
      .describe('First day covered by this release, or null for an undated snapshot.'),
    effectiveEnd: z.iso
      .date()
      .nullable()
      .describe('Last day covered by this release, or null when unspecified.'),
    replacedBy: z
      .array(z.string())
      .optional()
      .describe(
        'Direct historical replacements in code order, including unavailable targets. Verify current status before use.',
      ),
    whyNot: z
      .string()
      .nullable()
      .describe(
        'Explanation for non-billable/terminated statuses. On valid_billable, null unless the code is scheduled to end or to become a header, when it names the date. Null when valid.',
      ),
    alsoInSystems: z
      .array(z.string())
      .optional()
      .describe(
        'Other bundled systems holding this same code string, present only when there is at least one. The verdict above is for the system this code resolved in; the code is a DIFFERENT code in each system listed here, with its own billability — "B00" is the ICD-10-CM category "Herpesviral [herpes simplex] infections" and also the ICD-10-PCS table row "Imaging, Central Nervous System, Plain Radiography". Re-call with `system` set to one of these values to validate it there.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Guidance for possible ICD-9-CM V codes and expired releases.'),
  },

  enrichmentTrailer: {
    notice: { render: (notice: string) => `> ${literal(notice)}` },
  },

  errors: [
    {
      reason: 'unknown_code',
      code: JsonRpcErrorCode.NotFound,
      when: 'The code does not exist in the named system, or with no `system` in any bundled system.',
      recovery: 'Check the code, or search by description with medcode_search_codes.',
    },
    {
      reason: 'ambiguous_system',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The code is present in more than one bundled system and no `system` was given.',
      recovery: 'Re-call with an explicit system to disambiguate.',
    },
  ],

  handler(input, ctx) {
    // Longer than any code, RXCUI, or NDC once trimmed: a miss without a lookup.
    const svc = getCodeIndexService();
    const missMessage = (reason: string) =>
      [reason, svc.releaseNotice(input.system ? [input.system] : undefined)]
        .filter(Boolean)
        .join(' ');
    if (isOverlong(input.code))
      throw ctx.fail('unknown_code', missMessage(overlongMessage(input.code)));
    const outcome = svc.checkCode(input.code, input.system);

    if (outcome.kind === 'ambiguous') {
      throw ctx.fail(
        'ambiguous_system',
        withVCodeGuidance(
          `${quoteValue(input.code.trim())} exists in multiple systems: ${outcome.systems.join(', ')}.`,
          input.code,
        ),
        { candidateSystems: outcome.systems },
      );
    }

    const r = outcome.result;
    if (r.status === 'unknown') {
      throw ctx.fail(
        'unknown_code',
        missMessage(r.whyNot ?? `Unknown code ${quoteValue(input.code.trim())}.`),
        r.ndc
          ? { recovery: { hint: NDC_RECOVERY } }
          : r.recovery
            ? { recovery: { hint: r.recovery } }
            : undefined,
      );
    }

    const release = svc.listSystems().find((meta) => meta.system === r.system);
    const notice = [
      !input.system && isPossibleIcd9cmVCode(input.code, r.system) && V_CODE_NOTE,
      svc.releaseNotice([r.system]),
    ]
      .filter(Boolean)
      .join(' ');
    if (notice) ctx.enrich.notice(notice);
    ctx.log.info('Checked code', { code: r.code, system: r.system, status: r.status });
    return {
      system: r.system,
      code: r.code,
      status: r.status,
      releaseId: release?.releaseId ?? null,
      effectiveStart: release?.effectiveStart ?? null,
      effectiveEnd: release?.effectiveEnd ?? null,
      billable: SYSTEM_TRAITS[r.system].billing ? r.status === 'valid_billable' : null,
      ...(r.replacedBy ? { replacedBy: r.replacedBy } : {}),
      whyNot: r.whyNot ?? null,
      lastValidDate: r.lastValidDate,
      ...(r.alsoIn?.length ? { alsoInSystems: r.alsoIn } : {}),
    };
  },

  format: (result) => {
    const label =
      SYSTEM_LABELS[result.system as keyof typeof SYSTEM_LABELS] ?? literal(result.system);
    const verdict: Record<typeof result.status, string> = {
      valid_billable: '✅ Valid and billable',
      valid_not_billable: '⚠️ Valid but not billable',
      valid_header: '⚠️ Valid category/header — not billable',
      valid: '✅ Valid and current',
      terminated: '⛔ Terminated',
    };
    const billable =
      result.billable === null
        ? `n/a — ${label} has no billing concept`
        : result.billable
          ? 'Yes'
          : 'No';
    const lines = [
      `## ${literal(result.code)} — ${label}`,
      `**Status:** ${verdict[result.status]}`,
      `**Billable:** ${billable}`,
      `**lastValidDate:** ${result.lastValidDate ?? 'n/a'}`,
      `**Release:** ${literal(result.releaseId ?? 'unknown')} · ${result.effectiveStart ?? 'n/a'} → ${result.effectiveEnd ?? 'n/a'}`,
    ];
    if (result.whyNot) lines.push('', literal(result.whyNot));
    if (result.replacedBy)
      lines.push('', `**Replaced by:** ${result.replacedBy.map(literal).join(', ')}`);
    // The verdict is system-specific, so a text-only client must see that another
    // system holds the same string — otherwise this reads as the code's only status.
    if (result.alsoInSystems?.length)
      lines.push(
        '',
        `**Also in:** ${result.alsoInSystems.join(', ')} — the same code string is a different code there, with its own billability; re-call with that \`system\` to validate it.`,
      );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
