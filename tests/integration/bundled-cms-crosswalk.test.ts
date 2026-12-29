/**
 * @fileoverview CMS January 2027 NDC–HCPCS package files in the shipped index.
 * @module tests/integration/bundled-cms-crosswalk.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, expect, it } from 'vitest';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { bundledRows, ensureBundledIndex } from '../helpers/bundled-index.ts';
import { readCommonMark } from '../helpers/commonmark.ts';

beforeAll(async () => {
  await ensureBundledIndex();
});

it('bundles all four Level II files without numeric CPT rows', async () => {
  expect(
    await bundledRows(`SELECT COUNT(*) AS rows, COUNT(DISTINCT ndc) AS packages,
    COUNT(DISTINCT hcpcs) AS codes, SUM(hcpcs NOT GLOB '[A-Z][0-9][0-9][0-9][0-9]') AS invalid
    FROM cms_crosswalk`),
  ).toEqual([{ rows: 7594, packages: 7441, codes: 985, invalid: 0 }]);
});

it.each([
  ['00006-3026-02', 'J9271', 100],
  ['61958-3402-01', 'J0738', 927],
  ['00053-7201-02', 'J0256', 0.1],
  ['59651-0638-05', 'J7524', 50000],
] as const)('maps %s to the published package total', async (from, hcpcs, unitsPerPackage) => {
  const result = await runToolContract(mapCodesTool, { from, direction: 'ndc_to_hcpcs' });
  const ndc = from.replaceAll('-', '');
  expect(result.structuredContent).toMatchObject({
    hits: expect.arrayContaining([
      expect.objectContaining({
        source: 'CMS',
        system: 'HCPCS',
        ndc,
        hcpcs,
        value: hcpcs,
        unitsPerPackage,
      }),
    ]),
  });
  const text = readCommonMark(
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
  );
  for (const value of [ndc, hcpcs, `billing units per package: ${unitsPerPackage}`])
    expect(text).toContain(value);
});

it('walks all J7512 pages in normalized package order', async () => {
  const expected = await bundledRows<{ ndc: string }>(
    "SELECT ndc FROM cms_crosswalk WHERE hcpcs='J7512' ORDER BY ndc",
  );
  expect(expected).toHaveLength(215);
  let cursor: string | undefined;
  for (let offset = 0; offset < 215; offset += 50) {
    const page = await runToolContract(mapCodesTool, {
      from: 'J7512',
      direction: 'hcpcs_to_ndc',
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    const packages = expected.slice(offset, offset + 50);
    expect(page.structuredContent).toMatchObject({
      hits: packages.map(({ ndc }) => ({ ndc, value: ndc, hcpcs: 'J7512' })),
      shown: packages.length,
      truncated: offset < 200,
    });
    const text = readCommonMark(
      page.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    );
    for (const { ndc } of packages) expect(text).toContain(ndc);
    cursor = (page.structuredContent as { nextCursor?: string }).nextCursor;
    expect(!!cursor).toBe(offset < 200);
  }
});
