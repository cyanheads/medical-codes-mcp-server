/** @fileoverview Code-shaped misses across check, decode and map, on an index without history. */
import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, expect, it, vi } from 'vitest';
import { checkCodeTool } from '@/mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { getCodeIndexService } from '@/services/code-index/code-index-service.js';
import { readCommonMark } from '../helpers/commonmark.ts';
import { ensureFixtureWithEmptyClassLayer, ensureIndex } from '../helpers/index-fixture.ts';
import { withIsolatedIndex } from '../helpers/isolated-index.ts';

function rendered(res: Awaited<ReturnType<typeof runToolContract>>): string {
  return readCommonMark(res.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
}

beforeAll(async () => {
  await ensureIndex();
});

it.each([
  ['00160', 'CPT'],
  ['99213.', 'CPT'],
  ['0512T', 'CPT'],
  ['0512T.', 'CPT'],
  ['0001u', 'CPT'],
  ['0001F', 'CPT'],
  ['0001F.', 'CPT'],
  ['0001M', 'CPT'],
  ['0001A', 'CPT'],
  ['D0120', 'CDT'],
  ['D0120.', 'CDT'],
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
    const text = rendered(res);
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
  expect(rendered(mixed)).toContain(note);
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

it('preserves RXNORM guidance on two-digit misses under explicit RXNORM and rxcui_to_*', async () => {
  for (const code of ['25', '70']) {
    const check = await runToolContract(checkCodeTool, { code, system: 'RXNORM' });
    const get = await runToolContract(getCodeTool, { codes: [code], system: 'RXNORM' });
    const map = await runToolContract(mapCodesTool, {
      from: code,
      direction: 'rxcui_to_ingredients',
    });
    for (const res of [check, get, map]) {
      const { error } = res.structuredContent as { error: { message: string } };
      expect(error.message).toContain('current RxNorm');
      expect(error.message).not.toContain('CPT');
      expect(rendered(res)).toContain(error.message);
    }
  }
});

it('groups trailing-dot five-digit CPT misses alongside bare five-digit misses in medcode_get_code', async () => {
  const dotted = await runToolContract(getCodeTool, { codes: ['99213.', '99214.'] });
  const dottedErr = (dotted.structuredContent as { error: { message: string } }).error.message;
  expect(dottedErr).toContain('Bare integers with no match: "99213.", "99214.".');
  expect(dottedErr.match(/CPT or HCPCS Level I/g)).toHaveLength(1);

  const mixed = await runToolContract(getCodeTool, { codes: ['99213', '99214.'] });
  const mixedErr = (mixed.structuredContent as { error: { message: string } }).error.message;
  expect(mixedErr).toContain('Bare integers with no match: "99213", "99214.".');
  expect(mixedErr.match(/CPT or HCPCS Level I/g)).toHaveLength(1);

  const partial = await runToolContract(getCodeTool, { codes: ['E11.9', '99213.'] });
  const { notFound } = partial.structuredContent as { notFound: { reason: string }[] };
  expect(notFound[0]?.reason).toContain('matched shape: RXNORM');
  expect(notFound[0]?.reason).toContain('CPT or HCPCS Level I');
});

it.each([
  ['59', 'HCPCS', 'No HCPCS Level II code matches "59" in the bundled release.', 'J0120'],
  ['59.', 'HCPCS', 'No HCPCS Level II code matches "59." in the bundled release.', 'J0120'],
  ['25', undefined, 'No bundled code matches "25".', 'E11.9'],
  ['25.', undefined, 'No bundled code matches "25.".', 'E11.9'],
  ['70', undefined, 'No bundled code matches "70".', 'E11.9'],
] as const)(
  'explains two-digit %s (system %s) as a possible CPT modifier across all tools and surfaces',
  async (code, system, lead, validSibling) => {
    const sysArg = system ? { system } : {};
    for (const hasRxNorm of [true, false]) {
      const spy = hasRxNorm
        ? null
        : vi.spyOn(getCodeIndexService(), 'hasRxNorm').mockReturnValue(false);
      try {
        const results = [
          await runToolContract(checkCodeTool, { code, ...sysArg }),
          await runToolContract(getCodeTool, { codes: [code], ...sysArg }),
          await runToolContract(mapCodesTool, { from: code, direction: 'parents', ...sysArg }),
          await runToolContract(mapCodesTool, { from: code, direction: 'children', ...sysArg }),
          await runToolContract(mapCodesTool, {
            from: code,
            direction: 'billable_descendants',
            ...sysArg,
          }),
        ];
        for (const [i, res] of results.entries()) {
          const { error } = res.structuredContent as {
            error: { message: string; data: { reason: string; recovery: { hint: string } } };
          };
          expect(error.data.reason).toBe(
            ['unknown_code', 'no_codes_found', 'no_mapping', 'no_mapping', 'no_mapping'][i],
          );
          expect(error.message).toContain(lead);
          expect(error.message).toMatch(/CPT modifier/i);
          expect(error.message).toMatch(/HCPCS Level II modifiers.*letter/i);
          expect(error.message).not.toMatch(/RXCUI|RxNorm|`/);
          expect(error.data.recovery.hint).toContain(
            'medcode_browse_hierarchy (system HCPCS, node MODIFIER)',
          );
          expect(error.data.recovery.hint).toContain(
            'medcode_search_codes (query, system HCPCS, chapter MODIFIER)',
          );
          expect(error.data.recovery.hint).not.toContain('`');
          const text = rendered(res);
          expect(text).toContain(error.message);
          expect(text).not.toMatch(/RXCUI|RxNorm/);
        }
        const mixed = await runToolContract(getCodeTool, {
          codes: [validSibling, code],
          ...sysArg,
        });
        const { notFound } = mixed.structuredContent as { notFound: { reason: string }[] };
        expect(notFound[0]?.reason).toContain(lead);
        expect(notFound[0]?.reason).toMatch(/CPT modifier/i);
        expect(notFound[0]?.reason).not.toMatch(/RXCUI|RxNorm/);
        expect(rendered(mixed)).toContain(notFound[0]?.reason ?? '');
      } finally {
        spy?.mockRestore();
      }
    }
  },
);

it.each([
  ['4280', 'ICD10CM', 'E11.9'],
  ['4280', 'ICD10PCS', '0DTJ4ZZ'],
  ['4280', 'HCPCS', 'J0120'],
  ['1991306', 'ICD10CM', 'E11.9'],
  ['1991306', 'ICD10PCS', '0DTJ4ZZ'],
  ['1991306', 'HCPCS', 'J0120'],
  ['59', 'ICD10CM', 'E11.9'],
  ['59', 'ICD10PCS', '0DTJ4ZZ'],
] as const)(
  'omits RxNorm guidance for %s under explicit %s across all three tools',
  async (code, system, validSibling) => {
    const results = [
      await runToolContract(checkCodeTool, { code, system }),
      await runToolContract(getCodeTool, { codes: [code], system }),
      await runToolContract(mapCodesTool, { from: code, direction: 'parents', system }),
      await runToolContract(mapCodesTool, { from: code, direction: 'children', system }),
      await runToolContract(mapCodesTool, {
        from: code,
        direction: 'billable_descendants',
        system,
      }),
    ];
    for (const res of results) {
      const { error } = res.structuredContent as { error: { message: string } };
      expect(error.message).not.toMatch(/current RxNorm|RXCUI|CPT/);
      const text = rendered(res);
      expect(text).toContain(error.message);
      expect(text).not.toMatch(/current RxNorm|RXCUI|CPT/);
    }
    const mixed = await runToolContract(getCodeTool, { codes: [validSibling, code], system });
    const { notFound } = mixed.structuredContent as { notFound: { reason: string }[] };
    expect(notFound[0]?.reason).not.toMatch(/current RxNorm|RXCUI|CPT/);
  },
);

it('keeps a two-digit current RXCUI valid and discloses RxNorm as holder under HCPCS', async () => {
  await withIsolatedIndex(
    'medcode-rxcui44-',
    (_dir, db) => {
      copyFileSync(ensureFixtureWithEmptyClassLayer(), db);
      execFileSync(
        'bun',
        [
          '-e',
          `import {Database} from 'bun:sqlite';const d=new Database(process.argv[1]);d.run("INSERT INTO codes(system,code,short_desc,long_desc,billable,header,chapter,parent,effective,terminated) VALUES('RXNORM','44','IN','mesna',0,0,'IN',NULL,NULL,NULL)");d.close();`,
          db,
        ],
        { stdio: 'pipe' },
      );
    },
    async () => {
      const [checkMod, getMod, mapMod] = await Promise.all([
        import('@/mcp-server/tools/definitions/check-code.tool.js'),
        import('@/mcp-server/tools/definitions/get-code.tool.js'),
        import('@/mcp-server/tools/definitions/map-codes.tool.js'),
      ]);
      const ok = await runToolContract(checkMod.checkCodeTool, { code: '44' });
      expect(ok.structuredContent).toMatchObject({ system: 'RXNORM', code: '44', status: 'valid' });
      const held = [
        await runToolContract(checkMod.checkCodeTool, { code: '44', system: 'HCPCS' }),
        await runToolContract(getMod.getCodeTool, { codes: ['44'], system: 'HCPCS' }),
        await runToolContract(mapMod.mapCodesTool, {
          from: '44',
          direction: 'parents',
          system: 'HCPCS',
        }),
      ];
      for (const res of held) {
        const { error } = res.structuredContent as { error: { message: string } };
        expect(error.message).toContain('RxNorm');
        expect(error.message).not.toContain('CPT modifier');
      }
    },
  );
});
