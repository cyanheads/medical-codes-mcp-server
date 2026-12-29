/**
 * @fileoverview RxNorm name and brand crosswalk contracts on both MCP result surfaces.
 * @module tests/tools/rxnorm-brands.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkCodeTool } from '@/mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { searchCodesTool } from '@/mcp-server/tools/definitions/search-codes.tool.js';
import { readCommonMark } from '../helpers/commonmark.ts';
import { ensureIndex } from '../helpers/index-fixture.ts';

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

function textOf(result: ToolResult): string {
  return (result.content as { text?: string; type: string }[])
    .flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : []))
    .join('\n');
}

beforeAll(async () => {
  await ensureIndex();
});

describe('medcode_map_codes on RxNorm', () => {
  it('reads the same printed labels in decode, check and package lookup', async () => {
    const code = 'ndc : 0904–5161‑60';
    const decoded = await runToolContract(getCodeTool, { codes: [code] });
    expect(decoded.structuredContent).toMatchObject({
      found: [{ code: '1049640', source: 'NDC', billable: null }],
    });
    expect(readCommonMark(textOf(decoded))).toContain('1049640');
    const check = await runToolContract(checkCodeTool, { code });
    expect(check.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('1049640'),
        data: {
          reason: 'unknown_code',
          recovery: { hint: expect.stringContaining('ndc_to_rxcui') },
        },
      },
    });
    expect(readCommonMark(textOf(check))).toContain('1049640');
    const map = await runToolContract(mapCodesTool, { direction: 'ndc_to_rxcui', from: code });
    expect(map.structuredContent).toMatchObject({ hits: [{ value: '1049640' }] });
    expect(readCommonMark(textOf(map))).toContain('1049640');
    const miss = await runToolContract(mapCodesTool, {
      direction: 'ndc_to_rxcui',
      from: 'NDC:99999−8888−77',
    });
    expect(miss.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('normalized 99999888877'),
        data: { reason: 'no_mapping' },
      },
    });
    expect(readCommonMark(textOf(miss))).toContain('normalized 99999888877');
  });
  it.each([
    ['pain', 'DISEASE', 'D010146', 1], // two edges, one direct RXCUI
    ['drug hypersens', 'DISEASE', 'D004342', 1], // contraindication
    ['diuretic', 'EPC', 'N0000193873', 0], // no direct members
    ['prostaglandin DECR', 'PE', 'N0000008836', 2],
  ] as const)('counts distinct drug links for %s', async (from, classType, value, memberCount) => {
    const result = await runToolContract(mapCodesTool, {
      direction: 'name_to_classes',
      from,
      system: 'RXNORM',
      classType,
    });
    expect(result.structuredContent).toMatchObject({
      hits: [{ classType, value, source: 'RxClass', system: null, memberCount }],
      truncated: false,
      shown: 1,
    });
    const text = readCommonMark(textOf(result));
    expect(text).toContain(`direct members: ${memberCount}`);
    if (classType === 'DISEASE') {
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('contraindications'),
      });
      expect(text).toContain('does not imply treatment');
    }
  });

  it.each([
    ['name_to_classes', '...---!', 'rxcui_to_classes'],
    ['name_to_classes', 'papain', 'rxcui_to_classes'],
    ['rxcui_to_products', '99999999', 'name_to_rxcui'],
    ['rxcui_to_ingredients', '99999999', 'name_to_rxcui'],
    ['ndc_to_rxcui', 'NDC NDC 11111-2222-33', 'FDA segment configurations'],
  ] as const)('recovers %s miss for %s', async (direction, from, hint) => {
    const result = await runToolContract(mapCodesTool, { direction, from });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'no_mapping', recovery: { hint: expect.stringContaining(hint) } } },
    });
    expect(readCommonMark(textOf(result))).toContain(hint);
  });

  it.each([
    ['rxcui_to_products', '198440', 'already a product'],
    ['rxcui_to_products', '202433', 'no bundled branded product'],
    ['rxcui_to_ingredients', '202433', 'no ingredient links'],
    ['rxcui_to_ndc', '161', 'rxcui_to_products'],
    ['rxcui_to_ndc', '202433', 'rxcui_to_products'],
  ] as const)('distinguishes an empty %s from a miss for %s', async (direction, from, message) => {
    const result = await runToolContract(mapCodesTool, { direction, from });
    expect(result.structuredContent).toMatchObject({
      hits: [],
      notice: expect.stringContaining(message),
    });
    expect(readCommonMark(textOf(result))).toContain(message);
  });

  it.each([
    { direction: 'name_to_classes', system: 'HCPCS' },
    { direction: 'rxcui_to_products', system: 'ICD10CM', classType: 'EPC' },
    { direction: 'rxcui_to_ingredients', limit: 1 },
  ] as const)('rejects incompatible fields before lookup %j', async (args) => {
    const result = await runToolContract(mapCodesTool, { from: '202433', ...args });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'field_not_applicable',
          recovery: { hint: expect.stringContaining('Drop the named fields') },
        },
      },
    });
    expect(readCommonMark(textOf(result))).toContain('Drop the named fields');
  });
  it.each(['11111-2222-33', 'NDC 11111-2222-33', 'NDC# 11111-2222-33', 'nDc:11111−2222‑33'])(
    'maps package %s',
    async (from) => {
      const reply = await runToolContract(mapCodesTool, { from, direction: 'ndc_to_rxcui' });
      expect(reply.structuredContent).toMatchObject({
        from,
        hits: [{ value: '198440', conceptType: 'SCD' }],
      });
      expect(readCommonMark(textOf(reply))).toContain('198440');
    },
  );
  it('preserves a direct product brand hit with its name, term type, and provenance', async () => {
    const result = await runToolContract(mapCodesTool, {
      from: '198440',
      direction: 'rxcui_to_brands',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      from: '198440',
      direction: 'rxcui_to_brands',
      resolvedSystem: 'RXNORM',
      hits: [
        {
          source: 'has_tradename',
          system: 'RXNORM',
          value: '202433',
          description: 'Tylenol',
          conceptType: 'BN',
        },
      ],
    });
    expect(readCommonMark(textOf(result))).toContain(
      '⟨strong⟩202433⟨/strong⟩ (RXNORM) via has_tradename [BN]: Tylenol',
    );
  });

  it('keeps a named system on its specialized recovery path', async () => {
    const result = await runToolContract(mapCodesTool, {
      from: 'ICD10CM',
      direction: 'name_to_rxcui',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        message: '"ICD10CM" is a code system, not a code.',
        data: { reason: 'no_mapping' },
      },
    });
    expect(readCommonMark(textOf(result))).toContain('takes a drug name on name_to_rxcui');
  });

  it('only accepts pagination on directions that use it', async () => {
    const result = await runToolContract(mapCodesTool, {
      from: '161',
      direction: 'rxcui_to_brands',
      limit: 1,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'field_not_applicable', fields: ['limit'] } },
    });
    expect(readCommonMark(textOf(result))).toContain(
      'Not used by direction "rxcui_to_brands": limit.',
    );
  });

  it('recovers a strength-bearing drug-name miss with the RxNorm search route', async () => {
    const result = await runToolContract(mapCodesTool, {
      from: 'acetaminophen 500 oral',
      direction: 'name_to_rxcui',
      limit: 5,
    });
    const message = 'No bundled RxNorm drug name matches "acetaminophen 500 oral".';
    const hint =
      'Try the ingredient name alone, or use medcode_search_codes with system RXNORM. All applied search terms must match. Set chapter to SCD for clinical drugs or SBD for branded drugs.';
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { message, data: { reason: 'no_mapping', recovery: { hint } } },
    });
    const text = readCommonMark(textOf(result));
    expect(text).toContain(message);
    expect(text).toContain(hint);
    expect(text).not.toContain('medcode_get_code');

    const search = await runToolContract(searchCodesTool, {
      query: 'acetaminophen 500 oral',
      system: 'RXNORM',
      chapter: 'SCD',
    });
    expect(search.structuredContent).toMatchObject({
      codes: [{ code: '198440', description: 'Acetaminophen 500 MG Oral Tablet' }],
    });
    expect(textOf(search)).toContain('Acetaminophen 500 MG Oral Tablet');
  });

  it('derives a brand for an ingredient through the linked product', async () => {
    const result = await runToolContract(mapCodesTool, {
      from: '161.',
      direction: 'rxcui_to_brands',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      from: '161.',
      direction: 'rxcui_to_brands',
      resolvedSystem: 'RXNORM',
      hits: [
        {
          source: 'has_ingredient / has_tradename',
          system: 'RXNORM',
          value: '202433',
          description: 'Tylenol',
          conceptType: 'BN',
        },
      ],
    });
    expect(readCommonMark(textOf(result))).toContain(
      '⟨strong⟩202433⟨/strong⟩ (RXNORM) via has_ingredient / has_tradename [BN]: Tylenol',
    );
  });

  it('sends an unlinked brand to another name instead of its empty product list', async () => {
    const notice = async (from: string, direction: 'parents' | 'rxcui_to_ingredients') =>
      (
        (await runToolContract(mapCodesTool, { from, direction })).structuredContent as {
          notice: string;
        }
      ).notice;
    const ingredients = await notice('202433', 'rxcui_to_ingredients');
    expect(ingredients).toContain('name_to_rxcui');
    expect(ingredients).not.toContain('rxcui_to_products');
    expect(await notice('202433', 'parents')).toContain('rxcui_to_products');
  });

  it.each(['1191', '202433', '1049640'])(
    'describes the bundled links when %s has no mapped brand',
    async (from) => {
      const result = await runToolContract(mapCodesTool, { from, direction: 'rxcui_to_brands' });
      const notice = `"${from}" resolved in RXNORM but has no rxcui_to_brands — the bundled RxNorm product data links it to no brand names. Decode it with medcode_get_code.`;
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ hits: [], notice });
      expect(readCommonMark(textOf(result))).toContain(notice);
    },
  );
});
