/**
 * @fileoverview Ranked title and direct ICD-10-CM inclusion-term search.
 * @module services/code-index/search
 */

import type { SqliteDb } from './code-index-service.js';
import { quoteValue } from './echo.js';
import { hasTable } from './index-table.js';
import {
  likeSubstring,
  MAX_PATTERN_BYTES,
  MAX_QUERY_TERMS,
  toFtsMatch,
  tokenizeQuery,
  variant,
} from './search-query.js';
import { SYSTEM_IDS, SYSTEM_TRAITS, type SystemId } from './types.js';
import { billablePredicate, todayYyyymmdd } from './validity.js';

/** ISO lower bounds are inclusive. Date-only requests order by addition before termination. */
export interface SearchFilters {
  addedSince?: string;
  billableOnly?: boolean;
  chapter?: string;
  endedSince?: string;
  limit: number;
  offset?: number;
  system?: SystemId;
}

const nameOnly = SYSTEM_IDS.filter((id) => !SYSTEM_TRAITS[id].shortDescription);
const hasShort = `c.system NOT IN (${nameOnly.map((id) => `'${id}'`).join(', ')})`;

interface Clause {
  params: string[];
  sql: string;
}

function predicates(db: SqliteDb, filters: SearchFilters): Clause {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filters.system) {
    clauses.push('c.system = ?');
    params.push(filters.system);
  }
  if (filters.billableOnly) {
    const billing = billablePredicate(todayYyyymmdd(), db);
    clauses.push(`(${billing.sql})`);
    params.push(...billing.params);
  }
  if (filters.chapter) {
    clauses.push('c.chapter = ?');
    params.push(filters.chapter);
  }
  if (filters.addedSince) {
    clauses.push('c.effective >= ?');
    params.push(filters.addedSince.replaceAll('-', ''));
  }
  if (filters.endedSince) {
    clauses.push('c.terminated >= ?');
    params.push(filters.endedSince.replaceAll('-', ''));
  }
  return { sql: clauses.map((c) => ` AND ${c}`).join(''), params };
}

/** Balance large conjunctions to stay below SQLite's expression depth limit. */
function balancedAnd(terms: readonly string[]): string {
  if (terms.length === 1) return terms.join('');
  const mid = Math.ceil(terms.length / 2);
  return `(${balancedAnd(terms.slice(0, mid))} AND ${balancedAnd(terms.slice(mid))})`;
}

/**
 * Terms in the leading slice of a query: {@link fullTextMatch} probes this slice first,
 * and {@link substringClause} adds a cheap `LIKE` prefilter before `lower(...) GLOB` on
 * these leading terms so full-table scans skip `lower()`/`||` on non-matching rows while
 * 1,000-term queries stay well under `better-sqlite3`'s 32,766 SQL variable ceiling.
 */
const FIRST_PART = 8;
/** FTS5 MATCH expression guaranteed to return zero rows. */
const NO_FTS_MATCH = '""';

function boundedGlob(
  column: string,
  substring: string,
  pattern: string,
  params: string[],
  prefilter: boolean,
): string | null {
  if (Buffer.byteLength(pattern) > MAX_PATTERN_BYTES) return null;
  if (prefilter) {
    const fast = likeSubstring(substring);
    if (!fast) return null;
    params.push(fast, pattern);
    return `(${column} LIKE ? ESCAPE '\\' AND (' ' || lower(${column}) || ' ') GLOB ?)`;
  }
  params.push(pattern);
  return `(' ' || lower(${column}) || ' ') GLOB ?`;
}

/**
 * unicode61 splits decimals, thousands separators, and punctuation. Recheck expanded
 * strengths and numbered variants (hyphen, space, and dot) in all tiers so "5 mg"
 * cannot come from "2.5 MG" or "15 MG" and "e 11" cannot come from "code 11", "E, 11",
 * or "I-1079". Bare eponym stems match whole words only; possessive `'s` forms keep
 * plain `LIKE` so compound occupational titles (`Coalworker's`) resolve. The joined
 * spelling keeps its literal substring match.
 */
function substringClause(tokens: string[], source: 'titles' | 'terms'): Clause {
  const params: string[] = [];
  const clauses: string[] = [];
  for (const [i, token] of tokens.entries()) {
    const alt = variant(token);
    const pattern = likeSubstring(token);
    if (!pattern) return { sql: 'FALSE', params: [] };
    const prefilter = i < FIRST_PART;
    const matches = (column: string) => {
      params.push(pattern);
      const like = `${column} LIKE ? ESCAPE '\\'`;
      if (!alt) return like;
      if (alt.kind === 'strength') {
        const glob = `*[^0-9.,]${alt.text}*`;
        if (Buffer.byteLength(glob) > MAX_PATTERN_BYTES) return like;
        if (prefilter) {
          const fast = likeSubstring(alt.text);
          if (fast) {
            params.push(fast, glob);
            return `(${like} OR (${column} LIKE ? ESCAPE '\\' AND (' ' || lower(${column})) GLOB ?))`;
          }
        }
        params.push(glob);
        return `(${like} OR (' ' || lower(${column})) GLOB ?)`;
      }
      const alternatives = [like];
      let globForms: string[];
      let rightBound = '[^a-z0-9]';
      if (alt.kind === 'possessive') {
        const possessive = likeSubstring(alt.text);
        if (possessive) {
          params.push(possessive);
          alternatives.push(like);
        }
        globForms = alt.bare ? [alt.bare] : [];
      } else if (alt.kind === 'numbered') {
        globForms = [alt.text, alt.text.replaceAll('-', ' '), alt.text.replaceAll('-', '.')];
        rightBound = '[^0-9]';
      } else {
        globForms = [alt.text];
      }
      for (const form of globForms) {
        const clause = boundedGlob(
          column,
          form,
          `*[^a-z0-9]${form}${rightBound}*`,
          params,
          prefilter,
        );
        if (clause) alternatives.push(clause);
      }
      return `(${alternatives.join(' OR ')})`;
    };
    clauses.push(
      source === 'terms'
        ? matches('term')
        : `(${matches('c.long_desc')} OR (${hasShort} AND ${matches('c.short_desc')}))`,
    );
  }
  return { sql: clauses.length ? balancedAnd(clauses) : 'TRUE', params };
}

/**
 * The MATCH expression for `phrases`, or one that matches nothing once a leading part
 * of them does. FTS5 reads every phrase's rows before it joins any, so the parts keep
 * the work of a long query to the terms that can still match.
 */
function fullTextMatch(
  db: SqliteDb,
  table: 'cm_terms' | 'codes_fts',
  phrases: readonly string[],
): string {
  for (let end = FIRST_PART; end < phrases.length; end *= 2) {
    const part = toFtsMatch(phrases.slice(0, end));
    if (!db.query(`SELECT 1 FROM ${table} WHERE ${table} MATCH ? LIMIT 1`).get(part))
      return NO_FTS_MATCH;
  }
  return toFtsMatch(phrases) ?? NO_FTS_MATCH;
}

const EMPTY_GUARD: Clause = { sql: 'TRUE', params: [] };

/**
 * One ordered stream for offset paging. The first matching note is chosen by source
 * order within each tier, with prefix hits preferred. The note predicate runs on a
 * single row before grouping and cannot combine terms across notes or ancestors.
 */
export function searchSql(
  db: SqliteDb,
  query: string | undefined,
  filters: SearchFilters,
  reader: { phrases(tokens: string[]): string[]; withinWordLimit(tokens: string[]): string[] },
): (Clause & { unappliedTerms: number }) | null {
  const where = predicates(db, filters);
  if (query === undefined) {
    if (!filters.addedSince && !filters.endedSince) return null;
    const date = filters.addedSince ? 'effective' : 'terminated';
    return {
      sql: `SELECT c.* FROM codes c WHERE TRUE${where.sql} ORDER BY c.${date}, c.system, c.code`,
      params: where.params,
      unappliedTerms: 0,
    };
  }
  const distinct = tokenizeQuery(query);
  if (!distinct.length) return null;
  const tokens = reader.withinWordLimit(distinct.slice(0, MAX_QUERY_TERMS));
  const phrases = reader.phrases(tokens);
  if (!phrases.length) return null;
  const match = fullTextMatch(db, 'codes_fts', phrases);
  const guarded = tokens.filter((token) => {
    const kind = variant(token)?.kind;
    return kind === 'strength' || kind === 'numbered';
  });
  const guard = match === NO_FTS_MATCH ? EMPTY_GUARD : substringClause(guarded, 'titles');
  const like = substringClause(tokens, 'titles');
  const includeNames = !filters.system || nameOnly.includes(filters.system);
  const longOnly = includeNames
    ? ` AND (${hasShort} OR f.rowid IN (SELECT rowid FROM codes_fts WHERE codes_fts MATCH ?))`
    : '';
  const params = [match, ...where.params, ...guard.params];
  if (includeNames) params.push(`long_desc : (${match})`);
  params.push(...where.params, ...like.params);
  const noPrefix =
    'NOT EXISTS (SELECT 1 FROM fts WHERE fts.system = c.system AND fts.code = c.code)';
  let sql = `WITH fts AS MATERIALIZED (
    SELECT c.*, bm25(codes_fts) AS ord
    FROM codes_fts f JOIN codes c ON c.system = f.system AND c.code = f.code
    WHERE codes_fts MATCH ?${where.sql} AND ${guard.sql}${longOnly}
  )
  SELECT *, 0 AS tier, NULL AS matched_term FROM fts
  UNION ALL
  SELECT c.*, NULL AS ord, 1 AS tier, NULL AS matched_term FROM codes c
  WHERE TRUE${where.sql} AND ${like.sql} AND ${noPrefix}`;
  if ((!filters.system || filters.system === 'ICD10CM') && hasTable(db, 'cm_terms')) {
    const cmMatch = fullTextMatch(db, 'cm_terms', phrases);
    const termGuard = cmMatch === NO_FTS_MATCH ? EMPTY_GUARD : substringClause(guarded, 'terms');
    const termLike = substringClause(tokens, 'terms');
    // CROSS JOIN reads matched notes first, never every diagnosis row. CASE stops at the
    // first title pattern that fails, where NOT over the conjunction would test them all.
    sql += `
    UNION ALL
    SELECT c.*, NULL AS ord, n.tier, n.term AS matched_term
    FROM (
      SELECT code, term, tier, row_number() OVER (PARTITION BY code ORDER BY tier, line) AS pick
      FROM (
        SELECT code, term, 2 AS tier, rowid AS line FROM cm_terms WHERE cm_terms MATCH ? AND ${termGuard.sql}
        UNION ALL
        SELECT code, term, 3 AS tier, rowid AS line FROM cm_terms WHERE ${termLike.sql}
      )
    ) n CROSS JOIN codes c ON c.system='ICD10CM' AND c.code=n.code
    WHERE n.pick=1${where.sql} AND ${noPrefix} AND CASE WHEN ${like.sql} THEN FALSE ELSE TRUE END`;
    params.push(cmMatch, ...termGuard.params, ...termLike.params, ...where.params, ...like.params);
  }
  return {
    sql: `${sql} ORDER BY tier, ord, system, code`,
    params,
    unappliedTerms: distinct.length - tokens.length,
  };
}

/** An unknown chapter is recoverable by listing actual values in the requested scope. */
export function chapterGuidance(
  db: SqliteDb,
  chapter: string,
  system?: SystemId,
): string | undefined {
  const rows = db
    .query(
      `SELECT DISTINCT system, chapter FROM codes WHERE chapter IS NOT NULL${system ? ' AND system = ?' : ''} ORDER BY system, chapter`,
    )
    .all(...(system ? [system] : [])) as { system: SystemId; chapter: string }[];
  if (rows.some((row) => row.chapter === chapter)) return;
  const buckets = Map.groupBy(rows, (row) => row.system);
  const choices = Array.from(buckets, ([id, values]) => {
    const meaning = id === 'ICD10CM' ? ' (first letter)' : id === 'RXNORM' ? ' (term type)' : '';
    return `${id}${meaning}: ${values.map((v) => v.chapter).join(', ')}`;
  });
  return `No code${system ? ` in ${system}` : ''} has chapter ${quoteValue(chapter)}. ${choices.length ? `Available chapters: ${choices.join('; ')}.` : 'Drop the chapter filter.'}`;
}
