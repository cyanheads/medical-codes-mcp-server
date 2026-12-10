/**
 * @fileoverview medcode_search_codes — find codes whose official descriptions
 * match a described concept, via full-text search over the bundled index.
 * Filter by system, billable status, and chapter. The reverse of
 * medcode_get_code: you have a clinical description and need the code.
 * @module mcp-server/tools/definitions/search-codes.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { getCodeIndexService, MAX_QUERY_TERMS } from '@/services/code-index/code-index-service.js';
import { ECHO_MAX_CHARS, echoValue, quoteValue } from '@/services/code-index/echo.js';
import { SYSTEM_IDS, SYSTEM_LABELS, SYSTEM_TRAITS } from '@/services/code-index/types.js';
import { encodeNextCursor, resolvePage } from './_pagination.js';
import { literal, renderCodeLine, renderHcpcsDates } from './_render.js';
import { hcpcsCodeDates, nonBlankString } from './_schema.js';

const SOURCE_URL =
  'https://github.com/cyanheads/medical-codes-mcp-server/blob/main/src/mcp-server/tools/definitions/search-codes.tool.ts';

const MAX_TERMS = MAX_QUERY_TERMS.toLocaleString('en-US');

export const searchCodesTool = tool('medcode_search_codes', {
  title: 'Search Medical Codes',
  description:
    'Find US medical codes whose official descriptions match a described concept, via full-text search over the bundled index. Every search term must appear — matched first as a token prefix, then as a substring so inflected and compound forms are also found (a "neuropathy" search surfaces "mononeuropathy"/"polyneuropathy" siblings too, not only a standalone "neuropathy" token). An RxNorm concept matches on its drug name alone, never its term type (SBD, IN, …) — narrow by type with `chapter`. Filter by `system` (ICD10CM/ICD10PCS/HCPCS/RXNORM), `billableOnly` to exclude headers/categories and terminated HCPCS codes, and `chapter`. Use when you have a clinical description and need the code — the reverse of medcode_get_code. Results echo the resolved system per row for chaining, rank exact prefix matches ahead of substring-only matches with a deterministic tie-break, and disclose truncation with a `nextCursor`: pass it back as `cursor` to page through the full ranked set.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  sourceUrl: SOURCE_URL,

  input: z.object({
    query: nonBlankString('query').describe(
      `Clinical description to match, e.g. "type 2 diabetes with neuropathy". Must not be blank or whitespace-only. A search applies at most its first ${MAX_TERMS} distinct terms (a repeated term counts once); past that, \`notice\` says how many distinct terms the query carried and that the rest were not applied.`,
    ),
    system: z
      .enum(SYSTEM_IDS)
      .optional()
      .describe('Restrict results to one system. Omit to search all bundled systems.'),
    billableOnly: z
      .boolean()
      .default(false)
      .describe(
        'When true, return only billable leaf codes (exclude headers/categories and HCPCS codes whose last valid date has passed). RxNorm has no billing concept, so this excludes every RxNorm concept.',
      ),
    chapter: z
      .string()
      .optional()
      .describe(
        `Restrict to a chapter/range bucket (the value from a code's \`chapter\` field). Case-insensitive: surrounding whitespace is trimmed and the value is upper-cased to match how chapters are stored, and \`appliedFilters.chapter\` echoes the upper-cased value that actually ran, cut to its first ${ECHO_MAX_CHARS} characters and "…" past that length. A blank or whitespace-only value carries no filtering intent and is treated as omitted, which the response discloses as \`appliedFilters.chapter: null\`.`,
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Max codes per page. Defaults to the server's MEDCODE_MAX_RESULTS (50), ceiling 200.",
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Opaque continuation token from a previous response's `nextCursor`, to fetch the next page of the same ranked result set. Omit for the first page.",
      ),
  }),

  output: z.object({
    codes: z
      .array(
        z
          .object({
            system: z.string().describe('The system the code belongs to, echoed for chaining.'),
            code: z.string().describe('The code in display form (ICD-10-CM carries the dot).'),
            description: z
              .string()
              .nullable()
              .describe(
                'Official long description (falls back to short when no long form exists).',
              ),
            shortDescription: z
              .string()
              .nullable()
              .describe(
                'Official short description, or null when none is on record. Always null for RxNorm, which publishes a single name.',
              ),
            billable: z
              .boolean()
              .nullable()
              .describe(
                'True when the code is a billable leaf. False for headers/categories, non-billable codes, and HCPCS codes whose last valid date has passed. Null when the system has no billing concept (RxNorm).',
              ),
            ...hcpcsCodeDates,
            header: z.boolean().describe('True when the code is a non-billable category/header.'),
            chapter: z
              .string()
              .nullable()
              .describe(
                'Chapter/range bucket, or null. For RxNorm, the concept term type (IN, PIN, MIN, BN, SCD, SBD, GPCK, BPCK).',
              ),
          })
          .describe('A code matching the search query.'),
      )
      .describe('Matching codes, ranked by full-text relevance.'),
  }),

  enrichment: {
    effectiveQuery: z.string().describe('The query as the server parsed it for matching.'),
    appliedFilters: z
      .object({
        system: z.string().nullable().describe('System filter applied, or null.'),
        billableOnly: z.boolean().describe('Whether the billable-only filter was applied.'),
        chapter: z
          .string()
          .nullable()
          .describe(
            `Chapter filter applied, or null — its first ${ECHO_MAX_CHARS} characters and "…" when it is longer than that, though the whole value ran.`,
          ),
      })
      .describe('Filters the server applied to the search.'),
    truncated: z.boolean().describe('True when more matches exist beyond this page.'),
    shown: z.number().describe('Number of codes returned on this page.'),
    cap: z.number().describe('The page size that was applied.'),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Opaque token to pass back as `cursor` for the next page. Present only when more matches exist beyond this page.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance whenever a page returns no codes, naming which cause applies: nothing matched — it echoes the query and suggests how to broaden, or names \`billableOnly\` as the cause when the searched system has no billing concept — or the \`cursor\` starts past the last page of a query that does match. When the query carried more than ${MAX_TERMS} distinct terms, it leads with that limit and says the terms past it were not applied.`,
      ),
  },

  enrichmentTrailer: {
    // structuredContent carries the notice as written; content[] reads it back the same.
    notice: { render: (notice: string) => `> ${literal(notice)}` },
    appliedFilters: {
      render: (f: { system: string | null; billableOnly: boolean; chapter: string | null }) =>
        `**Filters:** system=${f.system ?? 'any'}, billableOnly=${f.billableOnly}, chapter=${f.chapter === null ? 'any' : literal(f.chapter)}`,
    },
  },

  handler(input, ctx) {
    const page = resolvePage(input.cursor, input.limit);
    // One normalization feeds BOTH the SQL predicate and the echoed appliedFilters,
    // so the filter that ran and the filter that is reported cannot diverge. Blank
    // is omitted rather than rejected: `chapter` is an optional filter, so a value
    // with no content states no filtering intent, and dropping it is disclosed by
    // the echoed `chapter: null` — unlike `node`, where a normalized-away value
    // would silently change which subtree was walked. Upper-casing joins the trim
    // for the same reason `storageCode` upper-cases a code before comparison: the
    // predicate is an exact `chapter = ?`, and every stored chapter is derived at
    // build time from an upper-case code character or an RxNorm term type — so a
    // lower-cased chapter matches nothing and zero-hits a valid search in silence.
    const chapter = input.chapter?.trim().toUpperCase() || undefined;
    const svc = getCodeIndexService();
    const filters = {
      ...(input.system && { system: input.system }),
      billableOnly: input.billableOnly,
      ...(chapter && { chapter }),
    };
    const { codes, hasMore, unappliedTerms } = svc.searchFts(input.query, {
      ...filters,
      offset: page.offset,
      limit: page.limit,
    });

    ctx.enrich({
      effectiveQuery: input.query.trim(),
      appliedFilters: {
        system: input.system ?? null,
        billableOnly: input.billableOnly,
        // The whole chapter ran; the echo is bounded like every other caller value.
        chapter: chapter === undefined ? null : echoValue(chapter),
      },
    });

    ctx.enrich({ truncated: hasMore, shown: codes.length, cap: page.limit });
    if (hasMore) ctx.enrich({ nextCursor: encodeNextCursor(page) });

    // The notice is one field, so the term-limit disclosure leads any other notice.
    const clamped = unappliedTerms
      ? `A search applies at most ${MAX_TERMS} distinct terms: the first ${MAX_TERMS} of this query’s ${(MAX_QUERY_TERMS + unappliedTerms).toLocaleString('en-US')} were applied, and the rest were not.`
      : undefined;

    if (codes.length === 0) {
      // An empty page past the first has two causes the notice must not conflate: a
      // query that matches nothing, or a cursor past the last page of one that does.
      // The query's first page tells them apart.
      const pastEnd =
        page.offset > 0 && svc.searchFts(input.query, { ...filters, limit: 1 }).codes.length > 0;
      const { system } = input;
      const inSystem = system ? ` in ${system}` : '';
      // billableOnly against a system with no billing concept empties the search by
      // construction — broader terms cannot help, so name the filter as the cause.
      const empty = pastEnd
        ? `${quoteValue(input.query.trim())} matches codes${inSystem}, but this page starts past the last result. Re-call without a cursor to start from the first page.`
        : input.billableOnly && system && !SYSTEM_TRAITS[system].billing
          ? `${SYSTEM_LABELS[system]} has no billing concept, so billableOnly excludes every ${SYSTEM_LABELS[system]} concept. Drop billableOnly to search ${system}.`
          : `No codes matched ${quoteValue(input.query.trim())}${inSystem}. Broaden the terms, drop the filters, or try clinical synonyms.`;
      ctx.enrich.notice(clamped ? `${clamped} ${empty}` : empty);
      ctx.log.info(pastEnd ? 'Search page past the last result' : 'Search returned no matches', {
        query: echoValue(input.query),
      });
      return { codes };
    }
    if (clamped) ctx.enrich.notice(clamped);

    ctx.log.info('Search completed', { query: echoValue(input.query), count: codes.length });
    return { codes };
  },

  format: (result) => {
    if (result.codes.length === 0) {
      // True of both empty causes; the notice in the trailer names which one applies.
      return [{ type: 'text', text: 'No codes on this page.' }];
    }
    const lines: string[] = [`## ${result.codes.length} matching code(s)`, ''];
    for (const code of result.codes) lines.push(renderCodeLine(code, renderHcpcsDates(code)));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
