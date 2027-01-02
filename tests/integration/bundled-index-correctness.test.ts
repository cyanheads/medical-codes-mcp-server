/**
 * @fileoverview Integration coverage against the shipped SQLite corpus. Uses a
 * small set of real anchors to verify ambiguity, NDC normalization, one-to-many
 * crosswalks, hierarchy semantics, billability, and release provenance.
 * @module tests/integration/bundled-index-correctness.test
 */

import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { getServerConfig } from '@/config/server-config.js';
import { encodeNextCursor } from '@/mcp-server/tools/definitions/_pagination.js';
import { browseHierarchyTool } from '@/mcp-server/tools/definitions/browse-hierarchy.tool.js';
import { checkCodeTool } from '@/mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import { listSystemsTool } from '@/mcp-server/tools/definitions/list-systems.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { searchCodesTool } from '@/mcp-server/tools/definitions/search-codes.tool.js';
import { isIcd9cmForm } from '@/services/code-index/detect.js';
import { displayCode } from '@/services/code-index/schema.js';
import type { MapDirection, SystemId } from '@/services/code-index/types.js';
import { bundledRows, ensureBundledIndex } from '../helpers/bundled-index.ts';
import { readCommonMark } from '../helpers/commonmark.ts';
import { carriesPast64, echoSurfaces } from '../helpers/echo-bound.ts';
import { type GetCodeArgs, getCodeIndividually, getCodePage } from '../helpers/get-code-pages.ts';

interface CaughtError {
  data?: { reason?: string };
  message: string;
}

async function caught(fn: () => unknown): Promise<CaughtError> {
  try {
    await fn();
  } catch (error) {
    return error as CaughtError;
  }
  throw new Error('expected handler to throw, but it resolved');
}

beforeAll(async () => {
  await ensureBundledIndex();
});

describe('system auto-detection against real overlaps', () => {
  it('reports a genuinely ambiguous code while preserving a mixed-system batch', async () => {
    const out = await getCodeTool.handler(
      getCodeTool.input.parse({ codes: ['E11.9', 'A0100', '0dtj4zz', ' e0110 ', '161'] }),
      createMockContext({ errors: getCodeTool.errors }),
    );

    expect(out.found.map(({ code, system }) => ({ code, system }))).toEqual([
      { code: 'E11.9', system: 'ICD10CM' },
      { code: '0DTJ4ZZ', system: 'ICD10PCS' },
      { code: 'E0110', system: 'HCPCS' },
      { code: '161', system: 'RXNORM' },
    ]);
    expect(out.notFound).toEqual([
      expect.objectContaining({
        code: 'A0100',
        candidateSystems: ['ICD10CM', 'HCPCS'],
      }),
    ]);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/29
  it('decodes the header rows the index materializes without an explicit system', async () => {
    // Every one of these is a real row browse and search hand back: the HCPCS
    // letter bucket, and two of the 920 three-character ICD-10-PCS table rows.
    const out = await getCodeTool.handler(
      getCodeTool.input.parse({ codes: ['J', '001', '00B'] }),
      createMockContext({ errors: getCodeTool.errors }),
    );
    expect(out.notFound).toEqual([]);
    expect(out.found.map(({ code, system }) => ({ code, system }))).toEqual([
      { code: 'J', system: 'HCPCS' },
      { code: '001', system: 'ICD10PCS' },
      { code: '00B', system: 'ICD10PCS' },
    ]);
    expect(out.found[1]?.description).toBe('Central Nervous System and Cranial Nerves, Bypass');
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/29
  it('decodes release codes whose leading characters no complete shape admits', async () => {
    // The ICD-10-CM shape excludes a leading `U` and requires a digit in position
    // 2, so the emergency-use COVID-19 chapters and the `QA0…` genetic codes (added
    // in FY2026) match no complete shape at all — `QA00101` is even seven characters,
    // so it reads as ICD-10-PCS-shaped and resolves in ICD-10-CM only by membership.
    const out = await getCodeTool.handler(
      getCodeTool.input.parse({ codes: ['U07.1', 'U09.9', 'QA00101'] }),
      createMockContext({ errors: getCodeTool.errors }),
    );
    expect(out.notFound).toEqual([]);
    expect(
      out.found.map(({ code, system, description }) => ({ code, system, description })),
    ).toEqual([
      { code: 'U07.1', system: 'ICD10CM', description: 'COVID-19' },
      { code: 'U09.9', system: 'ICD10CM', description: 'Post COVID-19 condition, unspecified' },
      {
        // Display form re-inserts the ICD-10-CM dot after the 3-char category.
        code: 'QA0.0101',
        system: 'ICD10CM',
        description: 'SCN2A-related neurodevelopmental disorder',
      },
    ]);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/29
  it('keeps check_code and map_codes in step with get_code on a header row', async () => {
    // resolveSystems is shared, so the fix has to land on all three tools at once.
    const checked = await checkCodeTool.handler(
      checkCodeTool.input.parse({ code: 'J' }),
      createMockContext({ errors: checkCodeTool.errors }),
    );
    expect(checked).toMatchObject({ system: 'HCPCS', code: 'J', status: 'valid_header' });

    const mapped = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: 'J', direction: 'children', limit: 5 }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(mapped.resolvedSystem).toBe('HCPCS');
    expect(mapped.hits.length).toBeGreaterThan(0);
    expect(mapped.hits.every((hit) => hit.value.startsWith('J'))).toBe(true);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/32
  describe('code strings the shape pass narrows past a second real member', () => {
    // Derived from the shipped corpus, not hardcoded: every ICD-10-CM code that is
    // ALSO an ICD-10-PCS row, which only three-character categories and tables are. Only the ICD-10-CM pattern admits a 3-character letter+2-digit
    // value, so these resolve single while a second real row sits behind them.
    let shared: string[] = [];

    beforeAll(async () => {
      const rows = await bundledRows<{ code: string }>(
        `SELECT cm.code FROM codes cm JOIN codes pcs ON pcs.system = 'ICD10PCS' AND pcs.code = cm.code
          WHERE cm.system = 'ICD10CM' ORDER BY cm.code`,
      );
      shared = rows.map((row) => row.code);
    });

    it('finds the collision set the release actually carries', () => {
      expect(shared).toHaveLength(61);
      expect(shared.slice(0, 3)).toEqual(['B00', 'B01', 'B02']);
      // FY2027 adds ICD-10-PCS table B85 (Imaging, Eye, Other Imaging) beside the
      // ICD-10-CM category B85 (Pediculosis and phthiriasis).
      expect(shared).toContain('B85');
    });

    // The load-bearing constraint: the fix is a disclosure, so no lookup that
    // works today may change. Widening these to full membership instead would
    // convert every one into `ambiguous_system` and break every caller who meant the
    // diagnosis — which is why the resolution is pinned here, not just the notice.
    it('still resolves every one as ICD-10-CM, with none turned ambiguous', async () => {
      for (let start = 0; start < shared.length; start += 50) {
        const batch = shared.slice(start, start + 50);
        const out = await getCodeTool.handler(
          getCodeTool.input.parse({ codes: batch }),
          createMockContext({ errors: getCodeTool.errors }),
        );
        // An ambiguous code lands in notFound with candidateSystems — an empty
        // notFound is the direct assertion that none of them became one.
        expect(out.notFound).toEqual([]);
        expect(out.found.map((entry) => entry.code)).toEqual(batch);
        expect(out.found.map((entry) => entry.system)).toEqual(batch.map(() => 'ICD10CM'));
        expect(out.found.map((entry) => entry.alsoInSystems)).toEqual(
          batch.map(() => ['ICD10PCS']),
        );
      }
    });

    it('keeps check_code answering rather than throwing ambiguous_system', async () => {
      for (const code of shared) {
        const out = await checkCodeTool.handler(
          checkCodeTool.input.parse({ code }),
          createMockContext({ errors: checkCodeTool.errors }),
        );
        expect(out).toMatchObject({ system: 'ICD10CM', code, alsoInSystems: ['ICD10PCS'] });
      }
    });

    it('separates the two real meanings of B00 once the caller knows to ask', async () => {
      const diagnosis = await getCodeTool.handler(
        getCodeTool.input.parse({ codes: ['B00'] }),
        createMockContext({ errors: getCodeTool.errors }),
      );
      expect(diagnosis.found[0]).toMatchObject({
        system: 'ICD10CM',
        description: 'Herpesviral [herpes simplex] infections',
        alsoInSystems: ['ICD10PCS'],
      });

      const imaging = await getCodeTool.handler(
        getCodeTool.input.parse({ codes: ['B00'], system: 'ICD10PCS' }),
        createMockContext({ errors: getCodeTool.errors }),
      );
      expect(imaging.found[0]).toMatchObject({
        system: 'ICD10PCS',
        description: 'Imaging, Central Nervous System, Plain Radiography',
        alsoInSystems: ['ICD10CM'],
      });
    });
  });

  it('uses an explicit system to resolve both meanings of an ambiguous code', async () => {
    const diagnosis = await getCodeTool.handler(
      getCodeTool.input.parse({ codes: ['A0100'], system: 'ICD10CM' }),
      createMockContext({ errors: getCodeTool.errors }),
    );
    expect(diagnosis.found[0]).toMatchObject({
      code: 'A01.00',
      system: 'ICD10CM',
      description: 'Typhoid fever, unspecified',
    });

    const transport = await getCodeTool.handler(
      getCodeTool.input.parse({ codes: ['A0100'], system: 'HCPCS' }),
      createMockContext({ errors: getCodeTool.errors }),
    );
    expect(transport.found[0]).toMatchObject({
      code: 'A0100',
      system: 'HCPCS',
      description: 'Non-emergency transportation; taxi',
    });
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/61
  describe('code strings ICD-10-CM and HCPCS both hold, written in ICD-10-CM display form', () => {
    // Derived from the shipped corpus: every HCPCS code that is also an ICD-10-CM
    // code. Undotted each is ambiguous; the dot, which only ICD-10-CM codes carry,
    // names ICD-10-CM and leaves HCPCS as the disclosed second holder.
    let shared: string[] = [];

    beforeAll(async () => {
      const rows = await bundledRows<{ code: string }>(
        `SELECT h.code FROM codes h JOIN codes cm ON cm.system = 'ICD10CM' AND cm.code = h.code
          WHERE h.system = 'HCPCS' ORDER BY h.code`,
      );
      shared = rows.map((row) => row.code);
    });

    it('finds the collision set the release actually carries', () => {
      expect(shared).toHaveLength(688);
      expect(shared).toEqual(expect.arrayContaining(['A0100', 'A0225', 'J0120']));
    });

    it('decodes every one in display form as ICD-10-CM, naming HCPCS', async () => {
      const dotted = shared.map((code) => displayCode('ICD10CM', code));
      for (let start = 0; start < dotted.length; start += 50) {
        const batch = dotted.slice(start, start + 50);
        const out = await getCodeTool.handler(
          getCodeTool.input.parse({ codes: batch }),
          createMockContext({ errors: getCodeTool.errors }),
        );
        expect(out.notFound).toEqual([]);
        expect(out.found.map((entry) => entry.code)).toEqual(batch);
        expect(out.found.map((entry) => entry.system)).toEqual(batch.map(() => 'ICD10CM'));
        expect(out.found.map((entry) => entry.alsoInSystems)).toEqual(batch.map(() => ['HCPCS']));
      }
    });

    it('validates every one in display form as ICD-10-CM, and the undotted form stays ambiguous', async () => {
      for (const code of shared) {
        const display = displayCode('ICD10CM', code);
        const out = await checkCodeTool.handler(
          checkCodeTool.input.parse({ code: display }),
          createMockContext({ errors: checkCodeTool.errors }),
        );
        expect(out).toMatchObject({ system: 'ICD10CM', code: display, alsoInSystems: ['HCPCS'] });

        const err = await caught(() =>
          checkCodeTool.handler(
            checkCodeTool.input.parse({ code }),
            createMockContext({ errors: checkCodeTool.errors }),
          ),
        );
        expect(err.data?.reason).toBe('ambiguous_system');
      }
    });

    // https://github.com/cyanheads/medical-codes-mcp-server/issues/58
    it('fails a full get_code batch of undotted ones with ambiguous_system and the union', async () => {
      const result = await runToolContract(getCodeTool, { codes: shared.slice(0, 50) } as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: -32602,
          data: { reason: 'ambiguous_system', candidateSystems: ['ICD10CM', 'HCPCS'] },
        },
      });
    });
  });
});

describe('real NDC format permutations', () => {
  it('returns the product hierarchy whether decoded from its RXCUI or an NDC', async () => {
    const hierarchy = { parent: null, children: [], childrenTruncated: false };
    const direct = await runToolContract(getCodeTool, {
      codes: ['861007'],
      includeHierarchy: true,
    });
    const lookup = await runToolContract(getCodeTool, {
      codes: ['0093-1048-01'],
      includeHierarchy: true,
    });
    const plain = await runToolContract(getCodeTool, { codes: ['0093-1048-01'] });
    expect(direct.structuredContent).toMatchObject({ found: [{ code: '861007', ...hierarchy }] });
    expect(plain.structuredContent).toMatchObject({ found: [{ code: '861007', source: 'NDC' }] });
    const [plainRow] = getCodeTool.output.parse(plain.structuredContent).found;
    for (const key of Object.keys(hierarchy)) expect(plainRow).not.toHaveProperty(key);
    expect(allText(plain)).not.toContain('**Children');
    expect(lookup.structuredContent).toMatchObject({
      found: [{ code: '861007', source: 'NDC', ...hierarchy }],
    });
    for (const result of [direct, lookup]) {
      expect(allText(result)).toContain('**Parent:** (none — root)');
      expect(allText(result)).toContain('**Children (0):**');
      expect(allText(result)).toContain('Complete: no further children exist beyond those listed.');
    }
    expect(allText(lookup)).toContain('**Resolved via:** NDC');
  });

  it.each([
    ['0002-0152-01', '2679323'],
    ['0002015201', '2679323'],
    ['00002-152-01', '2679323'],
    ['0000215201', '2679323'],
    ['00002015201', '2679323'],
    ['00003-0050-0', '2694850'],
    ['0000300500', '2694850'],
    ['00003005000', '2694850'],
  ])('maps %s to the expected RxNorm product', async (ndc, rxcui) => {
    const out = await getCodeTool.handler(
      getCodeTool.input.parse({ codes: [ndc] }),
      createMockContext({ errors: getCodeTool.errors }),
    );
    expect(out.notFound).toEqual([]);
    expect(out.found[0]).toMatchObject({ code: rxcui, system: 'RXNORM', source: 'NDC' });
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/23
  it.each(['2-152-1', '0002-152-01', '00002-152-1'])(
    'refuses to pad the malformed %s onto a real product',
    async (malformed) => {
      const err = await caught(() =>
        getCodeTool.handler(
          getCodeTool.input.parse({ codes: [malformed] }),
          createMockContext({ errors: getCodeTool.errors }),
        ),
      );
      // Each of these left-pads to 00002015201 → RXCUI 2679323 (a tirzepatide
      // injection) under a bounds-only segment check. The FDA-valid spellings of
      // that key still resolve (above) — only the malformed widths are refused.
      expect(err.data?.reason).toBe('no_codes_found');
    },
  );

  it('round-trips a label NDC through RXCUI without losing the original package', async () => {
    const forward = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '0002-0152-01', direction: 'ndc_to_rxcui' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(forward.hits.map((hit) => hit.value)).toEqual(['2679323']);

    const reverse = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '2679323', direction: 'rxcui_to_ndc' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(new Set(reverse.hits.map((hit) => hit.value))).toEqual(
      new Set(['00002015201', '00002015204', '00002015261']),
    );
  });
});

describe('one-to-many crosswalk completeness', () => {
  it('returns every ingredient edge for a combination product', async () => {
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '250085', direction: 'rxcui_to_ingredients' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(new Set(out.hits.map((hit) => hit.value))).toEqual(new Set(['161', '5640', '818102']));
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/28
  it('separates the substances of a combination product from the MIN concept grouping them', async () => {
    // 250085 is a two-substance product, but it carries three has_ingredient edges:
    // acetaminophen and ibuprofen, plus the `acetaminophen / ibuprofen` MIN concept
    // for the pair. Read flat, that is a three-ingredient product.
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '250085', direction: 'rxcui_to_ingredients' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(
      out.hits
        .map(({ value, conceptType }) => ({ value, conceptType }))
        .sort((a, b) => a.value.localeCompare(b.value)),
    ).toEqual([
      { value: '161', conceptType: 'IN' },
      { value: '5640', conceptType: 'IN' },
      { value: '818102', conceptType: 'MIN' },
    ]);
    expect(out.hits.filter((hit) => hit.conceptType === 'IN')).toHaveLength(2);

    // The text client gets the same separation — it has no structuredContent to
    // fall back on, so a missing tag there is a silent over-count.
    const text = (mapCodesTool.format?.(out) ?? [])
      .flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : []))
      .join('\n');
    expect(text).toContain('[MIN]');
    expect(text.match(/\[IN\]/g)).toHaveLength(2);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/28
  it('distinguishes a precise ingredient from the base ingredient it refines', async () => {
    // 1000000 carries all three ingredient types at once: three IN substances, the
    // MIN naming the triple, and a PIN (`olmesartan medoxomil`) for the salt form of
    // an olmesartan the product ALSO lists as IN. Read flat that is five ingredients
    // for a three-substance product.
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '1000000', direction: 'rxcui_to_ingredients' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    const byType = new Map(out.hits.map((hit) => [hit.value, hit.conceptType]));
    expect(byType.get('321064')).toBe('IN'); // olmesartan
    expect(byType.get('118463')).toBe('PIN'); // olmesartan medoxomil
    expect(byType.get('1008801')).toBe('MIN'); // the three-way combination
    expect(out.hits.filter((hit) => hit.conceptType === 'IN')).toHaveLength(3);
    expect(out.hits).toHaveLength(5);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/28
  it('does not let the IN hits stand as a substance count on their own', async () => {
    // 103462 is a two-substance ointment whose substances are both esters of one
    // base: two PIN hits share the single `fluocortolone` IN. Counting the IN hits
    // yields 1, so the field description must not sell that as the substance list
    // — 130 bundled products carry more PIN hits than IN hits this way.
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '103462', direction: 'rxcui_to_ingredients' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    const byType = (t: string) => out.hits.filter((hit) => hit.conceptType === t);
    expect(byType('IN').map((hit) => hit.description)).toEqual(['fluocortolone']);
    expect(byType('PIN').map((hit) => hit.description)).toEqual([
      'fluocortolone caproate',
      'fluocortolone pivalate',
    ]);
    expect(byType('MIN')).toHaveLength(1);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/27
  it('names the product a package NDC decodes to', async () => {
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '0777-3105-02', direction: 'ndc_to_rxcui' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(out.hits).toEqual([
      {
        source: 'NDC',
        system: 'RXNORM',
        value: '104849',
        description: 'fluoxetine 20 MG Oral Capsule [Prozac]',
        // The term type rides along since #67.
        conceptType: 'SBD',
      },
    ]);
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/26
  it('answers an out-of-range cursor with an empty page rather than an unmapped source', async () => {
    // Reachable when a cursor outlives an index rebuild that shrank the set, or is
    // hand-built — the token is base64url of `{ offset, limit }`.
    const pastEnd = Buffer.from(JSON.stringify({ offset: 999_999, limit: 2 })).toString(
      'base64url',
    );

    for (const [from, direction] of [
      ['acetaminophen 500 MG Oral Tablet', 'name_to_rxcui'],
      ['104849', 'rxcui_to_ndc'],
    ] as const) {
      const firstCtx = createMockContext({ errors: mapCodesTool.errors });
      const first = await mapCodesTool.handler(
        mapCodesTool.input.parse({ from, direction, limit: 2 }),
        firstCtx,
      );
      expect(first.hits.length).toBeGreaterThan(0);

      const ctx = createMockContext({ errors: mapCodesTool.errors });
      const out = await mapCodesTool.handler(
        mapCodesTool.input.parse({ from, direction, limit: 2, cursor: pastEnd }),
        ctx,
      );
      expect(out.hits).toEqual([]);
      const meta = getEnrichment(ctx);
      expect(meta).toMatchObject({ truncated: false, shown: 0, cap: 2 });
      expect(meta?.nextCursor).toBeUndefined();
      expect(meta?.notice).toMatch(/page starts past the last/i);
    }
  });

  it('returns every brand edge for a product instead of selecting one', async () => {
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '198440', direction: 'rxcui_to_brands' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(new Set(out.hits.map((hit) => hit.value))).toEqual(
      new Set(['1100002', '1293937', '1358830', '202432', '202433', '215257', '218205']),
    );
  });

  it('resolves a drug name to the expected RXCUI among all matching concepts', async () => {
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({
        from: 'acetaminophen 500 MG Oral Tablet',
        direction: 'name_to_rxcui',
        limit: 200,
      }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(out.hits.map((hit) => hit.value)).toContain('198440');
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/20
  it('paginates the high-fanout RXCUI-to-NDC direction', async () => {
    const firstCtx = createMockContext({ errors: mapCodesTool.errors });
    const first = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '198440', direction: 'rxcui_to_ndc', limit: 2 }),
      firstCtx,
    );
    const firstMeta = getEnrichment(firstCtx);
    expect(first.hits).toHaveLength(2);
    expect(firstMeta).toMatchObject({ truncated: true, shown: 2, cap: 2 });
    expect(firstMeta?.nextCursor).toEqual(expect.any(String));

    const secondCtx = createMockContext({ errors: mapCodesTool.errors });
    const second = await mapCodesTool.handler(
      mapCodesTool.input.parse({
        from: '198440',
        direction: 'rxcui_to_ndc',
        limit: 2,
        cursor: firstMeta?.nextCursor,
      }),
      secondCtx,
    );
    expect(second.hits).toHaveLength(2);
    expect(new Set([...first.hits, ...second.hits].map((hit) => hit.value)).size).toBe(4);
  });

  // Pagination is only safe if the caller can still get the whole set back. RXCUI
  // 310384 (fluoxetine 10 MG Oral Capsule) has more package NDCs than the default
  // page but fewer than the 200 ceiling, so one maxed-out call is a provably
  // COMPLETE reference (truncated:false) to diff a cursor walk against.
  it('reconstructs the complete NDC set by walking only the emitted cursors', async () => {
    const wholeCtx = createMockContext({ errors: mapCodesTool.errors });
    const whole = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '310384', direction: 'rxcui_to_ndc', limit: 200 }),
      wholeCtx,
    );
    const reference = whole.hits.map((hit) => hit.value);
    expect(getEnrichment(wholeCtx)?.truncated).toBe(false);
    expect(reference.length).toBeGreaterThan(50);
    expect(new Set(reference).size).toBe(reference.length);

    const walked: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const ctx = createMockContext({ errors: mapCodesTool.errors });
      const out = await mapCodesTool.handler(
        mapCodesTool.input.parse({ from: '310384', direction: 'rxcui_to_ndc', limit: 7, cursor }),
        ctx,
      );
      const meta = getEnrichment(ctx);
      walked.push(...out.hits.map((hit) => hit.value));
      pageSizes.push(out.hits.length);
      expect(meta?.shown).toBe(out.hits.length);
      expect(meta?.cap).toBe(7);
      cursor = meta?.nextCursor as string | undefined;
      if (!cursor) {
        expect(meta?.truncated).toBe(false);
        break;
      }
      expect(meta?.truncated).toBe(true);
    }
    expect(cursor).toBeUndefined();

    // Same rows, same order, no gap and no repeat — every page but the last is full.
    expect(walked).toEqual(reference);
    expect(pageSizes.slice(0, -1).every((size) => size === 7)).toBe(true);
    expect(pageSizes.at(-1)).toBe(reference.length % 7 || 7);
  });
});

describe('hierarchy algorithms', () => {
  it('walks ICD-10-CM and HCPCS prefix children', async () => {
    const cm = await browseHierarchyTool.handler(
      browseHierarchyTool.input.parse({ system: 'ICD10CM', node: 'E11', limit: 200 }),
      createMockContext({ errors: browseHierarchyTool.errors }),
    );
    expect(cm.kind).toBe('codes');
    expect(cm.codes.map((code) => code.code)).toContain('E11.9');

    const hcpcs = await browseHierarchyTool.handler(
      browseHierarchyTool.input.parse({ system: 'HCPCS', node: 'J', limit: 200 }),
      createMockContext({ errors: browseHierarchyTool.errors }),
    );
    expect(hcpcs.kind).toBe('codes');
    expect(hcpcs.codes.map((code) => code.code)).toContain('J0120');
  });

  it('returns the PCS section axis and distinguishes a valid partial path', async () => {
    const top = await browseHierarchyTool.handler(
      browseHierarchyTool.input.parse({ system: 'ICD10PCS' }),
      createMockContext({ errors: browseHierarchyTool.errors }),
    );
    expect(top.kind).toBe('axes');
    expect(top.axes.every((axis) => axis.position === 1)).toBe(true);
    expect(top.axes).toEqual(
      expect.arrayContaining([
        { position: 1, value: '0', meaning: 'Medical and Surgical' },
        { position: 1, value: 'B', meaning: 'Imaging' },
        { position: 1, value: 'X', meaning: 'New Technology' },
      ]),
    );

    const partialCtx = createMockContext({ errors: browseHierarchyTool.errors });
    const partial = await browseHierarchyTool.handler(
      browseHierarchyTool.input.parse({ system: 'ICD10PCS', node: '0D' }),
      partialCtx,
    );
    expect(partial.kind).toBe('codes');
    expect(partial.codes).toContainEqual(expect.objectContaining({ code: '0DT', header: true }));
    expect(getEnrichment(partialCtx)?.notice).toBeUndefined();
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/24
  it('rejects invalid PCS axis values instead of returning a normal empty traversal', async () => {
    // `i` normalizes to `I`; `.` is stripped to nothing by storageCode and would
    // otherwise be served the top-level section list as if no node had been passed.
    for (const node of ['I', 'O', '!', '.', 'i', '0DO']) {
      const err = await caught(() =>
        browseHierarchyTool.handler(
          browseHierarchyTool.input.parse({ system: 'ICD10PCS', node }),
          createMockContext({ errors: browseHierarchyTool.errors }),
        ),
      );
      expect(err.data?.reason).toBe('unknown_node');
      expect(err.message).toMatch(/ICD-10-PCS/);
    }
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/24
  it('rejects an in-alphabet node that prefixes no code rather than implying a path', async () => {
    // Section values are 17 of the 34 axis characters and each later position is
    // constrained by the ones before it, so these clear the alphabet check while
    // naming nothing. Left unguarded they draw the same empty-axes success and
    // "positions 2–7 are context-dependent" notice a real partial path gets.
    for (const node of ['A', 'Z', 'E', '0Z', '0DZ', 'ZZZZZZ']) {
      const err = await caught(() =>
        browseHierarchyTool.handler(
          browseHierarchyTool.input.parse({ system: 'ICD10PCS', node }),
          createMockContext({ errors: browseHierarchyTool.errors }),
        ),
      );
      expect(err.data?.reason).toBe('unknown_node');
      expect(err.message).toMatch(/begins with/);
    }
  });

  it('keeps every real partial prefix and complete code browsable', async () => {
    // Every real prefix now returns the next axis or matching rows.
    for (const node of ['0', '0D', '0DT', '0DTJ', '0DTJ4', '0DTJ4Z', 'X', 'XW']) {
      const ctx = createMockContext({ errors: browseHierarchyTool.errors });
      const out = await browseHierarchyTool.handler(
        browseHierarchyTool.input.parse({ system: 'ICD10PCS', node }),
        ctx,
      );
      if (node.length === 1)
        expect(out.axes).toContainEqual(expect.objectContaining({ position: 2 }));
      else {
        expect(out.kind).toBe('codes');
        expect(out.codes.length).toBeGreaterThan(0);
        expect(out.codes.every((row) => row.code.startsWith(node))).toBe(true);
      }
    }

    const completeCtx = createMockContext({ errors: browseHierarchyTool.errors });
    const complete = await browseHierarchyTool.handler(
      browseHierarchyTool.input.parse({ system: 'ICD10PCS', node: '0DTJ4ZZ' }),
      completeCtx,
    );
    expect(complete).toEqual({ kind: 'axes', codes: [], axes: [] });
    expect(getEnrichment(completeCtx)?.notice).toMatch(/complete 7-character/i);
  });
});

describe('release provenance and current-code status', () => {
  it('reports the exact active releases baked into the shipped index', async () => {
    const out = await listSystemsTool.handler(listSystemsTool.input.parse({}), createMockContext());
    expect(
      out.systems.map(({ system, releaseId, effectiveStart, effectiveEnd }) => ({
        system,
        releaseId,
        effectiveStart,
        effectiveEnd,
      })),
    ).toEqual([
      {
        system: 'ICD10CM',
        releaseId: 'ICD-10-CM FY2027 (April update)',
        effectiveStart: '2026-10-01',
        effectiveEnd: '2027-09-30',
      },
      {
        system: 'ICD10PCS',
        releaseId: 'ICD-10-PCS FY2027 (April update)',
        effectiveStart: '2026-10-01',
        effectiveEnd: '2027-09-30',
      },
      {
        system: 'HCPCS',
        releaseId: 'HCPCS 2027 January',
        effectiveStart: '2027-01-01',
        effectiveEnd: '2027-03-31',
      },
      {
        system: 'RXNORM',
        releaseId: 'RxNorm (current normalized set)',
        effectiveStart: null,
        effectiveEnd: null,
      },
    ]);
  });

  it('carries every row of the ICD-10 and HCPCS release files', async () => {
    const out = await listSystemsTool.handler(listSystemsTool.input.parse({}), createMockContext());
    const counts = Object.fromEntries(out.systems.map((s) => [s.system, s.codeCount]));
    // HCPCS counts 8,929 procedures, 389 modifiers, 17 ranges and the modifier bucket.
    expect(counts).toMatchObject({ ICD10CM: 98_405, ICD10PCS: 80_271, HCPCS: 9_336 });
  });

  // RxNorm + RxClass snapshot pins: these move with every RxNav and RxClass refetch.
  it('dates and counts the RxNorm layer by its RxNav snapshot', async () => {
    const out = await listSystemsTool.handler(listSystemsTool.input.parse({}), createMockContext());
    expect(out.systems.find((s) => s.system === 'RXNORM')).toMatchObject({
      codeCount: 56_266,
      builtAt: '2026-12-29T14:48:30.203Z',
    });
  });

  it('returns a terminated code as a successful non-billable verdict, not unknown', async () => {
    const out = await checkCodeTool.handler(
      checkCodeTool.input.parse({ code: 'C5271', system: 'HCPCS' }),
      createMockContext({ errors: checkCodeTool.errors }),
    );
    expect(out).toMatchObject({
      system: 'HCPCS',
      code: 'C5271',
      status: 'terminated',
      billable: false,
    });
    expect(out.whyNot).toMatch(/2025-12-31/);
  });

  // Codes with no identified successor remain unknown after leaving the order file.
  it.each([
    ['C78.31', 'ICD10CM', 'valid_billable'], // added FY2027
    ['D69.1', 'ICD10CM', 'valid_header'], // billable in FY2026, a header in FY2027
    ['028F3Z0', 'ICD10PCS', 'valid_billable'], // added FY2027
    ['A2040', 'HCPCS', 'valid_billable'], // added 2026-04-01
  ] as const)('check_code answers %s as %s %s', async (code, system, status) => {
    const out = await checkCodeTool.handler(
      checkCodeTool.input.parse({ code }),
      createMockContext({ errors: checkCodeTool.errors }),
    );
    expect(out).toMatchObject({ system, code, status });
  });

  it('answers a code the HCPCS quarter terminated as terminated, with its date', async () => {
    const out = await checkCodeTool.handler(
      checkCodeTool.input.parse({ code: 'C9145' }),
      createMockContext({ errors: checkCodeTool.errors }),
    );
    expect(out).toMatchObject({
      system: 'HCPCS',
      code: 'C9145',
      status: 'terminated',
      billable: false,
      whyNot:
        'Code terminated — its last valid date was 2026-03-31; no longer valid for current claims.',
    });
  });

  it('answers S23.420A, absent from the ICD10CM release and conversion table, as unknown_code', async () => {
    const err = await caught(() =>
      checkCodeTool.handler(
        checkCodeTool.input.parse({ code: 'S23.420A', system: 'ICD10CM' }),
        createMockContext({ errors: checkCodeTool.errors }),
      ),
    );
    expect(err.data?.reason).toBe('unknown_code');
  });

  it('answers X2KB317, retired in the ICD10PCS conversion table, as terminated with its FY2027 replacement (#117)', async () => {
    const out = await checkCodeTool.handler(
      checkCodeTool.input.parse({ code: 'X2KB317', system: 'ICD10PCS' }),
      createMockContext({ errors: checkCodeTool.errors }),
    );
    expect(out).toMatchObject({
      system: 'ICD10PCS',
      code: 'X2KB317',
      status: 'terminated',
      billable: false,
      lastValidDate: null,
      replacedBy: ['031B3ZF'],
      whyNot: expect.stringContaining('2026-10-01 by 031B3ZF'),
    });
  });
});

/**
 * ICD-10-CM, ICD-10-PCS, and HCPCS Level II carry a real billing signal, and the
 * RxNorm billability and short-description fixes (#37, #42) derive RxNorm's values
 * from the system rather than the stored row. These pins cover how the fields co-exist with the dates on both surfaces.
 */
describe('billing-system output, pinned on both surfaces', () => {
  /** The rendered `format()` block — the first content block of a success. */
  function formatText(result: Awaited<ReturnType<typeof runToolContract>>): string {
    const [first] = result.content as { text?: string; type: string }[];
    return first?.type === 'text' ? (first.text ?? '') : '';
  }

  it.each([
    [
      'E11.9',
      undefined,
      {
        system: 'ICD10CM',
        code: 'E11.9',
        status: 'valid_billable',
        billable: true,
        whyNot: null,
        lastValidDate: null,
      },
      '## E11.9 — ICD-10-CM\n**Status:** ✅ Valid and billable\n**Billable:** Yes\n**lastValidDate:** n/a',
    ],
    [
      'E11',
      undefined,
      {
        system: 'ICD10CM',
        code: 'E11',
        status: 'valid_header',
        billable: false,
        lastValidDate: null,
        whyNot:
          'Valid category/header, but not billable — submit a more specific child code instead.',
      },
      '## E11 — ICD-10-CM\n**Status:** ⚠️ Valid category/header — not billable\n**Billable:** No\n**lastValidDate:** n/a\n\nValid category/header, but not billable — submit a more specific child code instead.',
    ],
    [
      'B00',
      'ICD10PCS',
      {
        system: 'ICD10PCS',
        code: 'B00',
        status: 'valid_header',
        billable: false,
        lastValidDate: null,
        whyNot:
          'Valid category/header, but not billable — submit a more specific child code instead.',
        alsoInSystems: ['ICD10CM'],
      },
      '## B00 — ICD-10-PCS\n**Status:** ⚠️ Valid category/header — not billable\n**Billable:** No\n**lastValidDate:** n/a\n\nValid category/header, but not billable — submit a more specific child code instead.\n\n**Also in:** ICD10CM — the same code string is a different code there, with its own billability; re-call with that `system` to validate it.',
    ],
    [
      'C5271',
      undefined,
      {
        system: 'HCPCS',
        code: 'C5271',
        status: 'terminated',
        billable: false,
        lastValidDate: '2025-12-31',
        whyNot:
          'Code terminated — its last valid date was 2025-12-31; no longer valid for current claims.',
      },
      '## C5271 — HCPCS Level II\n**Status:** ⛔ Terminated\n**Billable:** No\n**lastValidDate:** 2025-12-31\n\nCode terminated — its last valid date was 2025-12-31; no longer valid for current claims.',
    ],
  ] as const)(
    'check_code %s (system %s) renders its billing verdict and date',
    async (code, system, structured, text) => {
      const result = await runToolContract(checkCodeTool, { code, ...(system ? { system } : {}) });
      expect(result.isError).toBeFalsy();
      const release =
        structured.system === 'HCPCS'
          ? {
              releaseId: 'HCPCS 2027 January',
              effectiveStart: '2027-01-01',
              effectiveEnd: '2027-03-31',
            }
          : {
              releaseId:
                structured.system === 'ICD10CM'
                  ? 'ICD-10-CM FY2027 (April update)'
                  : 'ICD-10-PCS FY2027 (April update)',
              effectiveStart: '2026-10-01',
              effectiveEnd: '2027-09-30',
            };
      expect(result.structuredContent).toEqual({ ...structured, ...release });
      expect(formatText(result)).toBe(
        text.replace(
          /\*\*lastValidDate:\*\* [^\n]+/,
          `$&\n**Release:** ${release.releaseId} · ${release.effectiveStart} → ${release.effectiveEnd}`,
        ),
      );
    },
  );

  it('get_code decodes one code per billing system with the recorded dates', async () => {
    const result = await runToolContract(getCodeTool, {
      codes: ['E11.9', '0DTJ4ZZ', 'E0110', 'C5271'],
    });
    expect(result.structuredContent).toEqual({
      found: [
        {
          system: 'ICD10CM',
          code: 'E11.9',
          description: 'Type 2 diabetes mellitus without complications',
          shortDescription: 'Type 2 diabetes mellitus without complications',
          billable: true,
          header: false,
          chapter: 'E',
          addedDate: null,
          lastValidDate: null,
        },
        {
          system: 'ICD10PCS',
          code: '0DTJ4ZZ',
          description: 'Resection of Appendix, Percutaneous Endoscopic Approach',
          shortDescription: 'Resection of Appendix, Percutaneous Endoscopic Approach',
          billable: true,
          header: false,
          chapter: '0',
          addedDate: null,
          lastValidDate: null,
        },
        {
          system: 'HCPCS',
          code: 'E0110',
          description:
            'Crutches, forearm, includes crutches of various materials, adjustable or fixed, pair, complete with tips and handgrips',
          shortDescription: 'Crutch forearm pair',
          billable: true,
          header: false,
          chapter: 'E',
          addedDate: '1986-01-01',
          lastValidDate: null,
        },
        {
          system: 'HCPCS',
          code: 'C5271',
          description:
            'Application of low cost skin substitute graft to trunk, arms, legs, total wound surface area up to 100 sq cm; first 25 sq cm or less wound surface area',
          shortDescription: 'Low cost skin substitute app',
          billable: false,
          header: false,
          chapter: 'C',
          addedDate: '2014-01-01',
          lastValidDate: '2025-12-31',
        },
      ],
      notFound: [],
    });
    expect(formatText(result)).toBe(
      [
        '## E11.9 — ICD-10-CM',
        '**billable: yes, header: no** · chapter E',
        'Type 2 diabetes mellitus without complications',
        'addedDate: n/a, lastValidDate: n/a',
        '',
        '## 0DTJ4ZZ — ICD-10-PCS',
        '**billable: yes, header: no** · chapter 0',
        'Resection of Appendix, Percutaneous Endoscopic Approach',
        'addedDate: n/a, lastValidDate: n/a',
        '',
        '## E0110 — HCPCS Level II',
        '**billable: yes, header: no** · chapter E',
        'Crutches, forearm, includes crutches of various materials, adjustable or fixed, pair, complete with tips and handgrips',
        '_Short:_ Crutch forearm pair',
        'addedDate: 1986-01-01, lastValidDate: n/a',
        '',
        '## C5271 — HCPCS Level II',
        '**billable: no, header: no** · chapter C',
        'Application of low cost skin substitute graft to trunk, arms, legs, total wound surface area up to 100 sq cm; first 25 sq cm or less wound surface area',
        '_Short:_ Low cost skin substitute app',
        'addedDate: 2014-01-01, lastValidDate: 2025-12-31',
      ].join('\n'),
    );
  });

  it('search_codes and browse_hierarchy carry conversion addedDate on FY2017+ ICD-10-CM rows and null on FY2016 baseline rows', async () => {
    const search = await runToolContract(searchCodesTool, {
      query: 'type 2 diabetes mellitus without complications',
      system: 'ICD10CM',
      limit: 2,
    });
    expect((search.structuredContent as { codes: unknown }).codes).toEqual([
      {
        system: 'ICD10CM',
        code: 'E11.9',
        description: 'Type 2 diabetes mellitus without complications',
        shortDescription: 'Type 2 diabetes mellitus without complications',
        billable: true,
        header: false,
        chapter: 'E',
        addedDate: null,
        lastValidDate: null,
      },
      {
        system: 'ICD10CM',
        code: 'E11.A',
        description: 'Type 2 diabetes mellitus without complications in remission',
        shortDescription: 'Type 2 diabetes mellitus without complications in remission',
        billable: true,
        header: false,
        chapter: 'E',
        addedDate: '2025-10-01',
        lastValidDate: null,
      },
    ]);
    expect(formatText(search)).toBe(
      [
        '## 2 matching code(s)',
        '',
        '- **E11.9** (ICD-10-CM; billable: yes, header: no · chapter E · addedDate: n/a, lastValidDate: n/a): Type 2 diabetes mellitus without complications',
        '- **E11.A** (ICD-10-CM; billable: yes, header: no · chapter E · addedDate: 2025-10-01, lastValidDate: n/a): Type 2 diabetes mellitus without complications in remission',
      ].join('\n'),
    );

    const browse = await runToolContract(browseHierarchyTool, {
      system: 'ICD10CM',
      node: 'E11',
      limit: 2,
    });
    expect((browse.structuredContent as { codes: unknown }).codes).toEqual([
      {
        system: 'ICD10CM',
        code: 'E11.0',
        description: 'Type 2 diabetes mellitus with hyperosmolarity',
        shortDescription: 'Type 2 diabetes mellitus with hyperosmolarity',
        billable: false,
        header: true,
        chapter: 'E',
        addedDate: null,
        lastValidDate: null,
      },
      {
        system: 'ICD10CM',
        code: 'E11.1',
        description: 'Type 2 diabetes mellitus with ketoacidosis',
        shortDescription: 'Type 2 diabetes mellitus with ketoacidosis',
        billable: false,
        header: true,
        chapter: 'E',
        addedDate: null,
        lastValidDate: null,
      },
    ]);
    expect(formatText(browse)).toBe(
      [
        '## Browse result (codes)',
        '',
        '### 2 child code(s)',
        '- **E11.0** (ICD-10-CM; billable: no, header: yes · chapter E · addedDate: n/a, lastValidDate: n/a): Type 2 diabetes mellitus with hyperosmolarity',
        '- **E11.1** (ICD-10-CM; billable: no, header: yes · chapter E · addedDate: n/a, lastValidDate: n/a): Type 2 diabetes mellitus with ketoacidosis',
      ].join('\n'),
    );
  });
});

/** Every text block a content-only client receives, the enrichment trailer included. */
function allText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return (result.content as { text?: string; type: string }[])
    .flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : []))
    .join('\n');
}

/** RXCUI 104849 — fluoxetine 20 MG Oral Capsule [Prozac], a branded product. */
const PROZAC_ROW = {
  system: 'RXNORM',
  code: '104849',
  description: 'fluoxetine 20 MG Oral Capsule [Prozac]',
  shortDescription: null,
  billable: null,
  header: false,
  chapter: 'SBD',
  addedDate: null,
  lastValidDate: null,
};

// https://github.com/cyanheads/medical-codes-mcp-server/issues/37
// https://github.com/cyanheads/medical-codes-mcp-server/issues/42
describe('RxNorm concepts in the shipped corpus', () => {
  it.each([
    ['104849', undefined],
    ['104849', 'RXNORM'],
    ['161', undefined],
    ['161', 'RXNORM'],
  ] as const)('check_code answers %s (system %s) as valid', async (code, system) => {
    const result = await runToolContract(checkCodeTool, { code, ...(system ? { system } : {}) });
    expect(result.structuredContent).toEqual({
      system: 'RXNORM',
      code,
      status: 'valid',
      billable: null,
      whyNot: null,
      lastValidDate: null,
      // RxNorm publishes no validity window (#92).
      releaseId: 'RxNorm (current normalized set)',
      effectiveStart: null,
      effectiveEnd: null,
    });
    const text = allText(result);
    expect(text).toContain('**Billable:** n/a');
    expect(text).not.toMatch(/not billable|more specific|before submitting|claim/i);
  });

  it.each(['104849', '0777-3105-02'])(
    'get_code decodes %s with billable and shortDescription null',
    async (value) => {
      const result = await runToolContract(getCodeTool, { codes: [value] });
      const { found } = result.structuredContent as { found: Record<string, unknown>[] };
      expect(found).toEqual([value === '104849' ? PROZAC_ROW : { ...PROZAC_ROW, source: 'NDC' }]);
      const text = allText(result);
      expect(text).toContain('**billable: n/a, header: no** · chapter SBD');
      expect(text).not.toContain('Short:');
      expect(text).not.toContain('null');
    },
  );

  it('search_codes returns every Prozac hit with billable and shortDescription null', async () => {
    const result = await runToolContract(searchCodesTool, {
      query: 'Prozac',
      system: 'RXNORM',
      limit: 200,
    });
    const { codes } = result.structuredContent as {
      codes: { billable: unknown; chapter: string; shortDescription: unknown }[];
    };
    expect(codes.length).toBeGreaterThan(1);
    for (const row of codes) expect(row).toMatchObject({ billable: null, shortDescription: null });
    // The brand concept and the branded products both come back, each typed by chapter.
    expect(codes.map((row) => row.chapter)).toEqual(expect.arrayContaining(['BN', 'SBD']));
    const text = allText(result);
    expect(text).not.toContain('(short:');
    expect(text.match(/billable: n\/a/g)).toHaveLength(codes.length);
  });

  it('keeps the term-type chapter filter narrowing RxNorm results', async () => {
    const result = await runToolContract(searchCodesTool, {
      query: 'fluoxetine',
      system: 'RXNORM',
      chapter: 'SBD',
      limit: 200,
    });
    const { codes } = result.structuredContent as { codes: { code: string; chapter: string }[] };
    expect(codes.map((row) => row.code)).toContain('104849');
    expect(codes.every((row) => row.chapter === 'SBD')).toBe(true);
  });

  it('excludes every RxNorm row under billableOnly and names why', async () => {
    const result = await runToolContract(searchCodesTool, {
      query: 'fluoxetine',
      system: 'RXNORM',
      billableOnly: true,
    });
    const page = result.structuredContent as { codes: unknown[]; notice?: string };
    expect(page.codes).toEqual([]);
    expect(page.notice).toMatch(/RxNorm has no billing concept/);
    expect(page.notice).not.toMatch(/Broaden the terms/);
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/43
describe('check_code on a real package NDC', () => {
  it.each(['0777-3105-02', '00777310502'])(
    'names %s as an NDC for RxNorm product 104849',
    async (ndc) => {
      const result = await runToolContract(checkCodeTool, { code: ndc });
      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: { data?: { reason?: string; recovery?: { hint?: string } }; message: string };
      };
      expect(error.data?.reason).toBe('unknown_code');
      expect(error.message).toMatch(/National Drug Code \(NDC\)/);
      expect(error.message).toContain('104849');
      expect(error.message).not.toMatch(/matches no bundled code shape|CPT/);
      expect(error.data?.recovery?.hint).toContain('medcode_get_code');
      expect(error.data?.recovery?.hint).toContain('ndc_to_rxcui');
    },
  );

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/48
  it.each([
    ['E11.9', 'ICD-10-CM'],
    // J0120 is the HCPCS tetracycline injection AND ICD-10-CM J01.20 (acute
    // ethmoidal sinusitis) in the shipped release, so both are named.
    ['J0120', 'ICD-10-CM and HCPCS Level II'],
    ['0016070', 'ICD-10-PCS'],
  ])('names the system holding %s when asked for it in RxNorm', async (code, label) => {
    const result = await runToolContract(checkCodeTool, { code, system: 'RXNORM' });
    const { error } = result.structuredContent as {
      error: { data?: { reason?: string }; message: string };
    };
    expect(error.data?.reason).toBe('unknown_code');
    expect(error.message).toContain(`it is a code in ${label}`);
    expect(error.message).not.toMatch(/CPT/);
  });

  it('keeps the generic message for a malformed spelling get_code refuses', async () => {
    const result = await runToolContract(checkCodeTool, { code: '2-152-1' });
    const { error } = result.structuredContent as { error: { message: string } };
    expect(error.message).toMatch(/matches no bundled code shape/);
    expect(error.message).not.toContain('NDC');
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/35
describe('ndc_to_rxcui against the shipped NDC map', () => {
  it.each([
    '00-7773-10502', // 2-4-5: its digits spell the real 0777-3105-02
    '00777-310502',
    '00777-3105-0-2',
    '00777--3105-02',
    '00777 3105 02',
    '00777.3105.02',
    '00777*3105*02',
    '00777/3105/02',
    'NDC NDC 00777-3105-02',
  ])('refuses %j, as get_code does', async (spelling) => {
    const mapped = await caught(() =>
      mapCodesTool.handler(
        mapCodesTool.input.parse({ from: spelling, direction: 'ndc_to_rxcui' }),
        createMockContext({ errors: mapCodesTool.errors }),
      ),
    );
    expect(mapped.data?.reason).toBe('no_mapping');
    const decoded = await caught(() =>
      getCodeTool.handler(
        getCodeTool.input.parse({ codes: [spelling] }),
        createMockContext({ errors: getCodeTool.errors }),
      ),
    );
    expect(decoded.data?.reason).toBe('no_codes_found');
  });

  it.each(['0777-3105-02', '00777-3105-02', '0777310502', '00777310502'])(
    'still resolves %s, bare and padded, to 104849 through both tools',
    async (ndc) => {
      for (const spelling of [ndc, ` ${ndc} `]) {
        const mapped = await mapCodesTool.handler(
          mapCodesTool.input.parse({ from: spelling, direction: 'ndc_to_rxcui' }),
          createMockContext({ errors: mapCodesTool.errors }),
        );
        expect(mapped.hits.map((hit) => hit.value)).toEqual(['104849']);
        const decoded = await getCodeTool.handler(
          getCodeTool.input.parse({ codes: [spelling] }),
          createMockContext({ errors: getCodeTool.errors }),
        );
        expect(decoded.found.map((row) => row.code)).toEqual(['104849']);
      }
    },
  );
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/45
describe('RxNorm name matching against the shipped corpus', () => {
  it('returns no concept for the SBD term type, with a correct truncated flag', async () => {
    const result = await runToolContract(searchCodesTool, {
      query: 'sbd',
      system: 'RXNORM',
      limit: 3,
    });
    const page = result.structuredContent as { codes: unknown[]; truncated: boolean };
    expect(page.codes).toEqual([]);
    expect(page.truncated).toBe(false);

    const err = await caught(() =>
      mapCodesTool.handler(
        mapCodesTool.input.parse({ from: 'SBD', direction: 'name_to_rxcui', limit: 3 }),
        createMockContext({ errors: mapCodesTool.errors }),
      ),
    );
    expect(err.data?.reason).toBe('no_mapping');
  });

  it('keeps the Prozac search and the aspirin crosswalk as they were', async () => {
    const prozac = await searchCodesTool.handler(
      searchCodesTool.input.parse({ query: 'Prozac', system: 'RXNORM', limit: 200 }),
      createMockContext(),
    );
    expect(prozac.codes.map((row) => row.code)).toEqual(['58827', '104849', '205535', '261287']);

    const aspirin: string[] = [];
    let cursor: string | undefined;
    do {
      const ctx = createMockContext({ errors: mapCodesTool.errors });
      const page = await mapCodesTool.handler(
        mapCodesTool.input.parse({
          from: 'aspirin',
          direction: 'name_to_rxcui',
          limit: 200,
          ...(cursor ? { cursor } : {}),
        }),
        ctx,
      );
      aspirin.push(...page.hits.map((hit) => hit.value));
      cursor = getEnrichment(ctx)?.nextCursor as string | undefined;
    } while (cursor);
    // RxNav's December 2026 vocabulary includes these 255 aspirin names.
    expect(aspirin).toHaveLength(255);
    expect(aspirin.slice(0, 5)).toEqual(['611', '1191', '103863', '103954', '104474']);
    expect(aspirin.at(-1)).toBe('2734143');
  });

  it('still finds ICD-10-CM and HCPCS rows by their short description alone', async () => {
    // "NEC" is only in the short form of A05 ("… intoxications, NEC"); the long
    // form spells out "not elsewhere classified". "Whlchr" is the HCPCS short form.
    const icd = await searchCodesTool.handler(
      searchCodesTool.input.parse({ query: 'foodborne nec', system: 'ICD10CM' }),
      createMockContext(),
    );
    expect(icd.codes.map((row) => row.code)).toEqual(['A05']);

    const hcpcs = await searchCodesTool.handler(
      searchCodesTool.input.parse({ query: 'whlchr', system: 'HCPCS', limit: 5 }),
      createMockContext(),
    );
    expect(hcpcs.codes.map((row) => row.code)).toEqual([
      'K0004',
      'K0012',
      'K0013',
      'K0014',
      'K0002',
    ]);
  });
});

/**
 * medcode_search_codes and name_to_rxcui answer a term whose substring pattern SQLite
 * refuses as a term that matches nothing, without running the LIKE. Two facts make that
 * exact: the driver takes a pattern of 50,000 bytes, and no stored text reaches 25,000
 * bytes, the shortest a term can be once its escaped `%…%` pattern passes 50,000.
 */
describe('text matching against SQLite’s LIKE pattern limit', () => {
  const pattern = (bytes: number) => `%${'a'.repeat(bytes - 2)}%`;

  it('takes a LIKE pattern of 50,000 bytes and refuses one byte more', async () => {
    const like = "SELECT 'a' LIKE ? ESCAPE '\\' AS hit";
    expect(await bundledRows(like, pattern(50_000))).toEqual([{ hit: 0 }]);
    await expect(bundledRows(like, pattern(50_001))).rejects.toThrow(
      /LIKE or GLOB pattern too complex/,
    );
  });

  it('stores no description 25,000 bytes long', async () => {
    const [longest] = await bundledRows<{ longDesc: number; shortDesc: number }>(
      'SELECT max(length(CAST(long_desc AS BLOB))) AS longDesc, max(length(CAST(short_desc AS BLOB))) AS shortDesc FROM codes',
    );
    expect(longest?.longDesc).toBeLessThan(25_000);
    expect(longest?.shortDesc).toBeLessThan(25_000);
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/38
// https://github.com/cyanheads/medical-codes-mcp-server/issues/39
describe('map_codes misses against the shipped corpus', () => {
  it('names a CPT code as out of scope, and resolves a five-digit RXCUI', async () => {
    for (const cpt of ['43239', '99213', '36415', '80053']) {
      const err = await caught(() =>
        mapCodesTool.handler(
          mapCodesTool.input.parse({ from: cpt, direction: 'parents' }),
          createMockContext({ errors: mapCodesTool.errors }),
        ),
      );
      expect(err.data?.reason).toBe('no_mapping');
      expect(err.message).toContain('CPT or HCPCS Level I code, those are out of scope');
    }
    // 90176 is the RXCUI for iron: a bare integer that genuinely resolves.
    const iron = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '90176', direction: 'rxcui_to_ndc' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(iron.resolvedSystem).toBe('RXNORM');
  });

  it('says no HCPCS code matches before offering an ICD-10-PCS prefix', async () => {
    const response = await runToolContract(checkCodeTool, { code: 'B0200' });
    const { error } = response.structuredContent as { error: { message: string } };
    expect(error.message).toMatch(
      /^No ICD-10-CM or HCPCS Level II code matches "B0200" in the bundled release\. Possible ICD-10-PCS prefix with 2 complete codes\./,
    );
  });

  it('names a real package NDC as an NDC, never as a CPT code', async () => {
    // 00777310502 is the Prozac capsule package get_code decodes to 104849.
    for (const [from, direction] of [
      ['00777310502', 'rxcui_to_ingredients'],
      ['0777310502', 'parents'],
    ] as const) {
      const err = await caught(() =>
        mapCodesTool.handler(
          mapCodesTool.input.parse({ from, direction }),
          createMockContext({ errors: mapCodesTool.errors }),
        ),
      );
      expect(err.data?.reason).toBe('no_mapping');
      expect(err.message).toContain(`"${from}" is a National Drug Code (NDC)`);
      expect(err.message).not.toMatch(/CPT/);
    }
    const forced = await caught(() =>
      getCodeTool.handler(
        getCodeTool.input.parse({ codes: ['00777310502'], system: 'RXNORM' }),
        createMockContext({ errors: getCodeTool.errors }),
      ),
    );
    expect(forced.message).toContain('National Drug Codes (NDC)');
    expect(forced.message).not.toMatch(/CPT/);
  });

  it('names a code system passed as `from`', async () => {
    const err = await caught(() =>
      mapCodesTool.handler(
        mapCodesTool.input.parse({ from: 'ICD-10-CM', direction: 'children' }),
        createMockContext({ errors: mapCodesTool.errors }),
      ),
    );
    expect(err.data?.reason).toBe('no_mapping');
    expect(err.message).toBe('"ICD-10-CM" is a code system, not a code.');
  });

  // https://github.com/cyanheads/medical-codes-mcp-server/issues/62
  it.each([
    [
      'E11.9',
      'ICD-10-CM',
      'Decode it with medcode_get_code and system "ICD10CM", or walk its hierarchy with direction parents or children and system "ICD10CM".',
    ],
    [
      'A0100',
      'ICD-10-CM and HCPCS Level II',
      'Decode it with medcode_get_code and system "ICD10CM" or "HCPCS", or walk its hierarchy with direction parents or children and system "ICD10CM" or "HCPCS".',
    ],
    // A digits-only ICD-10-PCS code: a bare integer, yet a bundled code, never CPT —
    // and one whose table row is its parent, so the hint offers the walk.
    [
      '0016070',
      'ICD-10-PCS',
      'Decode it with medcode_get_code and system "ICD10PCS", or walk its hierarchy with direction parents or children and system "ICD10PCS".',
    ],
  ])('names the system holding %s on every rxcui_to_* direction', async (from, labels, lead) => {
    for (const direction of [
      'rxcui_to_ingredients',
      'rxcui_to_brands',
      'rxcui_to_ndc',
      'rxcui_to_classes',
    ] as const) {
      const err = await caught(() =>
        mapCodesTool.handler(
          mapCodesTool.input.parse({ from, direction }),
          createMockContext({ errors: mapCodesTool.errors }),
        ),
      );
      expect(err.data?.reason).toBe('no_mapping');
      expect(err.message).toBe(
        `"${from}" is a code in ${labels}, not an RXCUI — ${direction} reads RxNorm concepts only.`,
      );
      expect((err.data as { recovery?: { hint?: string } }).recovery?.hint).toBe(
        `${lead} To reach a drug's RXCUI, map the drug name with direction name_to_rxcui.`,
      );
    }
  });
});

/** Every page of a map_codes children walk, following only the emitted cursors. */
async function childrenPages(
  from: string,
  system: 'ICD10CM' | 'ICD10PCS',
  limit?: number,
): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const ctx = createMockContext({ errors: mapCodesTool.errors });
    const out = await mapCodesTool.handler(
      mapCodesTool.input.parse({
        from,
        direction: 'children',
        system,
        ...(limit ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      }),
      ctx,
    );
    // Through the output schema, as the wire carries it.
    pages.push(mapCodesTool.output.parse(out).hits.map((hit) => hit.value));
    cursor = getEnrichment(ctx)?.nextCursor as string | undefined;
  } while (cursor);
  return pages;
}

/** The storage-form codes the shipped index holds for `system`, in code order. */
async function codesOf(system: string, where = '', ...params: unknown[]): Promise<string[]> {
  const rows = await bundledRows<{ code: string }>(
    `SELECT code FROM codes WHERE system = ?${where} ORDER BY code`,
    system,
    ...params,
  );
  return rows.map((row) => row.code);
}

// https://github.com/cyanheads/medical-codes-mcp-server/issues/66
describe('ICD-10-PCS table rows against the shipped index', () => {
  it('reaches every code beginning 0DT through the emitted cursors', async () => {
    const expected = await codesOf('ICD10PCS', " AND code LIKE '0DT%' AND length(code) = 7");
    expect(expected).toHaveLength(106);
    const pages = await childrenPages('0DT', 'ICD10PCS');
    expect(pages.map((page) => page.length)).toEqual([50, 50, 6]);
    expect(pages.flat()).toEqual(expected);
    expect(pages.flat()).toContain('0DTJ4ZZ');
  });

  it('walks the largest table in 200-code pages, first to last, then past the end', async () => {
    const expected = await codesOf('ICD10PCS', " AND code LIKE '041%' AND length(code) = 7");
    expect(expected).toHaveLength(1560);
    const pages = await childrenPages('041', 'ICD10PCS', 200);
    expect(pages).toHaveLength(8);
    expect(pages[0]).toEqual(expected.slice(0, 200));
    expect(pages[1]).toEqual(expected.slice(200, 400));
    expect(pages.at(-1)).toEqual(expected.slice(1400));
    expect(pages.flat()).toEqual(expected);

    const ctx = createMockContext({ errors: mapCodesTool.errors });
    const past = await mapCodesTool.handler(
      mapCodesTool.input.parse({
        from: '041',
        direction: 'children',
        cursor: encodeNextCursor({ offset: 1400, limit: 200 }),
      }),
      ctx,
    );
    expect(past.hits).toEqual([]);
    expect(getEnrichment(ctx)?.notice).toMatch(/starts past the last children result/);
  });

  describe('the complete ICD-10-PCS hierarchy', async () => {
    const all = await codesOf('ICD10PCS');
    const tables = all.filter((code) => code.length === 3);
    const complete = all.filter((code) => code.length === 7);
    const byTable = Map.groupBy(complete, (code) => code.slice(0, 3));

    it('covers every table and complete code', () => {
      expect(tables).toHaveLength(920);
      expect(complete).toHaveLength(79351);
      expect([...byTable.keys()]).toEqual(tables);
    });

    // Group by section and body system so failures identify the affected family.
    for (const [prefix, group] of Map.groupBy(tables, (code) => code.slice(0, 2))) {
      it(`walks all tables and leaves under ${prefix} in both directions`, async () => {
        const svc = await ensureBundledIndex();
        for (const table of group) {
          const walked: string[] = [];
          for (let offset = 0; ; offset += 200) {
            const page = svc.mapCode(table, 'children', 'ICD10PCS', { offset, limit: 200 });
            if (page.kind !== 'ok') throw new Error(`${table} did not resolve`);
            walked.push(...page.hits.map((hit) => hit.value));
            if (!page.hasMore) break;
          }
          expect(walked.length).toBeGreaterThan(0);
          expect(walked).toEqual(byTable.get(table));
          expect(svc.mapCode(table, 'parents', 'ICD10PCS')).toMatchObject({ kind: 'ok', hits: [] });
          for (const code of walked) {
            const up = svc.mapCode(code, 'parents', 'ICD10PCS');
            expect(up.kind === 'ok' && up.hits.map((hit) => hit.value), code).toEqual([table]);
            const down = svc.mapCode(code, 'children', 'ICD10PCS');
            expect(down.kind === 'ok' && down.hits, code).toEqual([]);
          }
        }
      });
    }
  });

  it('attaches a capped code list to a table row and the table row to a code', async () => {
    const out = getCodeTool.output.parse(
      await getCodeTool.handler(
        getCodeTool.input.parse({ codes: ['0DT', '0DTJ4ZZ'], includeHierarchy: true }),
        createMockContext({ errors: getCodeTool.errors }),
      ),
    );
    const [table, code] = out.found;
    expect(table).toMatchObject({
      code: '0DT',
      header: true,
      parent: null,
      childrenTruncated: true,
    });
    expect(table?.children).toHaveLength(50);
    expect(table?.children?.[0]?.code).toBe('0DT10ZZ');
    expect(code).toMatchObject({ parent: '0DT', children: [], childrenTruncated: false });

    const checked = await checkCodeTool.handler(
      checkCodeTool.input.parse({ code: '0DT' }),
      createMockContext({ errors: checkCodeTool.errors }),
    );
    expect(checked).toMatchObject({ system: 'ICD10PCS', status: 'valid_header', billable: false });
  });

  it('walks B00 as ICD-10-PCS only under that system', async () => {
    const expected = await codesOf('ICD10PCS', " AND code LIKE 'B00%' AND length(code) = 7");
    expect((await childrenPages('B00', 'ICD10PCS', 200)).flat()).toEqual(expected);

    const auto = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: 'B00', direction: 'children', limit: 200 }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(auto).toMatchObject({ resolvedSystem: 'ICD10CM', alsoInSystems: ['ICD10PCS'] });
    expect(auto.hits.every((hit) => hit.system === 'ICD10CM')).toBe(true);
  });

  it('names map_codes, never an axis breakdown, on every PCS browse notice', async () => {
    for (const node of ['0', '0D', '0DT', '0DTJ', '0DTJ4ZZ']) {
      const ctx = createMockContext({ errors: browseHierarchyTool.errors });
      const out = await browseHierarchyTool.handler(
        browseHierarchyTool.input.parse({ system: 'ICD10PCS', node }),
        ctx,
      );
      if (node.length === 7) {
        expect(out).toEqual({ kind: 'axes', codes: [], axes: [] });
        expect(getEnrichment(ctx)?.notice).not.toMatch(/axis breakdown/);
        expect(getEnrichment(ctx)?.notice).toContain('medcode_map_codes');
      } else {
        expect(out.axes.length + out.codes.length).toBeGreaterThan(0);
        expect(getEnrichment(ctx)?.notice).toBeUndefined();
      }
    }
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/72
describe('ICD-10-CM placeholder-X levels against the shipped index', () => {
  it('reaches S82.66XA from S82.66 and back', async () => {
    const pages = await childrenPages('S82.66', 'ICD10CM', 5);
    expect(pages.flat().slice(0, 3)).toEqual(['S82.66XA', 'S82.66XB', 'S82.66XC']);
    expect(pages.flat()).toHaveLength(16);
    const up = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: 'S82.66XA', direction: 'parents' }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(up.hits.map((hit) => hit.value)).toEqual(['S82.66']);
  });

  describe('every ICD-10-CM code', async () => {
    const rows = await bundledRows<{ code: string; parent: string | null }>(
      "SELECT code, parent FROM codes WHERE system = 'ICD10CM' ORDER BY code",
    );
    const held = new Set(rows.map((row) => row.code));
    // Derive the nearest bundled ancestor independently from the raw codes.
    const ancestorOf = (code: string): string | null => {
      for (let length = code.length - 1; length >= 3; length--) {
        if (held.has(code.slice(0, length))) return code.slice(0, length);
      }
      return null;
    };
    const families = Map.groupBy(rows, ({ code }) => code.slice(0, 2));

    it('counts parents missing at placeholder-X levels', () => {
      expect(rows.filter(({ parent }) => parent && !held.has(parent))).toHaveLength(11153);
    });

    // Ancestors are at least three characters long, so no edge crosses a family.
    for (const [prefix, group] of families) {
      const children = Map.groupBy(group, ({ code }) => ancestorOf(code));
      it(`decodes the nearest bundled parent of every ${prefix} code`, async () => {
        const svc = await ensureBundledIndex();
        for (const [ancestor, descendants] of children) {
          if (ancestor) expect(svc.getByCode(ancestor, 'ICD10CM').kind).toBe('found');
          for (const { code, parent } of descendants) {
            if (parent && held.has(parent)) expect(ancestor).toBe(parent);
            const up = svc.mapCode(code, 'parents', 'ICD10CM');
            if (up.kind !== 'ok') throw new Error(`${code} did not resolve`);
            expect(
              up.hits.map((hit) => hit.value),
              code,
            ).toEqual(ancestor ? [displayCode('ICD10CM', ancestor)] : []);
          }
        }
      });

      it(`lists all and only the immediate children of every ${prefix} code`, async () => {
        const svc = await ensureBundledIndex();
        for (const { code } of group) {
          const expected = children.get(code);
          if (!expected) {
            const down = svc.mapCode(code, 'children', 'ICD10CM');
            expect(down.kind === 'ok' && down.hits, code).toEqual([]);
            continue;
          }
          const walked: string[] = [];
          for (let offset = 0; ; offset += 200) {
            const page = svc.mapCode(code, 'children', 'ICD10CM', { offset, limit: 200 });
            if (page.kind !== 'ok') throw new Error(`${code} did not resolve`);
            walked.push(...page.hits.map((hit) => hit.value));
            if (!page.hasMore) break;
          }
          expect(walked, code).toEqual(expected.map((row) => displayCode('ICD10CM', row.code)));
        }
      });
    }
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/67
describe('name_to_rxcui and ndc_to_rxcui term types in the shipped corpus', () => {
  it('tags every metformin hit with its term type, on both surfaces', async () => {
    const result = await runToolContract(mapCodesTool, {
      from: 'metformin',
      direction: 'name_to_rxcui',
      limit: 12,
    } as never);
    const { hits } = result.structuredContent as {
      hits: { conceptType?: string; description: string; value: string }[];
    };
    expect(hits).toHaveLength(12);
    const byValue = new Map(hits.map((hit) => [hit.value, hit.conceptType]));
    expect(
      Object.fromEntries(
        ['6809', '235743', '285129', '860975', '860977'].map((v) => [v, byValue.get(v)]),
      ),
    ).toEqual({
      '6809': 'IN',
      '235743': 'PIN',
      '285129': 'MIN',
      '860975': 'SCD',
      '860977': 'SBD',
    });
    // One IN, one PIN, six MIN, two SCD, two SBD — none left untyped.
    const counts: Record<string, number> = {};
    for (const hit of hits)
      counts[hit.conceptType ?? 'none'] = (counts[hit.conceptType ?? 'none'] ?? 0) + 1;
    expect(counts).toEqual({ IN: 1, PIN: 1, MIN: 6, SCD: 2, SBD: 2 });
    const text = allText(result);
    for (const hit of hits) {
      expect(text).toContain(`- **${hit.value}** (RXNORM) via RXNORM [${hit.conceptType}]: `);
    }
  });

  it('tags the product an NDC decodes to, on both surfaces', async () => {
    const result = await runToolContract(mapCodesTool, {
      from: '0002-3227-30',
      direction: 'ndc_to_rxcui',
    } as never);
    const { hits } = result.structuredContent as {
      hits: { conceptType?: string; value: string }[];
    };
    expect(hits.map((hit) => [hit.value, hit.conceptType])).toEqual([['352317', 'SBD']]);
    expect(allText(result)).toContain('- **352317** (RXNORM) via NDC [SBD]: ');
  });
});

const ICD9_SENTENCE =
  'ICD-9-CM codes (diagnoses written NNN.NN, external causes ENNN.N, procedures NN.NN) are not bundled — find the current ICD-10-CM or ICD-10-PCS code by description with medcode_search_codes.';
const NO_SHAPE = (code: string) =>
  `"${code}" is not present in any bundled code system (ICD-10-CM, ICD-10-PCS, HCPCS Level II, RxNorm), and matches no bundled code shape.`;

/** A tool call's error envelope, or undefined when it succeeded. */
async function errorOf(
  tool:
    | typeof checkCodeTool
    | typeof getCodeTool
    | typeof mapCodesTool
    | typeof browseHierarchyTool,
  args: Record<string, unknown>,
) {
  const result = await runToolContract(tool as typeof checkCodeTool, args as never);
  return (result.structuredContent as { error?: { data?: { reason?: string }; message: string } })
    .error;
}

// https://github.com/cyanheads/medical-codes-mcp-server/issues/69
describe('a dotted numeric value against the shipped corpus', () => {
  it.each(['250.00', '250.0', '401.9', '36.06', ' 250.00 ', '724.2', 'E849.0'])(
    'check_code misses %j with the no-shape lead and the ICD-9-CM sentence alone',
    async (code) => {
      const error = await errorOf(checkCodeTool, { code });
      expect(error?.data?.reason).toBe('unknown_code');
      expect(error?.message).toBe(`${NO_SHAPE(code.trim())} ${ICD9_SENTENCE}`);
    },
  );

  it('misses 724.2 everywhere instead of decoding it to naloxone (RXCUI 7242)', async () => {
    for (const args of [{ code: '724.2' }, { code: '724.2', system: 'RXNORM' }]) {
      const error = await errorOf(checkCodeTool, args);
      expect(error?.data?.reason, JSON.stringify(args)).toBe('unknown_code');
      expect(error?.message, JSON.stringify(args)).toContain(ICD9_SENTENCE);
    }
    for (const args of [{ codes: ['724.2'] }, { codes: ['724.2'], system: 'RXNORM' }]) {
      const error = await errorOf(getCodeTool, args);
      expect(error?.data?.reason, JSON.stringify(args)).toBe('no_codes_found');
      expect(error?.message, JSON.stringify(args)).toContain(ICD9_SENTENCE);
    }
    const mixed = await runToolContract(getCodeTool, { codes: ['724.2', 'E11.9'] } as never);
    expect((mixed.structuredContent as { notFound: unknown[] }).notFound).toEqual([
      {
        code: '724.2',
        reason: `"724.2" is not present in any bundled code system, and matches no bundled code shape. ${ICD9_SENTENCE}`,
      },
    ]);
    for (const direction of [
      'parents',
      'rxcui_to_ndc',
      'rxcui_to_ingredients',
      'rxcui_to_brands',
      'rxcui_to_classes',
    ]) {
      const error = await errorOf(mapCodesTool, { from: '724.2', direction });
      expect(error?.data?.reason, direction).toBe('no_mapping');
      expect(error?.message, direction).toBe(`No bundled code matches "724.2". ${ICD9_SENTENCE}`);
    }
  });

  it('misses 2500.0 with the no-shape lead and no ICD-9-CM sentence', async () => {
    const error = await errorOf(checkCodeTool, { code: '2500.0' });
    expect(error?.message).toBe(NO_SHAPE('2500.0'));
  });

  it('still resolves an RXCUI written with a dot at either end', async () => {
    for (const code of ['.6809', '6809.']) {
      const checked = await runToolContract(checkCodeTool, { code } as never);
      expect(checked.structuredContent, code).toMatchObject({
        system: 'RXNORM',
        code: '6809',
        status: 'valid',
      });
      const decoded = await runToolContract(getCodeTool, { codes: [code] } as never);
      expect((decoded.structuredContent as { found: unknown[] }).found, code).toEqual([
        expect.objectContaining({ system: 'RXNORM', code: '6809', description: 'metformin' }),
      ]);
    }
    // The class directions read the same RXCUI: 6809. lists metformin's classes.
    const plain = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '6809', direction: 'rxcui_to_classes', limit: 200 }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    const dotted = await mapCodesTool.handler(
      mapCodesTool.input.parse({ from: '6809.', direction: 'rxcui_to_classes', limit: 200 }),
      createMockContext({ errors: mapCodesTool.errors }),
    );
    expect(plain.hits.length).toBeGreaterThan(0);
    expect(dotted.hits).toEqual(plain.hits);
  });

  it.each([
    ['99213', 'unknown'],
    ['250', 'unknown'],
    ['25000', 'unknown'],
    ['1049631', 'unknown'],
    ['6809', 'RXNORM'],
    [' 6809 ', 'RXNORM'],
    ['90176', 'RXNORM'],
    ['1049630', 'RXNORM'],
    ['0002-3227-30', 'ndc'],
    ['00002322730', 'ndc'],
    ['0002322730', 'ndc'],
    ['E11.9', 'ICD10CM'],
    ['E119', 'ICD10CM'],
    ['0123T', 'unknown'],
    ['zzzz9', 'unknown'],
  ])('keeps check_code on %j as it was, with no ICD-9-CM sentence', async (code, outcome) => {
    const result = await runToolContract(checkCodeTool, { code } as never);
    const out = result.structuredContent as {
      error?: { message: string };
      system?: string;
    };
    if (outcome === 'RXNORM' || outcome === 'ICD10CM') {
      expect(out.system).toBe(outcome);
      return;
    }
    // Every other outcome is a miss: a value that started resolving fails here.
    expect(out.error, code).toBeDefined();
    const message = out.error?.message ?? '';
    expect(message).not.toContain('ICD-9-CM');
    if (outcome === 'ndc') expect(message).toContain('National Drug Code (NDC)');
    // Conditional CPT guidance is limited to the documented five-character shapes.
    expect(message.includes('CPT'), code).toBe(
      outcome === 'unknown' && /^(?:\d{5}|\d{4}[AFMTU])$/.test(code),
    );
  });
});

/** A getByCode outcome as one comparable string: `SYSTEM:code[+alsoIn]`, ambiguous, or none. */
function outcomeOf(r: ReturnType<Awaited<ReturnType<typeof ensureBundledIndex>>['getByCode']>) {
  if (r.kind === 'found')
    return `${r.row.system}:${r.row.code}${r.alsoIn.length > 0 ? `+${r.alsoIn.join('/')}` : ''}`;
  return r.kind === 'ambiguous' ? `ambiguous:${r.systems.join('/')}` : 'not_found';
}

// https://github.com/cyanheads/medical-codes-mcp-server/issues/86
describe('possible ICD-9-CM V codes', () => {
  it('keeps the display preference, other holders and explicit choices', async () => {
    const svc = await ensureBundledIndex();
    expect(outcomeOf(svc.getByCode(' v2501 '))).toBe('ambiguous:ICD10CM/HCPCS');
    expect(outcomeOf(svc.getByCode(' v25.01 '))).toBe('ICD10CM:V2501+HCPCS');
    expect(outcomeOf(svc.getByCode('V25.01', 'HCPCS'))).toBe('HCPCS:V2501+ICD10CM');
    expect(outcomeOf(svc.getByCode('V25.02'))).toBe('HCPCS:V2502');
    expect(outcomeOf(svc.getByCode('V77.6'))).toBe('ICD10CM:V776');
    expect(outcomeOf(svc.getByCode('V08'))).toBe('not_found');
  });

  const guidance = 'ICD-9-CM is not bundled';
  function expectGuidance(reply: Awaited<ReturnType<typeof runToolContract>>) {
    expect(JSON.stringify(reply.structuredContent)).toContain(guidance);
    expect(allText(reply)).toContain(guidance);
    expect(readCommonMark(allText(reply))).toContain('medcode_search_codes');
  }

  it('identifies only affected hits, retaining hierarchy, other systems and per-code misses', async () => {
    const reply = await runToolContract(getCodeTool, {
      codes: ['V77.6', ' v616 ', 'V70.0', 'V25.01', 'V2502', 'V2020', 'V58.11', 'V2501', 'E880.9'],
      includeHierarchy: true,
    } as never);
    expect(reply.structuredContent).toMatchObject({
      found: [
        { code: 'V77.6', header: true, parent: 'V77' },
        { code: 'V61.6', header: true },
        { code: 'V70.0', system: 'ICD10CM' },
        { code: 'V25.01', alsoInSystems: ['HCPCS'] },
        { code: 'V2502', system: 'HCPCS' },
        { code: 'V2020', system: 'HCPCS' },
      ],
      notFound: [
        { code: 'V58.11', reason: expect.stringContaining(guidance) },
        {
          code: 'V2501',
          reason: expect.stringContaining(guidance),
          candidateSystems: ['ICD10CM', 'HCPCS'],
        },
        { code: 'E880.9', reason: expect.stringContaining(ICD9_SENTENCE) },
      ],
    });
    const { notice } = reply.structuredContent as { notice: string };
    expect(notice).toContain('"V77.6", "v616", "V70.0", "V25.01", "V2502"');
    expect(notice).not.toMatch(/V2020|V58\.11|V2501|E880/);
    expect(readCommonMark(allText(reply))).toContain(notice);
    expectGuidance(reply);
  });

  it('warns for overlapping display and compact forms without changing a verdict', async () => {
    for (const [code, status] of [
      ['V01.0', 'valid_header'],
      [' v776 ', 'valid_header'],
      ['V70.0', 'valid_header'],
      ['V91.00', 'valid_header'],
      ['V9100', 'valid_header'],
      ['V25.02', 'valid_billable'],
      ['V2502', 'valid_billable'],
    ] as const) {
      const reply = await runToolContract(checkCodeTool, { code } as never);
      expect(reply.structuredContent).toMatchObject({
        status,
        notice: expect.stringContaining(guidance),
      });
      expectGuidance(reply);
    }
  });

  it('keeps the existing hierarchy notices alongside the V-code warning', async () => {
    for (const [args, expected] of [
      [
        { direction: 'parents', from: 'V25.01' },
        { alsoInSystems: ['HCPCS'], hits: [{ value: 'V25.0' }] },
      ],
      [
        { direction: 'children', from: 'V77.6', limit: 1 },
        { truncated: true, shown: 1, cap: 1 },
      ],
      [
        { direction: 'children', from: 'V2502' },
        { hits: [], notice: expect.stringContaining('leaf code') },
      ],
      [
        {
          direction: 'children',
          from: 'V77.6',
          cursor: encodeNextCursor({ offset: 99, limit: 1 }),
        },
        { hits: [], notice: expect.stringContaining('past the last') },
      ],
    ] as const) {
      const reply = await runToolContract(mapCodesTool, args as never);
      expect(reply.structuredContent).toMatchObject(expected);
      expectGuidance(reply);
      expect(readCommonMark(allText(reply))).toContain(
        (reply.structuredContent as { notice: string }).notice,
      );
    }
  });

  it('preserves miss and ambiguity reasons and names each affected value', async () => {
    for (const [tool, args, reason] of [
      [getCodeTool, { codes: ['V2501'] }, 'ambiguous_system'],
      [getCodeTool, { codes: ['V58.11', 'V08', 'V2501', 'E880.9', '99213'] }, 'no_codes_found'],
      [getCodeTool, { codes: ['V77.6'], system: 'HCPCS' }, 'no_codes_found'],
      [checkCodeTool, { code: 'V2501' }, 'ambiguous_system'],
      [checkCodeTool, { code: 'V58.61' }, 'unknown_code'],
      [checkCodeTool, { code: ' v08 ', system: 'HCPCS' }, 'unknown_code'],
      [checkCodeTool, { code: 'V77.6', system: 'RXNORM' }, 'unknown_code'],
      [mapCodesTool, { from: 'V2501', direction: 'parents' }, 'ambiguous_system'],
      [mapCodesTool, { from: 'V5811', direction: 'children' }, 'no_mapping'],
      [mapCodesTool, { from: 'V77.6', direction: 'parents', system: 'HCPCS' }, 'no_mapping'],
      [mapCodesTool, { from: 'V58.11', direction: 'rxcui_to_ndc' }, 'no_mapping'],
      [mapCodesTool, { from: 'V77.6', direction: 'rxcui_to_classes' }, 'no_mapping'],
      [browseHierarchyTool, { node: 'V08', system: 'ICD10CM' }, 'unknown_node'],
      [browseHierarchyTool, { node: 'V58.11', system: 'ICD10PCS' }, 'unknown_node'],
      [browseHierarchyTool, { node: 'V77.6', system: 'HCPCS' }, 'unknown_node'],
    ] as const) {
      const reply = await runToolContract(tool as typeof checkCodeTool, args as never);
      expect(reply.structuredContent, JSON.stringify(args)).toMatchObject({
        error: { data: { reason }, message: expect.stringContaining(guidance) },
      });
      expectGuidance(reply);
      if ('code' in args && args.code === 'V58.61') expect(allText(reply)).not.toContain('CPT');
      if ('codes' in args && args.codes.length > 1) {
        for (const part of [...args.codes, ICD9_SENTENCE, 'CPT', 'ICD10CM, HCPCS']) {
          expect(readCommonMark(allText(reply))).toContain(part);
        }
      }
    }
  });

  it('leaves explicit hits, other spellings and non-code queries alone', async () => {
    for (const code of [
      'V00.0',
      'V92.0',
      'V99.99',
      'V77.6XXA',
      'V77.601',
      'V77',
      'V7.76',
      'V77..6',
      'V2020',
      'V20.20',
    ]) {
      const reply = await runToolContract(checkCodeTool, { code } as never);
      expect(JSON.stringify(reply.structuredContent)).not.toContain('ICD-9-CM');
      expect(allText(reply)).not.toContain('ICD-9-CM');
    }
    for (const [tool, args] of [
      [checkCodeTool, { code: 'V77.6', system: 'ICD10CM' }],
      [getCodeTool, { codes: ['V2502'], system: 'HCPCS' }],
      [browseHierarchyTool, { node: 'V77.6', system: 'ICD10CM' }],
      [mapCodesTool, { from: 'V77.6', direction: 'children', system: 'ICD10CM' }],
      ...['name_to_rxcui', 'class_to_rxcuis', 'ndc_to_rxcui'].map(
        (direction) => [mapCodesTool, { from: 'V77.6', direction }] as const,
      ),
    ] as const) {
      const reply = await runToolContract(tool as typeof checkCodeTool, args as never);
      expect(JSON.stringify(reply.structuredContent)).not.toContain('ICD-9-CM');
      expect(allText(reply)).not.toContain('ICD-9-CM');
    }
  });
});

/** The lead of a miss under a named system. */
const SYSTEM_LEAD: Record<SystemId, (code: string) => string> = {
  ICD10CM: (code) => `No ICD-10-CM code matches "${code}"`,
  ICD10PCS: (code) => `No ICD-10-PCS code matches "${code}"`,
  HCPCS: (code) => `No HCPCS Level II code matches "${code}"`,
  RXNORM: (code) => `No RxNorm concept matches "${code}"`,
};

// https://github.com/cyanheads/medical-codes-mcp-server/issues/71
// https://github.com/cyanheads/medical-codes-mcp-server/issues/74
describe('values in ICD-9-CM form against the shipped corpus', () => {
  const SYSTEMS = [undefined, 'ICD10CM', 'ICD10PCS', 'HCPCS', 'RXNORM'] as const;

  it.each([
    ['E88.09', 'ICD10CM:E8809'],
    ['E8809', 'ICD10CM:E8809'],
    ['E116.5', 'ICD10CM:E1165'],
    ['E031.0', 'HCPCS:E0310'],
    ['A0.100', 'ambiguous:ICD10CM/HCPCS'],
    ['A01.00', 'ICD10CM:A0100+HCPCS'],
    ['V70.0', 'ICD10CM:V700'],
    ['V01.0', 'ICD10CM:V010'],
    ['V20.20', 'HCPCS:V2020'],
    ['6809.', 'RXNORM:6809'],
    ['001.', 'ICD10PCS:001'],
    ['001', 'ICD10PCS:001'],
    ['012', 'ICD10PCS:012'],
    ['0.01', 'ICD10PCS:001'],
    ['.001', 'ICD10PCS:001'],
    ['0DT', 'ICD10PCS:0DT'],
    ['0DTJ4ZZ', 'ICD10PCS:0DTJ4ZZ'],
    ['0DT.J4ZZ', 'ICD10PCS:0DTJ4ZZ'],
  ])('keeps %j, which is not in ICD-9-CM form, resolving as %s', async (raw, expected) => {
    const svc = await ensureBundledIndex();
    expect(outcomeOf(svc.getByCode(raw))).toBe(expected);
  });

  /** The issues' values: external causes (#71) and procedure categories (#74). */
  const VALUES = [
    'E880.9',
    ' e880.9 ',
    'E888.9',
    'E010.0',
    'E849.0',
    '00.1',
    '01.2',
    '30.2',
    '01.8',
  ];

  it.each(VALUES)('misses %j on check_code, with and without system', async (raw) => {
    const code = raw.trim();
    for (const system of SYSTEMS) {
      const args = { code: raw, ...(system && { system }) };
      const error = await errorOf(checkCodeTool, args);
      expect(error?.data?.reason, JSON.stringify(args)).toBe('unknown_code');
      expect(error?.message, JSON.stringify(args)).toBe(
        system
          ? `${SYSTEM_LEAD[system](code)} in the bundled release. ${ICD9_SENTENCE}`
          : `${NO_SHAPE(code)} ${ICD9_SENTENCE}`,
      );
    }
  });

  it.each(VALUES)('misses %j on get_code, alone and beside a code that resolves', async (raw) => {
    const code = raw.trim();
    for (const system of SYSTEMS) {
      const args = { codes: [raw], ...(system && { system }) };
      const error = await errorOf(getCodeTool, args);
      expect(error?.data?.reason, JSON.stringify(args)).toBe('no_codes_found');
      expect(error?.message, JSON.stringify(args)).toContain(
        `Values in ICD-9-CM form with no match: "${code}". ${ICD9_SENTENCE}`,
      );
      expect(error?.message, JSON.stringify(args)).not.toContain('another bundled system');
    }
    for (const system of [undefined, 'ICD10CM'] as const) {
      const out = await getCodeTool.handler(
        getCodeTool.input.parse({ codes: [raw, 'E11.9'], ...(system && { system }) }),
        createMockContext({ errors: getCodeTool.errors }),
      );
      expect(out.found.map((entry) => entry.code)).toEqual(['E11.9']);
      expect(out.notFound).toEqual([
        {
          code: raw,
          reason: `"${raw}" is not present in any bundled code system, and matches no bundled code shape. ${ICD9_SENTENCE}`,
        },
      ]);
    }
  });

  it.each(VALUES)('misses %j on every map_codes direction that reads a code', async (raw) => {
    const message = `No bundled code matches "${raw.trim()}". ${ICD9_SENTENCE}`;
    for (const system of SYSTEMS) {
      for (const direction of ['parents', 'children']) {
        const args = { from: raw, direction, ...(system && { system }) };
        const error = await errorOf(mapCodesTool, args);
        expect(error?.data?.reason, JSON.stringify(args)).toBe('no_mapping');
        expect(error?.message, JSON.stringify(args)).toBe(message);
      }
    }
    for (const direction of [
      'rxcui_to_ndc',
      'rxcui_to_ingredients',
      'rxcui_to_brands',
      'rxcui_to_classes',
    ]) {
      for (const system of [undefined, 'RXNORM'] as const) {
        const args = { from: raw, direction, ...(system && { system }) };
        const error = await errorOf(mapCodesTool, args);
        expect(error?.data?.reason, JSON.stringify(args)).toBe('no_mapping');
        expect(error?.message, JSON.stringify(args)).toBe(message);
      }
    }
  });

  it.each([
    ['ICD10CM', 'E880.9', 'ICD-10-CM'],
    ['HCPCS', 'E010.0', 'HCPCS Level II'],
    ['ICD10PCS', '00.1', 'ICD-10-PCS'],
  ])('fails a %s browse of %j as unknown_node with the sentence', async (system, node, label) => {
    const error = await errorOf(browseHierarchyTool, { system, node });
    expect(error?.data?.reason).toBe('unknown_node');
    expect(error?.message).toBe(
      `No ${label} code matches "${node}" in the bundled release. ${ICD9_SENTENCE}`,
    );
  });

  describe('every single-dot spelling of every bundled code', () => {
    /**
     * Where ICD-9-CM writes the dot in a bundled code's characters, stated from the
     * rule itself rather than read off isIcd9cmForm: after the fourth character of an
     * E code whose stem is in E000–E030 or E800–E999, after the second of a
     * three-digit row, and nowhere (-1) in any other code.
     */
    const icd9DotAt = (code: string): number => {
      if (/^\d{3}$/.test(code)) return 2;
      const stem = /^E(\d{3})\d$/.exec(code)?.[1];
      return stem !== undefined && (Number(stem) <= 30 || Number(stem) >= 800) ? 4 : -1;
    };
    const dotted = (code: string, at: number) => `${code.slice(0, at)}.${code.slice(at)}`;

    /** Each spelling isIcd9cmForm reads as ICD-9-CM, with the bundled row it spells. */
    const icd9: { code: string; spelling: string; system: SystemId }[] = [];
    /** The same, derived from {@link icd9DotAt}. */
    const expected: string[] = [];
    /** Every five-character E code and three-digit row: the codes those spellings come from. */
    const neighbours: { code: string; system: SystemId }[] = [];
    let spellings = 0;

    beforeAll(async () => {
      const rows = await bundledRows<{ code: string; system: SystemId }>(
        "SELECT system, code FROM codes WHERE system != 'RXNORM' ORDER BY system, code",
      );
      for (const row of rows) {
        if (/^E\d{4}$|^\d{3}$/.test(row.code)) neighbours.push(row);
        if (icd9DotAt(row.code) >= 0) expected.push(dotted(row.code, icd9DotAt(row.code)));
        for (let i = 0; i <= row.code.length; i++) {
          const spelling = dotted(row.code, i);
          spellings++;
          if (isIcd9cmForm(spelling)) icd9.push({ ...row, spelling });
        }
      }
    });

    it('holds 175 external-cause and 52 procedure spellings in ICD-9-CM form, and no other', () => {
      // RxNorm is left out: no RXCUI is reachable with a dot between its digits (#69).
      expect(spellings).toBe(1_393_080);
      expect(icd9.map((e) => e.spelling)).toEqual(expected);
      const tally = (entries: typeof icd9) =>
        Object.fromEntries(
          ['ICD10CM', 'ICD10PCS', 'HCPCS']
            .map((sys) => [sys, entries.filter((e) => e.system === sys).length])
            .filter(([, n]) => n !== 0),
        );
      expect(tally(icd9.filter((e) => e.spelling.startsWith('E')))).toEqual({
        ICD10CM: 59,
        HCPCS: 116,
      });
      expect(tally(icd9.filter((e) => !e.spelling.startsWith('E')))).toEqual({ ICD10PCS: 52 });
      // No spelling names two rows.
      expect(new Set(icd9.map((e) => e.spelling)).size).toBe(227);
    });

    it('resolves each one nowhere, with or without system, though its row still resolves', async () => {
      const svc = await ensureBundledIndex();
      for (const { code, spelling, system } of icd9) {
        expect(outcomeOf(svc.getByCode(code, system)), code).toBe(`${system}:${code}`);
        expect(svc.systemsHolding(spelling), spelling).toEqual([]);
        expect(svc.getByCode(spelling), spelling).toEqual({ kind: 'not_found' });
        expect(svc.getByCode(spelling, system), spelling).toEqual({ kind: 'not_found' });
        const checked = svc.checkCode(spelling);
        expect(checked.kind === 'resolved' && checked.result.whyNot, spelling).toBe(
          `${NO_SHAPE(spelling)} ${ICD9_SENTENCE}`,
        );
        expect(svc.browse(system, spelling, { offset: 0, limit: 1 }), spelling).toEqual({
          kind: 'unknown_node',
          reason: `${SYSTEM_LEAD[system](spelling)} in the bundled release. ${ICD9_SENTENCE}`,
        });
      }
    });

    it('keeps every other spelling of those codes resolving as the code undotted', async () => {
      const svc = await ensureBundledIndex();
      let kept = 0;
      for (const { code } of neighbours) {
        const undotted = svc.getByCode(code);
        for (let i = 0; i <= code.length; i++) {
          if (i === icd9DotAt(code)) continue;
          const spelling = dotted(code, i);
          kept++;
          // The display form names ICD-10-CM among holders (#61); nothing else moves.
          const display =
            i === 3 &&
            code.length > 3 &&
            undotted.kind === 'ambiguous' &&
            undotted.systems.includes('ICD10CM');
          expect(outcomeOf(svc.getByCode(spelling)), spelling).toBe(
            display
              ? `ICD10CM:${code}+${undotted.systems.filter((sys) => sys !== 'ICD10CM').join('/')}`
              : outcomeOf(undotted),
          );
        }
      }
      // 1,090 codes — the five-character E codes and three-digit rows — at every dot
      // position, less the 227 above.
      expect(kept).toBe(6_209);
    });
  });
});

// https://github.com/cyanheads/medical-codes-mcp-server/issues/73
describe('ICD-10-PCS section values passed back as codes against the shipped corpus', () => {
  it('words every section medcode_browse_hierarchy lists as a section on check_code', async () => {
    const browsed = await browseHierarchyTool.handler(
      browseHierarchyTool.input.parse({ system: 'ICD10PCS' }),
      createMockContext({ errors: browseHierarchyTool.errors }),
    );
    expect(browsed.axes).toHaveLength(17);
    for (const { value, meaning } of browsed.axes) {
      const error = await errorOf(checkCodeTool, { code: value, system: 'ICD10PCS' });
      expect(error?.data?.reason, value).toBe('unknown_code');
      expect(error?.message, value).toContain(
        `"${value}" is the ICD-10-PCS section "${meaning}", not a code.`,
      );
      expect(error?.message, value).toContain('medcode_browse_hierarchy');
      expect(error?.message, value).not.toContain('CPT');
    }
  });

  it('names a numeric section and a letter section on every tool that words the miss', async () => {
    const zero =
      'No ICD-10-PCS code matches "0" in the bundled release. "0" is the ICD-10-PCS section "Medical and Surgical", not a code.';
    expect((await errorOf(checkCodeTool, { code: '0', system: 'ICD10PCS' }))?.message).toContain(
      zero,
    );
    expect(
      (await errorOf(mapCodesTool, { from: '0', direction: 'parents', system: 'ICD10PCS' }))
        ?.message,
    ).toContain(zero);
    const decoded = await errorOf(getCodeTool, { codes: ['0'], system: 'ICD10PCS' });
    expect(decoded?.message).toContain(
      'ICD-10-PCS sections, not codes: "0" (Medical and Surgical).',
    );
    expect(decoded?.message).not.toContain('CPT');

    // B is also the HCPCS Level II bucket for enteral and parenteral therapy: both are named.
    const imaging = await errorOf(checkCodeTool, { code: 'B', system: 'ICD10PCS' });
    expect(imaging?.message).toContain('it is a code in HCPCS Level II');
    expect(imaging?.message).toContain('"B" is the ICD-10-PCS section "Imaging", not a code.');
  });
});

describe('decode batches and HCPCS dates', () => {
  it('decodes 50 categories with hierarchy in a single response', async () => {
    const codes = (
      await bundledRows<{ code: string }>(
        `SELECT code FROM codes WHERE system = 'ICD10CM' AND length(code) = 3
       AND code BETWEEN 'A00' AND 'A58' ORDER BY code`,
      )
    ).map(({ code }) => code);
    expect(codes).toHaveLength(50);
    const reply = await getCodePage({ codes, system: 'ICD10CM', includeHierarchy: true });
    expect(reply.found.map((entry) => entry.code)).toEqual(codes);
    expect(reply.notFound).toEqual([]);
    expect(reply.structured).not.toHaveProperty('deferred');
    expect(reply.text).not.toContain('### Deferred');
    expect(reply.text.match(/^## /gm)).toHaveLength(50);
  });

  it('relays the same dates on HCPCS children through decode, browse and map', async () => {
    const hierarchy = await getCodePage({ codes: ['J'], system: 'HCPCS', includeHierarchy: true });
    expect(hierarchy.found).toMatchObject([
      {
        code: 'J',
        parent: null,
        addedDate: null,
        lastValidDate: null,
        children: expect.arrayContaining([
          expect.objectContaining({ code: 'J0120', addedDate: '1986-01-01', lastValidDate: null }),
        ]),
      },
    ]);
    expect(hierarchy.text).toMatch(/J0120.*addedDate: 1986-01-01.*lastValidDate: n\/a/);
    const child = await getCodePage({ codes: ['J0120'], system: 'HCPCS', includeHierarchy: true });
    expect(child.found).toMatchObject([{ code: 'J0120', parent: 'J', children: [] }]);

    const browse = await runToolContract(browseHierarchyTool, { system: 'HCPCS', node: 'J' });
    const map = await runToolContract(mapCodesTool, {
      system: 'HCPCS',
      from: 'J',
      direction: 'children',
    });
    for (const response of [browse, map]) {
      expect(response.isError).toBeFalsy();
      const { codes, hits } = response.structuredContent as {
        codes?: Record<string, unknown>[];
        hits?: Record<string, unknown>[];
      };
      const row = (codes ?? hits)?.find((r) => (r.code ?? r.value) === 'J0120');
      expect(row).toMatchObject({
        billable: true,
        header: false,
        addedDate: '1986-01-01',
        lastValidDate: null,
      });
      expect(allText(response)).toMatch(/J0120.*addedDate: 1986-01-01.*lastValidDate: n\/a/);
    }
  });

  it('relays CMS added and last-valid dates through get, search, and check', async () => {
    const get = await getCodePage({ codes: ['Q5131', 'G0556', 'G47.33'] });
    expect(get.found).toMatchObject([
      { code: 'Q5131', addedDate: '2023-07-01', lastValidDate: '2024-12-31' },
      { code: 'G0556', addedDate: '2025-01-01', lastValidDate: null },
      { code: 'G47.33', addedDate: null, lastValidDate: null },
    ]);
    expect(get.text).toContain('2023-07-01');
    expect(get.text).toContain('2024-12-31');

    const search = await runToolContract(searchCodesTool, {
      query: 'biosimilar',
      system: 'HCPCS',
      limit: 50,
    });
    expect(search.isError).toBeFalsy();
    expect(searchCodesTool.output.parse(search.structuredContent).codes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'Q5131',
          addedDate: '2023-07-01',
          lastValidDate: '2024-12-31',
        }),
      ]),
    );
    expect(search.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringMatching(/Q5131.*2023-07-01.*2024-12-31/) }),
      ]),
    );

    const check = await runToolContract(checkCodeTool, { code: 'Q5131' });
    expect(check.structuredContent).toMatchObject({
      status: 'terminated',
      billable: false,
      lastValidDate: '2024-12-31',
      whyNot:
        'Code terminated — its last valid date was 2024-12-31; no longer valid for current claims.',
    });
    expect(check.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('**lastValidDate:** 2024-12-31') }),
      ]),
    );
  });
});

describe('get_code heavy batches against the shipped index', () => {
  /** The codes a query selects, one per row, in the order it returns them. */
  async function select(sql: string): Promise<string[]> {
    return (await bundledRows<{ code: string }>(sql)).map((row) => row.code);
  }

  async function expectBatchMatches(args: GetCodeArgs, anchor: string): Promise<void> {
    const batch = await getCodePage(args);
    const reference = await getCodeIndividually(args, anchor);
    expect(batch.found).toEqual(reference.found);
    expect(batch.notFound).toEqual(reference.notFound);
    expect(batch.text.match(/^## /gm)).toHaveLength(reference.found.length);
  }

  it('decodes the 50 ICD-10-CM codes with the most children, with their hierarchy', async () => {
    const codes = await select(
      `SELECT p.code AS code FROM codes p JOIN codes c ON c.system = p.system AND c.parent = p.code
       WHERE p.system = 'ICD10CM' GROUP BY p.code ORDER BY COUNT(*) DESC, p.code LIMIT 50`,
    );
    expect(codes).toHaveLength(50);
    await expectBatchMatches(
      { codes: codes.map((code) => displayCode('ICD10CM', code)), includeHierarchy: true },
      'E11.9',
    );
  });

  it('decodes all 17 HCPCS letter ranges and the modifier bucket, with their hierarchy', async () => {
    const codes = await select(
      `SELECT code FROM codes WHERE system = 'HCPCS' AND header = 1 ORDER BY code`,
    );
    expect(codes).toHaveLength(18);
    expect(codes).toContain('MODIFIER');
    await expectBatchMatches({ codes, system: 'HCPCS', includeHierarchy: true }, 'J0120');
  });

  it('decodes the 50 heaviest ICD-10-PCS table rows, with the complete codes under each', async () => {
    const codes = await select(
      `SELECT substr(code, 1, 3) AS code FROM codes WHERE system = 'ICD10PCS' AND length(code) = 7
       GROUP BY substr(code, 1, 3) ORDER BY SUM(length(long_desc)) DESC, code LIMIT 50`,
    );
    expect(codes).toHaveLength(50);
    await expectBatchMatches({ codes, system: 'ICD10PCS', includeHierarchy: true }, '0DTJ4ZZ');
  });

  it('decodes the 50 longest HCPCS descriptors without hierarchy', async () => {
    const codes = await select(
      `SELECT code FROM codes WHERE system = 'HCPCS' ORDER BY length(long_desc) DESC, code LIMIT 50`,
    );
    await expectBatchMatches({ codes, system: 'HCPCS' }, 'J0120');
  });

  it('decodes a mixed auto-detected batch of buckets, misses, NDCs, and duplicates', async () => {
    const codes = Array.from(
      { length: 50 },
      (_, i) => ['G', 'J', 'A0100', 'S72.456', '0SG', '99999-8888-77', 'G0556', 'E11'][i % 8]!,
    );
    await expectBatchMatches({ codes, includeHierarchy: true }, 'E11.9');
  });

  it.each(['ICD10CM', 'ICD10PCS'] as const)(
    'returns 50 plain %s code rows in one call',
    async (system) => {
      const codes = (
        await select(`SELECT code FROM codes WHERE system = '${system}' ORDER BY code LIMIT 50`)
      ).map((code) => displayCode(system, code));
      expect(codes).toHaveLength(50);
      const batch = await getCodePage({ codes, system });
      expect(batch.found.map(({ code }) => code)).toEqual(codes);
      expect(batch.found.every(({ children }) => children === undefined)).toBe(true);
      expect(batch.text.match(/^## /gm)).toHaveLength(50);
    },
  );

  it('keeps a 200-child cap independently for each root', async () => {
    const config = getServerConfig();
    const cap = config.maxResults;
    config.maxResults = 200;
    try {
      const batch = await getCodePage({
        codes: ['G', 'J'],
        system: 'HCPCS',
        includeHierarchy: true,
      });
      expect(batch.found.map(({ code, children }) => [code, children?.length])).toEqual([
        ['G', 200],
        ['J', 200],
      ]);
      expect(batch.found).toMatchObject([{ childrenTruncated: true }, { childrenTruncated: true }]);
      expect(batch.text.match(/More children exist beyond those shown/g)).toHaveLength(2);
    } finally {
      config.maxResults = cap;
    }
  });
});
describe('the caller-value echo bound against the shipped index', () => {
  const q = (count: number) => 'q'.repeat(count);
  const spaces = (count: number) => ' '.repeat(count);
  /** A value no code could be: 10,000 characters of one letter. */
  const Q = q(10_000);
  /** How every reply echoes {@link Q}: its first 64 characters, then `…`. */
  const CUT = `${q(64)}…`;
  const DIRECTIONS = [
    'parents',
    'children',
    'name_to_rxcui',
    'ndc_to_rxcui',
    'rxcui_to_ndc',
    'rxcui_to_ingredients',
    'rxcui_to_brands',
    'rxcui_to_classes',
    'class_to_rxcuis',
  ] satisfies MapDirection[];

  /** What a client receives: the serialized structuredContent and the content[] text. */
  interface Surfaces {
    structured: Record<string, unknown>;
    text: string;
  }
  interface Reply extends Surfaces {
    error: { data?: { reason?: string } } | undefined;
  }

  /** One call as a client makes it, including values the schema type does not name. */
  async function reply(tool: unknown, args: Record<string, unknown>): Promise<Reply> {
    const result = await runToolContract(tool as typeof checkCodeTool, args as never);
    const structured = (result.structuredContent ?? {}) as Record<string, unknown>;
    return {
      structured,
      text: (result.content as { text?: string }[]).map((block) => block.text ?? '').join(''),
      error: result.isError ? (structured.error as Reply['error']) : undefined,
    };
  }

  /** Neither surface carries more than 64 characters of `value`, content[] as a client reads it. */
  function expectBounded(r: Surfaces, value: string): void {
    const { text, json } = echoSurfaces(r.structured, r.text);
    expect(carriesPast64(text, value), 'content[]').toBe(false);
    expect(carriesPast64(json, value), 'structuredContent').toBe(false);
  }

  it('answers a full batch with bounded echoes in either request order', async () => {
    const many = Array.from({ length: 49 }, () => Q);
    for (const codes of [
      ['E11.9', ...many],
      [...many, 'E11.9'],
    ]) {
      const batch = await getCodePage({ codes });
      expectBounded(batch, Q);
      expect(batch.found.map((found) => found.code)).toEqual(['E11.9']);
      expect(batch.notFound.map((miss) => miss.code)).toEqual(many.map(() => CUT));
    }
  });

  it('resolves a padded HCPCS code in the same batch as bulky hierarchy and a bounded miss', async () => {
    const padded = `${spaces(100)}J0120${spaces(100)}`;
    const batch = await getCodePage({
      codes: ['G', 'J', Q, padded],
      system: 'HCPCS',
      includeHierarchy: true,
    });
    expect(batch.found.map(({ code }) => code)).toEqual(['G', 'J', 'J0120']);
    expect(batch.notFound.map(({ code }) => code)).toEqual([CUT]);
    expectBounded(batch, Q);
    expectBounded(batch, padded);
  });

  const OVERLONG_CALLS: [string, unknown, Record<string, unknown>][] = [
    ['medcode_check_code', checkCodeTool, { code: Q }],
    // A bare integer that resolves nowhere is named in no_codes_found's own message.
    [
      'medcode_get_code with nothing resolving',
      getCodeTool,
      { codes: [Q, ` ${'7'.repeat(10_000)} `] },
    ],
    ...DIRECTIONS.map((direction): [string, unknown, Record<string, unknown>] => [
      `medcode_map_codes ${direction}`,
      mapCodesTool,
      { from: Q, direction },
    ]),
    ...['ICD10CM', 'ICD10PCS', 'HCPCS', 'RXNORM'].map(
      (system): [string, unknown, Record<string, unknown>] => [
        `medcode_browse_hierarchy ${system}`,
        browseHierarchyTool,
        { system, node: Q },
      ],
    ),
    ['medcode_search_codes query', searchCodesTool, { query: Q }],
    ['medcode_search_codes chapter', searchCodesTool, { query: 'diabetes', chapter: Q }],
  ];

  it.each(OVERLONG_CALLS)(
    '%s carries at most 64 characters of a 10,000-character value',
    async (_name, tool, args) => {
      const r = await reply(tool, args);
      const sent = Object.values(args)
        .flat()
        .filter((value): value is string => typeof value === 'string');
      for (const value of sent.filter((value) => value.trim().length > 64)) {
        expectBounded(r, value);
        // A chapter is upper-cased before it is echoed.
        expectBounded(r, value.toUpperCase());
      }
    },
  );

  it('looks a 10,000-character query up whole and cuts a 10,000-character chapter', async () => {
    const query = await reply(searchCodesTool, { query: Q });
    expect(query.structured.effectiveQuery).toBe(Q);
    const chapter = await reply(searchCodesTool, { query: 'diabetes', chapter: Q });
    expect((chapter.structured.appliedFilters as { chapter: string | null }).chapter).toBe(
      `${'Q'.repeat(64)}…`,
    );
  });

  it('still resolves E11.9 padded with 10,000 spaces on each side', async () => {
    const r = await reply(checkCodeTool, { code: `${spaces(10_000)}E11.9${spaces(10_000)}` });
    expect(r.error).toBeUndefined();
    expect(r.structured).toMatchObject({
      system: 'ICD10CM',
      code: 'E11.9',
      status: 'valid_billable',
    });
    expectBounded(r, spaces(10_000));
  });

  it('still decodes and crosswalks the package NDC 0002-3227-30', async () => {
    const rxcuis = (
      await bundledRows<{ rxcui: string }>(
        'SELECT rxcui FROM ndc_map WHERE ndc = ? ORDER BY rxcui',
        '00002322730',
      )
    ).map((row) => row.rxcui);
    expect(rxcuis.length).toBeGreaterThan(0);
    const decoded = await getCodePage({ codes: ['0002-3227-30'] });
    expect(decoded.found.map((f) => f.code).sort()).toEqual(rxcuis);
    const mapped = await reply(mapCodesTool, { from: '0002-3227-30', direction: 'ndc_to_rxcui' });
    expect(mapped.error).toBeUndefined();
    expect((mapped.structured.hits as { value: string }[]).map((hit) => hit.value).sort()).toEqual(
      rxcuis,
    );
  });

  /** The RxNorm name of 2686978, longer than the bound, read from the shipped index. */
  async function longName(): Promise<string> {
    const [row] = await bundledRows<{ name: string }>(
      `SELECT long_desc AS name FROM codes WHERE system = 'RXNORM' AND code = '2686978'`,
    );
    const name = row?.name ?? '';
    expect([...name].length).toBeGreaterThan(64);
    return name;
  }

  it('still maps the whole RxNorm name of 2686978 to it', async () => {
    const r = await reply(mapCodesTool, {
      from: await longName(),
      direction: 'name_to_rxcui',
      limit: 200,
    });
    expect(r.error).toBeUndefined();
    expect((r.structured.hits as { value: string }[]).map((hit) => hit.value)).toContain('2686978');
  });

  it('cuts that name in the notice of a page past the end', async () => {
    const name = await longName();
    const pastEnd = Buffer.from(JSON.stringify({ offset: 999_999, limit: 2 })).toString(
      'base64url',
    );
    const page = await reply(mapCodesTool, {
      from: name,
      direction: 'name_to_rxcui',
      limit: 2,
      cursor: pastEnd,
    });
    expect(page.error).toBeUndefined();
    expect(page.structured.hits).toEqual([]);
    const { notice } = page.structured;
    expect(typeof notice).toBe('string');
    expect(carriesPast64(String(notice), name)).toBe(false);
    const quoted = page.text
      .split('\n')
      .filter((line) => line.startsWith('>'))
      .join('\n');
    expect(quoted).not.toBe('');
    expect(carriesPast64(readCommonMark(quoted), name)).toBe(false);
  });

  it('still finds G0556 by its whole description', async () => {
    const [row] = await bundledRows<{ description: string }>(
      `SELECT long_desc AS description FROM codes WHERE system = 'HCPCS' AND code = 'G0556'`,
    );
    const description = row?.description ?? '';
    expect([...description].length).toBeGreaterThan(64);
    const r = await reply(searchCodesTool, { query: description, limit: 200 });
    expect(r.error).toBeUndefined();
    expect((r.structured.codes as { code: string }[]).map((c) => c.code)).toContain('G0556');
    expect(r.structured.effectiveQuery).toBe(description.trim());
  });

  it('no longer resolves E11.9 written with 10,000 dots, which is past the bound once trimmed', async () => {
    const dotted = `E${'.'.repeat(10_000)}11.9`;
    const checked = await reply(checkCodeTool, { code: dotted });
    expect(checked.error?.data?.reason).toBe('unknown_code');
    expectBounded(checked, dotted);
    const mapped = await reply(mapCodesTool, { from: dotted, direction: 'parents' });
    expect(mapped.error?.data?.reason).toBe('no_mapping');
    expectBounded(mapped, dotted);
    const decoded = await getCodePage({ codes: ['E11.9', dotted] });
    expect(decoded.found.map((f) => f.code)).toEqual(['E11.9']);
    expect(decoded.notFound.map((n) => n.code)).toEqual([`E${'.'.repeat(63)}…`]);
    expectBounded(decoded, dotted);
  });
});

describe('rebuilt bundled-index regressions (#117, #118, #120, #121)', () => {
  function flatText(res: Awaited<ReturnType<typeof runToolContract>>): string {
    return readCommonMark(allText(res));
  }

  it('indexes all 3,421 CMS ICD-10-PCS Deleted rows including NoPCS and absent equivalents (#117)', async () => {
    const [counts] = await bundledRows<{
      total: number;
      distinct_codes: number;
      nopcs: number;
    }>(
      `SELECT COUNT(*) AS total, COUNT(DISTINCT code) AS distinct_codes,
              SUM(CASE WHEN target = '' THEN 1 ELSE 0 END) AS nopcs
       FROM icd_conversion WHERE system = 'ICD10PCS'`,
    );
    expect(counts).toEqual({ total: 3421, distinct_codes: 3252, nopcs: 252 });

    const cases = [
      ['X2KB317', '2026-10-01 by 031B3ZF.', ['031B3ZF']],
      ['03700Z6', '2019-10-01 by 03700ZZ.', ['03700ZZ']],
      ['0H0TX7Z', '2019-10-01 with no ICD-10-PCS equivalent', undefined],
      ['30230Y0', '2021-10-01 by 30233Y0.', ['30233Y0']],
      ['0RG60A1', '2017-10-01 by 0RG60AJ.', ['0RG60AJ']],
      ['DDY0KZZ', '2022-10-01 by 0D550Z3, 0D553Z3, 0D554Z3.', ['0D550Z3', '0D553Z3', '0D554Z3']],
      ['30250Y0', '2019-10-01 by 30230Y0 (absent from the bundled release).', ['30230Y0']],
    ] as const;

    for (const [code, snippet, replacedBy] of cases) {
      const check = await runToolContract(checkCodeTool, { code });
      const sc = check.structuredContent as {
        status: string;
        billable: boolean | null;
        lastValidDate: string | null;
        whyNot: string;
        replacedBy?: string[];
      };
      expect(sc).toMatchObject({ status: 'terminated', billable: false, lastValidDate: null });
      expect(sc.whyNot).toContain(snippet);
      if (replacedBy) {
        expect(sc.replacedBy).toEqual([...replacedBy]);
      } else {
        expect('replacedBy' in sc).toBe(false);
        expect(flatText(check)).not.toContain('Replaced by:');
      }
      expect(flatText(check)).toContain(sc.whyNot);

      const mixed = await runToolContract(getCodeTool, { codes: ['E11.9', code] });
      const { notFound } = mixed.structuredContent as {
        notFound: { reason: string; replacedBy?: string[] }[];
      };
      expect(notFound[0]?.reason).toBe(sc.whyNot);
      expect(notFound[0]?.replacedBy).toEqual(replacedBy ? [...replacedBy] : undefined);
      expect(flatText(mixed)).toContain(sc.whyNot);

      const map = await runToolContract(mapCodesTool, { from: code, direction: 'parents' });
      const { error } = map.structuredContent as {
        error: { message: string; data: { reason: string; recovery: { hint: string } } };
      };
      expect(error.data.reason).toBe('no_mapping');
      expect(error.message).toContain(sc.whyNot);
      if (!replacedBy) {
        expect(error.data.recovery.hint).toContain('medcode_search_codes');
        expect(error.data.recovery.hint).toContain('ICD10PCS');
      }
      expect(flatText(map)).toContain(sc.whyNot);
    }
  });

  it('carries full FY2017+ ICD-10 addedDate coverage and DB-driven missing-date notices (#118)', async () => {
    const dateCounts = await bundledRows<{
      system: string;
      eff: number;
      term: number;
    }>(
      `SELECT system,
              SUM(CASE WHEN effective IS NOT NULL THEN 1 ELSE 0 END) AS eff,
              SUM(CASE WHEN terminated IS NOT NULL THEN 1 ELSE 0 END) AS term
       FROM codes GROUP BY system ORDER BY system`,
    );
    expect(dateCounts).toEqual([
      { system: 'HCPCS', eff: 9318, term: 1383 },
      { system: 'ICD10CM', eff: 6074, term: 0 },
      { system: 'ICD10PCS', eff: 8581, term: 0 },
      { system: 'RXNORM', eff: 0, term: 0 },
    ]);

    const cm = await runToolContract(searchCodesTool, {
      addedSince: '2026-10-01',
      system: 'ICD10CM',
      limit: 200,
    });
    const cmData = cm.structuredContent as {
      codes: { code: string; addedDate: string | null }[];
      truncated: boolean;
      notice?: string;
    };
    expect(cmData.codes).toHaveLength(192);
    expect(cmData.truncated).toBe(false);
    expect(cmData.notice).toBeUndefined();
    expect(cmData.codes.filter((c) => c.addedDate === '2026-10-01')).toHaveLength(190);
    expect(cmData.codes.filter((c) => c.addedDate === '2027-04-01').map((c) => c.code)).toEqual([
      'L30.81',
      'L30.89',
    ]);

    const pcs = await runToolContract(searchCodesTool, {
      addedSince: '2026-10-01',
      system: 'ICD10PCS',
      limit: 200,
    });
    const pcsData = pcs.structuredContent as {
      codes: { code: string; addedDate: string | null }[];
      truncated: boolean;
      notice?: string;
    };
    expect(pcsData.codes).toHaveLength(196);
    expect(pcsData.truncated).toBe(false);
    expect(pcsData.notice).toBeUndefined();
    expect(pcsData.codes.filter((c) => c.addedDate === '2026-10-01')).toHaveLength(103);
    expect(pcsData.codes.filter((c) => c.addedDate === '2027-04-01')).toHaveLength(93);

    // Dated CM headers keep valid_header and billable: false; L30.8 keeps addedDate: null.
    for (const headerCode of ['E78.01', 'F50.81']) {
      const checked = await runToolContract(checkCodeTool, { code: headerCode });
      expect(checked.structuredContent).toMatchObject({
        system: 'ICD10CM',
        code: headerCode,
        status: 'valid_header',
        billable: false,
      });
    }
    const decoded = await getCodePage({ codes: ['E78.01', 'F50.81', 'L30.8'] });
    expect(decoded.found).toMatchObject([
      { code: 'E78.01', billable: false, header: true, addedDate: '2016-10-01' },
      { code: 'F50.81', billable: false, header: true, addedDate: '2016-10-01' },
      { code: 'L30.8', addedDate: null },
    ]);

    const noticeCases = [
      [
        { endedSince: '2026-10-01', system: 'ICD10CM' },
        0,
        'ICD-10-CM codes do not carry termination dates (lastValidDate) in this index, so endedSince excludes every ICD10CM code. Drop endedSince to search ICD10CM.',
      ],
      [
        { addedSince: '2026-10-01', system: 'RXNORM' },
        0,
        'RxNorm concepts do not carry addition dates (addedDate) in this index, so addedSince excludes every RXNORM concept. Drop addedSince to search RXNORM.',
      ],
      [
        { addedSince: '2026-10-01', system: 'RXNORM', billableOnly: true },
        0,
        'RxNorm has no billing concept and does not carry addition dates (addedDate) in this index, so billableOnly and addedSince exclude every RXNORM concept. Drop billableOnly and addedSince to search RXNORM.',
      ],
      [
        { endedSince: '2026-10-01', limit: 5 },
        5,
        'ICD-10-CM, ICD-10-PCS and RxNorm do not carry termination dates (lastValidDate) in this index and are excluded by endedSince.',
      ],
      [
        { addedSince: '2026-10-01', limit: 5 },
        5,
        'RxNorm does not carry addition dates (addedDate) in this index and is excluded by addedSince.',
      ],
      [
        { addedSince: '2026-10-01', endedSince: '2026-10-01', limit: 5 },
        3,
        'ICD-10-CM and ICD-10-PCS do not carry termination dates (lastValidDate) in this index and are excluded by endedSince; RxNorm carries neither addition dates (addedDate) nor termination dates and is excluded by addedSince and endedSince.',
      ],
      [
        { query: 'metformin', addedSince: '2026-10-01' },
        0,
        'No codes matched "metformin". Broaden the terms, drop the filters, or try clinical synonyms. RxNorm does not carry addition dates (addedDate) in this index and is excluded by addedSince.',
      ],
    ] as const;

    for (const [args, expectedCount, expectedNotice] of noticeCases) {
      const res = await runToolContract(searchCodesTool, args as never);
      const sc = res.structuredContent as { codes: unknown[]; notice?: string };
      expect(sc.codes).toHaveLength(expectedCount);
      expect(sc.notice).toBe(expectedNotice);
      expect(flatText(res)).toContain(expectedNotice);
    }
  });

  it('routes two-digit CPT modifiers and explicit-system numeric misses cleanly on the real DB (#120)', async () => {
    for (const args of [{ code: '59', system: 'HCPCS' }, { code: '25' }] as const) {
      const res = await runToolContract(checkCodeTool, args as never);
      const { error } = res.structuredContent as { error: { message: string } };
      expect(error.message).toMatch(/CPT modifier/i);
      expect(error.message).toMatch(/HCPCS Level II modifiers.*letter/i);
      expect(error.message).not.toMatch(/RXCUI|RxNorm/);
      expect(flatText(res)).toContain(error.message);
    }

    const cmMiss = await runToolContract(checkCodeTool, { code: '4280', system: 'ICD10CM' });
    const cmErr = (cmMiss.structuredContent as { error: { message: string } }).error.message;
    expect(cmErr).not.toMatch(/current RxNorm|RXCUI|CPT/);
    expect(flatText(cmMiss)).toContain(cmErr);

    const rxMiss = await runToolContract(checkCodeTool, { code: '25', system: 'RXNORM' });
    const rxErr = (rxMiss.structuredContent as { error: { message: string } }).error.message;
    expect(rxErr).toContain('current RxNorm');
    expect(rxErr).not.toContain('CPT');
    expect(flatText(rxMiss)).toContain(rxErr);
  });

  it('returns H54 WHO notes and visual impairment table rows while preserving H54.8, R40.2, and U09.9 (#121)', async () => {
    const res = await runToolContract(getCodeTool, {
      codes: ['H54', 'H54.0X33', 'H54.7', 'H54.8', 'R40.2', 'U09.9'],
      includeNotes: true,
    });
    const { found } = res.structuredContent as {
      found: { code: string; notes?: { from: string; text: string; type: string }[] }[];
    };
    const expectedH54Tail = [
      {
        type: 'note',
        from: 'H54',
        text: 'The table below gives a classification of severity of visual impairment recommended by a WHO Study Group on the Prevention of Blindness, Geneva, 6-10 November 1972.',
      },
      {
        type: 'note',
        from: 'H54',
        text: "The term 'low vision' in category H54 comprises categories 1 and 2 of the table, the term 'blindness' categories 3, 4 and 5, and the term 'unqualified visual loss' category 9.",
      },
      {
        type: 'note',
        from: 'H54',
        text: 'If the extent of the visual field is taken into account, patients with a field no greater than 10 but greater than 5 around central fixation should be placed in category 3 and patients with a field no greater than 5 around central fixation should be placed in category 4, even if the central acuity is not impaired.',
      },
      {
        type: 'note',
        from: 'H54',
        text: 'Category of visual impairment — Visual acuity with best possible correction (Maximum less than: / Minimum equal to or better than:)',
      },
      {
        type: 'note',
        from: 'H54',
        text: 'Category 1: 6/18 to 6/60; 3/10(0.3) to 1/10(0.1); 20/70 to 20/200',
      },
      {
        type: 'note',
        from: 'H54',
        text: 'Category 2: 6/60 to 3/60; 1/10(0.1) to 1/20(0.05); 20/200 to 20/400',
      },
      {
        type: 'note',
        from: 'H54',
        text: 'Category 3: 3/60 to 1/60(finger counting at one meter); 1/20(0.05) to 1/50(0.02); 20/400 to 5/300(20/1200)',
      },
      {
        type: 'note',
        from: 'H54',
        text: 'Category 4: 1/60(finger counting at one meter) to Light perception; 1/50(0.02); 5/300',
      },
      {
        type: 'note',
        from: 'H54',
        text: 'Category 5: No light perception',
      },
      {
        type: 'note',
        from: 'H54',
        text: 'Category 9: Undetermined or unspecified',
      },
    ];

    for (const idx of [0, 1, 2, 3]) {
      expect(found[idx]?.notes?.slice(-expectedH54Tail.length)).toEqual(expectedH54Tail);
    }
    expect(found[3]?.notes).toContainEqual({
      type: 'inclusionTerm',
      from: 'H54.8',
      text: 'Blindness NOS according to USA definition',
    });
    expect(found[3]?.notes).toContainEqual({
      type: 'excludes1',
      from: 'H54.8',
      text: 'legal blindness with specification of impairment level (H54.0-H54.7)',
    });
    expect(found[4]?.notes).toContainEqual(
      expect.objectContaining({
        type: 'note',
        from: 'R40.2',
        text: expect.stringContaining('One code from each subcategory'),
      }),
    );
    expect(found[5]?.notes).toContainEqual({
      type: 'note',
      from: 'U09.9',
      text: 'This code enables establishment of a link with COVID-19.',
    });

    const rendered = flatText(res);
    for (const entry of expectedH54Tail) {
      expect(rendered).toContain(`note (from H54): ${entry.text}`);
    }
  });
});
