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
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { searchCodesTool } from '@/mcp-server/tools/definitions/search-codes.tool.js';
import {
  getCodeIndexService,
  initCodeIndexService,
} from '@/services/code-index/code-index-service.js';
import { SCHEMA_SQL } from '@/services/code-index/schema.js';
import { tokenizeQuery } from '@/services/code-index/search-query.js';
import { readCommonMark } from '../helpers/commonmark.ts';

const dir = mkdtempSync(join(tmpdir(), 'medcode-search-'));
const file = join(dir, 'index.db');
beforeAll(async () => {
  const sql = `${SCHEMA_SQL}
    INSERT INTO build_meta(system, release_id, built_at)
      VALUES ('ICD10CM','fixture','2026-01-01'),('HCPCS','fixture','2026-01-01'),('RXNORM','fixture','2026-01-01');
    INSERT INTO codes(system, code, long_desc, chapter, effective, terminated, billable)
    VALUES ('ICD10CM','A01','Kidney stone','A','20260101',NULL,1),
      ('ICD10CM','A02','Kidney gemstone','A','20260201',NULL,1),
      ('ICD10CM','A03','Renal','A','20260301',NULL,1),
      ('ICD10CM','A04','History','A','20260401',NULL,1),
      ('ICD10CM','A05','History','A','20260501',NULL,0),
      ('ICD10CM','B01','Parkinson''s disease','B',NULL,NULL,1),
      ('ICD10CM','B02','Shoulder, subsequent encounter','B',NULL,NULL,1),
      ('ICD10CM','B03','COVID-19','B',NULL,NULL,1),
      ('HCPCS','J9271','Pembrolizumab 1 mg','J','20261001','20261101',0),
      ('HCPCS','J0001','Pembrolizumab 1mg','J','20261002','20261031',0),
      ('RXNORM','1','Metformin 2.5 MG / 1000 MG','SCD',NULL,NULL,0),
      ('RXNORM','2','Metformin 5 MG/ML','SCD',NULL,NULL,0),
      ('RXNORM','3','Metformin 15 MG','SCD',NULL,NULL,0),
      ('RXNORM','4','Lipitor','BN',NULL,NULL,0),
      ('RXNORM','5','Amoxicillin / Clavulanate','MIN',NULL,NULL,0),
      ('RXNORM','6','Amoxicillin / Clavulanate 20 MG/ML','SCD',NULL,NULL,0),
      ('RXNORM','7','Drug 20 MG/ML / Other 10 MG/ML [Brand 20/10]','SBD',NULL,NULL,0);
    INSERT INTO ndc_map VALUES ('00002015201','4');
    INSERT INTO rxnorm_rel VALUES ('6','has_ingredient','5','MIN');
    INSERT INTO codes_fts SELECT system,code,short_desc,long_desc FROM codes;
    CREATE VIRTUAL TABLE IF NOT EXISTS cm_terms USING fts5(code UNINDEXED, term, tokenize='unicode61');
    INSERT INTO cm_terms VALUES ('A01','Kidney stone'),('A02','Kidney stone'),
      ('A03','Stone in *kidney*'),('A03','Kidney stones'),
      ('A04','Kidney gemstone'),('A05','Stone'),('A05','Kidney');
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
});
