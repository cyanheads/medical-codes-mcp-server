/**
 * @fileoverview Exercise the CMS Section 508 package files through both MCP surfaces.
 * @module tests/tools/cms-crosswalk.test
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { encodeNextCursor } from '@/mcp-server/tools/definitions/_pagination.js';
import { listSystemsTool } from '@/mcp-server/tools/definitions/list-systems.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import {
  closeCodeIndexService,
  initCodeIndexService,
} from '@/services/code-index/code-index-service.js';
import { readCommonMark } from '../helpers/commonmark.ts';

const dir = mkdtempSync(join(tmpdir(), 'medcode-cms-'));
const header =
  'HCPCS Code,Short Descriptor,LABELER NAME,NDC,DRUG NAME,HCPCS DOSAGE,PKG SIZE,PKG QTY,BILLUNITS,BILLUNITSPKG';
beforeAll(async () => {
  writeFileSync(
    join(dir, 'January 2027 PrEP NDC-HCPCS Crosswalk.csv'),
    `${header}
J0738,"Dose, injection","A\x92s, Inc.",61958-3402-01,Drug *one*,1 MG,1.5,2,463.5,927
J0738,"Dose, injection","A\x92s, Inc.",61958-3402-01,Drug *one*,1 MG,1.5,2,463.5,927
J0738,Dose,B,01234-5678-90,Two,1 MG,1,1,1,1
J0738,Dose,B,12345-0678-90,Three,1 MG,1,1,1,1
J0738,Dose,B,12345-6789-00,Four,1 MG,1,1,1,1
J0256,Dose,C,00053-7201-02,Example,2 MG,1,1,0.1,0.1
J0256,Dose,C,00053-7201-02,Example,2 MG,1,1,0.1,
90616,Private,D,22222-2222-22,Vaccine,2 MG,1,1,1,1`,
    'latin1',
  );
  writeFileSync(
    join(dir, 'January 2027 OPPS NDC-HCPCS Crosswalk.csv'),
    `CMS
"Effective January 1, 2027 through March 31, 2027"

_2027_CODE,Short Description,LABELER NAME,NDC or ALTERNATE ID,Drug Name,HCPCS dosage,PKG SIZE,PKG QTY,BILLUNITSPKG,BILLUNITS
J0882,Dose,Label,55513-0002-04,Drug,5 MG,1,1,2,1
J0881,Dose,Label,55513-0002-04,Drug,5 MG,1,1,2,1
J0881,Dose,Label,ALT-11,Alternate,5 MG,1,1,2,1`,
  );
  execFileSync('bun', ['tests/helpers/cms-fixture.ts', dir]);
  vi.stubEnv('MEDCODE_DB_PATH', join(dir, 'cms.db'));
  await initCodeIndexService();
});
afterAll(() => {
  closeCodeIndexService();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

async function map(from: string, extra: Record<string, unknown> = {}) {
  const result = await runToolContract(mapCodesTool, {
    from,
    direction: 'ndc_to_hcpcs',
    system: 'HCPCS',
    ...extra,
  });
  return {
    data: result.structuredContent,
    text: readCommonMark(
      result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    ),
  };
}

it('publishes the independent quarter even when RxClass is absent', async () => {
  const result = await runToolContract(listSystemsTool, {});
  expect(result.structuredContent).toMatchObject({
    classLayer: null,
    cmsCrosswalk: { quarter: '2027 Q1', effectiveStart: '2027-01-01', effectiveEnd: '2027-03-31' },
  });
  for (const part of ['2027 Q1', '2027-01-01', '2027-03-31', 'asp-pricing-files'])
    expect(JSON.stringify(result.content)).toContain(part);
});

it('uses units per entire NDC, decodes Windows-1252 and collapses exact duplicates only', async () => {
  const { data, text } = await map('61958-3402-01');
  expect(data).toMatchObject({
    hits: [
      {
        source: 'CMS',
        system: 'HCPCS',
        value: 'J0738',
        hcpcs: 'J0738',
        description: 'Full J0738',
        ndc: '61958340201',
        labeler: 'A’s, Inc.',
        drugName: 'Drug *one*',
        hcpcsDosage: '1 MG',
        unitsPerPackage: 927,
      },
    ],
  });
  for (const part of [
    'CMS',
    'J0738',
    '61958340201',
    'Full J0738',
    'A’s, Inc.',
    'Drug *one*',
    '1 MG',
    '927',
  ])
    expect(text).toContain(part);
  expect(text).not.toContain('463.5');
  const fractions = await map('00053-7201-02');
  expect(fractions.data).toMatchObject({
    hits: [{ unitsPerPackage: 0.1 }, { unitsPerPackage: null }],
  });
  expect(fractions.text).toContain('0.1');
  expect(fractions.text).toContain('unknown');
});

it('retains each matched code and each possible package reading', async () => {
  const pair = await map('55513000204');
  expect(pair.data).toMatchObject({
    hits: [{ value: 'J0881', unitsPerPackage: 2 }, { value: 'J0882' }],
  });
  expect(pair.text).toContain('J0881');
  expect(pair.text).toContain('J0882');
  const bare = await map('1234567890');
  const keys = ['01234567890', '12345067890', '12345678900'];
  expect(bare.data).toMatchObject({ hits: keys.map((ndc) => ({ ndc, value: 'J0738' })) });
  for (const key of keys) expect(bare.text).toContain(key);
});

it('pages by normalized NDC, distinguishing a past-end page from a known code without edges', async () => {
  const direction = 'hcpcs_to_ndc';
  let cursor = '';
  for (const [i, key] of ['01234567890', '12345067890', '12345678900', '61958340201'].entries()) {
    const { data, text } = await map('j0738', { direction, cursor, limit: 1 });
    expect(data).toMatchObject({
      resolvedSystem: 'HCPCS',
      hits: [{ ndc: key, hcpcs: 'J0738', value: key, system: null }],
      shown: 1,
      cap: 1,
      truncated: i < 3,
    });
    expect(text).toContain(key);
    expect(text).toContain('J0738');
    cursor = (data as { nextCursor?: string }).nextCursor ?? '';
    expect(!!cursor).toBe(i < 3);
  }
  vi.setSystemTime(new Date('2027-04-01T00:00:00Z'));
  for (const [code, notice] of [
    ['J0738', 'past the last'],
    ['A0001', 'not in the CMS crosswalk'],
  ] as const) {
    const { data, text } = await map(code, {
      direction,
      cursor: encodeNextCursor({ offset: 3, limit: 1 }),
    });
    expect(data).toMatchObject({ hits: [], shown: 0, notice: expect.stringContaining(notice) });
    expect(text).toContain(notice);
    expect(text).toContain('expired');
  }
});

it.each(['2026-12-31', '2027-01-01', '2027-03-31', '2027-04-01'])(
  'checks inclusive UTC boundaries on %s',
  async (date) => {
    vi.setSystemTime(new Date(date));
    for (const direction of ['ndc_to_hcpcs', 'hcpcs_to_ndc']) {
      const { data, text } = await map(direction === 'ndc_to_hcpcs' ? '55513000204' : 'J0881', {
        direction,
      });
      expect(data).toMatchObject({
        hits: [expect.anything(), ...(direction === 'ndc_to_hcpcs' ? [expect.anything()] : [])],
      });
      if (date === '2027-01-01' || date === '2027-03-31') {
        expect(data).not.toHaveProperty('notice');
        expect(text).not.toContain('effective');
      } else {
        for (const part of [
          date === '2026-12-31' ? 'not yet effective' : 'expired',
          '2027-01-01',
          '2027-03-31',
        ]) {
          expect(data).toMatchObject({ notice: expect.stringContaining(part) });
          expect(text).toContain(part);
        }
      }
    }
  },
);

it('rejects irrelevant fields, unknown packages, excluded CPT and invalid codes', async () => {
  for (const fields of [
    { classType: 'EPC' },
    { limit: 1 },
    { cursor: 'bad' },
    { system: 'RXNORM' },
    { direction: 'hcpcs_to_ndc', classType: 'VA' },
  ]) {
    const { data, text } = await map('55513000204', fields);
    expect(data).toMatchObject({ error: { data: { reason: 'field_not_applicable' } } });
    expect(text).toContain('field_not_applicable');
  }
  vi.setSystemTime(new Date('2026-12-31'));
  for (const from of ['22222222222', 'bad', '90616', 'Q9999']) {
    const { data, text } = await map(from, {
      direction: from.length === 5 ? 'hcpcs_to_ndc' : 'ndc_to_hcpcs',
    });
    expect(data).toMatchObject({ error: { data: { reason: 'no_mapping' } } });
    expect(text).toContain('not yet effective');
    if (from !== 'bad') expect(text).toContain('not in the CMS crosswalk');
  }
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/127
it('folds HCPCS Level II and rejects folded ICD-10-CM as field_not_applicable on CMS directions', async () => {
  const canonicalNdc = await map('55513-0002-04');
  const labeledNdc = await map('55513-0002-04', { system: 'HCPCS Level II' });
  expect(labeledNdc).toEqual(canonicalNdc);

  const canonicalHcpcs = await map('J0881', { direction: 'hcpcs_to_ndc' });
  const labeledHcpcs = await map('J0881', {
    direction: 'hcpcs_to_ndc',
    system: 'HCPCS Level II',
  });
  expect(labeledHcpcs).toEqual(canonicalHcpcs);

  const mismatched = await map('55513-0002-04', { system: 'ICD-10-CM' });
  expect(mismatched.data).toMatchObject({
    error: { data: { reason: 'field_not_applicable' } },
  });
  expect(mismatched.text).toContain('field_not_applicable');
});
