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
import { hcpcsCodeDates } from '@/mcp-server/tools/definitions/_schema.js';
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

function seedSqlite(dbPath: string, sql: string) {
  execFileSync(
    'bun',
    [
      '-e',
      "import {Database} from 'bun:sqlite'; const db = new Database(process.argv[1]); db.exec(await Bun.stdin.text()); db.close()",
      dbPath,
    ],
    { input: sql },
  );
}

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
      ('ICD10CM','B29','Coalworker''s pneumoconiosis',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B30','Farmer''s lung',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B31','Graves'' disease',NULL,'B',NULL,NULL,1),
      ('ICD10CM','B32','Rock ''n roll disorder',NULL,'B',NULL,NULL,1),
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
      ('RXNORM','7','Drug 20 MG/ML / Other 10 MG/ML [Brand 20/10]',NULL,'SBD',NULL,NULL,0),
      ('RXNORM','8','Riboflavin 5''-phosphate',NULL,'IN',NULL,NULL,0),
      ('RXNORM','9','SARS-CoV-2 vaccine, mRNA (JN.1)',NULL,'SCD',NULL,NULL,0),
      ('RXNORM','10','SARS-CoV-2 vaccine, mRNA (LP.8.1)',NULL,'SCD',NULL,NULL,0),
      ('RXNORM','11','Experimental reagent (LP.80)',NULL,'IN',NULL,NULL,0),
      ('RXNORM','12','Experimental compound codeJN.1',NULL,'IN',NULL,NULL,0);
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
      ('B27','Maltworker''s lung'),('B27','Condition classifiable to KP.2'),
      ('B27','Condition classifiable to C7A.092'),
      ('B28','Direct I10 reference');
  `;
  seedSqlite(file, sql);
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

it('preserves leading and internal apostrophes, decimals, and internal dots in tokenizeQuery', () => {
  expect(tokenizeQuery("rock 'n roll alzheimer's. 2.5 .5 .5mg e11.9 u.s. 1,000 5%")).toEqual([
    'rock',
    "'n",
    'roll',
    "alzheimer's",
    '2.5',
    '.5',
    '.5mg',
    'e11.9',
    'u.s',
    '1,000',
    '5%',
  ]);
  expect(tokenizeQuery(".'n ...5. alzheimer’s")).toEqual(["'n", '.5', "alzheimer's"]);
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
  // Ordinary plurals do not match singular titles; possessive 's uses plain LIKE for compounds (#123),
  // matching explicit 's while bare eponym stems keep word boundaries above.
  expect((await search({ query: 'burns' })).ids).toEqual([]);
  expect((await search({ query: 'retts' })).ids).toEqual(['B16']);
  expect((await search({ query: "rett's" })).ids).toEqual(['B16']);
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
      seedSqlite(customDb, customSql);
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

it('matches compound possessives and strips trailing apostrophes alongside trailing periods (#123)', async () => {
  expect(
    tokenizeQuery(
      "farmers' farmers’ farmers'. farmers.' coal workers'. hodgkins' alzheimer's' alzheimer's. 'n 'n' .5' ..5.' covid19'. 500mg'. ''' .'. '.",
    ),
  ).toEqual([
    'farmers',
    'coal',
    'workers',
    'hodgkins',
    "alzheimer's",
    "'n",
    '.5',
    'covid19',
    '500mg',
  ]);
  expect(tokenizeQuery("diabetes the'")).toEqual(['diabetes']);
  expect(tokenizeQuery("the' the")).toEqual(['the']);
  expect(tokenizeQuery(`farmers${".'".repeat(50_000)}`)).toEqual(['farmers']);
  expect(tokenizeQuery(`${'.'.repeat(50_000)}5${"'.".repeat(50_000)}`)).toEqual(['.5']);

  // Compound possessives in Tier 1 (title) and Tier 3 (cm_terms).
  for (const query of [
    'coal workers pneumoconiosis',
    "coal workers' pneumoconiosis",
    'coal workers’. pneumoconiosis',
    "coal workers'. pneumoconiosis",
    "coal workers.' pneumoconiosis",
  ]) {
    expect((await search({ query })).ids, query).toEqual(['B29']);
  }
  for (const query of ['malt workers lung', "malt workers' lung", "malt workers'. lung"]) {
    const res = await search({ query });
    expect(res.ids, query).toEqual(['B27']);
    expect(res.data.codes[0]?.matchedTerm, query).toBe("Maltworker's lung");
  }

  // Plural possessives and bare eponyms with trailing apostrophes / combined punctuation.
  for (const query of ["farmers' lung", 'farmers’ lung', "farmers'. lung", "farmers.' lung"]) {
    expect((await search({ query })).ids, query).toEqual(['B30']);
  }
  for (const query of ["hodgkins' lymphoma", "hodgkins'. lymphoma", "hodgkins.' lymphoma"]) {
    expect((await search({ query })).ids, query).toEqual(['B10', 'G9134']);
  }

  // Existing trailing-apostrophe, prime, and leading-apostrophe titles keep matching.
  expect((await search({ query: "graves' disease" })).ids).toEqual(['B31']);
  expect((await search({ query: "riboflavin 5'-phosphate" })).ids).toEqual(['8']);
  expect((await search({ query: "rock 'n roll" })).ids).toEqual(['B32']);
});

it('matches dotted numbered variants while keeping left alphanumeric and right digit boundaries (#124)', async () => {
  // Joined numbered forms enforce left alphanumeric and right digit boundaries, dropping codeJN.1 (12) and LP.80 (11).
  for (const query of ['jn1', 'jn1.', 'sars vaccine jn1', 'sars vaccine jn1.']) {
    expect((await search({ query })).ids, query).toEqual(['9']);
  }
  expect((await search({ query: 'jn.1' })).ids).toEqual(['9', '12']);
  for (const query of ['lp8', 'lp8.']) {
    expect((await search({ query })).ids, query).toEqual(['10']);
  }
  // Literal "lp.8" uses FTS prefix ("lp.8"*) without the numbered right-digit guard, matching both LP.80 and LP.8.1.
  expect((await search({ query: 'lp.8' })).ids).toEqual(['11', '10']);
  for (const query of ['kp2', 'kp2.', 'kp.2']) {
    const res = await search({ query });
    expect(res.ids, query).toEqual(['B27']);
    expect(res.data.codes[0]?.matchedTerm, query).toBe('Condition classifiable to KP.2');
  }
  // Left alphanumeric boundary still blocks C7A.092 for "a0".
  expect((await search({ query: 'a0' })).ids).toEqual([]);
});

it('emits pasted-code and NDC pointers on non-empty pages unless the pasted code is returned (#125)', async () => {
  await withIsolatedIndex(
    'medcode-pasted-nonempty-',
    (_customDir, customDb) => {
      const customSql = `${SCHEMA_SQL}
        INSERT INTO build_meta(system, release_id, effective_start, effective_end, built_at)
          VALUES
            ('ICD10CM','ICD-10-CM FY2025','2024-10-01','2025-09-30','2024-10-01'),
            ('ICD10PCS','ICD-10-PCS FY2027','2026-10-01','2027-09-30','2026-10-01'),
            ('HCPCS','HCPCS 2027','2027-01-01','2027-03-31','2027-01-01'),
            ('RXNORM','RxNorm','2026-12-01',NULL,'2026-12-01');
        INSERT INTO codes(system, code, long_desc, short_desc, chapter, effective, terminated, billable)
        VALUES
          ('ICD10CM','I10','Essential hypertension',NULL,'I',NULL,NULL,1),
          ('ICD10CM','O100','Pre-existing essential hypertension complicating pregnancy',NULL,'O','20260101',NULL,0),
          ('ICD10CM','B20','Human immunodeficiency virus disease',NULL,'B',NULL,NULL,1),
          ('ICD10PCS','B20','Imaging, Heart, Plain Radiography',NULL,'B',NULL,NULL,0),
          ('ICD10CM','Z830','Family history of human immunodeficiency virus',NULL,'Z',NULL,NULL,1),
          ('ICD10CM','B34','Viral infection citing B34',NULL,'B',NULL,NULL,0),
          ('ICD10PCS','B34','Imaging table',NULL,'B',NULL,NULL,0),
          ('ICD10CM','H1001','Mucopurulent conjunctivitis',NULL,'H',NULL,NULL,0),
          ('HCPCS','H1001','Prenatal care, at-risk assessment',NULL,'H','20260101',NULL,1),
          ('HCPCS','H1005','Prenatal care, at-risk enhanced service package (includes H1001-H1004)',NULL,'H','20260101',NULL,1),
          ('ICD10CM','H1002','Other conjunctivitis',NULL,'H',NULL,NULL,0),
          ('HCPCS','H1002','Prenatal care referencing H1002',NULL,'H','20260101',NULL,1),
          ('ICD10CM','U07','Emergency use of U07',NULL,'U',NULL,NULL,0),
          ('ICD10CM','Z99','Sequelae referencing U07',NULL,'Z',NULL,NULL,0),
          ('ICD10CM','Y368','War operations involving Y36.8 and Y368',NULL,'Y',NULL,NULL,0),
          ('HCPCS','G2212','Prolonged office service beyond G2212 threshold',NULL,'G','20260101',NULL,1),
          ('HCPCS','G2213','Subsequent prolonged office service referencing G2212 threshold',NULL,'G','20260101',NULL,1),
          ('HCPCS','MG','Critical care order modifier',NULL,'MODIFIER','20260101',NULL,0),
          ('HCPCS','G9001','Package referencing 00002015201',NULL,'G','20260101',NULL,1),
          ('RXNORM','4','Lipitor referencing 00002015202',NULL,'BN',NULL,NULL,0),
          ('RXNORM','20','Metformin 500 MG tablet',NULL,'SCD',NULL,NULL,0);
        INSERT INTO ndc_map VALUES ('00002015201','4'),('00002015202','4');
        INSERT INTO codes_fts SELECT system,code,short_desc,long_desc FROM codes;
        CREATE VIRTUAL TABLE IF NOT EXISTS cm_terms USING fts5(code UNINDEXED, term, tokenize='unicode61');
        INSERT INTO cm_terms VALUES
          ('O100','Any condition in I10'),
          ('Z830','Conditions classifiable to B20');
      `;
      seedSqlite(customDb, customSql);
    },
    async () => {
      const toolMod = await import('@/mcp-server/tools/definitions/search-codes.tool.js');
      const run = async (args: Record<string, unknown>) => {
        const res = await runToolContract(toolMod.searchCodesTool, args as never);
        expect(res.isError).toBeFalsy();
        const data = res.structuredContent as {
          codes: { system: string; code: string }[];
          nextCursor?: string;
          notice?: string;
          truncated: boolean;
        };
        const text = readCommonMark(
          res.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
        );
        if (data.notice) {
          expect(text).toContain(data.notice);
          expect(data.notice).not.toContain('  ');
          expect(data.notice).not.toContain('`');
        }
        return { data, text };
      };

      const expiry =
        'ICD-10-CM FY2025 ended on 2025-09-30. Check a newer release for changes after that date.';

      // Pasted single-system code returning another code: exact, lowercase, trailing dot, whitespace.
      for (const [query, label] of [
        ['I10', 'I10'],
        ['i10', 'i10'],
        ['I10.', 'I10.'],
        ['  I10  ', 'I10'],
      ] as const) {
        const { data } = await run({ query });
        expect(data.codes.map((c) => c.code)).toEqual(['O10.0']);
        expect(data.notice).toBe(
          `"${label}" is a code in ICD10CM. Use medcode_get_code to decode it. ${expiry}`,
        );
      }

      // Notice composition order: code pointer -> dateNotice.partialExcluded -> expiry.
      const composed = await run({ query: 'I10', addedSince: '2026-01-01' });
      expect(composed.data.codes.map((c) => c.code)).toEqual(['O10.0']);
      expect(composed.data.notice).toBe(
        `"I10" is a code in ICD10CM. Use medcode_get_code to decode it. ICD-10-PCS and RxNorm do not carry addition dates (addedDate) in this index and are excluded by addedSince. ${expiry}`,
      );

      // alsoIn (CM + PCS) and ambiguous (CM + HCPCS) multi-system guidance.
      const b20 = await run({ query: 'B20' });
      expect(b20.data.codes.map((c) => c.code)).toEqual(['Z83.0']);
      expect(b20.data.notice).toBe(
        `"B20" is a code in ICD10CM and ICD10PCS. Use medcode_get_code to decode it. ${expiry}`,
      );
      const h1001 = await run({ query: 'H1001' });
      expect(h1001.data.codes.map((c) => c.code)).toEqual(['H1005']);
      expect(h1001.data.notice).toBe(
        `"H1001" is a code in ICD10CM and HCPCS. Use medcode_get_code to decode it. Pass one of them as system. ${expiry}`,
      );

      // Self-match suppression across exact, lowercase, trailing dot, undotted CM, alsoIn, and ambiguous.
      for (const query of ['U07', 'u07', 'U07.', 'Y36.8', 'Y368', 'G2212', 'B34', 'H1002']) {
        const { data } = await run({ query });
        expect(data.codes.length, query).toBeGreaterThan(0);
        expect(data.notice ?? '', query).not.toContain('medcode_get_code');
      }

      // Mapped NDC on non-empty page: emits pointer when mapped RXCUI is absent, suppresses when present.
      const ndcMiss = await run({ query: '00002015201' });
      expect(ndcMiss.data.codes.map((c) => c.code)).toEqual(['G9001']);
      expect(ndcMiss.data.notice).toBe(
        `"00002015201" is a mapped NDC. Use medcode_get_code and omit system to decode it. ${expiry}`,
      );
      const ndcSelf = await run({ query: '00002015202' });
      expect(ndcSelf.data.codes.map((c) => c.code)).toEqual(['4']);
      expect(ndcSelf.data.notice ?? '').not.toContain('medcode_get_code');

      // Pagination boundaries: shorter title Z99 ranks on page 1 (self-hit absent -> pointer emitted),
      // U07 lands on page 2 (self-hit present -> pointer suppressed), and past-end keeps its own notice.
      const p1 = await run({ query: 'U07', limit: 1 });
      expect(p1.data.codes.map((c) => c.code)).toEqual(['Z99']);
      expect(p1.data.truncated).toBe(true);
      expect(p1.data.notice).toBe(
        `"U07" is a code in ICD10CM. Use medcode_get_code to decode it. ${expiry}`,
      );
      const p2 = await run({ query: 'U07', limit: 1, cursor: p1.data.nextCursor });
      expect(p2.data.codes.map((c) => c.code)).toEqual(['U07']);
      expect(p2.data.truncated).toBe(false);
      expect(p2.data.notice ?? '').not.toContain('medcode_get_code');
      const past = await run({
        query: 'U07',
        limit: 1,
        cursor: encodeNextCursor({ offset: 5, limit: 1 }),
      });
      expect(past.data.codes).toEqual([]);
      expect(past.data.notice).toContain('past the last result');
      expect(past.data.notice).not.toContain('medcode_get_code');

      // Explicit system on non-empty pages suppresses pointers outside the requested system
      // (codes and NDCs alike) while keeping matching-system and empty-page pointers intact.
      const mgRx = await run({ query: 'mg', system: 'RXNORM' });
      expect(mgRx.data.codes.map((c) => c.code)).toEqual(['20']);
      expect(mgRx.data.notice ?? '').not.toContain('medcode_get_code');
      const ndcHcpcs = await run({ query: '00002015201', system: 'HCPCS' });
      expect(ndcHcpcs.data.codes.map((c) => c.code)).toEqual(['G9001']);
      expect(ndcHcpcs.data.notice ?? '').not.toContain('medcode_get_code');
      const emptyCross = await run({ query: 'I10', system: 'HCPCS' });
      expect(emptyCross.data.codes).toEqual([]);
      expect(emptyCross.data.notice).toBe(
        'No codes matched "I10" in HCPCS. "I10" is a code in ICD10CM. Use medcode_get_code to decode it.',
      );

      // Page 2+ suppresses non-empty pointers so paginating past a page-1 self-match never flips on.
      const gP1 = await run({ query: 'G2212', limit: 1 });
      expect(gP1.data.codes.map((c) => c.code)).toEqual(['G2212']);
      expect(gP1.data.truncated).toBe(true);
      expect(gP1.data.notice ?? '').not.toContain('medcode_get_code');
      const gP2 = await run({ query: 'G2212', limit: 1, cursor: gP1.data.nextCursor });
      expect(gP2.data.codes.map((c) => c.code)).toEqual(['G2213']);
      expect(gP2.data.notice ?? '').not.toContain('medcode_get_code');

      // #125 + #127 combined: display label folds to ICD10CM on a pasted-code search.
      const labeledI10 = await run({ query: 'I10', system: 'ICD-10-CM' });
      const canonicalI10 = await run({ query: 'I10', system: 'ICD10CM' });
      expect(labeledI10.data).toEqual(canonicalI10.data);
      expect(labeledI10.text).toBe(canonicalI10.text);
      expect(labeledI10.data.notice).toBe(
        `"I10" is a code in ICD10CM. Use medcode_get_code to decode it. ${expiry}`,
      );
    },
  );
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/126
it('describes ICD-10 addedDate and addedSince as FY2017+ (October 1, 2016 onward) with FY2016 baseline codes', () => {
  const addedDateDesc = hcpcsCodeDates.addedDate.description ?? '';
  const addedSinceDesc = searchCodesTool.input.shape.addedSince.description ?? '';
  for (const [label, desc] of [
    ['hcpcsCodeDates.addedDate', addedDateDesc],
    ['searchCodesTool.input.addedSince', addedSinceDesc],
  ] as const) {
    expect(desc, label).toContain('FY2017+ (October 1, 2016 onward)');
    expect(desc, label).toContain('FY2016 baseline codes');
    expect(desc, label).not.toContain('FY2016+');
    expect(desc, label).not.toContain('pre-FY2016');
  }
});
