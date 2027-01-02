/**
 * @fileoverview Shared schema helpers for the medcode_* tools: dates, nonblank
 * strings, and system label folding. Sits alongside _pagination.ts / _render.ts
 * as the common tool-definition glue.
 * @module mcp-server/tools/definitions/_schema
 */

import { z } from '@cyanheads/mcp-ts-core';

import { SYSTEM_IDS, SYSTEM_LABELS, type SystemId } from '@/services/code-index/types.js';

/** CMS HCPCS last-valid date as carried by the decode, search, and check tools. */
export const lastValidDateSchema = z.iso
  .date()
  .nullable()
  .describe(
    'CMS HCPCS termination date, the last day the code may be used, in YYYY-MM-DD (HCPCS only). Null when no date is on record or for ICD-10 and RxNorm.',
  );

/** The code's own dates, independent of the overall release window. */
export const hcpcsCodeDates = {
  addedDate: z.iso
    .date()
    .nullable()
    .describe(
      'First valid date (YYYY-MM-DD) from HCPCS or an ICD-10 FY2017+ (October 1, 2016 onward) conversion-table addition or midyear update. Null for FY2016 baseline codes, RxNorm, or undated rows.',
    ),
  lastValidDate: lastValidDateSchema,
};

/**
 * A system token compared the way callers vary it: case-insensitive, ASCII
 * hyphen, Unicode dashes (U+2010–U+2015, U+2212), underscores, dots, and
 * whitespace stripped.
 */
function normalizeSystemToken(value: string): string {
  return value.toLowerCase().replace(/[-\u2010-\u2015\u2212_.\s]/g, '');
}

/**
 * Every bundled system's id and display label, normalized, mapped to the id —
 * so `ICD10CM`, `ICD-10-CM`, `ICD 10 CM`, `ICD–10–CM`, `ICD_10_CM`, and
 * `HCPCS Level II` all fold to their canonical `SystemId`. Derived strictly
 * from `SYSTEM_IDS` and `SYSTEM_LABELS` so a newly bundled system joins it.
 */
const SYSTEM_TOKENS: ReadonlyMap<string, SystemId> = new Map(
  SYSTEM_IDS.flatMap((id) => [
    [normalizeSystemToken(id), id],
    [normalizeSystemToken(SYSTEM_LABELS[id]), id],
  ]),
);

/**
 * Resolve a caller-supplied system id or display label (`ICD-10-CM`,
 * `ICD-10-PCS`, `HCPCS Level II`, `RxNorm`, and case/separator variants) to its
 * canonical `SystemId`, or `undefined` when it names no bundled system.
 */
export function resolveSystemToken(value: string): SystemId | undefined {
  return SYSTEM_TOKENS.get(normalizeSystemToken(value));
}

/**
 * Shared `system` input schema across all five system-taking tools. Folds
 * display labels and case/padded/separator variants to canonical `SystemId`
 * ahead of `z.enum(SYSTEM_IDS)`, passing unmatched and non-string values
 * through untouched so canonical enum rejections and `readOnlyHint: true`
 * blank/null omission stay intact. Place `.describe(...)` outside this schema
 * (or after `.optional()`) so `lint:mcp` `describe-on-fields` sees it.
 */
export const systemSchema = z.preprocess(
  (value) => (typeof value === 'string' ? (resolveSystemToken(value) ?? value) : value),
  z.enum(SYSTEM_IDS),
);

/**
 * A required string that must carry non-whitespace content. `.min(1)` alone lets a
 * whitespace-only value through — it then trims to `""` at the service edge, where
 * the worst case is a `LIKE '%%'` drug-name lookup that matches everything. The
 * `.refine()` rejects it at the Zod boundary — the MCP SDK parses the tool input
 * schema and throws `InvalidParams` before any handler runs.
 *
 * The refinement predicate is intentionally absent from the advertised JSON Schema
 * — Zod's `toJSONSchema()` omits `.refine()` rather than failing — so the caller's
 * `.describe()` must state the non-blank requirement in prose for the schema to
 * carry it. `fieldLabel` names the field in the rejection message so the error is
 * actionable.
 */
export function nonBlankString(fieldLabel: string) {
  return z
    .string()
    .min(1)
    .refine((s) => s.trim().length > 0, {
      message: `${fieldLabel} must not be blank or whitespace-only.`,
    });
}
