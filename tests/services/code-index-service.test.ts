/**
 * @fileoverview Behavior tests for the code-index service against the bundled
 * fixture DB: code-shape detection, decode with membership-based
 * disambiguation, FTS search, the validity-vs-existence split, hierarchy
 * crosswalk, browse, and provenance.
 * @module tests/services/code-index-service.test
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { CodeIndexService } from '@/services/code-index/code-index-service.js';
import { noMatch } from '@/services/code-index/code-miss.js';
import {
  ICD10PCS_PARTIAL_RE,
  isIcd9cmForm,
  isIcd10cmDisplayForm,
  isPossibleIcd9cmVCode,
  ndcCandidates,
} from '@/services/code-index/detect.js';
import { searchSql } from '@/services/code-index/search.js';
import { escapeLike, toFtsMatch, tokenizeQuery } from '@/services/code-index/search-query.js';
import { ensureIndex } from '../helpers/index-fixture.ts';

let svc: CodeIndexService;
beforeAll(async () => {
  svc = await ensureIndex();
});

describe('detectSystem', () => {
  it('detects ICD-10-CM shape (dotted and dot-free)', () => {
    expect(svc.detectSystem('E11.9')).toEqual(['ICD10CM']);
    expect(svc.detectSystem('E119')).toEqual(['ICD10CM']);
  });
  it('detects ICD-10-PCS by 7-char shape', () => {
    expect(svc.detectSystem('0DTJ4ZZ')).toContain('ICD10PCS');
  });
  it('returns multiple candidates for a letter+4-digit shape (CM and HCPCS)', () => {
    expect(svc.detectSystem('J0120')).toEqual(['ICD10CM', 'HCPCS']);
  });
  it('returns empty for an unrecognizable shape', () => {
    expect(svc.detectSystem('!!')).toEqual([]);
  });
});

describe('getByCode', () => {
  it('decodes a dotted ICD-10-CM code to storage form', () => {
    const r = svc.getByCode('E11.9');
    expect(r.kind).toBe('found');
    if (r.kind === 'found')
      expect(r.row).toMatchObject({ system: 'ICD10CM', code: 'E119', billable: 1 });
  });

  it('disambiguates a shape-overlapping code by DB membership', () => {
    // J0120 is shaped like CM and HCPCS but present only in HCPCS → unambiguous.
    const r = svc.getByCode('J0120');
    expect(r.kind).toBe('found');
    if (r.kind === 'found') expect(r.row.system).toBe('HCPCS');
  });

  it('returns not_found for a well-shaped but absent code', () => {
    expect(svc.getByCode('Z9999').kind).toBe('not_found');
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/29
  it('resolves a materialized header row whose shape no complete pattern matches', () => {
    // `J` is a HCPCS letter bucket the index materializes: browse returns it and
    // map_codes walks its children, but detectSystems only describes complete
    // codes, so shape alone reports it as not a code at all.
    expect(svc.detectSystem('J')).toEqual([]);
    const r = svc.getByCode('J');
    expect(r.kind).toBe('found');
    if (r.kind === 'found') expect(r.row).toMatchObject({ system: 'HCPCS', code: 'J', header: 1 });

    // Lower case reaches the same row — storageCode normalizes before membership.
    expect(svc.getByCode('j').kind).toBe('found');
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/29
  it('widens past a wrong shape verdict rather than asserting absence in that system', () => {
    // A0100 is shaped as both ICD-10-CM and HCPCS and is a member of both, so the
    // shape-narrowed pass answers and the widening must not fire — the widened set
    // would be identical here, but a code the shape pass CAN answer must never
    // reach it, or a fourth-system collision would start reporting as ambiguous.
    const shaped = svc.getByCode('A0100');
    expect(shaped.kind).toBe('ambiguous');
    if (shaped.kind === 'ambiguous') expect(shaped.systems).toEqual(['ICD10CM', 'HCPCS']);

    // An explicit system stays authoritative and is never widened past.
    expect(svc.getByCode('J', 'ICD10CM').kind).toBe('not_found');
    expect(svc.getByCode('J', 'HCPCS').kind).toBe('found');

    // A value absent from every system is still not_found — widening rescues real
    // rows, it does not manufacture hits.
    expect(svc.getByCode('ZZZ').kind).toBe('not_found');
    expect(svc.getByCode('!!').kind).toBe('not_found');
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/32
  it('names the member the shape narrowing excluded instead of re-routing the answer', () => {
    // `B00` is an ICD-10-CM category AND an ICD-10-PCS table row. Only the CM shape
    // admits a 3-character letter+2-digit value, so the shape pass picks CM over a
    // second real member — the one case where narrowing decides rather than narrows.
    expect(svc.detectSystem('B00')).toEqual(['ICD10CM']);

    const auto = svc.getByCode('B00');
    expect(auto.kind).toBe('found');
    if (auto.kind !== 'found') return;
    // The resolution is untouched — widening it would cost a working single answer.
    expect(auto.row).toMatchObject({
      system: 'ICD10CM',
      code: 'B00',
      longDesc: 'Herpesviral [herpes simplex] infections',
    });
    // …and the excluded member rides along, so the caller can reach the other row.
    expect(auto.alsoIn).toEqual(['ICD10PCS']);

    // The disclosure is symmetric: an explicit system is still authoritative for
    // the choice, and names the system it was chosen over.
    const forced = svc.getByCode('B00', 'ICD10PCS');
    expect(forced.kind).toBe('found');
    if (forced.kind !== 'found') return;
    expect(forced.row).toMatchObject({
      system: 'ICD10PCS',
      longDesc: 'Imaging, Central Nervous System, Plain Radiography',
    });
    expect(forced.alsoIn).toEqual(['ICD10CM']);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/32
  it('leaves alsoIn empty for a single-system code and for an ambiguous one', () => {
    // A code present in exactly one system has nothing to disclose.
    const single = svc.getByCode('E11.9');
    expect(single.kind === 'found' && single.alsoIn).toEqual([]);

    // A0100 is a member of two systems the SHAPE pass admits both of, so it is
    // still `ambiguous` — every member is already named as a candidate there, and
    // demoting one to a footnote would hide half the answer.
    const both = svc.getByCode('A0100');
    expect(both.kind).toBe('ambiguous');
    expect(both).not.toHaveProperty('alsoIn');

    // A code absent from every system stays not_found — a disclosure qualifies an
    // answer, and an explicit system the value is absent from produces no answer.
    expect(svc.getByCode('B00', 'HCPCS').kind).toBe('not_found');
  });

  it('attaches parent and children with includeHierarchy', () => {
    const r = svc.getByCode('E11');
    expect(r.kind).toBe('found');
    if (r.kind === 'found') {
      const h = svc.getByCodeWithHierarchy(r.row);
      expect(h.children.map((c) => c.code)).toContain('E11.9');
    }
  });
});

describe('searchFts', () => {
  it('requires every token (AND semantics) and recalls single-token compounds', () => {
    const codes = svc.searchFts('diabetic neuropathy', { limit: 10 }).codes.map((h) => h.code);
    // Prefix tier matches the standalone "neuropathy" token…
    expect(codes).toContain('E11.40');
    // …and the substring tier now recalls E11.42 ("…diabetic polyneuropathy"), the
    // single-token compound the prefix match misses. This inverts the prior
    // not.toContain assertion that codified the #6 undercoding bug as correct. Both
    // terms ("diabetic" AND "neuropathy") are still required.
    expect(codes).toContain('E11.42');
  });

  it('surfaces compound siblings for a bare single-term query via the substring tier', () => {
    // Fixture carries E1140 (standalone "neuropathy") and E1142 ("polyneuropathy");
    // both must surface for a plain "neuropathy" search (E1141/E1143 aren't seeded).
    const codes = svc.searchFts('neuropathy', { limit: 50 }).codes.map((h) => h.code);
    expect(codes).toEqual(expect.arrayContaining(['E11.40', 'E11.42']));
  });

  it('honors the billableOnly filter', () => {
    const all = svc.searchFts('diabetes', { limit: 50 }).codes;
    const billable = svc.searchFts('diabetes', { limit: 50, billableOnly: true }).codes;
    expect(all.some((h) => h.code === 'E11')).toBe(true); // header present unfiltered
    expect(billable.some((h) => h.code === 'E11')).toBe(false); // header excluded
  });

  it('returns an empty result for no match', () => {
    expect(svc.searchFts('zzzznotarealterm', { limit: 10 }).codes).toEqual([]);
  });

  it('restricts results to one chapter bucket', () => {
    // "fever" matches the A01 typhoid chain (chapter A) only; asking for chapter E
    // must drop them rather than ignore the filter.
    const inA = svc.searchFts('fever', { limit: 50, chapter: 'A' }).codes;
    expect(inA.map((h) => h.code)).toContain('A01.00');
    expect(inA.every((h) => h.chapter === 'A')).toBe(true);
    expect(svc.searchFts('fever', { limit: 50, chapter: 'E' }).codes).toEqual([]);
  });

  /**
   * SQLite refuses a LIKE pattern longer than 50,000 bytes, counted in UTF-8 after the
   * wildcard escapes. A term whose pattern runs past that is a substring of no stored
   * description, so it answers as a term that matches nothing.
   */
  it.each([
    ['letters one byte past the limit', 'x'.repeat(49_999)],
    ['two-byte characters', 'é'.repeat(25_000)],
    ['wildcards the pattern escapes', `x${'%'.repeat(25_000)}`],
  ])('answers a term whose LIKE pattern passes the limit, %s, as no match', (_shape, term) => {
    expect(svc.searchFts(term, { limit: 10 })).toEqual({ codes: [], hasMore: false });
    expect(svc.searchFts(`diabetes ${term}`, { limit: 10 })).toEqual({
      codes: [],
      hasMore: false,
    });
    expect(svc.searchFts(`diabetes ${term}`, { system: 'ICD10CM', limit: 10 })).toEqual({
      codes: [],
      hasMore: false,
    });
  });

  it('answers a term past the LIKE limit through the prefix tier, as its short spelling', () => {
    // Commas split terms. Percent survives as a literal in the substring tier.
    expect(ranking('neuropathy')).toEqual(['ICD10CM:E11.40', 'ICD10CM:E11.42']);
    expect(ranking('neuropathy,')).toEqual(['ICD10CM:E11.40', 'ICD10CM:E11.42']);
    expect(ranking(`neuropathy${','.repeat(50_000)}`)).toEqual([
      'ICD10CM:E11.40',
      'ICD10CM:E11.42',
    ]);
    expect(ranking(`neuropathy${'%'.repeat(50_000)}`)).toEqual(['ICD10CM:E11.40']);
  });
});

/** `system:code` for every row of a search, in rank order. */
function ranking(query: string, filters: { system?: 'ICD10CM' | 'RXNORM' } = {}): string[] {
  return svc
    .searchFts(query, { ...filters, limit: 200 })
    .codes.map((hit) => `${hit.system}:${hit.code}`);
}

const DIABETES = ['ICD10CM:E11', 'ICD10CM:E11.9', 'ICD10CM:E11.42', 'ICD10CM:E11.40'];

describe('searchFts on a query that repeats a token', () => {
  it.each([
    ['diabetes', 'diabetes', DIABETES],
    ['diabetes diabetes', 'diabetes', DIABETES],
    ['type 2 diabetes mellitus', 'type 2 diabetes mellitus', DIABETES],
    ['neuropathy diabetic neuropathy', 'neuropathy diabetic', ['ICD10CM:E11.40', 'ICD10CM:E11.42']],
    ['Neuropathy NEUROPATHY diabetic', 'neuropathy diabetic', ['ICD10CM:E11.40', 'ICD10CM:E11.42']],
    ['fever fever typhoid', 'fever typhoid', ['ICD10CM:A01.0', 'ICD10CM:A01.00', 'ICD10CM:A01']],
    ['tablet acetaminophen tablet', 'tablet acetaminophen', ['RXNORM:198440']],
    ['infusion pump pump', 'infusion pump', ['HCPCS:K0552']],
    ['type type', 'type', [...DIABETES, 'HCPCS:K0552', 'ICD10CM:S82.66XB']],
  ])('ranks %j as %j ranks', (query, once, expected) => {
    expect(ranking(once)).toEqual(expected);
    expect(ranking(query)).toEqual(expected);
  });

  it('ranks a repeated token under a system filter as the token once', () => {
    expect(ranking('neuropathy diabetic neuropathy', { system: 'ICD10CM' })).toEqual([
      'ICD10CM:E11.40',
      'ICD10CM:E11.42',
    ]);
    expect(ranking('tablet acetaminophen tablet', { system: 'RXNORM' })).toEqual(['RXNORM:198440']);
  });

  it.each([
    [999, ''],
    [999, 'diabetes'],
    [1_000, ''],
  ])('answers %i distinct tokens and %j instead of failing', (count, extra) => {
    const distinct = Array.from({ length: count }, (_, i) => `zq${i}`).join(' ');
    // A matching term among them still has to meet every other one.
    expect(svc.searchFts(`${extra} ${distinct}`, { limit: 7 })).toEqual({
      codes: [],
      hasMore: false,
    });
    expect(svc.searchFts(`${extra} ${distinct}`, { system: 'ICD10CM', limit: 7 })).toEqual({
      codes: [],
      hasMore: false,
    });
  });

  describe('past 1,000 distinct tokens', () => {
    const tokens = (count: number) => Array.from({ length: count }, (_, i) => `zq${i}`);
    /** 1,000 distinct spellings that unicode61 reads as the one term `diabetes`. */
    const SPELLINGS = Array.from(
      { length: 1_000 },
      (_, i) => `diabetes${i.toString(2).replaceAll('0', '%').replaceAll('1', '.')}%`,
    );

    it('applies the first 1,000 and counts the rest as unapplied', () => {
      expect(new Set(SPELLINGS).size).toBe(1_000);
      // The 1,001st term would match nothing; left unapplied, the first 1,000 match.
      expect(ranking(SPELLINGS.join(' '))).toEqual(DIABETES);
      const clamped = svc.searchFts(`${SPELLINGS.join(' ')} zzzznotaterm`, { limit: 200 });
      expect(clamped.codes.map((hit) => `${hit.system}:${hit.code}`)).toEqual(DIABETES);
      expect(clamped).toMatchObject({ hasMore: false, unappliedTerms: 1 });

      // Order decides which terms run: first here, the unmatched term empties it.
      expect(svc.searchFts(`zzzznotaterm ${SPELLINGS.join(' ')}`, { limit: 200 })).toEqual({
        codes: [],
        hasMore: false,
        unappliedTerms: 1,
      });
    });

    it('counts a repeated token once toward the 1,000', () => {
      const repeated = [...tokens(1_000), ...tokens(500)].join(' ');
      expect(svc.searchFts(repeated, { limit: 7 })).toEqual({ codes: [], hasMore: false });
      expect(svc.searchFts(`${tokens(1_000).join(' ')} ZQ0 Zq999`, { limit: 7 })).toEqual({
        codes: [],
        hasMore: false,
      });
    });

    it.each([1_001, 20_000])('answers %i distinct tokens on either driver', (count) => {
      for (const system of [undefined, 'ICD10CM', 'RXNORM'] as const) {
        expect(
          svc.searchFts(tokens(count).join(' '), { ...(system && { system }), limit: 7 }),
        ).toEqual({
          codes: [],
          hasMore: false,
          unappliedTerms: count - 1_000,
        });
      }
    });

    it('counts each word of a punctuated term toward the 1,000', () => {
      // 500 two-word spellings of `diabetes diabetes` fill the limit; the next term is left out.
      const pairs = SPELLINGS.slice(0, 501).map((spelling) => `${spelling}.diabetes`);
      expect(new Set(pairs).size).toBe(501);
      expect(svc.searchFts(pairs.slice(0, 500).join(' '), { limit: 7 })).toEqual({
        codes: [],
        hasMore: false,
      });
      expect(svc.searchFts(pairs.join(' '), { limit: 7 })).toEqual({
        codes: [],
        hasMore: false,
        unappliedTerms: 1,
      });
      // A term that no longer fits is left out whole, with everything after it.
      const mixed = `${SPELLINGS.slice(0, 999).join(' ')} type.2 zzzznotaterm`;
      const clamped = svc.searchFts(mixed, { limit: 200 });
      expect(clamped.codes.map((hit) => `${hit.system}:${hit.code}`)).toEqual(DIABETES);
      expect(clamped).toMatchObject({ hasMore: false, unappliedTerms: 2 });
    });

    it('matches nothing when one term holds more than 1,000 words', () => {
      const long = Array(1_001).fill('diabetes').join('.');
      for (const query of [long, `diabetes ${long}`, `${long} diabetes`]) {
        expect(svc.searchFts(query, { limit: 7 })).toEqual({ codes: [], hasMore: false });
      }
    });

    it('leaves the rest of a query out of the full-text lookup once a part matches nothing', () => {
      const lookup = (query: string, last: string) =>
        searchSql(
          Reflect.get(svc, 'db'),
          query,
          { limit: 7 },
          { phrases: (terms) => terms, withinWordLimit: (terms) => terms },
        )?.params.filter((param) => param.includes(`"${last}"`)).length;
      const strengths = Array.from({ length: 1_000 }, (_, i) => `${i + 1}in`);
      expect(lookup(strengths.join(' '), '1000 in')).toBe(0);
      expect(lookup(SPELLINGS.join(' '), SPELLINGS.at(-1) ?? '')).toBeGreaterThan(0);
    });

    it('pages a clamped query as one ranked set', () => {
      const query = `${SPELLINGS.join(' ')} zzzznotaterm`;
      const page2 = svc.searchFts(query, { offset: 2, limit: 2 });
      expect(page2).toMatchObject({ hasMore: false, unappliedTerms: 1 });
      expect(page2.codes.map((hit) => hit.code)).toEqual(['E11.42', 'E11.40']);
      expect(svc.searchFts(query, { offset: 9, limit: 2 })).toEqual({
        codes: [],
        hasMore: false,
        unappliedTerms: 1,
      });
    });
  });

  it('keeps one token per phrase the full-text index reads, where it first appears', () => {
    expect(
      svc.ftsPhrases(['e', 'e,', ',e', 'é', 'é', 'è', 'e​', 'ex', 'e,x', 'x,e', 'x;e']),
    ).toEqual(['e', 'ex', 'e,x', 'x,e']);
    // A character the index keeps inside a term makes a different term.
    expect(svc.ftsPhrases(['e', 'e₺', "o'brien", 'o,brien', 'obrien'])).toEqual([
      'e',
      'e₺',
      "o'brien",
      'obrien',
    ]);
    // A token the index reads as no term at all is one phrase too.
    expect(svc.ftsPhrases(['§', ',', 'diabetes', ';'])).toEqual(['§', 'diabetes']);
    expect(svc.ftsPhrases([])).toEqual([]);
  });

  it('ranks spellings of one term as the term once', () => {
    expect(ranking('diabetes diabetes, ,diabetes diabetes.')).toEqual(DIABETES);
  });

  it('ranks a term spelled several ways beside another term as the term once', () => {
    const once = ['ICD10CM:S82.66XA', 'ICD10CM:S82.66', 'ICD10CM:S82.66XB'];
    expect(ranking('fracture fibula')).toEqual(once);
    expect(ranking('fracture, fracture. fracture; fibula')).toEqual(once);
    expect(ranking('fracture, fracture. fracture; fibula', { system: 'ICD10CM' })).toEqual(once);
  });

  it.each([250, 500])('answers %i copies of a four-token query as the query once', (copies) => {
    const piled = Array(copies).fill('type 2 diabetes mellitus').join(' ');
    expect(ranking(piled)).toEqual(DIABETES);
    expect(ranking(piled, { system: 'ICD10CM' })).toEqual(DIABETES);
  });

  it('pages a query that repeats a token as it pages the token once', () => {
    const piled = Array(500).fill('diabetes').join(' ');
    const page2 = svc.searchFts(piled, { offset: 2, limit: 2 });
    expect(page2.codes.map((hit) => hit.code)).toEqual(['E11.42', 'E11.40']);
    expect(page2.hasMore).toBe(false);
    expect(svc.searchFts(piled, { offset: 9, limit: 2 })).toEqual({ codes: [], hasMore: false });
  });

  /**
   * The query is caller-sized text, so a search must cost time linear in its length.
   * Each shape doubles from 5k to 320k characters. Every larger size is timed beside
   * a fresh timing of the start size, and must meet an absolute thread-CPU bound
   * before the next size runs; the full span's growth over its start, the least of
   * three adjacent pairs, stays under 256.
   */
  it.each([
    ['matching terms', (n: number) => 'diabetes '.repeat(Math.ceil(n / 9))],
    [
      'distinct terms',
      (n: number) => Array.from({ length: Math.ceil(n / 9) }, (_, i) => `term${i}`).join(' '),
    ],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => `${'  \r\n'.repeat(n / 4)}y`],
    [
      'repeated trailing apostrophes and dots',
      (n: number) => `a${".'".repeat(Math.ceil((n - 1) / 2))}`,
    ],
    [
      'leading dots and trailing apostrophes',
      (n: number) => `${'.'.repeat(Math.floor(n / 2))}5${"'".repeat(Math.ceil(n / 2))}`,
    ],
  ] as const)(
    'timing: searchFts stays linear in the query length on %s',
    { timeout: 0 },
    (_shape, make) => {
      const FROM = 5_000;
      const page = { limit: 50 };
      /** Thread CPU ms per call over `reps` calls, least of three trials. */
      const cpuMs = (query: string, reps: number): number => {
        let best = Number.POSITIVE_INFINITY;
        for (let trial = 0; trial < 3; trial++) {
          const before = process.threadCpuUsage();
          for (let rep = 0; rep < reps; rep++) svc.searchFts(query, page);
          const spent = process.threadCpuUsage(before);
          best = Math.min(best, (spent.user + spent.system) / 1000 / reps);
        }
        return best;
      };
      const start = make(FROM);
      cpuMs(start, 20); // warm up
      let growth = Number.POSITIVE_INFINITY;
      for (let size = FROM * 2; size <= FROM * 64; size *= 2) {
        const query = make(size);
        const reps = Math.max(1, (20 * FROM) / size);
        const last = size === FROM * 64;
        for (let pair = 0; pair < (last ? 3 : 1); pair++) {
          const base = cpuMs(start, 20);
          const spent = cpuMs(query, reps);
          // 250 ms of thread CPU per call at most, at every size.
          expect(spent, `${size} characters`).toBeLessThan(250);
          if (last) growth = Math.min(growth, spent / Math.max(base, 0.01));
        }
      }
      expect(growth).toBeLessThan(256);
    },
  );
});

describe('checkCode', () => {
  it('reports valid_billable for a leaf code', () => {
    const r = svc.checkCode('E11.9');
    expect(r.kind === 'resolved' && r.result.status).toBe('valid_billable');
  });
  it('reports valid_header with a why-not for a category', () => {
    const r = svc.checkCode('E11');
    if (r.kind === 'resolved') {
      expect(r.result.status).toBe('valid_header');
      expect(r.result.whyNot).toBeTruthy();
    }
  });
  it('reports terminated for a retired HCPCS code', () => {
    const r = svc.checkCode('K0552');
    expect(r.kind === 'resolved' && r.result.status).toBe('terminated');
  });
  it('reports unknown for an absent code', () => {
    const r = svc.checkCode('99999');
    expect(r.kind === 'resolved' && r.result.status).toBe('unknown');
  });
  it('reports ambiguous for a code present in two systems, and resolves each when forced', () => {
    const ambiguous = svc.checkCode('A0100');
    expect(ambiguous.kind).toBe('ambiguous');
    if (ambiguous.kind === 'ambiguous') expect(ambiguous.systems).toEqual(['ICD10CM', 'HCPCS']);

    // The same string is a billable diagnosis in one system and a billable
    // transport service in the other — the verdicts must not be interchangeable.
    const diagnosis = svc.checkCode('A0100', 'ICD10CM');
    expect(diagnosis.kind === 'resolved' && diagnosis.result.code).toBe('A01.00');
    const transport = svc.checkCode('A0100', 'HCPCS');
    expect(transport.kind === 'resolved' && transport.result.code).toBe('A0100');
  });
  // https://github.com/cyanheads/medical-codes-mcp-server/issues/32
  it('carries the excluded member onto the verdict, whichever verdict it is', () => {
    // The verdict is system-specific: B00 is a CM category and a PCS table row,
    // both headers, and neither reading is the other's answer.
    const cm = svc.checkCode('B00');
    expect(cm.kind === 'resolved' && cm.result).toMatchObject({
      system: 'ICD10CM',
      status: 'valid_header',
      alsoIn: ['ICD10PCS'],
    });

    const pcs = svc.checkCode('B00', 'ICD10PCS');
    expect(pcs.kind === 'resolved' && pcs.result).toMatchObject({
      system: 'ICD10PCS',
      status: 'valid_header',
      alsoIn: ['ICD10CM'],
    });

    // A code in one system carries no disclosure at all, rather than an empty array.
    const single = svc.checkCode('E11.9');
    expect(single.kind === 'resolved' && single.result).not.toHaveProperty('alsoIn');
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/32
  it('stops asserting a shape verdict on a value that is simply absent', () => {
    // Membership has been the arbiter since #29, so "matches no shape" cannot be
    // the reason a lookup failed — the value is absent from every system.
    const r = svc.checkCode('!!!');
    expect(r.kind === 'resolved' && r.result.status).toBe('unknown');
    expect(r.kind === 'resolved' && r.result.whyNot).toMatch(/not present in any bundled/i);
    expect(r.kind === 'resolved' && r.result.whyNot).not.toMatch(/does not match the shape/i);
  });

  it('explains a numeric out-of-scope code (e.g. CPT) as not-in-RxNorm with an out-of-scope hint', () => {
    const r = svc.checkCode('99213'); // a CPT code — out of scope, RxNorm-shaped (bare integer)
    expect(r.kind).toBe('resolved');
    if (r.kind === 'resolved') {
      expect(r.result.status).toBe('unknown');
      expect(r.result.whyNot).toMatch(/out of scope/i);
      expect(r.result.whyNot).toMatch(/CPT/);
    }
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/64
describe('a HCPCS termination date is read against today', () => {
  /**
   * K0552's last valid date is 2019-12-31, and the fixture stores it as the build
   * stores a past termination (`billable = 0`). Moving the clock before that date
   * makes the row exactly what an index built ahead of a future-dated termination
   * holds, so one row covers both sides of the date.
   */
  function at<T>(iso: string, fn: () => T): T {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
    try {
      return fn();
    } finally {
      vi.useRealTimers();
    }
  }
  const SCHEDULED =
    'Scheduled for termination — its last valid date is 2019-12-31; not valid for claims after that date.';
  const TERMINATED =
    'Code terminated — its last valid date was 2019-12-31; no longer valid for current claims.';

  it.each([
    ['2019-06-01T12:00:00Z', 'valid_billable', SCHEDULED, true],
    ['2019-12-31T00:00:00Z', 'valid_billable', SCHEDULED, true], // its last valid date
    ['2019-12-31T23:59:59Z', 'valid_billable', SCHEDULED, true],
    ['2020-01-01T00:00:00Z', 'terminated', TERMINATED, false], // the day after
    ['2026-10-24T12:00:00Z', 'terminated', TERMINATED, false],
  ] as const)('on %s checks K0552 as %s', (now, status, whyNot, billable) => {
    at(now, () => {
      for (const system of [undefined, 'HCPCS'] as const) {
        expect(svc.checkCode('K0552', system)).toEqual({
          kind: 'resolved',
          result: { system: 'HCPCS', code: 'K0552', status, whyNot, lastValidDate: '2019-12-31' },
        });
      }
      const decoded = svc.getByCode('K0552');
      expect(decoded.kind === 'found' && CodeIndexService.project(decoded.row).billable).toBe(
        billable,
      );
      const hits = svc.searchFts('infusion pump', { limit: 10, billableOnly: true }).codes;
      expect(hits.some((hit) => hit.code === 'K0552')).toBe(billable);
    });
  });

  it('finds K0552 in an unfiltered search on both sides of the date', () => {
    for (const now of ['2019-06-01T12:00:00Z', '2020-01-01T00:00:00Z']) {
      const hits = at(now, () => svc.searchFts('infusion pump', { limit: 10 }).codes);
      expect(hits.map((hit) => hit.code)).toContain('K0552');
    }
  });

  it('leaves a row with no termination date on its stored flags, whatever the date', () => {
    for (const now of ['2019-06-01T12:00:00Z', '2099-01-01T00:00:00Z']) {
      at(now, () => {
        expect(svc.checkCode('J0120')).toEqual({
          kind: 'resolved',
          result: { system: 'HCPCS', code: 'J0120', status: 'valid_billable', lastValidDate: null },
        });
        expect(svc.checkCode('E11')).toMatchObject({ result: { status: 'valid_header' } });
        const header = svc.searchFts('diabetes', { limit: 50, billableOnly: true }).codes;
        expect(header.some((hit) => hit.code === 'E11')).toBe(false);
        expect(header.some((hit) => hit.code === 'E11.9')).toBe(true);
      });
    }
  });
});

describe('mapCode', () => {
  it('maps a code to its parent', () => {
    const r = svc.mapCode('E11.9', 'parents');
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') expect(r.hits[0]?.value).toBe('E11');
  });
  it('maps a category to its children', () => {
    const r = svc.mapCode('E11', 'children');
    expect(r.kind === 'ok' && r.hits.some((h) => h.value === 'E11.9')).toBe(true);
  });
  it('returns ok-empty for a root with no parent', () => {
    const r = svc.mapCode('E11', 'parents');
    expect(r.kind === 'ok' && r.hits).toEqual([]);
  });
  it('maps a HCPCS code to its seeded letter-bucket parent', () => {
    const r = svc.mapCode('J0120', 'parents');
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') {
      expect(r.resolvedSystem).toBe('HCPCS');
      expect(r.hits[0]?.value).toBe('J');
    }
  });
  it('returns ok-empty for a HCPCS leaf with no children', () => {
    const r = svc.mapCode('J0120', 'children');
    expect(r.kind === 'ok' && r.hits).toEqual([]);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/32
  it('names the excluded member on a hierarchy page, since only one was walked', () => {
    // Both hierarchy directions resolve the source through resolveSystems, and both
    // walk the resolved system alone — the PCS row's neighbours are not in here.
    for (const direction of ['children', 'parents'] as const) {
      const r = svc.mapCode('B00', direction);
      expect(r.kind).toBe('ok');
      if (r.kind !== 'ok') continue;
      expect(r.resolvedSystem).toBe('ICD10CM');
      expect(r.alsoIn).toEqual(['ICD10PCS']);
    }

    // A source in one system has nothing to disclose, and the drug directions
    // resolve no system at all, so neither carries the field.
    expect(svc.mapCode('E11', 'children')).not.toHaveProperty('alsoIn');
    expect(svc.mapCode('161', 'rxcui_to_brands')).not.toHaveProperty('alsoIn');
  });
});

describe('browse', () => {
  it('lists ICD-10-CM top-level categories (no node)', () => {
    const r = svc.browse('ICD10CM', undefined, { offset: 0, limit: 50 });
    expect(r.kind).toBe('codes');
    if (r.kind === 'codes') expect(r.codes.some((c) => c.code === 'E11')).toBe(true);
  });
  it('returns PCS axis values for the first position', () => {
    const r = svc.browse('ICD10PCS', undefined, { offset: 0, limit: 50 });
    expect(r.kind).toBe('axes');
    if (r.kind === 'axes') expect(r.axes.some((a) => a.position === 1)).toBe(true);
  });
  it('lists HCPCS top-level letter buckets (no node)', () => {
    const r = svc.browse('HCPCS', undefined, { offset: 0, limit: 50 });
    expect(r.kind).toBe('codes');
    if (r.kind === 'codes') {
      const bucket = r.codes.find((c) => c.code === 'J');
      expect(bucket?.header).toBe(true);
      expect(bucket?.description).toBe('Drugs administered other than oral method');
    }
  });
  it('lists the codes under a HCPCS letter bucket (node)', () => {
    const r = svc.browse('HCPCS', 'J', { offset: 0, limit: 50 });
    expect(r.kind).toBe('codes');
    if (r.kind === 'codes') expect(r.codes.map((c) => c.code)).toContain('J0120');
  });
  it('returns empty axes (not unknown_node) for a complete existing ICD-10-PCS code (#13)', () => {
    // 0DTJ4ZZ is a complete 7-char PCS code present in the fixture — it exists but
    // has no deeper axes to browse, so it is a successful empty-axes result.
    const r = svc.browse('ICD10PCS', '0DTJ4ZZ', { offset: 0, limit: 50 });
    expect(r.kind).toBe('axes');
    if (r.kind === 'axes') {
      expect(r.axes).toEqual([]);
      expect(r.hasMore).toBe(false);
    }
  });
  it('returns unknown_node for a shape-valid but absent ICD-10-PCS code (#13)', () => {
    // 0DTJ1ZZ is a well-formed 7-char PCS code absent from the fixture.
    expect(svc.browse('ICD10PCS', '0DTJ1ZZ', { offset: 0, limit: 50 }).kind).toBe('unknown_node');
  });
  it('returns unknown_node for a node outside the ICD-10-PCS axis alphabet (#24)', () => {
    for (const node of ['I', 'O', '!', '.', '0DI', 'ⅰ']) {
      const r = svc.browse('ICD10PCS', node, { offset: 0, limit: 50 });
      expect(r.kind).toBe('unknown_node');
      if (r.kind === 'unknown_node') expect(r.reason).toMatch(/ICD-10-PCS/);
    }
  });
  it('returns unknown_node for an in-alphabet node no bundled code begins with (#24)', () => {
    // Only 17 of the 34 axis values open a code and each later position is
    // constrained by the ones before it, so an in-alphabet string is not a path.
    // These are all drawn from the alphabet and clear the lexical guard.
    for (const node of ['Z', '1', '0A', '0DTJ2']) {
      const r = svc.browse('ICD10PCS', node, { offset: 0, limit: 50 });
      expect(r.kind).toBe('unknown_node');
      if (r.kind === 'unknown_node') expect(r.reason).toMatch(/begins with/);
    }
  });
  it('walks real prefixes even on an index with only first-axis labels (#24)', () => {
    for (const node of ['0', '0D', '0DT', '0DTJ', '0DTJ4', '0DTJ4Z', '02', '02703DZ']) {
      const result = svc.browse('ICD10PCS', node, { offset: 0, limit: 50 });
      if (node.length === 1 || node.length === 7)
        expect(result).toMatchObject({ kind: 'axes', axes: [] });
      else
        expect(result).toMatchObject({
          kind: 'codes',
          codes: expect.arrayContaining([
            expect.objectContaining({ code: expect.stringMatching(new RegExp(`^${node}`)) }),
          ]),
        });
    }
  });
});

describe('ICD10PCS_PARTIAL_RE', () => {
  it('accepts exactly the axis alphabet the complete-code shape detector accepts', () => {
    // The partial-node guard and the 7-character shape test carry the same character
    // class in two literals; this pins them together so one can never drift.
    for (const ch of '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      expect(ICD10PCS_PARTIAL_RE.test(ch)).toBe(
        svc.detectSystem(ch.repeat(7)).includes('ICD10PCS'),
      );
    }
    expect(ICD10PCS_PARTIAL_RE.test('I')).toBe(false);
    expect(ICD10PCS_PARTIAL_RE.test('O')).toBe(false);
    expect(ICD10PCS_PARTIAL_RE.test('')).toBe(false);
    expect(ICD10PCS_PARTIAL_RE.test('0DTJ4ZZ')).toBe(true);
  });
});

describe('pagination (fetchPage-backed paths)', () => {
  describe('childrenOf', () => {
    // Fixture: ICD-10-CM A00 has exactly two children A000/A001 (display A00.0/A00.1),
    // ordered by the unique primary key `code`.
    it('returns the first page with an exact hasMore', () => {
      const p1 = svc.childrenOf('ICD10CM', 'A00', { offset: 0, limit: 1 });
      expect(p1.children.map((c) => c.code)).toEqual(['A00.0']);
      expect(p1.hasMore).toBe(true);
    });
    it('returns the last page with hasMore false', () => {
      const p2 = svc.childrenOf('ICD10CM', 'A00', { offset: 1, limit: 1 });
      expect(p2.children.map((c) => c.code)).toEqual(['A00.1']);
      expect(p2.hasMore).toBe(false);
    });
    it('does not false-positive hasMore when limit equals the child count', () => {
      const exact = svc.childrenOf('ICD10CM', 'A00', { offset: 0, limit: 2 });
      expect(exact.children.map((c) => c.code)).toEqual(['A00.0', 'A00.1']);
      expect(exact.hasMore).toBe(false);
    });
    it('reconstructs the full child set from consecutive pages by code identity', () => {
      const full = svc
        .childrenOf('ICD10CM', 'A00', { offset: 0, limit: 50 })
        .children.map((c) => c.code);
      const p1 = svc.childrenOf('ICD10CM', 'A00', { offset: 0, limit: 1 }).children;
      const p2 = svc.childrenOf('ICD10CM', 'A00', { offset: 1, limit: 1 }).children;
      expect([...p1, ...p2].map((c) => c.code)).toEqual(full.slice(0, 2));
    });
  });

  describe('searchFts', () => {
    // Fixture: "diabetes" matches four ICD-10-CM rows (E11, E11.9, E11.40, E11.42).
    it('paginates and reconstructs the ranked set by code identity', () => {
      const full = svc.searchFts('diabetes', { offset: 0, limit: 50 }).codes;
      expect(full).toHaveLength(4);
      const p1 = svc.searchFts('diabetes', { offset: 0, limit: 2 });
      const p2 = svc.searchFts('diabetes', { offset: 2, limit: 2 });
      expect(p1.codes).toHaveLength(2);
      expect(p1.hasMore).toBe(true);
      expect(p2.codes).toHaveLength(2);
      expect(p2.hasMore).toBe(false);
      expect([...p1.codes, ...p2.codes].map((c) => c.code)).toEqual(full.map((c) => c.code));
    });
    it('orders deterministically across identical queries (tie-break locked)', () => {
      const a = svc.searchFts('diabetes', { offset: 0, limit: 50 }).codes.map((c) => c.code);
      const b = svc.searchFts('diabetes', { offset: 0, limit: 50 }).codes.map((c) => c.code);
      expect(a).toEqual(b);
    });
    it('reports hasMore false at the exact match count (no >=cap false positive)', () => {
      const exact = svc.searchFts('diabetes', { offset: 0, limit: 4 });
      expect(exact.codes).toHaveLength(4);
      expect(exact.hasMore).toBe(false);
    });
    it('returns an empty final page past the end', () => {
      const past = svc.searchFts('diabetes', { offset: 4, limit: 2 });
      expect(past.codes).toEqual([]);
      expect(past.hasMore).toBe(false);
    });
  });

  describe('mapCode name_to_rxcui', () => {
    // Fixture: substring "a" matches four of five RxNorm concepts, ordered by
    // (length(code), code): 161, 1191, 198440, 1049640.
    it('paginates and reconstructs the drug-name set by RXCUI identity', () => {
      const full = svc.mapCode('a', 'name_to_rxcui', undefined, { offset: 0, limit: 50 });
      expect(full.kind).toBe('ok');
      if (full.kind !== 'ok') return;
      const fullValues = full.hits.map((h) => h.value);
      expect(fullValues).toEqual(['161', '1191', '198440', '1049640']);

      const p1 = svc.mapCode('a', 'name_to_rxcui', undefined, { offset: 0, limit: 2 });
      const p2 = svc.mapCode('a', 'name_to_rxcui', undefined, { offset: 2, limit: 2 });
      if (p1.kind !== 'ok' || p2.kind !== 'ok') throw new Error('expected ok');
      expect(p1.hits.map((h) => h.value)).toEqual(['161', '1191']);
      expect(p1.hasMore).toBe(true);
      expect(p2.hits.map((h) => h.value)).toEqual(['198440', '1049640']);
      expect(p2.hasMore).toBe(false);
      expect([...p1.hits, ...p2.hits].map((h) => h.value)).toEqual(fullValues);
    });
  });

  describe('mapCode rxcui_to_ndc', () => {
    // Fixture: 1049640 carries five package NDCs, ordered by the `ndc` column.
    const ALL_NDCS = ['00904516140', '00904516160', '00904516161', '00904516180', '00904516189'];

    it('paginates and reconstructs the package set by NDC identity', () => {
      const full = svc.mapCode('1049640', 'rxcui_to_ndc', undefined, { offset: 0, limit: 50 });
      if (full.kind !== 'ok') throw new Error('expected ok');
      expect(full.hits.map((h) => h.value)).toEqual(ALL_NDCS);
      expect(full.hasMore).toBe(false);

      const pages = [0, 2, 4].map((offset) =>
        svc.mapCode('1049640', 'rxcui_to_ndc', undefined, { offset, limit: 2 }),
      );
      const values = pages.map((p) => (p.kind === 'ok' ? p.hits.map((h) => h.value) : []));
      expect(values).toEqual([
        ['00904516140', '00904516160'],
        ['00904516161', '00904516180'],
        ['00904516189'],
      ]);
      expect(pages.map((p) => p.kind === 'ok' && p.hasMore)).toEqual([true, true, false]);
      expect(values.flat()).toEqual(ALL_NDCS);
    });

    it('does not false-positive hasMore when the limit equals the package count', () => {
      const exact = svc.mapCode('1049640', 'rxcui_to_ndc', undefined, { offset: 0, limit: 5 });
      expect(exact.kind === 'ok' && exact.hasMore).toBe(false);
    });
  });

  describe('getByCodeWithHierarchy childrenTruncated', () => {
    it('flags truncation when a code has more children than the cap', () => {
      const r = svc.getByCode('A00');
      expect(r.kind).toBe('found');
      if (r.kind !== 'found') return;
      const capped = svc.getByCodeWithHierarchy(r.row, 1);
      expect(capped.children.map((c) => c.code)).toEqual(['A00.0']);
      expect(capped.childrenTruncated).toBe(true);
    });
    it('reports no truncation when the children fit the cap', () => {
      const r = svc.getByCode('A00');
      if (r.kind !== 'found') throw new Error('expected found');
      const full = svc.getByCodeWithHierarchy(r.row, 50);
      expect(full.children.map((c) => c.code)).toEqual(['A00.0', 'A00.1']);
      expect(full.childrenTruncated).toBe(false);
    });
  });

  /** The hierarchy page for `from`, asserting it resolved. */
  function hierarchyPage(
    from: string,
    direction: 'parents' | 'children',
    page = { offset: 0, limit: 50 },
    system?: 'ICD10CM' | 'ICD10PCS',
  ) {
    const result = svc.mapCode(from, direction, system, page);
    if (result.kind !== 'ok') throw new Error(`expected ${from} to resolve, got ${result.kind}`);
    return result;
  }

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/66
  describe('an ICD-10-PCS table row and the complete codes beginning with it', () => {
    it('lists a table row’s codes, caps them, and pages past the end', () => {
      expect(hierarchyPage('0DT', 'children').hits.map((h) => h.value)).toEqual([
        '0DTJ0ZZ',
        '0DTJ4ZZ',
      ]);
      const r = svc.getByCode('0DT');
      if (r.kind !== 'found') throw new Error('expected found');
      const capped = svc.getByCodeWithHierarchy(r.row, 1);
      expect(capped).toMatchObject({ header: true, parent: null, childrenTruncated: true });
      expect(capped.children.map((c) => c.code)).toEqual(['0DTJ0ZZ']);

      const past = hierarchyPage('0DT', 'children', { offset: 2, limit: 1 });
      expect(past).toMatchObject({ hits: [], pastEnd: true });
      // A complete code has no children, which is not a page past the end.
      expect(hierarchyPage('0DTJ4ZZ', 'children', { offset: 2, limit: 1 })).toMatchObject({
        hits: [],
        pastEnd: false,
      });
    });

    it('gives a complete code its table row as parent, and a table row none', () => {
      expect(hierarchyPage('0DTJ4ZZ', 'parents').hits).toEqual([
        {
          source: 'ICD10PCS',
          system: 'ICD10PCS',
          value: '0DT',
          description: 'Gastrointestinal System, Resection',
          addedDate: null,
          lastValidDate: null,
          billable: false,
          header: true,
        },
      ]);
      expect(hierarchyPage('0DT', 'parents').hits).toEqual([]);
      const r = svc.getByCode('02703DZ');
      if (r.kind !== 'found') throw new Error('expected found');
      expect(svc.getByCodeWithHierarchy(r.row)).toMatchObject({ parent: '027', children: [] });
    });

    it('decodes and checks a table row as a header, a complete code as neither', () => {
      expect(svc.searchFts('Gastrointestinal Resection', { limit: 5 }).codes).toEqual([
        expect.objectContaining({ code: '0DT', header: true, billable: false }),
      ]);
      expect(svc.checkCode('0DT')).toMatchObject({
        result: { system: 'ICD10PCS', status: 'valid_header' },
      });
      expect(svc.checkCode('0DTJ4ZZ')).toMatchObject({ result: { status: 'valid_billable' } });
    });
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/72
  describe('an ICD-10-CM level padded with the placeholder X', () => {
    it('names the nearest bundled ancestor as parent, one or two padding levels up', () => {
      for (const [code, parent] of [
        ['S82.66XA', 'S82.66'],
        ['O32.0XX0', 'O32.0'],
        ['T36.0X1A', 'T36.0X1'],
      ] as const) {
        expect(hierarchyPage(code, 'parents').hits.map((h) => h.value)).toEqual([parent]);
        const r = svc.getByCode(code);
        if (r.kind !== 'found') throw new Error('expected found');
        expect(svc.getByCodeWithHierarchy(r.row).parent).toBe(parent);
      }
    });

    it('lists the codes below a padding level among the ancestor’s children, in one order', () => {
      const merged = ['O32.01', 'O32.0XX0', 'O32.0XX1', 'O32.0Z'];
      expect(hierarchyPage('O32.0', 'children').hits.map((h) => h.value)).toEqual(merged);
      const walked: string[] = [];
      for (let offset = 0; ; offset += 3) {
        const page = hierarchyPage('O32.0', 'children', { offset, limit: 3 });
        walked.push(...page.hits.map((h) => h.value));
        if (!page.hasMore) break;
      }
      expect(walked).toEqual(merged);
      expect(hierarchyPage('O32.0', 'children', { offset: 4, limit: 3 })).toMatchObject({
        hits: [],
        pastEnd: true,
      });
      const browsed = svc.browse('ICD10CM', 'S82.66', { offset: 0, limit: 50 });
      expect(browsed.kind === 'codes' && browsed.codes.map((c) => c.code)).toEqual([
        'S82.66XA',
        'S82.66XB',
      ]);
      // A padding level that is a code keeps its own children.
      expect(hierarchyPage('T36.0', 'children').hits.map((h) => h.value)).toEqual(['T36.0X']);
    });
  });
});

describe('listSystems / hasRxNorm', () => {
  it('lists bundled systems in canonical order with counts', () => {
    const systems = svc.listSystems();
    expect(systems.map((s) => s.system)).toEqual(['ICD10CM', 'ICD10PCS', 'HCPCS', 'RXNORM']);
    expect(systems[0]?.codeCount).toBeGreaterThan(0);
  });
  it('reports RxNorm as bundled', () => {
    expect(svc.hasRxNorm()).toBe(true);
  });
  it('records the RxNorm provenance row', () => {
    const rx = svc.listSystems().find((s) => s.system === 'RXNORM');
    expect(rx?.releaseId).toMatch(/RxNorm/);
    expect(rx?.codeCount).toBeGreaterThan(0);
  });
});

describe('toFtsMatch', () => {
  it('builds an AND of prefix-matched quoted tokens', () => {
    expect(toFtsMatch(tokenizeQuery('type 2 diabetes'))).toBe(
      `"type"* AND "2"* AND ("diabetes"* OR "diabete's")`,
    );
  });
  it('returns null when nothing usable remains', () => {
    expect(toFtsMatch(tokenizeQuery('  ()*  '))).toBeNull();
    expect(toFtsMatch(tokenizeQuery('  ()*  '), 'long_desc')).toBeNull();
  });
  it('restricts every token to one column when asked', () => {
    expect(toFtsMatch(tokenizeQuery('oral tablet'), 'long_desc')).toBe(
      'long_desc : "oral"* AND long_desc : "tablet"*',
    );
  });
});

describe('tokenizeQuery', () => {
  it('states a repeated token once, where it first appears', () => {
    expect(tokenizeQuery('Neuropathy diabetic NEUROPATHY neuropathy')).toEqual([
      'neuropathy',
      'diabetic',
    ]);
    // Tokens are compared after normalization, so an operator character that splits
    // one spelling makes the same token as the other.
    expect(tokenizeQuery('type-2 type 2')).toEqual(['type', '2']);
    expect(tokenizeQuery('  ()*  ')).toEqual([]);
  });
});

describe('escapeLike', () => {
  it('escapes LIKE wildcards and the escape char so they match literally', () => {
    expect(escapeLike('50%')).toBe('50\\%');
    expect(escapeLike('a_b')).toBe('a\\_b');
    expect(escapeLike('c\\d')).toBe('c\\\\d');
  });
  it('leaves ordinary drug-name text untouched', () => {
    expect(escapeLike('metformin')).toBe('metformin');
  });
});

describe('ndcCandidates', () => {
  it('normalizes a hyphenated 5-4-2 NDC to one unambiguous 11-digit key', () => {
    expect(ndcCandidates('11111-2222-33')).toEqual({
      candidates: ['11111222233'],
      unambiguous: true,
    });
  });
  it('left-pads a hyphenated 4-4-2 NDC to 5-4-2', () => {
    expect(ndcCandidates('0904-5161-60')).toEqual({
      candidates: ['00904516160'],
      unambiguous: true,
    });
  });
  it('pads the middle segment of a hyphenated 5-3-2 NDC', () => {
    expect(ndcCandidates('12345-678-90')).toEqual({
      candidates: ['12345067890'],
      unambiguous: true,
    });
  });
  it('treats a bare 11-digit value as a single ambiguous candidate (also RXCUI-shaped)', () => {
    expect(ndcCandidates('11111222233')).toEqual({
      candidates: ['11111222233'],
      unambiguous: false,
    });
  });
  it('expands a bare 10-digit value into the three standard segmentations', () => {
    expect(ndcCandidates('0904516160')).toEqual({
      candidates: ['00904516160', '09045016160', '09045161600'],
      unambiguous: false,
    });
  });
  it('returns no candidates for an RXCUI-length integer or a non-NDC shape', () => {
    expect(ndcCandidates('161').candidates).toEqual([]);
    expect(ndcCandidates('E11.9').candidates).toEqual([]);
  });
});

describe('getByCode (RxNorm)', () => {
  it('decodes a bare RXCUI to its concept', () => {
    const r = svc.getByCode('161');
    expect(r.kind).toBe('found');
    if (r.kind === 'found')
      expect(r.row).toMatchObject({ system: 'RXNORM', code: '161', longDesc: 'acetaminophen' });
  });
});

describe('getByNdc', () => {
  it('decodes a bare 11-digit NDC to its RxNorm product', () => {
    const r = svc.getByNdc('11111222233');
    expect(r.kind).toBe('found');
    if (r.kind === 'found') expect(r.rows[0]?.code).toBe('198440');
  });
  it('decodes a hyphenated 5-4-2 NDC', () => {
    const r = svc.getByNdc('11111-2222-33');
    expect(r.kind === 'found' && r.rows[0]?.code).toBe('198440');
  });
  it('decodes a hyphenated 4-4-2 NDC via 11-digit normalization', () => {
    const r = svc.getByNdc('0904-5161-60');
    expect(r.kind === 'found' && r.rows[0]?.code).toBe('1049640');
  });
  it('reports no_match for an unambiguous hyphenated NDC absent from the map', () => {
    expect(svc.getByNdc('99999-8888-77').kind).toBe('no_match');
  });
  it('returns not_ndc for a non-NDC shape (falls through to RXCUI/other)', () => {
    expect(svc.getByNdc('161').kind).toBe('not_ndc');
    expect(svc.getByNdc('E11.9').kind).toBe('not_ndc');
  });
  it('returns not_ndc for a bare-digit NDC candidate with no map hit (may be an RXCUI)', () => {
    expect(svc.getByNdc('99999888877').kind).toBe('not_ndc');
  });
});

describe('mapCode (RxNorm drug directions)', () => {
  it('name_to_rxcui finds concepts by name substring', () => {
    const r = svc.mapCode('acetaminophen', 'name_to_rxcui');
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') expect(r.hits.map((h) => h.value)).toContain('161');
  });
  it('ndc_to_rxcui resolves a hyphenated NDC to its RXCUI', () => {
    const r = svc.mapCode('11111-2222-33', 'ndc_to_rxcui');
    expect(r.kind === 'ok' && r.hits[0]?.value).toBe('198440');
  });
  it('rxcui_to_ndc lists the NDCs for a product', () => {
    const r = svc.mapCode('198440', 'rxcui_to_ndc');
    expect(r.kind === 'ok' && r.hits.map((h) => h.value)).toContain('11111222233');
  });
  it('rxcui_to_ingredients returns the ingredient RXCUIs', () => {
    const r = svc.mapCode('198440', 'rxcui_to_ingredients');
    expect(r.kind === 'ok' && r.hits.map((h) => h.value)).toContain('161');
  });
  it('rxcui_to_brands returns the brand RXCUIs', () => {
    const r = svc.mapCode('198440', 'rxcui_to_brands');
    expect(r.kind === 'ok' && r.hits.map((h) => h.value)).toContain('202433');
  });
  it('source_not_found for an unknown drug name', () => {
    expect(svc.mapCode('zzznotadrug', 'name_to_rxcui').kind).toBe('source_not_found');
  });
  it('source_not_found for a drug name whose LIKE pattern passes SQLite’s limit', () => {
    // A name past the 50,000-byte LIKE pattern limit is the substring of no stored name.
    const name = 'x'.repeat(49_999);
    expect(svc.mapCode(name, 'name_to_rxcui')).toEqual({ kind: 'source_not_found' });
    expect(svc.mapCode(name, 'name_to_rxcui', undefined, { offset: 2, limit: 2 })).toEqual({
      kind: 'source_not_found',
    });
  });
  // https://github.com/cyanheads/medical-codes-mcp-server/issues/35
  it('ndc_to_rxcui refuses a spelling get_code refuses, rather than digit-stripping it', () => {
    // Each one's digits spell the fixture key 11111222233, so a digit-strip lookup
    // would resolve all of them to 198440. None is an FDA segment configuration.
    for (const spelling of [
      '11111 2222 33',
      '11111.2222.33',
      '11111*2222*33',
      '11111/2222/33',
      'NDC NDC 11111-2222-33',
      '11111--2222-33',
      '11-1112-22233', // the 2-4-5 split
      '11111-222233',
      '11111-2222-3-3',
    ]) {
      expect(svc.getByNdc(spelling).kind, spelling).toBe('not_ndc');
      expect(svc.mapCode(spelling, 'ndc_to_rxcui').kind, spelling).toBe('source_not_found');
    }
  });
  it('ndc_to_rxcui still resolves every spelling get_code decodes', () => {
    for (const spelling of ['11111-2222-33', '11111222233', ' 11111-2222-33 ', '\t11111222233 ']) {
      const r = svc.mapCode(spelling, 'ndc_to_rxcui');
      expect(r.kind === 'ok' && r.hits.map((h) => h.value), spelling).toEqual(['198440']);
    }
    for (const spelling of ['0904-5161-60', '0904516160', '00904516160']) {
      const r = svc.mapCode(spelling, 'ndc_to_rxcui');
      expect(r.kind === 'ok' && r.hits.map((h) => h.value), spelling).toEqual(['1049640']);
    }
  });
  it('source_not_found for an NDC absent from the map', () => {
    expect(svc.mapCode('99999-8888-77', 'ndc_to_rxcui').kind).toBe('source_not_found');
  });
  it('ok-empty for a resolvable concept with no packages and no edges', () => {
    // Acetaminophen carries no NDC or ingredients of its own. Aspirin has no
    // brand linked through its fixture product. Both remain resolvable sources.
    for (const [from, direction] of [
      ['161', 'rxcui_to_ndc'],
      ['161', 'rxcui_to_ingredients'],
      ['1191', 'rxcui_to_brands'],
    ] as const) {
      const r = svc.mapCode(from, direction);
      expect(r.kind).toBe('ok');
      if (r.kind === 'ok') {
        expect(r.hits).toEqual([]);
        expect(r.resolvedSystem).toBe('RXNORM');
        // Not a paged-past-the-end empty — the concept has no edges at any offset.
        expect(r.pastEnd).toBeFalsy();
      }
    }
  });

  it('source_not_found for an RXCUI absent from the index', () => {
    // What source_not_found still means on the RXCUI-source directions: the value
    // is not a bundled concept at all.
    for (const direction of ['rxcui_to_ndc', 'rxcui_to_ingredients', 'rxcui_to_brands'] as const) {
      expect(svc.mapCode('999999999', direction).kind).toBe('source_not_found');
    }
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/27
  it('names the product an NDC decoded to instead of returning a bare RXCUI', () => {
    const r = svc.mapCode('11111-2222-33', 'ndc_to_rxcui');
    expect(r.kind === 'ok' && r.hits[0]).toMatchObject({
      value: '198440',
      source: 'NDC',
      description: 'Acetaminophen 500 MG Oral Tablet',
    });
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/28
  it('carries the RxNorm concept type of each ingredient and brand target', () => {
    const ingredients = svc.mapCode('198440', 'rxcui_to_ingredients');
    expect(ingredients.kind === 'ok' && ingredients.hits[0]).toMatchObject({
      value: '161',
      conceptType: 'IN',
    });

    const brands = svc.mapCode('198440', 'rxcui_to_brands');
    expect(brands.kind === 'ok' && brands.hits[0]).toMatchObject({
      value: '202433',
      conceptType: 'BN',
    });

    // The concept type belongs to the drug graph alone — a hierarchy target is a
    // code, so tagging it with one would invent a fact the index does not carry.
    const parents = svc.mapCode('E11.9', 'parents');
    expect(parents.kind === 'ok' && parents.hits).toHaveLength(1);
    expect(parents.kind === 'ok' && parents.hits[0]?.conceptType).toBeUndefined();
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/26
describe('mapCode — a page past the end is not an unmapped source', () => {
  const beyond = { offset: 999_999, limit: 2 };

  it.each([
    ['name_to_rxcui', 'a'],
    ['rxcui_to_ndc', '1049640'],
    ['children', 'A00'],
    ['rxcui_to_classes', '198440'],
    ['class_to_rxcuis', 'N0000008836'],
  ] as const)('returns ok-empty for %s past the last page', (direction, from) => {
    // The same source one call earlier returns hits, so reporting the out-of-range
    // window as source_not_found makes the tool contradict itself.
    const firstPage = svc.mapCode(from, direction, undefined, { offset: 0, limit: 2 });
    expect(firstPage.kind === 'ok' && firstPage.hits.length).toBeGreaterThan(0);

    const past = svc.mapCode(from, direction, undefined, beyond);
    expect(past.kind).toBe('ok');
    if (past.kind === 'ok') {
      expect(past.hits).toEqual([]);
      expect(past.hasMore).toBe(false);
      expect(past.resolvedSystem).toBe(firstPage.kind === 'ok' ? firstPage.resolvedSystem : null);
      // The flag, not the offset, is what lets the tool word the notice — an empty
      // page at a non-zero offset is past-the-end only when results exist to pass.
      expect(past.pastEnd).toBe(true);
    }
  });

  it.each([
    ['children', 'E1140'],
    ['rxcui_to_ndc', '161'],
    ['rxcui_to_classes', '202433'],
    ['class_to_rxcuis', 'N0000193873'],
  ] as const)('does not call %s past-the-end when the source has no edges at all', (d, from) => {
    // Same out-of-range offset, opposite cause: nothing was skipped, because there
    // was nothing to skip. Flagging these as past-the-end would send the caller
    // back for a first page that is equally empty.
    const past = svc.mapCode(from, d, d === 'children' ? 'ICD10CM' : undefined, beyond);
    expect(past.kind).toBe('ok');
    if (past.kind === 'ok') {
      expect(past.hits).toEqual([]);
      expect(past.pastEnd).toBeFalsy();
    }
  });

  it('still reports a genuinely unmapped source at any offset', () => {
    // The probe must confirm the source, not merely wave every empty page through:
    // a name and an RXCUI that resolve to nothing stay source_not_found off page one.
    expect(svc.mapCode('zzznotadrug', 'name_to_rxcui', undefined, beyond).kind).toBe(
      'source_not_found',
    );
    expect(svc.mapCode('999999999', 'rxcui_to_ndc', undefined, beyond).kind).toBe(
      'source_not_found',
    );
    expect(svc.mapCode('999999999', 'rxcui_to_classes', undefined, beyond).kind).toBe(
      'source_not_found',
    );
    expect(svc.mapCode('N9999999999', 'class_to_rxcuis', undefined, beyond).kind).toBe(
      'source_not_found',
    );
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/34
describe('mapCode (RxClass class directions)', () => {
  const firstPage = { offset: 0, limit: 200 };
  const values = (r: ReturnType<CodeIndexService['mapCode']>) =>
    r.kind === 'ok'
      ? r.hits.map((h) => `${h.classType}:${h.value}:${h.relation}:${h.via ?? ''}`)
      : [];

  it('reconstructs each direction from consecutive pages of every size', () => {
    for (const [from, direction] of [
      ['198440', 'rxcui_to_classes'],
      ['161', 'rxcui_to_classes'],
      ['D010146', 'class_to_rxcuis'],
      ['N0000008836', 'class_to_rxcuis'],
    ] as const) {
      const full = values(svc.mapCode(from, direction, undefined, firstPage));
      expect(full.length).toBeGreaterThan(1);
      for (const limit of [1, 2, 3]) {
        const walked: string[] = [];
        for (let offset = 0; offset < full.length + limit; offset += limit) {
          walked.push(...values(svc.mapCode(from, direction, undefined, { offset, limit })));
        }
        expect(walked, `${direction} ${from} limit ${limit}`).toEqual(full);
      }
    }
  });

  it('never repeats a class × source × relation on one RXCUI', () => {
    for (const from of ['161', '1191', '198440', '1049640', '202433']) {
      const page = svc.mapCode(from, 'rxcui_to_classes', undefined, firstPage);
      if (page.kind !== 'ok') throw new Error(`${from} did not resolve`);
      const keys = page.hits.map((h) => `${h.classType}|${h.value}|${h.source}|${h.relation}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('narrows both directions to one class type', () => {
    const narrowed = svc.mapCode('198440', 'rxcui_to_classes', undefined, firstPage, 'DISEASE');
    expect(values(narrowed)).toEqual([
      'DISEASE:D004342:ci_with:161',
      'DISEASE:D010146:may_prevent:161',
      'DISEASE:D010146:may_treat:161',
    ]);
    const members = svc.mapCode('D010146', 'class_to_rxcuis', undefined, firstPage, 'DISEASE');
    expect(values(members)).toHaveLength(2);
    const excluded = svc.mapCode('D010146', 'class_to_rxcuis', undefined, firstPage, 'CHEM');
    expect(excluded).toMatchObject({ kind: 'ok', hits: [] });
  });

  it('names the class nodes a class ID resolves to, whatever the classType filter', () => {
    const page = svc.mapCode('n0000193873', 'class_to_rxcuis', undefined, firstPage, 'MOA');
    expect(page).toMatchObject({
      kind: 'ok',
      resolvedSystem: null,
      hits: [],
      sourceClasses: [{ classType: 'EPC', className: 'Diuretic' }],
    });
    expect(svc.classNodes(' cn103 ')).toEqual([
      { classType: 'VA', className: 'NON-OPIOID ANALGESICS' },
    ]);
    expect(svc.classNodes('161')).toEqual([]);
  });

  it('ignores classType on every other direction', () => {
    expect(svc.mapCode('198440', 'rxcui_to_ingredients', undefined, firstPage, 'EPC')).toEqual(
      svc.mapCode('198440', 'rxcui_to_ingredients', undefined, firstPage),
    );
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/34
describe('hasClassLayer / classLayer', () => {
  it('reports the fixture class layer with every bundled source in order', () => {
    expect(svc.hasClassLayer()).toBe(true);
    const layer = svc.classLayer();
    expect(layer?.classCount).toBe(12);
    expect(layer?.edgeCount).toBe(11);
    expect(layer?.sources.map((s) => s.source)).toEqual([
      'MEDRT',
      'FDASPL',
      'FMTSME',
      'VA',
      'RXNORM',
      'CDC',
    ]);
    expect(layer?.sources.find((s) => s.source === 'CDC')?.version).toBeNull();
  });
});

describe('mapCode (hierarchy resolution)', () => {
  it('ambiguous for a hierarchy source present in two systems', () => {
    const r = svc.mapCode('A0100', 'parents');
    expect(r.kind).toBe('ambiguous');
    if (r.kind === 'ambiguous') expect(r.systems).toEqual(['ICD10CM', 'HCPCS']);
  });
  it('carries the target description on a hierarchy parent hit', () => {
    const r = svc.mapCode('A0100', 'parents', 'ICD10CM');
    expect(r.kind === 'ok' && r.hits[0]).toMatchObject({
      value: 'A01.0',
      description: 'Typhoid fever',
    });
  });
});

/** Every fixture RxNorm concept, read through search so the rows come off the index. */
function rxnormHits() {
  return svc.searchFts('a', { system: 'RXNORM', limit: 200 }).codes;
}

// https://github.com/cyanheads/medical-codes-mcp-server/issues/37
describe('RxNorm has no billing concept', () => {
  it('decodes every RxNorm concept with billable null, never the stored placeholder', () => {
    const hits = rxnormHits();
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      expect(hit.system).toBe('RXNORM');
      expect(hit.billable).toBeNull();
      // The non-goal holds: an RxNorm concept is not a header either.
      expect(hit.header).toBe(false);
    }
  });

  it('projects a directly-fetched RxNorm row the same way', () => {
    const r = svc.getByCode('161');
    expect(r.kind).toBe('found');
    if (r.kind === 'found') expect(CodeIndexService.project(r.row).billable).toBeNull();
  });

  it('keeps a boolean billable on every other system', () => {
    for (const code of ['E11.9', 'E11', '0DTJ4ZZ', 'J0120', 'K0552']) {
      const r = svc.getByCode(code);
      expect(r.kind).toBe('found');
      if (r.kind === 'found')
        expect(typeof CodeIndexService.project(r.row).billable).toBe('boolean');
    }
  });

  it.each([
    ['161', undefined],
    ['161', 'RXNORM'],
    ['198440', undefined],
    ['202433', 'RXNORM'],
  ] as const)('checks %s (system %s) as valid, with no why-not', (code, system) => {
    const r = svc.checkCode(code, system);
    expect(r.kind).toBe('resolved');
    if (r.kind === 'resolved') {
      expect(r.result).toMatchObject({ system: 'RXNORM', code, status: 'valid' });
      expect(r.result.whyNot).toBeUndefined();
    }
  });

  it('still excludes every RxNorm concept from a billable-only search', () => {
    expect(svc.searchFts('a', { system: 'RXNORM', billableOnly: true, limit: 200 }).codes).toEqual(
      [],
    );
    const anySystem = svc.searchFts('acetaminophen', { billableOnly: true, limit: 200 }).codes;
    expect(anySystem.some((hit) => hit.system === 'RXNORM')).toBe(false);
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/42
describe('RxNorm publishes no short description', () => {
  it('returns shortDescription null and keeps the term type in chapter', () => {
    const byCode = new Map(rxnormHits().map((hit) => [hit.code, hit]));
    expect(byCode.get('161')).toMatchObject({
      description: 'acetaminophen',
      shortDescription: null,
      chapter: 'IN',
    });
    expect(byCode.get('198440')).toMatchObject({
      description: 'Acetaminophen 500 MG Oral Tablet',
      shortDescription: null,
      chapter: 'SCD',
    });
    for (const hit of byCode.values()) expect(hit.shortDescription).toBeNull();

    // The brand concept "Tylenol" is outside the "a" search; decode it directly.
    const brand = svc.getByCode('202433');
    expect(brand.kind === 'found' && CodeIndexService.project(brand.row)).toMatchObject({
      description: 'Tylenol',
      shortDescription: null,
      chapter: 'BN',
    });
  });

  it('keeps the term-type chapter filter working', () => {
    const scd = svc.searchFts('a', { system: 'RXNORM', chapter: 'SCD', limit: 200 }).codes;
    expect(scd.map((hit) => hit.code).sort()).toEqual(['1049640', '198440']);
    expect(scd.every((hit) => hit.chapter === 'SCD')).toBe(true);
  });

  it('leaves the short description of the other systems untouched', () => {
    const r = svc.getByCode('E11.9');
    expect(r.kind === 'found' && CodeIndexService.project(r.row).shortDescription).toBe(
      'Type 2 diab w/o complications',
    );
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/43
describe('checkCode on a National Drug Code', () => {
  it.each([
    ['11111-2222-33', '198440'], // hyphenated 5-4-2
    ['11111222233', '198440'], // bare 11-digit
    ['0904-5161-60', '1049640'], // hyphenated 4-4-2, padded to 11 digits
    ['0904516160', '1049640'], // bare 10-digit
  ])('names %s as an NDC and points at the tools that decode it', (ndc, rxcui) => {
    const r = svc.checkCode(ndc);
    expect(r.kind).toBe('resolved');
    if (r.kind === 'resolved') {
      expect(r.result.status).toBe('unknown');
      expect(r.result.ndc).toBe(true);
      expect(r.result.whyNot).toMatch(/National Drug Code \(NDC\)/);
      expect(r.result.whyNot).toContain(rxcui);
      expect(r.result.whyNot).not.toMatch(/matches no bundled code shape/);
      expect(r.result.whyNot).not.toMatch(/No RxNorm concept matches/);
    }
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/53
  it.each([
    '99999-8888-77', // hyphenated
    '99999888877', // bare 11 digits
    '9999988887', // bare 10 digits
  ])('names the well-formed NDC %s that nothing maps to as an NDC too', (value) => {
    const r = svc.checkCode(value);
    expect(r.kind === 'resolved' && r.result).toMatchObject({ status: 'unknown', ndc: true });
    expect(r.kind === 'resolved' && r.result.whyNot).toMatch(/no bundled drug maps to it/i);
    expect(r.kind === 'resolved' && r.result.whyNot).not.toMatch(/CPT/);
  });

  it.each([
    ['2-152-1', /not present in any bundled code system/], // malformed segment widths
    ['12-34-56-78', /not present in any bundled code system/], // four segments
    ['999998888777', /No RxNorm concept matches/], // bare 12 digits: no NDC width
    ['99213', /CPT/], // a CPT code keeps its out-of-scope sentence
  ])('keeps the non-NDC message for %s', (value, message) => {
    const r = svc.checkCode(value);
    expect(r.kind).toBe('resolved');
    if (r.kind === 'resolved') {
      expect(r.result.status).toBe('unknown');
      expect(r.result.ndc).toBeUndefined();
      expect(r.result.whyNot).toMatch(message);
      expect(r.result.whyNot).not.toMatch(/NDC/);
    }
  });
});

/** Run `fn` against a build whose RxNorm tables are empty, restoring the real answer after. */
function withoutRxNorm<T>(fn: () => T): T {
  const spy = vi.spyOn(svc, 'hasRxNorm').mockReturnValue(false);
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}

const RXCUI_HINT =
  'Check the RXCUI against the current RxNorm release. This index covers ingredients, brand names, clinical and branded drugs and packs.';
const CPT_SENTENCE =
  'If this is a CPT or HCPCS Level I code, those are out of scope — this server bundles ICD-10-CM, ICD-10-PCS, HCPCS Level II, and RxNorm.';
const CPT_SENTENCE_NO_RXNORM =
  'RxNorm is not present in this build, and CPT / HCPCS Level I are out of scope — this build carries ICD-10-CM, ICD-10-PCS, and HCPCS Level II.';

// https://github.com/cyanheads/medical-codes-mcp-server/issues/38
describe('the CPT / HCPCS Level I out-of-scope sentence', () => {
  it('words a bare-integer checkCode miss exactly as it has since #8', () => {
    const r = svc.checkCode('99213');
    expect(r.kind === 'resolved' && r.result.whyNot).toBe(
      `No RxNorm concept matches "99213". ${CPT_SENTENCE}`,
    );
  });

  it('words the same miss exactly in a build without RxNorm', () => {
    const r = withoutRxNorm(() => svc.checkCode('99213'));
    expect(r.kind === 'resolved' && r.result.whyNot).toBe(
      `"99213" looks like an RxNorm RXCUI or a CPT / HCPCS Level I code. ${CPT_SENTENCE_NO_RXNORM}`,
    );
  });

  it('comes from one function, in the variant the build calls for', () => {
    expect(svc.outOfScopeNote()).toBe(CPT_SENTENCE);
    expect(withoutRxNorm(() => svc.outOfScopeNote())).toBe(CPT_SENTENCE_NO_RXNORM);
  });
});

/** checkCode's whyNot for a value it could not resolve. */
function missReason(code: string, system?: 'ICD10CM' | 'ICD10PCS' | 'HCPCS' | 'RXNORM'): string {
  const r = svc.checkCode(code, system);
  expect(r.kind === 'resolved' && r.result.status).toBe('unknown');
  return r.kind === 'resolved' ? (r.result.whyNot ?? '') : '';
}

// https://github.com/cyanheads/medical-codes-mcp-server/issues/48
describe('checkCode under an explicit system', () => {
  it.each([
    ['E11.9', 'RXNORM', 'ICD-10-CM', 'ICD10CM'],
    ['J0120', 'RXNORM', 'HCPCS Level II', 'HCPCS'],
    ['0DTJ4ZZ', 'RXNORM', 'ICD-10-PCS', 'ICD10PCS'],
    ['J0120', 'ICD10CM', 'HCPCS Level II', 'HCPCS'],
    ['161', 'ICD10CM', 'RxNorm', 'RXNORM'],
  ] as const)(
    'names the system that holds %s when %s does not, with no CPT sentence',
    (code, system, label, holder) => {
      const whyNot = missReason(code, system);
      expect(whyNot).toContain(`"${code}"`);
      expect(whyNot).toContain(`it is a code in ${label}`);
      expect(whyNot).toContain(`Re-call with system "${holder}"`);
      expect(whyNot).not.toMatch(/CPT|out of scope/);
    },
  );

  it('names every other system that holds the string', () => {
    // A0100 is an ICD-10-CM code and a HCPCS code, and no RxNorm concept.
    expect(missReason('A0100', 'RXNORM')).toContain('it is a code in ICD-10-CM and HCPCS Level II');
  });

  it('keeps the CPT sentence for a bare integer no bundled system holds', () => {
    // Explicit RXNORM is worded exactly as the auto-detected miss.
    expect(missReason('99213', 'RXNORM')).toBe(
      `No RxNorm concept matches "99213". ${CPT_SENTENCE}`,
    );
    expect(missReason('99213', 'RXNORM')).toBe(missReason('99213'));
    expect(withoutRxNorm(() => missReason('99213', 'RXNORM'))).toBe(
      `"99213" looks like an RxNorm RXCUI or a CPT / HCPCS Level I code. ${CPT_SENTENCE_NO_RXNORM}`,
    );
    // Another explicit system keeps its own generic lead and gains the sentence.
    expect(missReason('43239', 'ICD10CM')).toBe(
      `No ICD-10-CM code matches "43239" in the bundled release. ${CPT_SENTENCE}`,
    );
  });

  it('keeps the generic message for a letter-bearing value no system holds', () => {
    expect(missReason('ZZ9Q', 'RXNORM')).toBe(
      'No RxNorm concept matches "ZZ9Q" in the bundled release.',
    );
    expect(missReason('ZZ9Q', 'ICD10CM')).toBe(
      'No ICD-10-CM code matches "ZZ9Q" in the bundled release.',
    );
  });

  it('names the missed system by its label on every not-found path', () => {
    // One wording per system, whether auto-detected or named, and whether or not
    // another system holds the value: RxNorm misses a concept, the others a code.
    const leads = [
      missReason('E11.99'), // auto-detected ICD-10-CM shape
      missReason('U9999'), // auto-detected HCPCS shape (ICD-10-CM excludes U)
      missReason('E11.9', 'RXNORM'), // held by ICD-10-CM
      missReason('161', 'HCPCS'), // held by RxNorm
      missReason('ZZ9Q', 'ICD10PCS'),
    ].map((whyNot) => whyNot.split(' matches ')[0]);
    expect(leads).toEqual([
      'No ICD-10-CM code',
      'No HCPCS Level II code',
      'No RxNorm concept',
      'No HCPCS Level II code',
      'No ICD-10-PCS code',
    ]);
  });

  it('leaves the NDC wording and the auto-detected wording as they were', () => {
    expect(missReason('11111-2222-33', 'RXNORM')).toMatch(/National Drug Code \(NDC\)/);
    expect(missReason('ZZ9Q')).toBe(
      '"ZZ9Q" is not present in any bundled code system (ICD-10-CM, ICD-10-PCS, HCPCS Level II, RxNorm), and matches no bundled code shape.',
    );
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/59
describe('noMatch', () => {
  it.each([
    ['ICD10CM', 'No ICD-10-CM code matches "X"'],
    ['RXNORM', 'No RxNorm concept matches "X"'],
    [['HCPCS'], 'No HCPCS Level II code matches "X"'],
    [['ICD10PCS', 'RXNORM'], 'No ICD-10-PCS code or RxNorm concept matches "X"'],
    [['ICD10CM', 'HCPCS'], 'No ICD-10-CM or HCPCS Level II code matches "X"'],
    [['ICD10CM', 'ICD10PCS'], 'No ICD-10-CM or ICD-10-PCS code matches "X"'],
  ] as const)('leads a miss in %j as %j', (systems, lead) => {
    expect(noMatch(systems, 'X')).toBe(lead);
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/59
describe('checkCode with no system names every shape the missed value fits', () => {
  it.each([
    // A 7-digit integer is RXCUI- and PCS-shaped; 7 digits is the commonest RXCUI length.
    ['1049631', `No ICD-10-PCS code or RxNorm concept matches "1049631". ${RXCUI_HINT}`],
    ['R9999', 'No ICD-10-CM or HCPCS Level II code matches "R9999" in the bundled release.'],
    ['A019999', 'No ICD-10-CM or ICD-10-PCS code matches "A019999" in the bundled release.'],
  ])('words the multi-shape miss %s against every shape', (code, whyNot) => {
    expect(missReason(code)).toBe(whyNot);
  });

  it.each([
    // R9999 is also HCPCS-shaped, but the ICD-10-CM display form names ICD-10-CM alone.
    ['R99.99', 'No ICD-10-CM code matches "R99.99" in the bundled release.'],
    ['U9999', 'No HCPCS Level II code matches "U9999" in the bundled release.'],
    ['99999999', `No RxNorm concept matches "99999999". ${RXCUI_HINT}`],
    // Dots are stripped before shape detection, so this is ICD-10-PCS-shaped alone.
    ['ZZZ99.99', 'No ICD-10-PCS code matches "ZZZ99.99" in the bundled release.'],
  ])('keeps the single-shape miss %s worded as it was', (code, whyNot) => {
    expect(missReason(code)).toBe(whyNot);
  });

  it('keeps echoing the first shape as the miss system', () => {
    const r = svc.checkCode('1049631');
    expect(r.kind === 'resolved' && r.result).toMatchObject({
      system: 'ICD10PCS',
      code: '1049631',
      status: 'unknown',
    });
  });

  it('names only the searched shapes in a build without RxNorm', () => {
    expect(withoutRxNorm(() => missReason('1049631'))).toBe(
      `No ICD-10-PCS code matches "1049631" in the bundled release. RxNorm is not present in this build.`,
    );
    expect(withoutRxNorm(() => missReason('99999999'))).toBe(
      '"99999999" looks like an RxNorm RXCUI. RxNorm is not present in this build.',
    );
  });

  it('leaves the explicit-system miss of a multi-shape value on the named system', () => {
    expect(missReason('1049631', 'ICD10PCS')).toBe(
      'No ICD-10-PCS code matches "1049631" in the bundled release.',
    );
    expect(missReason('1049631', 'RXNORM')).toBe(
      `No RxNorm concept matches "1049631". ${RXCUI_HINT}`,
    );
    expect(missReason('R9999', 'HCPCS')).toBe(
      'No HCPCS Level II code matches "R9999" in the bundled release.',
    );
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/61
describe('isIcd10cmDisplayForm', () => {
  it.each(['A01.00', ' a01.00 ', 'E11.9', 'QA0.1234', 'ZZZ.9'])(
    'reads %j as display form',
    (raw) => {
      expect(isIcd10cmDisplayForm(raw)).toBe(true);
    },
  );
  it.each(['A0100', 'A01.', 'A0.100', 'A010.0', 'A01..00', 'A01.0.0', '.A0100', 'B00', ''])(
    'does not read %j as display form',
    (raw) => {
      expect(isIcd10cmDisplayForm(raw)).toBe(false);
    },
  );
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/61
describe('the ICD-10-CM display form of a code two systems hold', () => {
  it('resolves to ICD-10-CM on every auto-detecting path, disclosing the other holder', () => {
    for (const raw of ['A01.00', ' a01.00 ']) {
      const got = svc.getByCode(raw);
      expect(got.kind).toBe('found');
      if (got.kind === 'found') {
        expect(got.row).toMatchObject({ system: 'ICD10CM', code: 'A0100' });
        expect(got.alsoIn).toEqual(['HCPCS']);
      }

      const checked = svc.checkCode(raw);
      expect(checked.kind === 'resolved' && checked.result).toEqual({
        system: 'ICD10CM',
        code: 'A01.00',
        status: 'valid_billable',
        lastValidDate: null,
        alsoIn: ['HCPCS'],
      });

      const mapped = svc.mapCode(raw, 'parents');
      expect(mapped).toMatchObject({
        kind: 'ok',
        resolvedSystem: 'ICD10CM',
        alsoIn: ['HCPCS'],
        hits: [{ system: 'ICD10CM', value: 'A01.0' }],
      });
    }
  });

  it.each(['A0100', 'A0.100', 'A010.0', 'A01.0.0'])(
    'keeps %j ambiguous, since only the display form names ICD-10-CM',
    (raw) => {
      expect(svc.getByCode(raw)).toEqual({ kind: 'ambiguous', systems: ['ICD10CM', 'HCPCS'] });
      expect(svc.checkCode(raw)).toEqual({ kind: 'ambiguous', systems: ['ICD10CM', 'HCPCS'] });
      expect(svc.mapCode(raw, 'parents')).toEqual({
        kind: 'ambiguous',
        systems: ['ICD10CM', 'HCPCS'],
      });
    },
  );

  it('leaves an explicit system authoritative over the dot', () => {
    const forced = svc.getByCode('A01.00', 'HCPCS');
    expect(forced.kind === 'found' && forced.row).toMatchObject({ system: 'HCPCS', code: 'A0100' });
    expect(forced.kind === 'found' && forced.alsoIn).toEqual(['ICD10CM']);
    expect(svc.checkCode('A01.00', 'HCPCS')).toMatchObject({
      kind: 'resolved',
      result: { system: 'HCPCS', code: 'A0100', alsoIn: ['ICD10CM'] },
    });
  });

  it('leaves a dotted value ICD-10-CM does not hold resolving and missing as before', () => {
    // J0120 is HCPCS alone: the dot is a preference among holders, never an exclusion.
    const hcpcs = svc.getByCode('J01.20');
    expect(hcpcs.kind === 'found' && hcpcs.row).toMatchObject({ system: 'HCPCS', code: 'J0120' });
    expect(hcpcs.kind === 'found' && hcpcs.alsoIn).toEqual([]);
    // B00 is the shape-decided CM/PCS collision; its undotted 3 characters carry no dot.
    expect(svc.checkCode('B00')).toMatchObject({
      result: { system: 'ICD10CM', alsoIn: ['ICD10PCS'] },
    });
    // An absent value keeps its miss: the display form names ICD-10-CM, as it did.
    expect(missReason('R99.99')).toBe('No ICD-10-CM code matches "R99.99" in the bundled release.');
    expect(svc.getByCode('R99.99').kind).toBe('not_found');
  });
});

/** `system:code` for every non-RxNorm row of a search, in rank order. */
function nonRxNormRanking(query: string, filters: { system?: 'ICD10CM' } = {}): string[] {
  return svc
    .searchFts(query, { ...filters, limit: 200 })
    .codes.filter((hit) => hit.system !== 'RXNORM')
    .map((hit) => `${hit.system}:${hit.code}`);
}

// https://github.com/cyanheads/medical-codes-mcp-server/issues/45
describe('search outside RxNorm keeps its matching and ranking', () => {
  it.each([
    [
      'a',
      'ICD10PCS:0DTJ0ZZ ICD10CM:T36 ICD10PCS:0DTJ4ZZ ICD10CM:A01 ICD10CM:T36.0 ICD10CM:T36.0X ICD10CM:T36.0X1 ICD10PCS:027 HCPCS:A HCPCS:J ICD10CM:S82 ICD10PCS:02703DZ ICD10CM:T36.0X1A ICD10CM:O32.0XX0 HCPCS:E0110 ICD10CM:O32.0Z HCPCS:K0552 HCPCS:A0100 HCPCS:A4206 HCPCS:E HCPCS:J0120 HCPCS:K ICD10CM:A00 ICD10CM:A00.0 ICD10CM:A00.1 ICD10CM:B00 ICD10CM:E11 ICD10CM:E11.40 ICD10CM:E11.42 ICD10CM:E11.9 ICD10CM:I10 ICD10CM:O32 ICD10CM:O32.0 ICD10CM:O32.0XX1 ICD10CM:S82.6 ICD10CM:S82.66 ICD10CM:S82.66XA ICD10CM:S82.66XB ICD10PCS:0DT ICD10PCS:B00 ICD10PCS:B00B0ZZ',
    ],
    [
      's',
      'HCPCS:A HCPCS:A4206 ICD10PCS:0DT HCPCS:K0552 ICD10CM:B00 ICD10CM:O32.0Z ICD10CM:O32.01 ICD10CM:T36 ICD10PCS:B00 ICD10PCS:B00B0ZZ ICD10PCS:02703DZ HCPCS:A0100 HCPCS:E0110 HCPCS:J ICD10CM:A01 ICD10CM:A01.00 ICD10CM:E11 ICD10CM:E11.40 ICD10CM:E11.42 ICD10CM:E11.9 ICD10CM:I10 ICD10CM:O32 ICD10CM:O32.0 ICD10CM:O32.0XX0 ICD10CM:O32.0XX1 ICD10CM:S82.6 ICD10CM:S82.66 ICD10CM:S82.66XA ICD10CM:S82.66XB ICD10CM:T36.0 ICD10CM:T36.0X ICD10CM:T36.0X1 ICD10CM:T36.0X1A ICD10PCS:027 ICD10PCS:0DTJ0ZZ ICD10PCS:0DTJ4ZZ',
    ],
    [
      'in',
      'HCPCS:J0120 ICD10CM:B00 HCPCS:K0552 ICD10CM:S82 ICD10CM:T36.0X1A ICD10PCS:02703DZ ICD10CM:S82.66XA HCPCS:E0110 ICD10CM:S82.66XB HCPCS:A4206 HCPCS:J ICD10CM:O32.0Z ICD10CM:T36 ICD10CM:T36.0 ICD10CM:T36.0X ICD10CM:T36.0X1 ICD10PCS:0DT ICD10PCS:B00 ICD10PCS:B00B0ZZ',
    ],
  ])('ranks the non-RxNorm rows of an all-systems "%s" search unchanged', (query, expected) => {
    expect(nonRxNormRanking(query)).toEqual(expected.split(' '));
  });

  it('ranks a system-filtered search unchanged', () => {
    expect(nonRxNormRanking('type', { system: 'ICD10CM' })).toEqual([
      'ICD10CM:E11',
      'ICD10CM:E11.9',
      'ICD10CM:E11.42',
      'ICD10CM:E11.40',
      'ICD10CM:S82.66XB',
    ]);
  });

  it('still matches a HCPCS row on its short description alone', () => {
    // "Nonemergency transport taxi" / "Non-emergency transportation; taxi", and
    // "Sup/access ext infus pump,each", whose long form never says "access".
    for (const [query, code] of [
      ['nonemergency', 'A0100'],
      ['access', 'K0552'],
    ] as const) {
      for (const system of [undefined, 'HCPCS'] as const) {
        const hits = svc.searchFts(query, { ...(system && { system }), limit: 50 }).codes;
        expect(hits.map((hit) => `${hit.system}:${hit.code}`)).toEqual([`HCPCS:${code}`]);
      }
    }
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/45
describe('RxNorm matching reads only the drug name', () => {
  it('returns no RxNorm concept for a term type the name does not contain', () => {
    for (const query of ['scd', 'SCD', 'bn']) {
      for (const system of [undefined, 'RXNORM'] as const) {
        const hits = svc.searchFts(query, { ...(system && { system }), limit: 200 }).codes;
        expect(
          hits.filter((hit) => hit.system === 'RXNORM'),
          `${query} in ${system ?? 'every system'}`,
        ).toEqual([]);
      }
    }
  });

  it('returns only the concepts whose name holds the term, with an exact hasMore', () => {
    // "in" is the IN term type and a substring of four fixture names (aspirin,
    // acetaminophen, and the two products). With the type unread, none of the four
    // matches a whole token, so all come from the substring tier in code order.
    const all = svc.searchFts('in', { system: 'RXNORM', limit: 200 });
    expect(all.codes.map((hit) => hit.code)).toEqual(['1049640', '1191', '161', '198440']);
    for (const hit of all.codes) expect(hit.description?.toLowerCase()).toContain('in');

    // "s" prefix-matched the SCD type, so 198440 ("Acetaminophen 500 MG Oral
    // Tablet", no "s") used to come back. Two names hold an "s".
    const page1 = svc.searchFts('s', { system: 'RXNORM', offset: 0, limit: 1 });
    expect(page1.codes.map((hit) => hit.code)).toEqual(['1049640']);
    expect(page1.hasMore).toBe(true);
    const page2 = svc.searchFts('s', { system: 'RXNORM', offset: 1, limit: 1 });
    expect(page2.codes.map((hit) => hit.code)).toEqual(['1191']);
    expect(page2.hasMore).toBe(false);
    const exact = svc.searchFts('s', { system: 'RXNORM', offset: 0, limit: 2 });
    expect(exact.codes).toHaveLength(2);
    expect(exact.hasMore).toBe(false);
    expect(svc.searchFts('s', { system: 'RXNORM', offset: 2, limit: 2 })).toEqual({
      codes: [],
      hasMore: false,
    });
  });

  it('resolves name_to_rxcui on the name alone', () => {
    for (const name of ['scd', 'SCD', 'bn', 'BN']) {
      expect(svc.mapCode(name, 'name_to_rxcui').kind, name).toBe('source_not_found');
    }
    const r = svc.mapCode('in', 'name_to_rxcui');
    expect(r.kind === 'ok' && r.hits.map((hit) => hit.value)).toEqual([
      '161',
      '1191',
      '198440',
      '1049640',
    ]);
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/67
describe('the name_to_rxcui and ndc_to_rxcui targets carry their term type', () => {
  it('tags every name_to_rxcui hit, past the first page too', () => {
    const typed = (r: ReturnType<CodeIndexService['mapCode']>) =>
      r.kind === 'ok' ? r.hits.map((h) => [h.value, h.conceptType]) : [];
    expect(typed(svc.mapCode('a', 'name_to_rxcui'))).toEqual([
      ['161', 'IN'],
      ['1191', 'IN'],
      ['198440', 'SCD'],
      ['1049640', 'SCD'],
    ]);
    expect(typed(svc.mapCode('a', 'name_to_rxcui', undefined, { offset: 2, limit: 1 }))).toEqual([
      ['198440', 'SCD'],
    ]);
    expect(typed(svc.mapCode('tylenol', 'name_to_rxcui'))).toEqual([['202433', 'BN']]);
  });

  it('tags the product an NDC decodes to', () => {
    for (const [ndc, rxcui] of [
      ['11111-2222-33', '198440'],
      ['0904-5161-60', '1049640'],
    ] as const) {
      const r = svc.mapCode(ndc, 'ndc_to_rxcui');
      expect(r.kind === 'ok' && r.hits, ndc).toEqual([
        expect.objectContaining({ value: rxcui, conceptType: 'SCD' }),
      ]);
    }
  });
});

const ICD9_SENTENCE =
  'ICD-9-CM codes (diagnoses written NNN.NN, external causes ENNN.N, procedures NN.NN) are not bundled — find the current ICD-10-CM or ICD-10-PCS code by description with medcode_search_codes.';
const NO_SHAPE = (code: string) =>
  `"${code}" is not present in any bundled code system (ICD-10-CM, ICD-10-PCS, HCPCS Level II, RxNorm), and matches no bundled code shape.`;

// https://github.com/cyanheads/medical-codes-mcp-server/issues/69
describe('a dot between two digits rules a value out as an RXCUI', () => {
  it.each([
    ['161', ['RXNORM']],
    [' 161 ', ['RXNORM']],
    ['.161', ['RXNORM']],
    ['161.', ['RXNORM']],
    [' ..161.. ', ['RXNORM']],
    ['16.1', []],
    ['1.6.1', []],
    ['16..1', []],
    ['119.1', []],
    // Seven digits stay ICD-10-PCS-shaped: every other system keeps its dot-blind shape.
    ['104.9640', ['ICD10PCS']],
    ['1049640', ['ICD10PCS', 'RXNORM']],
    ['E11.9', ['ICD10CM']],
    ['ZZZ99.99', ['ICD10PCS']],
  ] as const)('reads the shape of %j as %j', (raw, shapes) => {
    expect(svc.detectSystem(raw)).toEqual(shapes);
  });

  it('keeps a dotted RXCUI out of RxNorm membership, on every lookup', () => {
    // 1191 is aspirin, and 119.1 is how ICD-9-CM writes a diagnosis.
    expect(svc.systemsHolding('119.1')).toEqual([]);
    expect(svc.getByCode('119.1')).toEqual({ kind: 'not_found' });
    expect(svc.getByCode('119.1', 'RXNORM')).toEqual({ kind: 'not_found' });
    for (const direction of [
      'parents',
      'children',
      'rxcui_to_ndc',
      'rxcui_to_ingredients',
      'rxcui_to_brands',
      'rxcui_to_classes',
    ] as const) {
      expect(svc.mapCode('119.1', direction).kind, direction).toBe('source_not_found');
      expect(svc.mapCode('1980.440', direction).kind, direction).toBe('source_not_found');
    }
  });

  it('still resolves an RXCUI with a dot before or after it, to the same answer', () => {
    for (const raw of ['.1191', '1191.', ' 1191. ']) {
      expect(svc.systemsHolding(raw), raw).toEqual(['RXNORM']);
      const got = svc.getByCode(raw);
      expect(got.kind === 'found' && got.row.code, raw).toBe('1191');
      const checked = svc.checkCode(raw);
      expect(checked.kind === 'resolved' && checked.result, raw).toMatchObject({
        system: 'RXNORM',
        code: '1191',
        status: 'valid',
      });
    }
    // The drug directions read the same RXCUI, so the hits match the undotted call's.
    for (const [raw, bare, direction] of [
      ['1191.', '1191', 'rxcui_to_classes'],
      ['.198440', '198440', 'rxcui_to_classes'],
      ['198440.', '198440', 'rxcui_to_ndc'],
      ['.198440', '198440', 'rxcui_to_ingredients'],
      ['198440.', '198440', 'rxcui_to_brands'],
    ] as const) {
      const dotted = svc.mapCode(raw, direction, undefined, { offset: 0, limit: 200 });
      const plain = svc.mapCode(bare, direction, undefined, { offset: 0, limit: 200 });
      expect(dotted.kind === 'ok' && dotted.hits.length, `${direction} ${raw}`).toBeGreaterThan(0);
      expect(dotted, `${direction} ${raw}`).toEqual(plain);
    }
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/69
describe('the ICD-9-CM sentence', () => {
  it('treats a V spelling as a hint, leaving the bundled shapes in place', () => {
    expect(svc.detectSystem(' v5811 ')).toEqual(['ICD10CM', 'HCPCS']);
    expect(missReason('V58.11')).toMatch(
      /^No ICD-10-CM code matches "V58\.11".*ICD-9-CM is not bundled/,
    );
    expect(missReason(' v08 ', 'RXNORM')).toMatch(
      /^No RxNorm concept matches "v08".*ICD-9-CM is not bundled/,
    );
    for (const code of ['V08', 'V01.9', 'V099', 'V10.00', 'V89.99', 'V900', 'V91.99']) {
      expect(isPossibleIcd9cmVCode(code), code).toBe(true);
    }
    for (const code of ['V00.1', 'V01', 'V08.', 'V0.8', 'V92.0', 'V99.99', 'V25.011', 'V25.0X']) {
      expect(isPossibleIcd9cmVCode(code), code).toBe(false);
    }
  });

  it('limits HCPCS warnings to the CMS v32 overlaps, in either spelling', () => {
    for (const code of [
      'V2501',
      'V2502',
      'V2503',
      'V2511',
      'V2512',
      'V2513',
      'V2629',
      'V2631',
      'V2632',
    ]) {
      expect(isPossibleIcd9cmVCode(code, 'HCPCS'), code).toBe(true);
      expect(isPossibleIcd9cmVCode(` v${code.slice(1, 3)}.${code.slice(3)} `, 'HCPCS'), code).toBe(
        true,
      );
    }
    for (const code of ['V2020', 'V2500', 'V25.10', 'V26.28', 'V2630', 'V5210']) {
      expect(isPossibleIcd9cmVCode(code, 'HCPCS'), code).toBe(false);
    }
  });

  it.each([
    '250.00',
    '250.0',
    '401.9',
    '36.06',
    ' 250.00 ',
    '724.2',
    '119.1',
    '432.39',
    // https://github.com/cyanheads/medical-codes-mcp-server/issues/74 — procedure categories.
    '00.1',
    '01.2',
    '02.7',
    // https://github.com/cyanheads/medical-codes-mcp-server/issues/71 — external causes,
    // E000–E030 and E800–E999, one digit after the dot, in either case.
    'E880.9',
    ' e880.9 ',
    'E888.9',
    'E010.0',
    'E011.0',
    'E849.0',
    'E000.0',
    'E030.9',
    'E800.0',
    'E999.1',
  ])('reads %j as ICD-9-CM form', (raw) => {
    expect(isIcd9cmForm(raw)).toBe(true);
  });
  it.each([
    '2500.0',
    '25000',
    '250',
    '250.',
    '.25',
    '250.000',
    '2.5',
    '250..00',
    'V70.0',
    'V01.0',
    'E11.9',
    // Stems outside ICD-9-CM's external-cause ranges stay dot-blind (#61).
    'E031.0',
    'E116.5',
    'E799.9',
    // Not written as an external-cause code: a dot elsewhere, two decimals, or none.
    'E88.09',
    'E8809',
    'E880',
    'E880.',
    'E880.99',
    'E880.9.',
    'EE880.9',
    'F880.9',
    'E 880.9',
    '',
  ])('does not read %j as ICD-9-CM form', (raw) => {
    expect(isIcd9cmForm(raw)).toBe(false);
  });

  it('closes an auto-detected miss on an ICD-9-CM form, after the no-shape lead', () => {
    expect(missReason('250.00')).toBe(`${NO_SHAPE('250.00')} ${ICD9_SENTENCE}`);
    expect(missReason(' 36.06 ')).toBe(`${NO_SHAPE('36.06')} ${ICD9_SENTENCE}`);
    // 119.1 used to resolve as aspirin (RXCUI 1191).
    expect(missReason('119.1')).toBe(`${NO_SHAPE('119.1')} ${ICD9_SENTENCE}`);
    // A build without RxNorm words it the same: no RxNorm wording either way.
    expect(withoutRxNorm(() => missReason('250.00'))).toBe(missReason('250.00'));
  });

  it('closes an explicit-system miss on one, with no CPT sentence', () => {
    expect(missReason('119.1', 'RXNORM')).toBe(
      `No RxNorm concept matches "119.1" in the bundled release. ${ICD9_SENTENCE}`,
    );
    expect(missReason('250.00', 'ICD10CM')).toBe(
      `No ICD-10-CM code matches "250.00" in the bundled release. ${ICD9_SENTENCE}`,
    );
  });

  it('leaves every other miss without it', () => {
    expect(missReason('2500.0')).toBe(NO_SHAPE('2500.0'));
    expect(missReason('ZZ9Q')).toBe(NO_SHAPE('ZZ9Q'));
    expect(missReason('99213')).toBe(`No RxNorm concept matches "99213". ${CPT_SENTENCE}`);
    expect(missReason('E11.99')).toBe('No ICD-10-CM code matches "E11.99" in the bundled release.');
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/71
// https://github.com/cyanheads/medical-codes-mcp-server/issues/74
describe('a value in ICD-9-CM form resolves in no bundled system', () => {
  /**
   * Fixture values whose characters, undotted, are a bundled row: E011.0 (ICD-9-CM
   * external cause, computer keyboarding) over HCPCS E0110 (forearm crutches), and
   * 02.7 (an ICD-9-CM procedure spelling) over the ICD-10-PCS table row 027.
   */
  const SPELLED_OVER = [
    ['E011.0', 'HCPCS', 'E0110'],
    [' e011.0 ', 'HCPCS', 'E0110'],
    ['02.7', 'ICD10PCS', '027'],
  ] as const;
  const PAGE = { offset: 0, limit: 7 };

  it.each(SPELLED_OVER)(
    'misses %j, with and without system, though %s holds %s',
    (raw, sys, row) => {
      // The row the dot-blind lookup used to land on is still there, undotted.
      expect(svc.getByCode(row, sys).kind).toBe('found');
      expect(svc.systemsHolding(raw)).toEqual([]);
      expect(svc.detectSystem(raw)).toEqual([]);
      for (const system of [undefined, 'ICD10CM', 'ICD10PCS', 'HCPCS', 'RXNORM'] as const) {
        expect(svc.getByCode(raw, system), `${raw} ${system}`).toEqual({ kind: 'not_found' });
        for (const direction of ['parents', 'children'] as const) {
          expect(svc.mapCode(raw, direction, system), `${direction} ${raw} ${system}`).toEqual({
            kind: 'source_not_found',
          });
        }
      }
    },
  );

  it('closes every checkCode miss on one with the sentence, never naming a holder', () => {
    expect(missReason('E011.0')).toBe(`${NO_SHAPE('E011.0')} ${ICD9_SENTENCE}`);
    expect(missReason(' e011.0 ')).toBe(`${NO_SHAPE('e011.0')} ${ICD9_SENTENCE}`);
    expect(missReason('02.7')).toBe(`${NO_SHAPE('02.7')} ${ICD9_SENTENCE}`);
    expect(missReason('E011.0', 'HCPCS')).toBe(
      `No HCPCS Level II code matches "E011.0" in the bundled release. ${ICD9_SENTENCE}`,
    );
    expect(missReason('E011.0', 'ICD10CM')).toBe(
      `No ICD-10-CM code matches "E011.0" in the bundled release. ${ICD9_SENTENCE}`,
    );
    expect(missReason('02.7', 'ICD10PCS')).toBe(
      `No ICD-10-PCS code matches "02.7" in the bundled release. ${ICD9_SENTENCE}`,
    );
    expect(missReason('02.7', 'RXNORM')).toBe(
      `No RxNorm concept matches "02.7" in the bundled release. ${ICD9_SENTENCE}`,
    );
  });

  it.each([
    ['HCPCS', 'E011.0', 'HCPCS Level II'],
    ['ICD10CM', 'E011.0', 'ICD-10-CM'],
    ['ICD10PCS', '02.7', 'ICD-10-PCS'],
    ['ICD10PCS', 'E011.0', 'ICD-10-PCS'],
  ] as const)(
    'fails a %s browse of %j as an unknown node, with the sentence',
    (system, node, label) => {
      expect(svc.browse(system, node, PAGE)).toEqual({
        kind: 'unknown_node',
        reason: `No ${label} code matches "${node}" in the bundled release. ${ICD9_SENTENCE}`,
      });
    },
  );

  it('leaves the RxNorm browse, which reads no node, as it was', () => {
    expect(svc.browse('RXNORM', '02.7', PAGE)).toEqual({
      kind: 'codes',
      codes: [],
      hasMore: false,
    });
  });

  it('keeps every other spelling of the same rows dot-blind', () => {
    // A dot anywhere but ICD-9-CM's place still reaches the row (#61), the display
    // form included — a preference among holders, never an exclusion.
    for (const raw of ['E0110', 'E.0110', 'E0.110', 'E01.10', 'E0110.', '.E0110']) {
      const r = svc.getByCode(raw);
      expect(r.kind === 'found' && r.row, raw).toMatchObject({ system: 'HCPCS', code: 'E0110' });
    }
    for (const raw of ['027', '0.27', '027.', '.027']) {
      const r = svc.getByCode(raw);
      expect(r.kind === 'found' && r.row, raw).toMatchObject({ system: 'ICD10PCS', code: '027' });
    }
    // An external-cause spelling outside E000–E030 / E800–E999 is no ICD-9-CM code.
    const cm = svc.getByCode('E114.0');
    expect(cm.kind === 'found' && cm.row).toMatchObject({ system: 'ICD10CM', code: 'E1140' });
    expect(svc.browse('ICD10PCS', '027', PAGE)).toMatchObject({
      kind: 'codes',
      codes: [{ code: '02703DZ' }],
    });
    expect(svc.browse('HCPCS', 'E0110', PAGE)).toEqual({
      kind: 'codes',
      codes: [],
      hasMore: false,
    });
  });
});

const PCS_GUIDANCE =
  'medcode_browse_hierarchy lists the sections (system ICD10PCS, no node); find a complete 7-character ICD-10-PCS code by description with medcode_search_codes.';

// https://github.com/cyanheads/medical-codes-mcp-server/issues/73
describe('an ICD-10-PCS section value missed as a code', () => {
  it.each([
    ['0', 'Medical and Surgical'],
    [' 1 ', 'Obstetrics'],
    ['2', 'Placement'],
  ])('reads %j as the section %s', (raw, meaning) => {
    expect(svc.pcsSection(raw)).toBe(meaning);
    expect(svc.pcsSectionNote(raw.trim())).toBe(
      `"${raw.trim()}" is the ICD-10-PCS section "${meaning}", not a code. ${PCS_GUIDANCE}`,
    );
  });

  it.each(['3', '00', '0D', '0DT', 'Z', '.', ''])('reads %j as no section', (raw) => {
    expect(svc.pcsSection(raw)).toBeNull();
    expect(svc.pcsSectionNote(raw)).toBeNull();
  });

  it('words an ICD10PCS miss on a section value as one, with no CPT sentence', () => {
    expect(missReason('0', 'ICD10PCS')).toBe(
      `No ICD-10-PCS code matches "0" in the bundled release. "0" is the ICD-10-PCS section "Medical and Surgical", not a code. ${PCS_GUIDANCE}`,
    );
  });

  it('leaves every other miss of the value as it was', () => {
    // Not a section in the fixture's axis table; non-RxNorm explicit systems stay plain misses (#120).
    expect(missReason('3', 'ICD10PCS')).toBe(
      'No ICD-10-PCS code matches "3" in the bundled release.',
    );
    // Only an ICD10PCS lookup reads a section.
    expect(missReason('0', 'ICD10CM')).toBe(
      'No ICD-10-CM code matches "0" in the bundled release.',
    );
    expect(missReason('0')).toBe(`No RxNorm concept matches "0". ${RXCUI_HINT}`);
  });
});
