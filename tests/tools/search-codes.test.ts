/**
 * @fileoverview Search across title and inclusion-term tiers in an isolated index.
 * @module tests/tools/search-codes.test
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { encodeNextCursor } from '@/mcp-server/tools/definitions/_pagination.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { searchCodesTool } from '@/mcp-server/tools/definitions/search-codes.tool.js';
import {
  getCodeIndexService,
  initCodeIndexService,
} from '@/services/code-index/code-index-service.js';
import { SCHEMA_SQL } from '@/services/code-index/schema.js';
import {
  drugNamePatterns,
  likeSubstring,
  toFtsMatch,
  tokenizeQuery,
  variant,
} from '@/services/code-index/search-query.js';
import { readCommonMark } from '../helpers/commonmark.ts';
import { withIsolatedIndex } from '../helpers/isolated-index.ts';

const dir = mkdtempSync(join(tmpdir(), 'medcode-search-'));
const file = join(dir, 'index.db');
beforeAll(async () => {
  const sql = `${SCHEMA_SQL}
    INSERT INTO build_meta(system, release_id, built_at)
      VALUES ('ICD10CM','fixture','2026-01-01'),('HCPCS','fixture','2026-01-01'),('RXNORM','fixture','2026-01-01');
    INSERT INTO codes(system, code, long_desc, short_desc, chapter, effective, terminated, billable)
    VALUES ('ICD10CM','A01','Kidney stone',NULL,'A','20260101',NULL,1),
      ('ICD10CM','A02','Kidney gemstone',NULL,'A','20260201',NULL,1),
      ('ICD10CM','A03','Renal',NULL,'A','20260301',NULL,1),
      ('ICD10CM','A04','History',NULL,'A','20260401',NULL,1),
      ('ICD10CM','A05','History',NULL,'A','20260501',NULL,0),
      ('ICD10CM','B01','Parkinson''s disease',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B02','Shoulder, subsequent encounter',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B03','COVID-19',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B10','Hodgkin lymphoma',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B11','Down syndrome',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B12','Mechanical breakdown of implant',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B13','Wilson''s disease',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B14','Metabolic condition',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B15','Thermal burn of forearm',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B16','Barrett''s esophagus',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B17','Patient''s medication noncompliance',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B18','Patient surviving cardiac arrest',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B20','Type 2A von Willebrand disease',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B21','Pneumococcal type 20 infection',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B22','Chronic hepatic condition, stage 3a',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B23','Service code 11 billing entry',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B24','Vitamin E, 11 mg supplement',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B25','Strain CNCM I-1079 culture',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B27','Unrelated entry for inclusion tests',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B28','Hypertensive pregnancy disorder',NULL,'B',NULL,NULL,1),
      ('ICD10CM','E11','Metabolic syndrome',NULL,'B',NULL,NULL,0),
      ('HCPCS','G9134','Oncology; disease status; non-hodgkin''s lymphoma, stage iii or iv at diagnosis',NULL,'G',NULL,NULL,0),
      ('HCPCS','Q5107','Injection, biosimilar, 10 mg','Inj mvasi 10 mg','Q',NULL,NULL,0),
      ('HCPCS','J9271','Pembrolizumab 1 mg',NULL,'J','20261001','20261101',0),
      ('HCPCS','J0001','Pembrolizumab 1mg',NULL,'J','20261002','20261031',0),
      ('RXNORM','1','Metformin 2.5 MG / 1000 MG',NULL,'SCD',NULL,NULL,0),
      ('RXNORM','2','Metformin 5 MG/ML',NULL,'SCD',NULL,NULL,0),
      ('RXNORM','3','Metformin 15 MG',NULL,'SCD',NULL,NULL,0),
      ('RXNORM','4','Lipitor',NULL,'BN',NULL,NULL,0),
      ('RXNORM','5','Amoxicillin / Clavulanate',NULL,'MIN',NULL,NULL,0),
      ('RXNORM','6','Amoxicillin / Clavulanate 20 MG/ML',NULL,'SCD',NULL,NULL,0),
      ('RXNORM','7','Drug 20 MG/ML / Other 10 MG/ML [Brand 20/10]',NULL,'SBD',NULL,NULL,0);
    INSERT INTO ndc_map VALUES ('00002015201','4');
    INSERT INTO rxnorm_rel VALUES ('6','has_ingredient','5','MIN');
    INSERT INTO codes_fts SELECT system,code,short_desc,long_desc FROM codes;
    CREATE VIRTUAL TABLE IF NOT EXISTS cm_terms USING fts5(code UNINDEXED, term, tokenize='unicode61');
    INSERT INTO cm_terms VALUES ('A01','Kidney stone'),('A02','Kidney stone'),
      ('A03','Stone in *kidney*'),('A03','Kidney stones'),
      ('A04','Kidney gemstone'),('A05','Stone'),('A05','Kidney'),
      ('B14','Kimmelstiel-Wilson disease'),('B14','Breakdown of device'),
      ('B27','Service code 11 note'),('B27','Strain CNCM I-1079 note'),
      ('B27','Documented stage 3b finding'),('B27','Deracoxib 12 mg note'),
      ('B27','Pd-103 implant note'),('B27','Pd, 1 mg note'),
      ('B28','Direct I10 reference');
  `;
  execFileSync(
    'bun',
    [
      '-e',
      "import {Database} from 'bun:sqlite'; const db = new Database(process.argv[1]); db.exec(await Bun.stdin.text()); db.close()",
      file,
    ],
    { input: sql },
  );
  vi.stubEnv('MEDCODE_DB_PATH', file);
  await initCodeIndexService();
});
afterAll(() => {
  getCodeIndexService().close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true });
});

async function search(args: Record<string, unknown>) {
  const result = await runToolContract(searchCodesTool, args as never);
  expect(result.isError).toBeFalsy();
  const text = readCommonMark(
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
  );
  const data = result.structuredContent as {
    codes: { code: string; matchedTerm?: string }[];
    nextCursor?: string;
    notice?: string;
  };
  if (data.notice) expect(text).toContain(data.notice);
  for (const hit of data.codes) {
    expect(text).toContain(hit.code);
    if (hit.matchedTerm) expect(text).toContain(hit.matchedTerm);
  }
  return { data, text, ids: data.codes.map((hit) => hit.code) };
}

it('keeps literal and substring titles before notes', async () => {
  expect((await search({ query: 'kidney stone', limit: 2 })).ids).toEqual(['A01', 'A02']);
  expect((await search({ query: 'pembrolizumab 1mg' })).ids).toContain('J0001');
  expect((await search({ query: 'shoulders' })).ids).toEqual([]);
});

it('answers a query of many terms from every tier', async () => {
  const kidney = 'k ki kid kidn kidne kidney';
  const stone = 's st sto ston stone';
  const every = await search({ query: `${kidney} ${stone}` });
  expect(every.ids).toEqual((await search({ query: 'kidney stone' })).ids);
  expect(every.ids).toEqual(['A01', 'A02', 'A03', 'A04']);
  // No title holds all of these, and one inclusion term does.
  const { data } = await search({ query: `i in ${kidney} ${stone}` });
  expect(data.codes).toMatchObject([{ code: 'A03', matchedTerm: 'Stone in *kidney*' }]);
  expect((await search({ query: `${kidney} ${stone} absent` })).ids).toEqual([]);
});

it('keeps punctuation inside quantities and preserves meaningful short words', () => {
  expect(tokenizeQuery('a, 0.5 / 1,000 5% Parkinson’s + covid-19 é & the no without % ..')).toEqual(
    ['a', '0.5', '1,000', '5%', "parkinson's", 'covid', '19', 'é', 'no', 'without'],
  );
  expect(tokenizeQuery('THE the')).toEqual(['the']);
  expect(tokenizeQuery('... & / + ®')).toEqual([]);
});

it('applies the first thousand distinct joined strengths across all tiers', () => {
  const query = Array.from({ length: 1001 }, (_, i) => `${i}mg`).join(' ');
  expect(getCodeIndexService().searchFts(query, { limit: 1 })).toEqual({
    codes: [],
    hasMore: false,
    unappliedTerms: 1,
  });
});

it('walks all tiers once without joining notes or duplicating titles', async () => {
  const query = 'kidney stone';
  let cursor: string | undefined;
  for (const [code, term] of [
    ['A01', undefined],
    ['A02', undefined],
    ['A03', 'Stone in *kidney*'],
    ['A04', 'Kidney gemstone'],
  ]) {
    const { data, ids } = await search({ query, limit: 1, cursor });
    expect(ids).toEqual([code]);
    expect(data.codes[0]?.matchedTerm).toBe(term);
    cursor = data.nextCursor;
    expect(Boolean(cursor)).toBe(code !== 'A04');
  }
  expect(
    (
      await search({
        query: 'kidney & the /stone',
        chapter: ' a ',
        addedSince: '2026-03-01',
        billableOnly: true,
      })
    ).ids,
  ).toEqual(['A03', 'A04']);
});

it.each([
  ['kidney & stone', 'A01'],
  ['parkinsons disease', 'B01'],
  ['covid19', 'B03'],
  ['pembrolizumab 1mg', 'J9271'],
  ['kidney the stone', 'A01'],
])('reads %s', async (query, code) => {
  expect((await search({ query })).ids).toContain(code);
});

it('keeps numeric boundaries in both tiers', async () => {
  expect((await search({ query: 'metformin 5mg' })).ids).toEqual(['2']);
  expect((await search({ query: 'formin 5mg' })).ids).toEqual(['2']);
  expect((await search({ query: 'metformin 2.5mg' })).ids).toEqual(['1']);
});

it('uses literal, spaced, and mixed slashes with identical past-end predicates', () => {
  const map = (name: string, offset = 0) =>
    getCodeIndexService().mapCode(name, 'name_to_rxcui', undefined, { offset, limit: 1 });
  expect(map('®')).toEqual({ kind: 'source_not_found' });
  expect(map('5 MG/ML')).toMatchObject({ hits: [{ value: '2' }] });
  expect(map('Lipitor®')).toMatchObject({ hits: [{ value: '4' }] });
  expect(map('Amoxicillin/clavulanate')).toMatchObject({ hits: [{ value: '5' }], hasMore: true });
  expect(map('Amoxicillin/clavulanate', 1)).toMatchObject({
    hits: [{ value: '6' }],
    hasMore: false,
  });
  expect(map('Amoxicillin/clavulanate', 2)).toMatchObject({ hits: [], pastEnd: true });
  expect(map('Amoxicillin/clavulanate   20 MG/ML')).toMatchObject({ hits: [{ value: '6' }] });
  expect(map('Drug 20 MG/ML/Other 10 MG/ML [Brand 20/10]')).toMatchObject({
    hits: [{ value: '7' }],
  });
});

it('returns normalized name matches and unmapped marks on the wire', async () => {
  const map = (from: string) =>
    runToolContract(mapCodesTool, { direction: 'name_to_rxcui', from } as never);
  const hit = await map('Lipitor®');
  expect(hit.structuredContent).toMatchObject({ hits: [{ value: '4', description: 'Lipitor' }] });
  expect(hit.content).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('Lipitor') })]),
  );
  const miss = await map('®');
  expect(miss.isError).toBe(true);
  expect(JSON.stringify(miss.content)).toContain('no_mapping');
});

it('filters before paging, orders by date, and honors the last valid day', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-01T12:00:00Z') });
  try {
    const filters = { system: 'HCPCS', addedSince: '2026-10-01', endedSince: '2026-10-31' };
    const { ids, data, text } = await search(filters);
    expect(ids).toEqual(['J9271', 'J0001']);
    expect(data).toMatchObject({ effectiveQuery: '', appliedFilters: filters });
    expect(text).toContain('2026-10-31');
    expect(text).toContain('2026-10-01');
    expect(
      (await search({ system: 'HCPCS', endedSince: '2026-10-31', addedSince: '  ' })).ids,
    ).toEqual(['J0001', 'J9271']);
    expect((await search({ ...filters, billableOnly: true })).ids).toEqual(['J9271']);
    expect((await search({ ...filters, query: '&' })).ids).toEqual([]);
    const {
      data: { nextCursor },
    } = await search({ ...filters, limit: 1 });
    expect(nextCursor).toBeTruthy();
    expect(
      (await search({ ...filters, billableOnly: true, cursor: nextCursor })).data.notice,
    ).toMatch(/past the last/);
    expect(
      (await search({ ...filters, addedSince: '2027-01-01', cursor: nextCursor })).data.notice,
    ).toMatch(/No codes matched/);
  } finally {
    vi.useRealTimers();
  }
});

it('rejects empty selectors and impossible dates', () => {
  expect(() => searchCodesTool.input.parse({})).toThrow(/query.*addedSince.*endedSince/);
  expect(() => searchCodesTool.input.parse({ query: 'x', endedSince: '2026-02-29' })).toThrow();
});

it('explains only actual chapter and code evidence', async () => {
  expect((await search({ query: 'renal', system: 'ICD10CM', chapter: '4' })).data.notice).toMatch(
    /chapter.*A, B/i,
  );
  expect((await search({ query: 'renal', system: 'ICD10CM', chapter: 'B' })).data.notice).toMatch(
    /Broaden/,
  );
  expect((await search({ query: 'J9271' })).data.notice).toContain('medcode_get_code');
  expect((await search({ query: '00002015201' })).data.notice).toMatch(/NDC.*omit system/i);
  expect((await search({ query: 'J9999' })).data.notice).toMatch(/Broaden/);
  expect(
    (await search({ query: 'metformin', system: 'RXNORM', billableOnly: true })).data.notice,
  ).toBe(
    'RxNorm has no billing concept, so billableOnly excludes every RxNorm concept. Drop billableOnly to search RXNORM.',
  );
});

it('characterizes existing query variants, FTS translation, and literal patterns', () => {
  expect(variant('500mg')).toEqual({ kind: 'strength', text: '500 mg' });
  expect(variant('2.5mg')).toEqual({ kind: 'strength', text: '2.5 mg' });
  expect(variant('.5mg')).toEqual({ kind: 'strength', text: '.5 mg' });
  expect(variant('1,000mg')).toEqual({ kind: 'strength', text: '1,000 mg' });
  expect(variant('covid19')).toEqual({ kind: 'numbered', text: 'covid-19' });
  expect(variant('shoulders')).toEqual({ kind: 'possessive', text: "shoulder's" });
  expect(variant('burns')).toEqual({ kind: 'possessive', text: "burn's" });
  expect(variant('abc')).toBeUndefined();
  expect(toFtsMatch(['metformin', '500mg'])).toBe('"metformin"* AND ("500mg"* OR "500 mg"*)');
  expect(toFtsMatch(['covid19'])).toBe('("covid19"* OR "covid-19"*)');
  expect(toFtsMatch(['shoulders'])).toBe('("shoulders"* OR "shoulder\'s")');
  expect(likeSubstring('50%')).toBe('%50\\%%');
  expect(likeSubstring('a'.repeat(50_000))).toBeNull();
  expect(drugNamePatterns('Amoxicillin / Clavulanate®')).toEqual([
    '%Amoxicillin / Clavulanate®%',
    '%Amoxicillin / Clavulanate%',
    '%Amoxicillin/Clavulanate%',
  ]);
  expect(drugNamePatterns('a\u0000b')).toEqual([]);
});

it('matches bare-titled eponyms from joined s and apostrophe s without mid-word or plural bleed (#115)', async () => {
  expect(toFtsMatch(['hodgkins'])).toBe('("hodgkins"* OR "hodgkin\'s" OR "hodgkin")');
  expect(toFtsMatch(["hodgkin's"])).toBe('("hodgkin\'s" OR "hodgkin")');
  expect(variant('sjögrens')).toEqual({ kind: 'possessive', text: "sjögren's", bare: 'sjogren' });
  expect(variant('sjögrens'.normalize('NFD'))).toEqual({
    kind: 'possessive',
    text: `${'sjögren'.normalize('NFD')}'s`,
    bare: 'sjogren',
  });
  expect(variant('waldenströms'.normalize('NFD'))).toEqual({
    kind: 'possessive',
    text: `${'waldenström'.normalize('NFD')}'s`,
    bare: 'waldenstrom',
  });
  expect(toFtsMatch(["hodgkin's"], 'long_desc')).toBe(
    '(long_desc : "hodgkin\'s" OR long_desc : "hodgkin")',
  );
  expect((await search({ query: 'hodgkins lymphoma' })).ids).toEqual(['B10', 'G9134']);
  expect((await search({ query: "hodgkin's lymphoma" })).ids).toEqual(['B10', 'G9134']);
  // Tier 1 substring path finds bare Hodgkin title via word-bounded GLOB (ordered by system, code).
  expect((await search({ query: 'hodgkins mphoma' })).ids).toEqual(['G9134', 'B10']);
  expect((await search({ query: "hodgkin's mphoma" })).ids).toEqual(['G9134', 'B10']);
  // Exact bare word blocks mid-word hits like "breakdown" in title and cm_terms tiers.
  expect((await search({ query: 'downs' })).ids).toEqual(['B11']);
  expect((await search({ query: "down's" })).ids).toEqual(['B11']);
  expect((await search({ query: 'downs plant' })).ids).toEqual([]);
  expect((await search({ query: 'downs device' })).ids).toEqual([]);
  // Exact possessive title ranks ahead of bare cm_terms hit; matchedTerm reaches both surfaces.
  const wilson = await search({ query: 'wilsons disease' });
  expect(wilson.ids).toEqual(['B13', 'B14']);
  expect(wilson.data.codes[1]?.matchedTerm).toBe('Kimmelstiel-Wilson disease');
  // Ordinary plurals do not match singular titles, and short stems never match mid-word.
  expect((await search({ query: 'burns' })).ids).toEqual([]);
  expect((await search({ query: 'retts' })).ids).toEqual([]);
  for (const word of [
    'burns',
    'fractures',
    'shoulders',
    'ulcers',
    'lesions',
    'tumors',
    'stones',
    'cysts',
    'pains',
    'rashes',
    'walkers',
    'diamonds',
    'moons',
    'sweets',
    'picks',
    'stills',
    'hunters',
    'bells',
    'robins',
    'christians',
    'vivos',
    'calves',
    'conns',
    'jeunes',
    'severs',
  ]) {
    const v = variant(word);
    expect(v && 'bare' in v ? v.bare : undefined, word).toBeUndefined();
  }
});

it('omits the FTS prefix star on explicit apostrophe-s tokens', async () => {
  expect(toFtsMatch(["patient's"])).toBe('"patient\'s"');
  expect(toFtsMatch(["shoulder's"])).toBe('"shoulder\'s"');
  expect((await search({ query: "patient's" })).ids).toEqual(['B17']);
  expect((await search({ query: "shoulder's" })).ids).toEqual([]);
});

it('strips trailing and leading non-decimal periods before dedupe, stopwords, and variants (#116)', async () => {
  expect(tokenizeQuery('metformin 500mg. 500mg.. 2.5mg. 2.5. .5 .5. .5mg .5mg. 0.5')).toEqual([
    'metformin',
    '500mg',
    '2.5mg',
    '2.5',
    '.5',
    '.5mg',
    '0.5',
  ]);
  expect(tokenizeQuery('.covid19 ..parkinsons. e11.9. u.s. diabetes.diabetes')).toEqual([
    'covid19',
    'parkinsons',
    'e11.9',
    'u.s',
    'diabetes.diabetes',
  ]);
  expect(tokenizeQuery('diabetes the.')).toEqual(['diabetes']);
  expect(tokenizeQuery('the. the')).toEqual(['the']);
  expect(tokenizeQuery("hodgkins. hodgkin's. lymphoma.")).toEqual([
    'hodgkins',
    "hodgkin's",
    'lymphoma',
  ]);
  expect((await search({ query: 'metformin 5mg.' })).ids).toEqual(['2']);
  expect((await search({ query: 'metformin 5mg..' })).ids).toEqual(['2']);
  expect((await search({ query: 'metformin 2.5mg.' })).ids).toEqual(['1']);
  expect((await search({ query: 'metformin 2.5.' })).ids).toEqual(['1']);
  expect((await search({ query: 'parkinsons. disease' })).ids).toEqual(['B01']);
  expect((await search({ query: '.parkinsons disease' })).ids).toEqual(['B01']);
  expect((await search({ query: 'covid19.' })).ids).toEqual(['B03']);
  expect((await search({ query: '.covid19' })).ids).toEqual(['B03']);
  expect((await search({ query: 'hodgkins. lymphoma' })).ids).toEqual(['B10', 'G9134']);
  expect((await search({ query: "hodgkin's. lymphoma" })).ids).toEqual(['B10', 'G9134']);
  // Pasted codes with trailing periods keep their medcode_get_code notice.
  expect((await search({ query: 'J9271.' })).data.notice).toContain('medcode_get_code');
  expect((await search({ query: 'E11.' })).data.notice).toContain('medcode_get_code');
  // Dot trimming scales linearly with input length.
  expect(tokenizeQuery(`${'.'.repeat(100_000)}covid19${'.'.repeat(100_000)}`)).toEqual(['covid19']);
  expect(tokenizeQuery(`${'.'.repeat(100_000)}5${'.'.repeat(100_000)}`)).toEqual(['.5']);
});

it('enforces word and digit boundaries on numbered variants across all tiers (#119)', async () => {
  // Pasted category E11 drops mid-word ("code 11"), punctuation ("E, 11"), and cm_terms noise,
  // surfacing the medcode_get_code notice.
  const e11 = await search({ query: 'E11' });
  expect(e11.ids).toEqual([]);
  expect(e11.data.notice).toContain('medcode_get_code');
  // I10 drops digit-prefix ("I-1079") and short_desc mid-word ("mvasi 10"), keeping literal cm_terms hit.
  const i10 = await search({ query: 'I10' });
  expect(i10.ids).toEqual(['B28']);
  expect(i10.data.codes[0]?.matchedTerm).toBe('Direct I10 reference');
  // Letter-suffixed variants stay in Tier 0 while digit-prefixed noise is dropped.
  expect((await search({ query: 'type2' })).ids).toEqual(['B20']);
  const stage3 = await search({ query: 'stage3' });
  expect(stage3.ids).toEqual(['B22', 'B27']);
  expect(stage3.data.codes[0]?.matchedTerm).toBeUndefined();
  expect(stage3.data.codes[1]?.matchedTerm).toBe('Documented stage 3b finding');
  // Mid-word and punctuation-separated cm_terms hits stay blocked.
  expect((await search({ query: 'b12' })).ids).toEqual([]);
  expect((await search({ query: 'pd1' })).ids).toEqual([]);
});

it('discloses missing date fields on explicit-system date searches without misleading advice (#118)', async () => {
  const cases = [
    [
      { endedSince: '2026-10-01', system: 'ICD10CM' },
      'ICD-10-CM codes do not carry termination dates (lastValidDate) in this index, so endedSince excludes every ICD10CM code. Drop endedSince to search ICD10CM.',
    ],
    [
      { query: 'kidney', endedSince: '2026-10-01', system: 'ICD10CM' },
      'ICD-10-CM codes do not carry termination dates (lastValidDate) in this index, so endedSince excludes every ICD10CM code. Drop endedSince to search ICD10CM.',
    ],
    [
      { addedSince: '2026-10-01', endedSince: '2026-10-01', system: 'ICD10CM' },
      'ICD-10-CM codes do not carry termination dates (lastValidDate) in this index, so endedSince excludes every ICD10CM code. Drop endedSince to search ICD10CM.',
    ],
    [
      { addedSince: '2026-10-01', system: 'RXNORM' },
      'RxNorm concepts do not carry addition dates (addedDate) in this index, so addedSince excludes every RXNORM concept. Drop addedSince to search RXNORM.',
    ],
    [
      { query: 'metformin', addedSince: '2026-10-01', system: 'RXNORM' },
      'RxNorm concepts do not carry addition dates (addedDate) in this index, so addedSince excludes every RXNORM concept. Drop addedSince to search RXNORM.',
    ],
    [
      { endedSince: '2026-10-01', system: 'RXNORM' },
      'RxNorm concepts do not carry termination dates (lastValidDate) in this index, so endedSince excludes every RXNORM concept. Drop endedSince to search RXNORM.',
    ],
    [
      { addedSince: '2026-10-01', endedSince: '2026-10-01', system: 'RXNORM' },
      'RxNorm concepts do not carry addition dates (addedDate) or termination dates (lastValidDate) in this index, so addedSince and endedSince exclude every RXNORM concept. Drop addedSince and endedSince to search RXNORM.',
    ],
    [
      { addedSince: '2026-10-01', system: 'RXNORM', billableOnly: true },
      'RxNorm has no billing concept and does not carry addition dates (addedDate) in this index, so billableOnly and addedSince exclude every RXNORM concept. Drop billableOnly and addedSince to search RXNORM.',
    ],
    [
      { addedSince: '2026-10-01', endedSince: '2026-10-01', system: 'RXNORM', billableOnly: true },
      'RxNorm has no billing concept and does not carry addition dates (addedDate) or termination dates (lastValidDate) in this index, so billableOnly, addedSince and endedSince exclude every RXNORM concept. Drop billableOnly, addedSince and endedSince to search RXNORM.',
    ],
  ] as const;

  for (const [args, expected] of cases) {
    const { data, ids } = await search(args);
    expect(ids).toEqual([]);
    expect(data.notice).toBe(expected);
    expect(data.notice).not.toMatch(/Widen the dates|Broaden|`/);
  }
});

it('discloses excluded systems on cross-system date searches across non-empty, empty, and past-end pages (#118)', async () => {
  const added = await search({ addedSince: '2026-01-01' });
  expect(added.ids).toContain('A01');
  expect(added.ids).toContain('J9271');
  expect(added.data.notice).toBe(
    'RxNorm does not carry addition dates (addedDate) in this index and is excluded by addedSince.',
  );

  const ended = await search({ endedSince: '2026-10-01' });
  expect(ended.ids).toEqual(['J0001', 'J9271']);
  expect(ended.data.notice).toBe(
    'ICD-10-CM and RxNorm do not carry termination dates (lastValidDate) in this index and are excluded by endedSince.',
  );

  const both = await search({ addedSince: '2026-10-01', endedSince: '2026-10-31' });
  expect(both.ids).toEqual(['J9271', 'J0001']);
  expect(both.data.notice).toBe(
    'ICD-10-CM does not carry termination dates (lastValidDate) in this index and is excluded by endedSince; RxNorm carries neither addition dates (addedDate) nor termination dates and is excluded by addedSince and endedSince.',
  );

  const emptyText = await search({ query: 'metformin', addedSince: '2026-01-01' });
  expect(emptyText.ids).toEqual([]);
  expect(emptyText.data.notice).toBe(
    'No codes matched "metformin". Broaden the terms, drop the filters, or try clinical synonyms. RxNorm does not carry addition dates (addedDate) in this index and is excluded by addedSince.',
  );

  const emptyDates = await search({ addedSince: '2099-01-01' });
  expect(emptyDates.ids).toEqual([]);
  expect(emptyDates.data.notice).toBe(
    'No codes matched the date filters. Widen the dates or drop other filters. RxNorm does not carry addition dates (addedDate) in this index and is excluded by addedSince.',
  );

  const {
    data: { nextCursor },
  } = await search({ endedSince: '2026-10-01', limit: 2 });
  expect(nextCursor).toBeUndefined();
  const page1 = await search({ endedSince: '2026-10-01', limit: 1 });
  const page2 = await search({ endedSince: '2026-10-01', limit: 1, cursor: page1.data.nextCursor });
  expect(page2.ids).toEqual(['J9271']);
  const pastCursor = encodeNextCursor({ offset: 4, limit: 1 });
  const pastEnd = await search({ endedSince: '2026-10-01', limit: 1, cursor: pastCursor });
  expect(pastEnd.ids).toEqual([]);
  expect(pastEnd.data.notice).toContain('past the last result');
  expect(pastEnd.data.notice).toContain(
    'ICD-10-CM and RxNorm do not carry termination dates (lastValidDate) in this index and are excluded by endedSince.',
  );

  // Composition with term-limit clamp has no double spaces and no backticks.
  const longQuery = Array.from({ length: 1001 }, (_, i) => `t${i}`).join(' ');
  const clamped = await search({ query: longQuery, addedSince: '2026-01-01' });
  expect(clamped.data.notice).toContain('at most 1,000 distinct terms');
  expect(clamped.data.notice).toContain(
    'RxNorm does not carry addition dates (addedDate) in this index and is excluded by addedSince.',
  );
  expect(clamped.data.notice).not.toContain('  ');
  expect(clamped.data.notice).not.toContain('`');
});

it('adapts missing-date notices to a custom DB whose bundled systems carry no dates (#118)', async () => {
  await withIsolatedIndex(
    'medcode-nodates-',
    (_customDir, customDb) => {
      const customSql = `${SCHEMA_SQL}
        INSERT INTO build_meta(system, release_id, effective_start, effective_end, built_at)
          VALUES ('ICD10CM','ICD-10-CM FY2025','2024-10-01','2025-09-30','2024-10-01');
        INSERT INTO codes(system, code, long_desc, short_desc, chapter, effective, terminated, billable)
          VALUES ('ICD10CM','E119','Type 2 diabetes without complications',NULL,'E',NULL,NULL,1);
        INSERT INTO codes_fts SELECT system,code,short_desc,long_desc FROM codes;
      `;
      execFileSync(
        'bun',
        [
          '-e',
          "import {Database} from 'bun:sqlite'; const db = new Database(process.argv[1]); db.exec(await Bun.stdin.text()); db.close()",
          customDb,
        ],
        { input: customSql },
      );
    },
    async () => {
      const toolMod = await import('@/mcp-server/tools/definitions/search-codes.tool.js');
      const run = async (args: Record<string, unknown>) => {
        const res = await runToolContract(toolMod.searchCodesTool, args as never);
        expect(res.isError).toBeFalsy();
        const data = res.structuredContent as { codes: unknown[]; notice?: string };
        const text = readCommonMark(
          res.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
        );
        expect(data.codes).toEqual([]);
        expect(data.notice).toBeTruthy();
        expect(text).toContain(data.notice);
        expect(data.notice).not.toContain('  ');
        expect(data.notice).not.toContain('`');
        expect(data.notice).not.toMatch(/Widen the dates|Broaden/);
        return data.notice!;
      };

      const expiry =
        'ICD-10-CM FY2025 ended on 2025-09-30. Check a newer release for changes after that date.';
      expect(await run({ addedSince: '2025-01-01', system: 'ICD10CM' })).toBe(
        `ICD-10-CM codes do not carry addition dates (addedDate) in this index, so addedSince excludes every ICD10CM code. Drop addedSince to search ICD10CM. ${expiry}`,
      );
      expect(await run({ addedSince: '2025-01-01' })).toBe(
        `No bundled system in this index carries addition dates (addedDate), so addedSince excludes every code. Drop addedSince to search this index. ${expiry}`,
      );
      expect(await run({ endedSince: '2025-01-01' })).toBe(
        `No bundled system in this index carries termination dates (lastValidDate), so endedSince excludes every code. Drop endedSince to search this index. ${expiry}`,
      );
      expect(await run({ addedSince: '2025-01-01', endedSince: '2025-01-01' })).toBe(
        `No bundled system in this index carries addition dates (addedDate) or termination dates (lastValidDate), so addedSince and endedSince exclude every code. Drop addedSince and endedSince to search this index. ${expiry}`,
      );
    },
  );
});
