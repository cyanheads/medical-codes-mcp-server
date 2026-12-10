/**
 * @fileoverview RxNorm name and brand crosswalk contracts on both MCP result surfaces.
 * @module tests/tools/rxnorm-brands.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, describe, expect, it } from 'vitest';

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
