/**
 * @fileoverview Exercise CMS and NLM ingestion through tool contracts on a private copy of the fixture.
 * @module tests/tools/code-history.test
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { checkCodeTool } from '@/mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import {
  closeCodeIndexService,
  initCodeIndexService,
} from '@/services/code-index/code-index-service.js';
import { readCommonMark } from '../helpers/commonmark.ts';
import { ensureFixtureWithEmptyClassLayer } from '../helpers/index-fixture.ts';

const dir = mkdtempSync(join(tmpdir(), 'medcode-history-'));
const db = join(dir, 'sample.db');
const cache = join(dir, 'rxhistory');
const build = (targetDb = db, targetDir = dir) =>
  execFileSync(
    'bun',
    [
      '-e',
      `import {Database} from 'bun:sqlite';import {ingestCodeHistory} from './scripts/ingest/code-history.ts';ingestCodeHistory(new Database(process.argv[1]),process.argv[2],'2027');`,
      targetDb,
      targetDir,
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  );
const rendered = (res: Awaited<ReturnType<typeof runToolContract>>) =>
  readCommonMark(res.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
const concept = (rxcui: string, name: string) => ({ rxcui, name, tty: 'MIN' });
const target = (remappedRxCui: string, remappedActive: string) => ({
  remappedRxCui,
  remappedActive,
});
const source = '1007573';
const oldPath = process.env.MEDCODE_DB_PATH;

beforeAll(async () => {
  copyFileSync(ensureFixtureWithEmptyClassLayer(), db);
  mkdirSync(cache);
  writeFileSync(
    join(dir, '508-VERSION-ICD-10-CM-CONVERSION-TABLE-FY2027.csv'),
    [
      '"Preamble, with a\nline break",,',
      'Current code assignment,Effective,Previous Code(s) Assignment',
      'H81.4,2016,"H81.41-H81.43; H81.49"',
      'S02.622A,2016,"S02.62XA, S02.62XB"',
      'S02.620A,2016,S02.62XA and E11.9',
      'S02.621A,2016,S02.62XA',
      'S02.621A,2016,S02.62XA',
      'V47.0XXA,04/01/23,V47.1XXA & V47.2XXA',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'icd10pcs_conversion_table.txt'),
    [
      'Current code(s) assignment\tCode title\tEffective year\tPrevious code(s) assignment\tPredecessor code title\tChange type\tComment\tEffective month/day [MM.DD]',
      '30230C0\tA\t2020\t30230Y0\tB\tNew\t10.01',
      'DDY09ZZ\tA\t2022\tDDY0KZZ\tB\tNew\t10.01',
      '30230C1\tA\t2020\t30230Y0\tB\tRevised\t\t10.01',
      '0DTJ4ZZ\tA\t2026\tX2KB317\tB\tDeleted\tdeleted code\t10.01',
      '30233Y0\tA\t2021\t30230Y0\tB\tDeleted\tdeleted code\t10.01',
      '30230Y0\tA\t2019\t30250Y0\tB\tDeleted\tdeleted code\t10.01',
      'NoPCS\tNoPCS\t2019\t0H0TX7Z\tB\tDeleted\tdeleted code\t10.01',
      '0D550Z3\tA\t2022\tDDY0KZZ\tB\tDeleted\tdeleted code\t10.01',
      '0D553Z3\tA\t2022\tDDY0KZZ\tB\tDeleted\tdeleted code\t10.01',
      '0D554Z3\tA\t2022\tDDY0KZZ\tB\tDeleted\tdeleted code\t10.01',
    ].join('\n'),
  );
  for (const [status, rows] of Object.entries({
    Obsolete: [
      concept('1991306', 'pen'),
      concept('1048306', 'old'),
      concept('1191', 'shadow'),
      concept('93000', 'eye drops'),
    ],
    NotCurrent: [concept('1086019', 'old mix')],
    Remapped: [concept(source, ''), { rxcui: '44', name: 'excluded', tty: 'SBDF' }],
  }))
    writeFileSync(
      join(cache, `${status}.json`),
      JSON.stringify({ minConceptGroup: { minConcept: rows } }),
    );
  expect(build).toThrow(/Missing remap for RXCUI 1007573/);
  const body = {
    rxcuiStatusHistory: {
      metaData: { status: 'Remapped' },
      attributes: { rxcui: source },
      derivedConcepts: {
        remappedConcept: [
          target('1432023', 'YES'),
          target('1048306', 'NO'),
          target('1432023', 'YES'),
        ],
      },
    },
  };
  writeFileSync(join(cache, 'history.jsonl'), `${JSON.stringify({ rxcui: source, body })}\n`);
  build();
  process.env.MEDCODE_DB_PATH = db;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-30T00:00:00Z'));
  await initCodeIndexService();
});
afterAll(() => {
  closeCodeIndexService();
  vi.useRealTimers();
  if (oldPath === undefined) delete process.env.MEDCODE_DB_PATH;
  else process.env.MEDCODE_DB_PATH = oldPath;
  rmSync(dir, { recursive: true, force: true });
});

it.each([
  ['s02.62xa', '2016-10-01', ['S02.620A', 'S02.621A', 'S02.622A']],
  ['S02.62XB', '2016-10-01', ['S02.622A']],
  ['H81.49', '2016-10-01', ['H81.4']],
  ['V47.1XXA', '2023-04-01', ['V47.0XXA']],
  ['V47.2XXA', '2023-04-01', ['V47.0XXA']],
  ['X2KB317', '2026-10-01 by 0DTJ4ZZ.', ['0DTJ4ZZ']],
  ['30230Y0', '2021-10-01 by 30233Y0 (absent', ['30233Y0']],
  ['30250Y0', '2019-10-01 by 30230Y0 (absent', ['30230Y0']],
  ['0H0TX7Z', '2019-10-01 with no ICD-10-PCS equivalent', undefined],
  ['DDY0KZZ', '2022-10-01 by 0D550Z3', ['0D550Z3', '0D553Z3', '0D554Z3']],
  ['1991306', 'Obsolete', undefined],
  ['1086019', 'NotCurrent', undefined],
  [source, '1048306 (Obsolete)', ['1048306', '1432023']],
] as const)('preserves direct history for %s', async (code, note, replacedBy) => {
  const rx = /^\d+$/.test(code);
  const result = await runToolContract(checkCodeTool, { code });
  const check = result.structuredContent as { whyNot: string; replacedBy?: string[] };
  expect(check).toMatchObject({
    status: 'terminated',
    billable: rx ? null : false,
    lastValidDate: null,
  });
  expect(check.whyNot).toContain(note);
  expect(check.replacedBy).toEqual(replacedBy);
  const mixed = await runToolContract(getCodeTool, { codes: ['E11.9', code] });
  const { notFound } = mixed.structuredContent as {
    notFound: { reason: string; replacedBy?: string[] }[];
  };
  expect(notFound[0]?.reason).toBe(check.whyNot);
  expect(notFound[0]?.replacedBy).toEqual(replacedBy);
  const get = await runToolContract(getCodeTool, { codes: [code] });
  const map = await runToolContract(mapCodesTool, {
    from: code,
    direction: rx ? 'rxcui_to_ingredients' : 'parents',
  });
  for (const [response, reason] of [
    [get, 'no_codes_found'],
    [map, 'no_mapping'],
  ] as const) {
    expect(response.structuredContent).toMatchObject({
      error: { message: expect.stringContaining(check.whyNot), data: { reason } },
    });
  }
  for (const response of [result, mixed, get, map]) {
    const text = rendered(response);
    expect(text).toContain(check.whyNot);
    for (const id of replacedBy ?? []) expect(text).toContain(id);
  }
});

it.each(['H81.41', 'H81.43', '100.7573', '44'])('does not infer history for %s', async (code) => {
  const result = await runToolContract(checkCodeTool, { code });
  expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'unknown_code' } } });
});

it('reads a bare five-digit miss as a possible CPT code before a retired RXCUI', async () => {
  const code = '93000';
  const misses = [
    await runToolContract(checkCodeTool, { code }),
    await runToolContract(getCodeTool, { codes: [code] }),
    await runToolContract(mapCodesTool, { from: code, direction: 'parents' }),
  ];
  for (const [i, response] of misses.entries()) {
    const { error } = response.structuredContent as {
      error: { message: string; data: { reason: string; recovery: { hint: string } } };
    };
    expect(error.data.reason).toBe(['unknown_code', 'no_codes_found', 'no_mapping'][i]);
    expect(error.message).toMatch(/CPT.*RXCUI 93000 \(MIN, eye drops\) is Obsolete/);
    expect(error.data.recovery.hint).toContain('RXNORM');
  }
  const mixed = await runToolContract(getCodeTool, { codes: ['E11.9', code] });
  const { notFound } = mixed.structuredContent as { notFound: { reason: string }[] };
  expect(notFound[0]?.reason).toMatch(/CPT.*Obsolete/);
  const named = await runToolContract(checkCodeTool, { code, system: 'RXNORM' });
  expect(named.structuredContent).toMatchObject({ status: 'terminated', system: 'RXNORM' });
  const direction = await runToolContract(mapCodesTool, { from: code, direction: 'rxcui_to_ndc' });
  expect(direction.structuredContent).toMatchObject({
    error: { message: expect.stringContaining('is Obsolete') },
  });
});

it('honors explicit system and current membership', async () => {
  for (const code of ['E11.9', '1191']) {
    const result = await runToolContract(checkCodeTool, { code });
    expect(result.structuredContent).toMatchObject({
      status: code === '1191' ? 'valid' : 'valid_billable',
    });
  }
  const result = await runToolContract(checkCodeTool, { code: source, system: 'ICD10CM' });
  expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'unknown_code' } } });
});

it('extracts start dates from PCS New rows via pcsNewCodes', () => {
  const out = execFileSync(
    'bun',
    [
      '-e',
      `import {pcsNewCodes} from './scripts/ingest/code-history.ts';console.log(JSON.stringify(pcsNewCodes(process.argv[1])));`,
      join(dir, 'icd10pcs_conversion_table.txt'),
    ],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(out)).toEqual([
    { code: '30230C0', effective: '20201001', predecessor: '30230Y0' },
    { code: 'DDY09ZZ', effective: '20221001', predecessor: 'DDY0KZZ' },
  ]);
});

it('omits replacedBy and points recovery at medcode_search_codes for NoPCS deletions', async () => {
  const check = await runToolContract(checkCodeTool, { code: '0H0TX7Z' });
  expect(check.structuredContent).toMatchObject({
    system: 'ICD10PCS',
    code: '0H0TX7Z',
    status: 'terminated',
    billable: false,
    lastValidDate: null,
  });
  expect('replacedBy' in (check.structuredContent as Record<string, unknown>)).toBe(false);
  expect(rendered(check)).not.toContain('Replaced by:');

  const mixed = await runToolContract(getCodeTool, { codes: ['E11.9', '0H0TX7Z'] });
  const { notFound } = mixed.structuredContent as { notFound: Record<string, unknown>[] };
  expect('replacedBy' in (notFound[0] ?? {})).toBe(false);
  expect(rendered(mixed)).not.toContain('Replaced by:');

  const allMiss = await runToolContract(getCodeTool, { codes: ['0H0TX7Z'] });
  const mapParents = await runToolContract(mapCodesTool, {
    from: '0H0TX7Z',
    direction: 'parents',
  });
  const mapChildren = await runToolContract(mapCodesTool, {
    from: '0H0TX7Z',
    direction: 'children',
  });
  for (const res of [allMiss, mapParents, mapChildren]) {
    const { error } = res.structuredContent as {
      error: { message: string; data: { recovery: { hint: string } } };
    };
    expect(error.message).toContain('no ICD-10-PCS equivalent');
    expect(error.message).not.toContain('`');
    expect(error.data.recovery.hint).toContain('medcode_search_codes');
    expect(error.data.recovery.hint).toContain('ICD10PCS');
    expect(error.data.recovery.hint).not.toContain('`');
    const text = rendered(res);
    expect(text).toContain(error.message);
    expect(text).toContain(error.data.recovery.hint);
  }
});

it.each([
  [
    'unknown Change type',
    '0DTJ4ZZ\tA\t2026\tX2KB317\tB\tMoved\tcomment\t10.01',
    /Invalid PCS conversion/,
  ],
  [
    'missing comment column on Deleted row',
    '0DTJ4ZZ\tA\t2026\tX2KB317\tB\tDeleted\t10.01',
    /Invalid PCS conversion/,
  ],
  [
    'invalid target on Deleted row',
    'BAD\tA\t2026\tX2KB317\tB\tDeleted\tcomment\t10.01',
    /Invalid PCS conversion/,
  ],
  [
    'invalid deleted code on Deleted row',
    '0DTJ4ZZ\tA\t2026\tBAD\tB\tDeleted\tcomment\t10.01',
    /Invalid PCS conversion/,
  ],
  [
    'invalid date on Deleted row',
    '0DTJ4ZZ\tA\t2026\tX2KB317\tB\tDeleted\tcomment\t13.45',
    /Invalid|date/i,
  ],
])('rejects malformed PCS conversion row (%s)', (_label, badRow, pattern) => {
  const badDir = mkdtempSync(join(tmpdir(), 'medcode-history-bad-'));
  const badDb = join(badDir, 'bad.db');
  try {
    copyFileSync(ensureFixtureWithEmptyClassLayer(), badDb);
    writeFileSync(
      join(badDir, 'icd10pcs_conversion_table.txt'),
      [
        'Current code(s) assignment\tCode title\tEffective year\tPrevious code(s) assignment\tPredecessor code title\tChange type\tComment\tEffective month/day [MM.DD]',
        '30230C0\tA\t2020\t30230Y0\tB\tNew\t10.01',
        '0DTJ4ZZ\tA\t2026\t03700Z6\tB\tDeleted\tdeleted code\t10.01',
        badRow,
      ].join('\n'),
    );
    expect(() => build(badDb, badDir)).toThrow(pattern);
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});
