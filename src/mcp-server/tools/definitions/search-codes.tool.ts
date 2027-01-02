/**
 * @fileoverview Search titles and direct ICD-10-CM inclusion terms, or list codes by date.
 * @module mcp-server/tools/definitions/search-codes.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  getCodeIndexService,
  type SearchHit,
  type SystemDateCoverage,
} from '@/services/code-index/code-index-service.js';
import { ECHO_MAX_CHARS, echoValue, isOverlong, quoteValue } from '@/services/code-index/echo.js';
import { storageCode } from '@/services/code-index/schema.js';
import { MAX_QUERY_TERMS, tokenizeQuery } from '@/services/code-index/search-query.js';
import { SYSTEM_LABELS, SYSTEM_TRAITS, type SystemId } from '@/services/code-index/types.js';
import { encodeNextCursor, resolvePage } from './_pagination.js';
import { literal, renderCodeLine, renderHcpcsDates } from './_render.js';
import { hcpcsCodeDates, nonBlankString, systemSchema } from './_schema.js';

const SOURCE_URL =
  'https://github.com/cyanheads/medical-codes-mcp-server/blob/main/src/mcp-server/tools/definitions/search-codes.tool.ts';

const MAX_TERMS = MAX_QUERY_TERMS.toLocaleString('en-US');

const dateBound = z
  .union([
    z.iso.date().describe('Calendar date in YYYY-MM-DD format.'),
    z.string().trim().length(0).describe('A blank date leaves this bound unset.'),
  ])
  .optional();

/** Name how many terms ran, and why it was under the limit when punctuated terms spent it. */
function termLimitNotice(query: string, unappliedTerms: number) {
  const total = tokenizeQuery(query).length;
  const applied = total - unappliedTerms;
  const why = applied < MAX_QUERY_TERMS ? ' Each word in a term counts, so 2.5 counts as two.' : '';
  return `A search applies at most ${MAX_TERMS} distinct terms: the first ${applied.toLocaleString('en-US')} of this query’s ${total.toLocaleString('en-US')} were applied, and the rest were not.${why}`;
}

const ADDED_DATES = 'addition dates (addedDate)';
const ENDED_DATES = 'termination dates (lastValidDate)';

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function systemSubject(list: readonly SystemId[]) {
  const plural = list.length > 1;
  return {
    names: joinList(list.map((s) => SYSTEM_LABELS[s])),
    doNot: plural ? 'do not' : 'does not',
    carry: plural ? 'carry' : 'carries',
    are: plural ? 'are' : 'is',
  };
}

/**
 * Explain an explicit-system search emptied by construction: `billableOnly` on a
 * system without billing, date filter(s) on a system without those dates, or both.
 */
function explicitSystemExclusionNotice(
  system: SystemId,
  lacksBilling: boolean,
  missingAdded: boolean,
  missingEnded: boolean,
): string | undefined {
  if (!lacksBilling && !missingAdded && !missingEnded) return;
  const label = SYSTEM_LABELS[system];
  const unit = system === 'RXNORM' ? 'concept' : 'code';
  if (lacksBilling && !missingAdded && !missingEnded) {
    return `${label} has no billing concept, so billableOnly excludes every ${label} concept. Drop billableOnly to search ${system}.`;
  }
  const filters: string[] = [];
  if (lacksBilling) filters.push('billableOnly');
  if (missingAdded) filters.push('addedSince');
  if (missingEnded) filters.push('endedSince');
  const filterList = joinList(filters);
  const missingDatePhrase =
    missingAdded && missingEnded
      ? `${ADDED_DATES} or ${ENDED_DATES}`
      : missingAdded
        ? ADDED_DATES
        : ENDED_DATES;
  const excludeVerb = filters.length === 1 ? 'excludes' : 'exclude';
  const reason = lacksBilling
    ? `${label} has no billing concept and does not carry ${missingDatePhrase}`
    : `${label} ${unit}s do not carry ${missingDatePhrase}`;
  return `${reason} in this index, so ${filterList} ${excludeVerb} every ${system} ${unit}. Drop ${filterList} to search ${system}.`;
}

/**
 * Disclose bundled systems excluded by date filters on a cross-system search.
 * Separates "all bundled systems lack a requested date" (empties the search by
 * construction) from partial exclusions appended to empty, non-empty and past-end pages.
 */
function crossSystemDateNotice(
  coverage: ReadonlyMap<SystemId, SystemDateCoverage>,
  bounds: { addedSince?: string; endedSince?: string },
): { allExcluded?: string; partialExcluded?: string } {
  if (!coverage.size || (!bounds.addedSince && !bounds.endedSince)) return {};
  const onlyAdded: SystemId[] = [];
  const onlyEnded: SystemId[] = [];
  const both: SystemId[] = [];
  for (const [system, cov] of coverage) {
    const noAdded = Boolean(bounds.addedSince) && !cov.addedDate;
    const noEnded = Boolean(bounds.endedSince) && !cov.lastValidDate;
    if (noAdded && noEnded) both.push(system);
    else if (noAdded) onlyAdded.push(system);
    else if (noEnded) onlyEnded.push(system);
  }
  if (!onlyAdded.length && !onlyEnded.length && !both.length) return {};

  const allLackingAdded =
    Boolean(bounds.addedSince) && onlyAdded.length + both.length === coverage.size;
  const allLackingEnded =
    Boolean(bounds.endedSince) && onlyEnded.length + both.length === coverage.size;
  if (allLackingAdded || allLackingEnded) {
    if (allLackingAdded && allLackingEnded) {
      return {
        allExcluded: `No bundled system in this index carries ${ADDED_DATES} or ${ENDED_DATES}, so addedSince and endedSince exclude every code. Drop addedSince and endedSince to search this index.`,
      };
    }
    const [missing, filter, extraMissing, extraFilter] = allLackingAdded
      ? [ADDED_DATES, 'addedSince', ENDED_DATES, 'endedSince']
      : [ENDED_DATES, 'endedSince', ADDED_DATES, 'addedSince'];
    const base = `No bundled system in this index carries ${missing}, so ${filter} excludes every code. Drop ${filter} to search this index.`;
    if (!both.length) return { allExcluded: base };
    const { names, doNot, are } = systemSubject(both);
    return {
      allExcluded: `${base} ${names} ${doNot} carry ${extraMissing} and ${are} also excluded by ${extraFilter}.`,
    };
  }

  const clauses: string[] = [];
  if (onlyAdded.length) {
    const { names, doNot, are } = systemSubject(onlyAdded);
    clauses.push(
      `${names} ${doNot} carry ${ADDED_DATES} in this index and ${are} excluded by addedSince`,
    );
  }
  if (onlyEnded.length) {
    const { names, doNot, are } = systemSubject(onlyEnded);
    const scope = clauses.length ? '' : ' in this index';
    clauses.push(
      `${names} ${doNot} carry ${ENDED_DATES}${scope} and ${are} excluded by endedSince`,
    );
  }
  if (both.length) {
    const { names, doNot, carry, are } = systemSubject(both);
    if (!clauses.length) {
      clauses.push(
        `${names} ${doNot} carry ${ADDED_DATES} or ${ENDED_DATES} in this index and ${are} excluded by addedSince and endedSince`,
      );
    } else {
      const neither =
        onlyAdded.length && onlyEnded.length
          ? 'neither'
          : onlyEnded.length
            ? `neither ${ADDED_DATES} nor termination dates`
            : `neither addition dates nor ${ENDED_DATES}`;
      clauses.push(`${names} ${carry} ${neither} and ${are} excluded by addedSince and endedSince`);
    }
  }
  return { partialExcluded: `${clauses.join('; ')}.` };
}

/**
 * Decode only whole inputs the same index actually holds. On a non-empty first
 * page, suppress the pointer when the pasted code (or mapped NDC's product) is
 * already among the returned rows or belongs only outside an explicit `system`
 * filter; empty pages still point across systems.
 */
function codeHint(query: string, codes: readonly SearchHit[] = [], system?: SystemId) {
  if (!query || isOverlong(query)) return;
  const svc = getCodeIndexService();
  const ndc = svc.getByNdc(query);
  if (ndc.kind === 'found') {
    if (system && !ndc.rows.some((target) => target.system === system)) return;
    if (
      ndc.rows.some((target) =>
        codes.some((row) => row.system === target.system && storageCode(row.code) === target.code),
      )
    ) {
      return;
    }
    return `${quoteValue(query)} is a mapped NDC. Use medcode_get_code and omit system to decode it.`;
  }
  const result = svc.getByCode(query);
  if (result.kind === 'not_found') return;
  const canonical = storageCode(query);
  const systems = result.kind === 'found' ? [result.row.system, ...result.alsoIn] : result.systems;
  if (system && !systems.includes(system)) return;
  if (codes.some((row) => systems.includes(row.system) && storageCode(row.code) === canonical)) {
    return;
  }
  const scope = result.kind === 'ambiguous' ? ' Pass one of them as system.' : '';
  return `${quoteValue(query)} is a code in ${systems.join(' and ')}. Use medcode_get_code to decode it.${scope}`;
}

export const searchCodesTool = tool('medcode_search_codes', {
  title: 'Search Medical Codes',
  description:
    'Find US medical codes by description or by date. Supply query, addedSince or endedSince. Text search ranks token prefixes before substrings (neuropathy also finds polyneuropathy), then searches individual ICD-10-CM inclusion terms when indexed. Each result gives the official title and, for inclusion-only hits, matchedTerm. RxNorm matches drug names only. Filter by system, billableOnly or chapter (ICD-10-CM first letter, PCS section, HCPCS range or MODIFIER, RxNorm term type). Without query, results sort by added date if requested, else last valid date, then system and code. Pass nextCursor as cursor with the same filters for the next page. Check notices for excluded systems and expired releases. To decode a known code use medcode_get_code.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  sourceUrl: SOURCE_URL,

  input: z
    .object({
      query: nonBlankString('query')
        .optional()
        .describe(
          `Clinical description, e.g. "type 2 diabetes with neuropathy". Required unless a date bound is supplied. Must not be blank or whitespace-only. Punctuation separates words, stripping trailing periods and apostrophes while keeping decimals. All terms must match, ignoring "the" beside other terms and accepting forms like 500mg, covid19, jn1, parkinsons, farmers' and hodgkins. Only the first ${MAX_TERMS} distinct terms apply, counting each word in a term like 2.5, with a notice for the rest.`,
        ),
      addedSince: dateBound.describe(
        'Include codes with a known addedDate on or after this YYYY-MM-DD date: HCPCS and FY2017+ (October 1, 2016 onward) ICD-10 conversion-table additions and midyear updates; FY2016 baseline codes are null, and RxNorm carries no addition dates. Blank means omitted.',
      ),
      endedSince: dateBound.describe(
        'Include codes with a known lastValidDate on or after this YYYY-MM-DD date, including future dates (HCPCS only; ICD-10 and RxNorm carry no termination dates here). Blank means omitted.',
      ),
      system: systemSchema
        .optional()
        .describe('Restrict results to one system. Omit to search all bundled systems.'),
      billableOnly: z
        .boolean()
        .default(false)
        .describe(
          'When true, return only billable leaf codes (exclude headers, modifiers, future codes and codes past their last valid date). RxNorm has no billing concept, so this excludes every RxNorm concept.',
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
    })
    .refine((input) => Boolean(input.query || input.addedSince || input.endedSince), {
      message: 'Supply query, addedSince or endedSince.',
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
                'True when the code is a billable leaf. False for headers/categories, non-billable codes, modifiers, future codes and codes past their last valid date. Null when the system has no billing concept (RxNorm).',
              ),
            ...hcpcsCodeDates,
            matchedTerm: z
              .string()
              .optional()
              .describe('Direct ICD-10-CM inclusion term that matched when the title did not.'),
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
      .describe(
        'Matching codes, ranked by text relevance or sorted by date for a date-only search.',
      ),
  }),

  enrichment: {
    effectiveQuery: z.string().describe('Trimmed query as supplied, empty for date-only requests.'),
    appliedFilters: z
      .object({
        system: z.string().nullable().describe('System filter applied, or null.'),
        addedSince: z.iso
          .date()
          .optional()
          .describe('Inclusive lower bound on addedDate, when applied.'),
        endedSince: z.iso
          .date()
          .optional()
          .describe('Inclusive lower bound on lastValidDate, when applied.'),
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
        `Guidance on an empty page (invalid chapter filters, pasted codes or NDCs, RxNorm billing filters, missing date fields and exhausted cursors), pasted-code or NDC pointers on the first non-empty page when the pasted code is in the requested scope and not among the returned rows, and disclosures for bundled systems excluded by date filters, expired releases and terms past the ${MAX_TERMS}-term limit.`,
      ),
  },

  enrichmentTrailer: {
    // structuredContent carries the notice as written; content[] reads it back the same.
    notice: { render: (notice: string) => `> ${literal(notice)}` },
    appliedFilters: {
      render: (f: {
        system: string | null;
        billableOnly: boolean;
        chapter: string | null;
        addedSince?: string;
        endedSince?: string;
      }) =>
        `**Filters:** system=${f.system ?? 'any'}, billableOnly=${f.billableOnly}, chapter=${f.chapter === null ? 'any' : literal(f.chapter)}${f.addedSince ? `, addedSince=${f.addedSince}` : ''}${f.endedSince ? `, endedSince=${f.endedSince}` : ''}`,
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
    const expiry = svc.releaseNotice(input.system ? [input.system] : undefined);
    const query = input.query?.trim() ?? '';
    const bounds = {
      ...(input.addedSince && { addedSince: input.addedSince }),
      ...(input.endedSince && { endedSince: input.endedSince }),
    };
    const filters = {
      ...bounds,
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
      effectiveQuery: query,
      appliedFilters: {
        ...bounds,
        system: input.system ?? null,
        billableOnly: input.billableOnly,
        // The whole chapter ran; the echo is bounded like every other caller value.
        chapter: chapter === undefined ? null : echoValue(chapter),
      },
    });

    ctx.enrich({ truncated: hasMore, shown: codes.length, cap: page.limit });
    if (hasMore) ctx.enrich({ nextCursor: encodeNextCursor(page) });

    // The notice is one field, so the term-limit disclosure leads any other notice.
    const clamped = unappliedTerms ? termLimitNotice(query, unappliedTerms) : undefined;
    const hasDateBound = Boolean(bounds.addedSince || bounds.endedSince);
    const coverage =
      hasDateBound && (!input.system || codes.length === 0) ? svc.dateCoverage() : undefined;
    const dateNotice =
      !input.system && coverage ? crossSystemDateNotice(coverage, bounds) : undefined;

    if (codes.length === 0) {
      // An empty page past the first has two causes the notice must not conflate: a
      // query that matches nothing, or a cursor past the last page of one that does.
      // The query's first page tells them apart.
      const pastEnd =
        page.offset > 0 && svc.searchFts(input.query, { ...filters, limit: 1 }).codes.length > 0;
      const { system } = input;
      const inSystem = system ? ` in ${system}` : '';
      const subject = query ? quoteValue(query) : 'the date filters';
      const systemCoverage = system ? coverage?.get(system) : undefined;
      const explicitExcluded = system
        ? explicitSystemExclusionNotice(
            system,
            input.billableOnly && !SYSTEM_TRAITS[system].billing,
            Boolean(bounds.addedSince && systemCoverage && !systemCoverage.addedDate),
            Boolean(bounds.endedSince && systemCoverage && !systemCoverage.lastValidDate),
          )
        : undefined;
      let empty: string;
      let trailingExclusion: string | undefined;
      if (pastEnd) {
        empty = `${query ? `${subject} matches` : 'The date filters match'} codes${inSystem}, but this page starts past the last result. Re-call without a cursor to start from the first page.`;
        trailingExclusion = dateNotice?.partialExcluded;
      } else if (explicitExcluded) {
        // Filters against a system lacking billing or the requested date field empty
        // the search by construction — broader terms or wider dates cannot help.
        empty = explicitExcluded;
      } else if (dateNotice?.allExcluded) {
        empty = dateNotice.allExcluded;
      } else {
        const chapterHint = chapter ? svc.chapterGuidance(chapter, system) : undefined;
        const hint = [chapterHint, codeHint(query)].filter(Boolean).join(' ');
        const advice = query
          ? 'Broaden the terms, drop the filters, or try clinical synonyms.'
          : 'Widen the dates or drop other filters.';
        empty = `No codes matched ${subject}${inSystem}. ${hint || advice}`;
        trailingExclusion = dateNotice?.partialExcluded;
      }
      ctx.enrich.notice([clamped, empty, trailingExclusion, expiry].filter(Boolean).join(' '));
      ctx.log.info(pastEnd ? 'Search page past the last result' : 'Search returned no matches', {
        query: echoValue(input.query ?? ''),
      });
      return { codes };
    }
    const codeNotice = page.offset === 0 ? codeHint(query, codes, input.system) : undefined;
    const notice = [clamped, codeNotice, dateNotice?.partialExcluded, expiry]
      .filter(Boolean)
      .join(' ');
    if (notice) ctx.enrich.notice(notice);

    ctx.log.info('Search completed', { query: echoValue(input.query ?? ''), count: codes.length });
    return { codes };
  },

  format: (result) => {
    if (result.codes.length === 0) {
      // True of both empty causes; the notice in the trailer names which one applies.
      return [{ type: 'text', text: 'No codes on this page.' }];
    }
    const lines: string[] = [`## ${result.codes.length} matching code(s)`, ''];
    for (const code of result.codes) {
      lines.push(renderCodeLine(code, renderHcpcsDates(code)));
      if (code.matchedTerm) lines.push(`  - matchedTerm: ${literal(code.matchedTerm)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
