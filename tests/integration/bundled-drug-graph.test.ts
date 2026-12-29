/**
 * @fileoverview RxNorm product relationships and RxClass discovery in the bundled index.
 * @module tests/integration/bundled-drug-graph.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, expect, it } from 'vitest';
import { encodeNextCursor } from '@/mcp-server/tools/definitions/_pagination.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { ensureBundledIndex } from '../helpers/bundled-index.ts';
import { readCommonMark } from '../helpers/commonmark.ts';

beforeAll(async () => {
  await ensureBundledIndex();
});

it.each([
  ['1991307', ['1991302']], // Ozempic
  ['202896', ['4099']], // Premarin's co-packaged drug must not leak into this list.
  ['1009389', ['1009387', '10450', '3264', '7299']], // Tresaderm, three IN and their MIN
] as const)('gets the SBD ingredient union for %s', async (from, values) => {
  const result = await runToolContract(mapCodesTool, { direction: 'rxcui_to_ingredients', from });
  expect(result.structuredContent).toMatchObject({
    hits: values.map((value) => ({
      value,
      description: expect.any(String),
      conceptType: value === '1009387' ? 'MIN' : 'IN',
      source: 'has_tradename / has_ingredient',
    })),
    notice: expect.stringContaining('formulation'),
  });
  const text = readCommonMark(
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
  );
  expect(text).toContain('formulation');
  for (const id of values)
    expect(text).toContain(`⟨strong⟩${id}⟨/strong⟩ (RXNORM) via has_tradename / has_ingredient`);
});

it.each([
  ['1040027', '1040036', 'SBD'],
  ['818102', '2387532', 'SCD'],
  ['1991307', '2398842', 'SBD'],
  ['795094', '1005831', 'BPCK'],
] as const)('discovers linked products for %s', async (from, value, conceptType) => {
  const result = await runToolContract(mapCodesTool, {
    direction: 'rxcui_to_products',
    from,
    limit: 200,
  });
  const source = from === '795094' || from === '1991307' ? 'has_tradename' : 'has_ingredient';
  expect(result.structuredContent).toMatchObject({
    hits: expect.arrayContaining([
      expect.objectContaining({ value, source, conceptType, description: expect.any(String) }),
    ]),
  });
  const text = readCommonMark(
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
  );
  expect(text).toContain(`⟨strong⟩${value}⟨/strong⟩ (RXNORM) via ${source} [${conceptType}]`);
  if (from === '1991307') {
    expect(text).not.toContain('2398841');
    expect(JSON.stringify(result.structuredContent)).not.toContain('2398841');
  }
});

it.each([
  ['rxcui_to_products', '1991307'],
  ['name_to_classes', 'beta blocker'],
] as const)('walks %s in stable order across cursors', async (direction, from) => {
  const svc = await ensureBundledIndex();
  const full = svc.mapCode(from, direction, undefined, { offset: 0, limit: 200 });
  if (full.kind !== 'ok') throw Error(full.kind);
  expect(full.hasMore).toBe(false);
  expect(full.hits.length).toBeGreaterThan(2);
  const keys = full.hits.map((h) => [h.classType, h.value].join('/'));
  expect(new Set(keys).size).toBe(keys.length);
  if (direction === 'rxcui_to_products') {
    const ids = full.hits.map((h) => Number(h.value));
    expect(ids).toEqual(ids.toSorted((a, b) => a - b));
    expect(full.hits.every((h) => h.conceptType === 'SBD' || h.conceptType === 'BPCK')).toBe(true);
  } else {
    expect(full.hits[0]).toMatchObject({ value: 'CV100', classType: 'VA' });
    expect(svc.mapCode('blocker BETA', direction)).toEqual(full);
  }
  let cursor: string | undefined;
  for (const [index, hit] of full.hits.entries()) {
    const result = await runToolContract(mapCodesTool, {
      direction,
      from,
      limit: 1,
      ...(cursor ? { cursor } : {}),
    });
    expect(result.structuredContent).toMatchObject({
      hits: [hit],
      cap: 1,
      shown: 1,
      truncated: index + 1 < full.hits.length,
    });
    const text = readCommonMark(
      result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
    );
    expect(text).toContain(hit.value);
    expect(text).toContain(hit.description);
    if (direction === 'name_to_classes') {
      expect(text).toContain(`direct members: ${hit.memberCount}`);
      expect(text).toContain(hit.classType);
    }
    cursor = (result.structuredContent as { nextCursor?: string }).nextCursor;
    if (index + 1 < full.hits.length) expect(cursor).toBeTruthy();
  }
  expect(cursor).toBeUndefined();
  const beyond = await runToolContract(mapCodesTool, {
    direction,
    from,
    cursor: encodeNextCursor({ offset: 10000, limit: 1 }),
  });
  expect(beyond.structuredContent).toMatchObject({
    hits: [],
    notice: expect.stringContaining('past the last'),
  });
  expect(JSON.stringify(beyond.content)).toContain('past the last');
});

it('matches whole prefixes in either order, excludes unrelated substrings and honors classType', async () => {
  const svc = await ensureBundledIndex();
  const pain = svc.mapCode('pain', 'name_to_classes');
  if (pain.kind !== 'ok') throw Error(pain.kind);
  expect(pain.hits.some((hit) => hit.description === 'Pain')).toBe(true);
  expect(pain.hits.some((hit) => hit.description?.toLowerCase().includes('papain'))).toBe(false);
  const reply = await runToolContract(mapCodesTool, {
    from: `Blocker${'.'.repeat(80)}BETA`,
    direction: 'name_to_classes',
    classType: 'EPC',
  });
  expect(reply.structuredContent).toMatchObject({
    hits: expect.arrayContaining([
      expect.objectContaining({ value: 'N0000175556', classType: 'EPC' }),
    ]),
  });
  const text = readCommonMark(
    reply.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
  );
  expect(text).toContain('N0000175556');
  expect(text).not.toContain('CV100');
  expect(JSON.stringify(reply.structuredContent)).not.toContain('CV100');
});
