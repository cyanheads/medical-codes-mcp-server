/**
 * @fileoverview Optional crosswalk behavior on indexes without CMS package data.
 * @module tests/tools/cms-unavailable.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, expect, it } from 'vitest';
import { listSystemsTool } from '@/mcp-server/tools/definitions/list-systems.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { ensureIndex } from '../helpers/index-fixture.ts';

beforeAll(async () => {
  await ensureIndex();
});

it('keeps RxNorm mappings independent of the CMS package file', async () => {
  const result = await runToolContract(mapCodesTool, {
    direction: 'ndc_to_rxcui',
    from: '11111-2222-33',
  });
  expect(result.structuredContent).toMatchObject({
    hits: expect.arrayContaining([expect.objectContaining({ value: '198440' })]),
  });
  expect(JSON.stringify(result.content)).toContain('198440');
});

it('discloses the absent CMS layer before checking fields or looking up a code', async () => {
  const list = await runToolContract(listSystemsTool, {});
  expect(list.structuredContent).toMatchObject({ cmsCrosswalk: null });
  expect(JSON.stringify(list.content)).toContain('ndc_to_hcpcs');
  for (const direction of ['ndc_to_hcpcs', 'hcpcs_to_ndc'] as const) {
    const result = await runToolContract(mapCodesTool, {
      direction,
      from: 'J0120',
      classType: 'EPC',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'direction_unavailable' } },
    });
    expect(JSON.stringify(result.content)).toContain('CMS');
  }
});
