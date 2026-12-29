/**
 * @fileoverview medcode_browse_hierarchy — walk a code system's hierarchy
 * without a search term. Returns the children of a node, or the top-level
 * entries when no node is given. CM chapter and block ranges and PCS first
 * and second axes are browse nodes only. Later PCS prefixes list real codes.
 * @module mcp-server/tools/definitions/browse-hierarchy.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  getCodeIndexService,
  withVCodeGuidance,
} from '@/services/code-index/code-index-service.js';
import {
  ECHO_MAX_CHARS,
  echoValue,
  isOverlong,
  overlongMessage,
} from '@/services/code-index/echo.js';
import { ICD10PCS_CODE_LENGTH, storageCode } from '@/services/code-index/schema.js';
import { SYSTEM_IDS } from '@/services/code-index/types.js';
import { encodeNextCursor, resolvePage } from './_pagination.js';
import { literal, renderCodeLine, renderHcpcsDates, tableRow } from './_render.js';
import { hcpcsCodeDates, nonBlankString } from './_schema.js';

const SOURCE_URL =
  'https://github.com/cyanheads/medical-codes-mcp-server/blob/main/src/mcp-server/tools/definitions/browse-hierarchy.tool.ts';

const CodeNodeSchema = z
  .object({
    system: z.string().describe('The system the node belongs to.'),
    ...hcpcsCodeDates,
    code: z.string().describe('Child code or ICD-10-CM range. Pass it back as node to continue.'),
    range: z
      .enum(['chapter', 'block'])
      .optional()
      .describe(
        'Present only for an ICD-10-CM chapter or block. These browse-only ranges cannot be decoded as codes.',
      ),
    description: z.string().nullable().describe('Official long description, or null.'),
    shortDescription: z.string().nullable().describe('Official short description, or null.'),
    billable: z
      .boolean()
      .nullable()
      .describe(
        'True when the code is a billable leaf. False for headers/categories, non-billable codes, modifiers, future codes and codes past their last valid date. Null when the system has no billing concept.',
      ),
    header: z.boolean().describe('True when the code is a non-billable category/header.'),
    chapter: z
      .string()
      .nullable()
      .describe(
        'First letter for ICD-10-CM codes, section for ICD-10-PCS, HCPCS range bucket, or null.',
      ),
  })
  .describe('A child code or browse-only ICD-10-CM range.');

const AxisNodeSchema = z
  .object({
    position: z.number().describe('The 1-based character position in the ICD-10-PCS code.'),
    value: z.string().describe('The single-character axis value valid at this position.'),
    meaning: z.string().describe('What this axis value means at this position.'),
  })
  .describe('A valid ICD-10-PCS axis value at a given character position.');

export const browseHierarchyTool = tool('medcode_browse_hierarchy', {
  title: 'Browse Code Hierarchy',
  description:
    'Walk ICD-10-CM chapters, blocks, categories and codes, HCPCS range buckets and codes, or ICD-10-PCS sections, second axes, tables and complete codes. Omit node at the top level. For ICD-10-PCS, append each returned axis value to the current prefix (0 → 0D), then pass a table row (0DT) or longer prefix for matching complete codes. Pass nextCursor as cursor for the next page.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  sourceUrl: SOURCE_URL,

  input: z.object({
    system: z.enum(SYSTEM_IDS).describe('The code system to browse.'),
    node: z
      .union([
        z.literal(''),
        nonBlankString('node').describe('Code, ICD-10-CM range or ICD-10-PCS prefix to expand.'),
      ])
      .optional()
      .describe(
        `A node to expand — or omit / pass an empty string for the top level. Pass a code, an ICD-10-CM chapter or block range, or an ICD-10-PCS prefix. Must not be blank or whitespace-only when provided. A node longer than ${ECHO_MAX_CHARS} characters once trimmed is longer than any bundled code, so it is not looked up and fails with unknown_node (RxNorm, which has no hierarchy, answers empty for any node); a miss or notice echoes at most its first ${ECHO_MAX_CHARS} trimmed characters and "…", with its length.`,
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe('Max entries per page. Defaults to MEDCODE_MAX_RESULTS (50), ceiling 200.'),
    cursor: z
      .string()
      .optional()
      .describe(
        "Opaque continuation token from a previous response's `nextCursor`, to fetch the next page of children/entries. Omit for the top of the list.",
      ),
  }),

  output: z.object({
    kind: z
      .enum(['codes', 'axes'])
      .describe(
        '"codes" for codes and ICD-10-CM ranges, "axes" for ICD-10-PCS sections and second-axis values.',
      ),
    codes: z
      .array(CodeNodeSchema)
      .describe('Child codes or ICD-10-CM ranges. Empty when kind is "axes".'),
    axes: z
      .array(AxisNodeSchema)
      .describe(
        'ICD-10-PCS sections or position-2 labels within a section. Empty when kind is "codes".',
      ),
  }),

  enrichment: {
    truncated: z.boolean().describe('True when more entries exist beyond this page.'),
    shown: z.number().describe('Number of entries returned on this page (codes or axes).'),
    cap: z.number().describe('The page size that was applied.'),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Opaque token to pass back as `cursor` for the next page. Present only when more entries exist beyond this page.',
      ),
    notice: z
      .string()
      .optional()
      .describe('Guidance for empty pages, expired releases or indexes missing tabular data.'),
  },

  enrichmentTrailer: {
    // structuredContent carries the notice as written; content[] reads it back the same.
    notice: { render: (notice: string) => `> ${literal(notice)}` },
  },

  errors: [
    {
      reason: 'unknown_node',
      code: JsonRpcErrorCode.NotFound,
      when: 'The node does not exist in the system. A miss on a possible ICD-9-CM V code gives search guidance. This error also covers a node written as an ICD-9-CM code (`E880.9`, `00.1`), which no bundled system holds — for ICD-10-PCS, also when it uses a character outside the axis alphabet or begins no bundled code.',
      recovery: 'Omit node to list top-level entries, or verify the node code.',
    },
  ],

  handler(input, ctx) {
    const page = resolvePage(input.cursor, input.limit);
    const svc = getCodeIndexService();
    const expiry = svc.releaseNotice([input.system]);
    const withExpiry = (message: string) => [message, expiry].filter(Boolean).join(' ');
    // A node longer than any code once trimmed names no node: a miss without a
    // lookup. RxNorm keeps its empty answer, since it has no hierarchy to look in.
    if (input.node && input.system !== 'RXNORM' && isOverlong(input.node)) {
      throw ctx.fail('unknown_node', withExpiry(overlongMessage(input.node)));
    }
    const result = svc.browse(input.system, input.node, page);
    // The node as the messages, notices, and log records below echo it. Only under
    // RxNorm, whose notice does not name it, can a node past the bound get here.
    const node = input.node === undefined ? null : echoValue(input.node);

    if (result.kind === 'unknown_node') {
      throw ctx.fail(
        'unknown_node',
        withExpiry(
          withVCodeGuidance(
            result.reason ?? `Node "${node}" does not exist in ${input.system}.`,
            input.node ?? '',
          ),
        ),
      );
    }

    const empty = result.kind === 'axes' ? !result.axes.length : !result.codes.length;
    if (empty && page.offset > 0) {
      const first = svc.browse(input.system, input.node, { offset: 0, limit: 1 });
      if (
        (first.kind === 'axes' && first.axes.length) ||
        (first.kind === 'codes' && first.codes.length)
      ) {
        ctx.enrich({ shown: 0, truncated: false, cap: page.limit });
        ctx.enrich.notice(
          withExpiry('This page starts past the last result. Omit cursor to start again.'),
        );
        return { kind: result.kind, codes: [], axes: [] };
      }
    }
    if (result.kind === 'axes') {
      ctx.enrich({ truncated: result.hasMore, shown: result.axes.length, cap: page.limit });
      if (result.hasMore) ctx.enrich({ nextCursor: encodeNextCursor(page) });
      if (result.axes.length === 0) {
        const partial = input.node ? storageCode(input.node) : '';
        ctx.enrich.notice(
          withExpiry(
            !input.node
              ? `No ICD-10-PCS sections are bundled in this release.`
              : partial.length >= ICD10PCS_CODE_LENGTH
                ? `"${node}" is a complete 7-character ICD-10-PCS code — it exists, but its 7 axes (section, body system, root operation, body part, approach, device, qualifier) are fully specified, so there is nothing deeper to browse. Decode it with medcode_get_code for its title, or map its parents with medcode_map_codes for the table row it belongs to; omit node to list the 17 sections.`
                : 'This index lacks ICD-10-PCS position-2 labels. Browse a known two-character prefix for tables or find one by description with medcode_search_codes. Browse the table or use medcode_map_codes (direction children, system ICD10PCS) for complete codes.',
          ),
        );
      } else if (expiry) ctx.enrich.notice(expiry);
      ctx.log.info('Browsed PCS axes', { node, count: result.axes.length });
      return { kind: 'axes' as const, codes: [], axes: result.axes };
    }

    ctx.enrich({ truncated: result.hasMore, shown: result.codes.length, cap: page.limit });
    if (result.hasMore) ctx.enrich({ nextCursor: encodeNextCursor(page) });
    if (result.legacy) {
      ctx.enrich.notice(
        withExpiry(
          'This index lacks ICD-10-CM chapter and block ranges. The top level lists categories.',
        ),
      );
    } else if (result.codes.length === 0) {
      ctx.enrich.notice(
        withExpiry(
          input.system === 'RXNORM' && !svc.hasRxNorm()
            ? 'RxNorm is not present in this build of the index — its drug crosswalks (RXCUI, NDC, ingredients, brands) need the RxNorm tables.'
            : input.system === 'RXNORM'
              ? 'RxNorm is a flat drug vocabulary with no prefix hierarchy to browse — find a drug with medcode_search_codes (by name) or medcode_get_code (by RXCUI/NDC), then crosswalk with medcode_map_codes.'
              : input.node
                ? `No children under "${node}" in ${input.system} — it may be a leaf code. ` +
                  'Omit node to list the top level, or browse a parent category.'
                : `${input.system} has no top-level entries to browse in this release.`,
        ),
      );
    } else if (expiry) ctx.enrich.notice(expiry);
    ctx.log.info('Browsed hierarchy', { node, count: result.codes.length });
    return { kind: 'codes' as const, codes: result.codes, axes: [] };
  },

  // Render both arrays unconditionally — one is always empty at runtime, but the
  // format-parity linter synthesizes a single sample with both populated, so each
  // branch's fields must be reachable in one pass (kind discrimination would hide
  // half of them from the linter).
  format: (result) => {
    const lines = [`## Browse result (${result.kind})`, ''];
    if (result.codes.length > 0 || result.kind === 'codes') {
      lines.push(
        `### ${result.codes.length} ${result.codes.some((c) => c.range) ? 'browse entries' : 'child code(s)'}`,
      );
      for (const c of result.codes) {
        const line = renderCodeLine(c, renderHcpcsDates(c));
        lines.push(c.range ? `${line} · ${c.range} range (browse only)` : line);
      }
    }
    if (result.axes.length > 0 || result.kind === 'axes') {
      lines.push(
        '### ICD-10-PCS axis values',
        '',
        '| Position | Value | Meaning |',
        '|---:|:---|:---|',
      );
      for (const a of result.axes) lines.push(tableRow([a.position, a.value, a.meaning]));
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
