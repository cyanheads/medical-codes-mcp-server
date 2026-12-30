/**
 * @fileoverview `scripts/build-index.ts` end to end over a tiny source directory:
 * an RxNav cache for the metformin family, an RxClass cache built from the
 * captured responses in `tests/fixtures/rxclass/`, and a one-code October-layout
 * HCPCS file. Pins that the snapshot dates the index reports come from the caches
 * (each fetcher's `meta.json`), not from the moment the index is built — so
 * rebuilding from an unchanged cache reports the same dates — and that the HCPCS
 * release comes from the quarterly file name, never from `--fy`.
 * @module tests/scripts/build-index.test
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeCaps } from '@cyanheads/mcp-ts-core/utils';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RXCLASS_FIXTURES = join(ROOT, 'tests', 'fixtures', 'rxclass');

const RXNAV_FETCHED_AT = '2026-06-22T00:44:15.018Z';
const RXCLASS_FETCHED_AT = '2026-09-24T18:49:34.413Z';

let dir: string;

/** Write the source directory the two builds read. */
function writeSources(): string {
  const sources = join(dir, 'sources');
  const rxnav = join(sources, 'rxnav');
  const rxclass = join(sources, 'rxclass');
  mkdirSync(rxnav, { recursive: true });
  mkdirSync(rxclass, { recursive: true });

  writeFileSync(
    join(rxnav, 'concepts.json'),
    JSON.stringify({
      concepts: [
        { rxcui: '6809', name: 'metformin', tty: 'IN' },
        { rxcui: '235743', name: 'metformin hydrochloride', tty: 'PIN' },
        { rxcui: '861007', name: 'metformin hydrochloride 500 MG Oral Tablet', tty: 'SCD' },
      ],
    }),
  );
  writeFileSync(
    join(rxnav, 'products.jsonl'),
    `${JSON.stringify({
      rxcui: '861007',
      ndcs: [],
      ingredients: [
        { rxcui: '6809', name: 'metformin', tty: 'IN' },
        { rxcui: '235743', name: 'metformin hydrochloride', tty: 'PIN' },
      ],
      brands: [],
    })}\n`,
  );
  writeFileSync(join(rxnav, 'meta.json'), JSON.stringify({ fetchedAt: RXNAV_FETCHED_AT }));

  const byRxcui = JSON.parse(readFileSync(join(RXCLASS_FIXTURES, 'byrxcui-6809.json'), 'utf-8'));
  writeFileSync(
    join(rxclass, 'byrxcui.jsonl'),
    `${JSON.stringify({ rxcui: '6809', status: 200, body: byRxcui })}\n`,
  );
  copyFileSync(join(RXCLASS_FIXTURES, 'classes.json'), join(rxclass, 'classes.json'));
  copyFileSync(join(RXCLASS_FIXTURES, 'versions.json'), join(rxclass, 'versions.json'));
  writeFileSync(join(rxclass, 'meta.json'), JSON.stringify({ fetchedAt: RXCLASS_FETCHED_AT }));

  // An October-layout HCPCS file: right-trimmed rows, CRLF line endings, and the
  // release named only by the file name.
  const primary =
    'E0110001003Crutches, forearm, includes crutches of various materials, adjustable or fixed, Crutch forearm pair';
  writeFileSync(
    join(sources, 'HCPC2026_OCT_ANWEB_09232026.txt'),
    [
      `${primary.padEnd(268)}1986010119960101`,
      'E0110002004pair, complete with tips and handgrips',
      '',
    ].join('\r\n'),
  );
  return sources;
}

/** Build with `--fy 2027` alone — the ICD fiscal year must not relabel HCPCS. */
function build(sources: string, out: string): void {
  execFileSync(
    'bun',
    ['run', 'scripts/build-index.ts', '--from-dir', sources, '--fy', '2027', '--out', out],
    { cwd: ROOT, stdio: 'pipe' },
  );
}

async function read<T>(path: string, sql: string): Promise<T[]> {
  if (runtimeCaps.isBun) {
    const BUN_SQLITE = 'bun:sqlite';
    const { Database } = (await import(BUN_SQLITE)) as {
      Database: new (
        p: string,
        opts: { readonly: boolean },
      ) => { query(s: string): { all(): unknown[] }; close(): void };
    };
    const db = new Database(path, { readonly: true });
    try {
      return db.query(sql).all() as T[];
    } finally {
      db.close();
    }
  }
  const BETTER_SQLITE3 = 'better-sqlite3';
  const { default: Database } = (await import(BETTER_SQLITE3)) as {
    default: new (
      p: string,
      opts: object,
    ) => { prepare(s: string): { all(): unknown[] }; close(): void };
  };
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

function orderLine(order: number, code: string, billable: boolean, desc: string): string {
  return `${String(order).padStart(5, '0')} ${code.padEnd(7)} ${billable ? '1' : '0'} ${desc.padEnd(60)} ${desc}`;
}

let first: string;
let second: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'medcode-build-'));
  const sources = writeSources();
  first = join(dir, 'first.db');
  second = join(dir, 'second.db');
  build(sources, first);
  // Two builds whose own clocks differ by at least the timestamp resolution.
  await new Promise((resolve) => setTimeout(resolve, 25));
  build(sources, second);
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('build-index snapshot dates', () => {
  it('reports the RxNav fetch time as the RxNorm date, the same on every rebuild', async () => {
    const sql = "SELECT built_at FROM build_meta WHERE system = 'RXNORM'";
    expect(await read(second, sql)).toEqual(await read(first, sql));
    expect(await read(first, sql)).toEqual([{ built_at: RXNAV_FETCHED_AT }]);
  });

  it('stamps every class-layer source with the RxClass fetch time and its fetched version', async () => {
    const sql = 'SELECT source, version, fetched_at FROM rxclass_source ORDER BY source';
    const rows = await read<{ source: string; version: string | null; fetched_at: string }>(
      first,
      sql,
    );
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row.fetched_at).toBe(RXCLASS_FETCHED_AT);
    expect(rows.find((r) => r.source === 'MEDRT')?.version).toBe('2026.07.06');
    expect(await read(second, sql)).toEqual(rows);
  });
});

describe('build-index HCPCS release', () => {
  it('labels the release and its effective dates from the quarterly file name', async () => {
    const sql =
      "SELECT release_id, effective_start, effective_end, code_count FROM build_meta WHERE system = 'HCPCS'";
    expect(await read(first, sql)).toEqual([
      {
        release_id: 'HCPCS 2026 October',
        effective_start: '2026-10-01',
        effective_end: '2026-12-31',
        code_count: 2, // E0110 plus its letter bucket E
      },
    ]);
  });

  it('keeps the long description a right-trimmed continuation row carries', async () => {
    const sql =
      "SELECT short_desc, long_desc, effective FROM codes WHERE system = 'HCPCS' AND code = 'E0110'";
    expect(await read(first, sql)).toEqual([
      {
        short_desc: 'Crutch forearm pair',
        long_desc:
          'Crutches, forearm, includes crutches of various materials, adjustable or fixed, pair, complete with tips and handgrips',
        effective: '19860101',
      },
    ]);
  });
});

describe('build-index ICD-10 dates', () => {
  it('characterizes builds without conversion files and midyear october/ diffs', async () => {
    const minimal = join(dir, 'minimal-icd');
    mkdirSync(join(minimal, 'october'), { recursive: true });
    writeFileSync(
      join(minimal, 'october', 'icd10cm_order_2027.txt'),
      [
        orderLine(1, 'E11', false, 'Type 2 diabetes mellitus'),
        orderLine(2, 'E119', true, 'Type 2 diabetes mellitus without complications'),
        orderLine(3, 'L308', true, 'Other specified dermatitis'),
      ].join('\n'),
    );
    writeFileSync(
      join(minimal, 'icd10cm_order_2027.txt'),
      [
        orderLine(1, 'E11', false, 'Type 2 diabetes mellitus'),
        orderLine(2, 'E119', true, 'Type 2 diabetes mellitus without complications'),
        orderLine(3, 'L308', false, 'Other specified dermatitis'),
        orderLine(4, 'L3081', true, 'Midyear dermatitis one'),
      ].join('\n'),
    );
    writeFileSync(
      join(minimal, 'icd10pcs_order_2027.txt'),
      [
        orderLine(1, '0DT', false, 'Gastrointestinal System, Resection'),
        orderLine(2, '0DTJ4ZZ', true, 'Resection of Appendix, Percutaneous Endoscopic Approach'),
      ].join('\n'),
    );
    const out = join(dir, 'minimal-icd.db');
    build(minimal, out);
    expect(
      await read(
        out,
        'SELECT system, code, billable, header, effective, header_from FROM codes ORDER BY system, code',
      ),
    ).toEqual([
      {
        system: 'ICD10CM',
        code: 'E11',
        billable: 0,
        header: 1,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'E119',
        billable: 1,
        header: 0,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'L308',
        billable: 0,
        header: 1,
        effective: null,
        header_from: '20270401',
      },
      {
        system: 'ICD10CM',
        code: 'L3081',
        billable: 1,
        header: 0,
        effective: '20270401',
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '0DT',
        billable: 0,
        header: 0,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '0DTJ4ZZ',
        billable: 1,
        header: 0,
        effective: null,
        header_from: null,
      },
    ]);
  });

  it('populates ICD-10-CM and ICD-10-PCS effective dates from conversion tables including october/ codes (#118)', async () => {
    const src = join(dir, 'icd-conv-with-oct');
    mkdirSync(join(src, 'october'), { recursive: true });
    const cmOct = [
      orderLine(1, 'A001', true, 'New October 2026 diagnosis'),
      orderLine(2, 'E11', false, 'Type 2 diabetes mellitus'),
      orderLine(3, 'E119', true, 'Type 2 diabetes mellitus without complications'),
      orderLine(4, 'E11A', true, 'Type 2 diabetes mellitus without complications in remission'),
      orderLine(5, 'E7801', false, 'Familial hypercholesterolemia header'),
      orderLine(6, 'L308', true, 'Other specified dermatitis'),
      orderLine(7, 'O4420', true, 'Partial placenta previa'),
      orderLine(8, 'V470XXA', true, 'Midyear 2023 diagnosis'),
    ].join('\n');
    const cmApr = [
      orderLine(1, 'A001', true, 'New October 2026 diagnosis'),
      orderLine(2, 'E11', false, 'Type 2 diabetes mellitus'),
      orderLine(3, 'E119', true, 'Type 2 diabetes mellitus without complications'),
      orderLine(4, 'E11A', true, 'Type 2 diabetes mellitus without complications in remission'),
      orderLine(5, 'E7801', false, 'Familial hypercholesterolemia header'),
      orderLine(6, 'L308', false, 'Other specified dermatitis'),
      orderLine(7, 'L3081', true, 'Midyear April 2027 diagnosis'),
      orderLine(8, 'O4420', true, 'Partial placenta previa'),
      orderLine(9, 'V470XXA', true, 'Midyear 2023 diagnosis'),
    ].join('\n');
    writeFileSync(join(src, 'october', 'icd10cm_order_2027.txt'), cmOct);
    writeFileSync(join(src, 'icd10cm_order_2027.txt'), cmApr);
    writeFileSync(
      join(src, '508-VERSION-ICD-10-CM-CONVERSION-TABLE-FY2027-October 1 2026 - FINAL-.csv'),
      [
        '"Preamble",,',
        'Current code assignment,Effective,Previous Code(s) Assignment',
        'A00.1,2026,A00.0',
        'E11.A,2025,E11.9',
        'E78.01,2016,E78.0',
        'O44.20,2016,O44.00',
        'O44.20,2016,O44.01',
        'V47.0XXA,04/01/23,V47.1XXA',
        'Q51.20,2018,Q51.2',
        'Total New Codes  2026,1,',
      ].join('\n'),
    );

    const pcsOct = [
      orderLine(1, '001607A', true, 'Bypass cerebral ventricle'),
      orderLine(2, '02703Z6', true, 'October 2026 procedure'),
      orderLine(3, '0DT', false, 'Gastrointestinal System, Resection'),
      orderLine(4, '0DTJ4ZZ', true, 'Resection of Appendix'),
    ].join('\n');
    const pcsApr = [
      orderLine(1, '001607A', true, 'Bypass cerebral ventricle'),
      orderLine(2, '02703Z6', true, 'October 2026 procedure'),
      orderLine(3, '02703Z7', true, 'April 2027 procedure'),
      orderLine(4, '0DT', false, 'Gastrointestinal System, Resection'),
      orderLine(5, '0DTJ4ZZ', true, 'Resection of Appendix'),
      orderLine(6, '0SD', false, 'New April table'),
      orderLine(7, 'XW0U3CC', true, 'October 2026 errata procedure'),
    ].join('\n');
    writeFileSync(join(src, 'october', 'icd10pcs_order_2027.txt'), pcsOct);
    writeFileSync(join(src, 'icd10pcs_order_2027.txt'), pcsApr);
    writeFileSync(
      join(src, 'icd10pcs_conversion_table.txt'),
      [
        'Current code(s) assignment\tCode title\tEffective year\tPrevious code(s) assignment\tPredecessor code title\tChange type\tComment\tEffective month/day [MM.DD]',
        '001607A\tA\t2019\t00H60YZ\tB\tNew\t10.01',
        '001607A\tA\t2019\t00H60ZZ\tB\tNew\t10.01',
        '02703Z6\tA\t2026\tNoPCS\tNo description\tNew\t10.01',
        '02703Z7\tA\t2027\tNoPCS\tNo description\tNew\t04.01',
        'XW0U3CC\tA\t2026\tNoPCS\tNo description\tNew\t10.01',
        '031B3ZF\tA\t2026\tX2KB317\tB\tDeleted\tdeleted code\t10.01',
      ].join('\n'),
    );

    const out = join(dir, 'icd-conv-with-oct.db');
    build(src, out);
    expect(
      await read(
        out,
        'SELECT system, code, billable, header, effective, header_from FROM codes ORDER BY system, code',
      ),
    ).toEqual([
      {
        system: 'ICD10CM',
        code: 'A001',
        billable: 1,
        header: 0,
        effective: '20261001',
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'E11',
        billable: 0,
        header: 1,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'E119',
        billable: 1,
        header: 0,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'E11A',
        billable: 1,
        header: 0,
        effective: '20251001',
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'E7801',
        billable: 0,
        header: 1,
        effective: '20161001',
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'L308',
        billable: 0,
        header: 1,
        effective: null,
        header_from: '20270401',
      },
      {
        system: 'ICD10CM',
        code: 'L3081',
        billable: 1,
        header: 0,
        effective: '20270401',
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'O4420',
        billable: 1,
        header: 0,
        effective: '20161001',
        header_from: null,
      },
      {
        system: 'ICD10CM',
        code: 'V470XXA',
        billable: 1,
        header: 0,
        effective: '20230401',
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '001607A',
        billable: 1,
        header: 0,
        effective: '20191001',
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '02703Z6',
        billable: 1,
        header: 0,
        effective: '20261001',
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '02703Z7',
        billable: 1,
        header: 0,
        effective: '20270401',
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '0DT',
        billable: 0,
        header: 0,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '0DTJ4ZZ',
        billable: 1,
        header: 0,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: '0SD',
        billable: 0,
        header: 0,
        effective: null,
        header_from: null,
      },
      {
        system: 'ICD10PCS',
        code: 'XW0U3CC',
        billable: 1,
        header: 0,
        effective: '20261001',
        header_from: null,
      },
    ]);
  });

  it('populates conversion-table effective dates even when october/ is absent (#118)', async () => {
    const src = join(dir, 'icd-conv-no-oct');
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, 'icd10cm_order_2027.txt'),
      [
        orderLine(1, 'E119', true, 'Type 2 diabetes mellitus without complications'),
        orderLine(2, 'E11A', true, 'Type 2 diabetes mellitus without complications in remission'),
      ].join('\n'),
    );
    writeFileSync(
      join(src, '508-VERSION-ICD-10-CM-CONVERSION-TABLE-FY2027.csv'),
      ['Current code assignment,Effective,Previous Code(s) Assignment', 'E11.A,2025,E11.9'].join(
        '\n',
      ),
    );
    writeFileSync(
      join(src, 'icd10pcs_order_2027.txt'),
      [
        orderLine(1, '001607A', true, 'Bypass cerebral ventricle'),
        orderLine(2, '0DTJ4ZZ', true, 'Resection of Appendix'),
      ].join('\n'),
    );
    writeFileSync(
      join(src, 'icd10pcs_conversion_table.txt'),
      [
        'Current code(s) assignment\tCode title\tEffective year\tPrevious code(s) assignment\tPredecessor code title\tChange type\tComment\tEffective month/day [MM.DD]',
        '001607A\tA\t2019\t00H60YZ\tB\tNew\t10.01',
        '031B3ZF\tA\t2026\tX2KB317\tB\tDeleted\tdeleted code\t10.01',
      ].join('\n'),
    );
    const out = join(dir, 'icd-conv-no-oct.db');
    build(src, out);
    expect(
      await read(out, 'SELECT system, code, effective FROM codes ORDER BY system, code'),
    ).toEqual([
      { system: 'ICD10CM', code: 'E119', effective: null },
      { system: 'ICD10CM', code: 'E11A', effective: '20251001' },
      { system: 'ICD10PCS', code: '001607A', effective: '20191001' },
      { system: 'ICD10PCS', code: '0DTJ4ZZ', effective: null },
    ]);
  });

  it('rejects conflicting conversion dates and preserves missing-October / missing-PCS guards (#118)', () => {
    const cmConflict = join(dir, 'cm-conflict');
    mkdirSync(cmConflict, { recursive: true });
    writeFileSync(
      join(cmConflict, 'icd10cm_order_2027.txt'),
      orderLine(1, 'E11A', true, 'Remission'),
    );
    writeFileSync(
      join(cmConflict, '508-VERSION-ICD-10-CM-CONVERSION-TABLE-FY2027.csv'),
      [
        'Current code assignment,Effective,Previous Code(s) Assignment',
        'E11.A,2025,E11.9',
        'E11.A,2026,E11.8',
      ].join('\n'),
    );
    expect(() => build(cmConflict, join(dir, 'cm-conflict.db'))).toThrow(/Conflicting/);

    const pcsConflict = join(dir, 'pcs-conflict');
    mkdirSync(pcsConflict, { recursive: true });
    writeFileSync(
      join(pcsConflict, 'icd10pcs_order_2027.txt'),
      orderLine(1, '001607A', true, 'Bypass'),
    );
    writeFileSync(
      join(pcsConflict, 'icd10pcs_conversion_table.txt'),
      [
        'Current code(s) assignment\tCode title\tEffective year\tPrevious code(s) assignment\tPredecessor code title\tChange type\tComment\tEffective month/day [MM.DD]',
        '001607A\tA\t2019\t00H60YZ\tB\tNew\t10.01',
        '001607A\tA\t2020\t00H60ZZ\tB\tNew\t10.01',
      ].join('\n'),
    );
    expect(() => build(pcsConflict, join(dir, 'pcs-conflict.db'))).toThrow(/Conflicting/);

    const missingOctCm = join(dir, 'missing-oct-cm');
    mkdirSync(join(missingOctCm, 'october'), { recursive: true });
    writeFileSync(
      join(missingOctCm, 'october', 'icd10cm_order_2027.txt'),
      [orderLine(1, 'E119', true, 'A'), orderLine(2, 'E118', true, 'B')].join('\n'),
    );
    writeFileSync(join(missingOctCm, 'icd10cm_order_2027.txt'), orderLine(1, 'E119', true, 'A'));
    expect(() => build(missingOctCm, join(dir, 'missing-oct-cm.db'))).toThrow(
      /omits 1 October diagnoses/,
    );

    const missingPcsConv = join(dir, 'missing-pcs-conv');
    mkdirSync(join(missingPcsConv, 'october'), { recursive: true });
    writeFileSync(
      join(missingPcsConv, 'october', 'icd10pcs_order_2027.txt'),
      orderLine(1, '0DTJ4ZZ', true, 'Appendectomy'),
    );
    writeFileSync(
      join(missingPcsConv, 'icd10pcs_order_2027.txt'),
      [orderLine(1, '0DTJ4ZZ', true, 'Appendectomy'), orderLine(2, '02703Z7', true, 'New')].join(
        '\n',
      ),
    );
    expect(() => build(missingPcsConv, join(dir, 'missing-pcs-conv.db'))).toThrow(
      /icd10pcs_conversion_table\.txt/,
    );
  });
});
