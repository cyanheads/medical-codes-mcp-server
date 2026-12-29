/** @fileoverview Code-shaped misses across check, decode and map, on an index without history. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, expect, it } from 'vitest';
import { checkCodeTool } from '@/mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { readCommonMark } from '../helpers/commonmark.ts';
import { ensureIndex } from '../helpers/index-fixture.ts';

beforeAll(async () => {
  await ensureIndex();
});

it.each([
  ['00160', 'CPT'],
  ['0512T', 'CPT'],
  ['0001u', 'CPT'],
  ['0001F', 'CPT'],
  ['0001M', 'CPT'],
  ['0001A', 'CPT'],
  ['D0120', 'CDT'],
  ['70', 'current RxNorm'],
  ['1991306', 'current RxNorm'],
  ['S82.66X', '2 complete'],
  ['0dtj4z', '1 complete'],
] as const)('explains %s across both surfaces', async (code, note) => {
  const results = [
    await runToolContract(checkCodeTool, { code }),
    await runToolContract(getCodeTool, { codes: [code] }),
    await runToolContract(mapCodesTool, { from: code, direction: 'children' }),
    ...(!note.includes('complete')
      ? [await runToolContract(mapCodesTool, { from: code, direction: 'rxcui_to_ingredients' })]
      : []),
  ];
  for (const [i, res] of results.entries()) {
    const { error } = res.structuredContent as {
      error: { message: string; data: { reason: string; recovery: { hint: string } } };
    };
    expect(error.data.reason).toBe(
      ['unknown_code', 'no_codes_found', 'no_mapping', 'no_mapping'][i],
    );
    const text = readCommonMark(
      res.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
    );
    expect(text).toContain(error.message);
    expect(error.message).toContain(note);
    if (note !== 'CPT') expect(text).not.toContain('CPT');
    if (note.includes('complete')) {
      expect(error.data.recovery.hint).toContain(code === 'S82.66X' ? 'S82.66' : '0DT');
      expect(error.data.recovery.hint).toContain('children');
    }
    if (code === 'S82.66X') expect(error.message).toContain('No ICD-10-CM code matches "S82.66X"');
  }
  const mixed = await runToolContract(getCodeTool, { codes: ['E11.9', code] });
  const { notFound } = mixed.structuredContent as { notFound: { reason: string }[] };
  expect(notFound[0]?.reason).toContain(note);
  expect(
    readCommonMark(mixed.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')),
  ).toContain(note);
});

it.each(['D01.20', 'E11.650', '0001X', '199.1306', 'ABCDE'])(
  'leaves %s unclassified',
  async (code) => {
    const res = await runToolContract(checkCodeTool, { code });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.structuredContent)).not.toMatch(
      /CPT|CDT|complete code|current RxNorm/,
    );
  },
);
