/**
 * @fileoverview Search costs that only surface on the full inclusion and title indexes.
 * @module tests/integration/bundled-search.test
 */
import { expect, it } from 'vitest';
import { ensureBundledIndex } from '../helpers/bundled-index.ts';

it('short-circuits long lists of joined terms on the full index', { timeout: 0 }, async () => {
  const service = await ensureBundledIndex();
  for (const count of [40, 1001]) {
    const query = Array.from({ length: count }, (_, i) => `a${i}`).join(' ');
    const start = process.threadCpuUsage();
    const page = service.searchFts(query, { limit: 50 });
    const spent = process.threadCpuUsage(start);
    expect(page).toEqual({ codes: [], hasMore: false, ...(count > 1000 && { unappliedTerms: 1 }) });
    // Rechecking every alternative on each CM code takes seconds even at 40 terms.
    expect((spent.user + spent.system) / 1000).toBeLessThan(1800);
  }
});

it('bounds the work of terms with many words on the full index', { timeout: 0 }, async () => {
  const service = await ensureBundledIndex();
  const ones = (words: number) => Array(words).fill('1').join(',');
  for (const query of [
    ones(10_000),
    Array.from({ length: 200 }, (_, i) => ones(i + 1)).join(' '),
  ]) {
    const start = process.threadCpuUsage();
    const page = service.searchFts(query, { limit: 50 });
    const spent = process.threadCpuUsage(start);
    expect(page.codes).toEqual([]);
    // The work follows the word limit, not the length of the query.
    expect((spent.user + spent.system) / 1000).toBeLessThan(1000);
  }
});

it('characterizes baseline variant and plural search counts on the bundled index', async () => {
  const service = await ensureBundledIndex();
  expect(service.searchFts('metformin 500mg', { limit: 200 }).codes).toHaveLength(51);
  expect(service.searchFts('metformin 2.5mg', { limit: 200 }).codes).toHaveLength(23);
  expect(service.searchFts('metformin 2.5', { limit: 200 }).codes).toHaveLength(33);
  expect(service.searchFts('parkinsons disease', { limit: 200 }).codes).toHaveLength(9);
  expect(service.searchFts('parkinsons disease', { limit: 5 }).codes[0]?.code).toBe('G20');
  expect(service.searchFts('covid19', { limit: 200 }).codes).toHaveLength(143);
  expect(service.searchFts('burns', { system: 'ICD10CM', limit: 200 }).codes).toHaveLength(114);
  expect(service.searchFts('fractures', { system: 'ICD10CM', limit: 200 }).codes).toHaveLength(109);
});

it('finds bare-titled eponyms with BM25 ranking and zero plural regression (#115)', async () => {
  const service = await ensureBundledIndex();
  for (const query of ['hodgkins lymphoma', "hodgkin's lymphoma"]) {
    const cm = service.searchFts(query, { system: 'ICD10CM', limit: 200 });
    expect(cm.codes).toHaveLength(112);
    expect(cm.codes[0]?.code).toBe('C81');
    const all = service.searchFts(query, { limit: 200 });
    expect(all.codes[0]?.code).toBe('C81');
    const c81Idx = all.codes.findIndex((c) => c.code === 'C81');
    const g9134Idx = all.codes.findIndex((c) => c.code === 'G9134');
    expect(c81Idx).toBeGreaterThanOrEqual(0);
    expect(g9134Idx).toBeGreaterThan(c81Idx);
  }

  const down = service.searchFts('downs syndrome', { limit: 50 });
  expect(down.codes.map((c) => c.code)).toEqual(['Q90', 'Q90.9', 'O35.13', 'Z36.0']);

  expect(
    service.searchFts('sjogrens syndrome', { system: 'ICD10CM', limit: 50 }).codes,
  ).toHaveLength(14);
  expect(
    service.searchFts('sjögrens syndrome', { system: 'ICD10CM', limit: 50 }).codes,
  ).toHaveLength(14);
  expect(
    service.searchFts('marfans syndrome', { system: 'ICD10CM', limit: 50 }).codes,
  ).toHaveLength(7);
  expect(
    service.searchFts('burkitts lymphoma', { system: 'ICD10CM', limit: 50 }).codes,
  ).toHaveLength(12);
  expect(
    service.searchFts("burkitt's lymphoma", { system: 'ICD10CM', limit: 50 }).codes,
  ).toHaveLength(12);
  expect(
    service.searchFts('klinefelters syndrome', { system: 'ICD10CM', limit: 50 }).codes,
  ).toHaveLength(4);
  expect(
    service.searchFts('waldenstroms macroglobulinemia', { system: 'ICD10CM', limit: 50 }).codes,
  ).toHaveLength(3);

  const wilson = service.searchFts('wilsons disease', { system: 'ICD10CM', limit: 50 });
  expect(wilson.codes).toHaveLength(6);
  expect(wilson.codes[0]?.code).toBe('E83.01');

  const turner = service.searchFts('turners syndrome', { system: 'ICD10CM', limit: 50 });
  expect(turner.codes).toHaveLength(12);
  expect(turner.codes[0]?.code).toBe('Q96');

  expect(service.searchFts('gauchers disease', { limit: 20 }).codes.map((c) => c.code)).toContain(
    'E75.22',
  );
  expect(service.searchFts('lynchs syndrome', { limit: 20 }).codes.map((c) => c.code)).toContain(
    'QA1.71',
  );
  expect(service.searchFts('brugadas syndrome', { limit: 20 }).codes.map((c) => c.code)).toContain(
    'I49.81',
  );
  expect(service.searchFts('sezarys disease', { limit: 20 }).codes.map((c) => c.code)).toContain(
    'C84.1',
  );
  expect(service.searchFts('lymes disease', { limit: 20 }).codes.map((c) => c.code)).toContain(
    'A69.2',
  );
  expect(
    service.searchFts('bakers cyst', { system: 'ICD10CM', limit: 20 }).codes.map((c) => c.code),
  ).toContain('M71.2');
  expect(
    service.searchFts('ushers syndrome', { system: 'ICD10CM', limit: 20 }).codes.map((c) => c.code),
  ).toContain('Q99.81');
  expect(
    service
      .searchFts('salters fracture', { system: 'ICD10CM', limit: 20 })
      .codes.map((c) => c.code),
  ).toEqual(
    service.searchFts('salter fracture', { system: 'ICD10CM', limit: 20 }).codes.map((c) => c.code),
  );
  expect(
    service.searchFts('salters fracture', { system: 'ICD10CM', limit: 5 }).codes[0]?.code,
  ).toBe('S99.01');
  expect(
    service
      .searchFts("wells's syndrome", { system: 'ICD10CM', limit: 20 })
      .codes.map((c) => c.code),
  ).toContain('M04.2');

  // Mid-word protection: downs never hits breakdown.
  const downsAll = service.searchFts('downs', { limit: 50 }).codes;
  expect(
    downsAll.every((c) => !/breakdown/i.test(`${c.description ?? ''} ${c.matchedTerm ?? ''}`)),
  ).toBe(true);

  // Explicit 's fold-in: patient's drops "patient surviving"/"patient status", shoulder's drops all 463 false hits.
  const patientPoss = service.searchFts("patient's", { limit: 200 });
  expect(patientPoss.codes).toHaveLength(120);
  expect(patientPoss.hasMore).toBe(false);
  expect(patientPoss.codes.some((c) => c.code === 'M1489' || c.code === 'Z53.01')).toBe(false);
  expect(service.searchFts("shoulder's", { limit: 200 }).codes).toEqual([]);
});

it('matches trailing and leading period queries identically to clean queries (#116)', async () => {
  const service = await ensureBundledIndex();
  expect(service.searchFts('metformin 500mg.', { limit: 200 }).codes).toHaveLength(51);
  expect(service.searchFts('metformin 2.5mg.', { limit: 200 }).codes).toHaveLength(23);
  expect(service.searchFts('metformin 2.5.', { limit: 200 }).codes).toHaveLength(33);
  expect(service.searchFts('parkinsons. disease', { limit: 200 }).codes).toHaveLength(9);
  expect(service.searchFts('covid19.', { limit: 200 }).codes).toHaveLength(143);
});

it('enforces numbered variant boundaries on the full index (#119)', async () => {
  const service = await ensureBundledIndex();
  for (const code of ['E11', 'G40', 'I25', 'L40', 'F32']) {
    expect(service.searchFts(code, { limit: 10 }).codes).toEqual([]);
  }
  expect(service.searchFts('I10', { limit: 50 }).codes.map((c) => c.code)).toEqual(['O10.0']);
  expect(service.searchFts('C50', { limit: 50 }).codes.map((c) => c.code)).toEqual([
    'Z80.3',
    'Z85.3',
  ]);
  expect(service.searchFts('covid19', { limit: 200 }).codes).toHaveLength(143);

  // Page across b12 (>200 hits) to confirm total=262 and deracoxib dropped.
  const b12Page1 = service.searchFts('b12', { limit: 200, offset: 0 });
  const b12Page2 = service.searchFts('b12', { limit: 200, offset: 200 });
  const b12All = [...b12Page1.codes, ...b12Page2.codes];
  expect(b12Page1.hasMore).toBe(true);
  expect(b12Page2.hasMore).toBe(false);
  expect(b12All).toHaveLength(262);
  expect(b12All.some((c) => /deracoxib/i.test(c.description ?? ''))).toBe(false);

  expect(service.searchFts('pd1', { limit: 50 }).codes).toEqual([]);

  const stage3 = service.searchFts('stage3', { limit: 200 }).codes;
  expect(stage3).toHaveLength(40);
  expect(stage3.map((c) => c.code)).toContain('N18.31');
  expect(stage3.map((c) => c.code)).toContain('G0671');

  const type2 = service.searchFts('type2', { limit: 200 }).codes;
  expect(type2.map((c) => c.code)).toContain('D68.020');
  expect(type2.map((c) => c.code)).not.toContain('2566297');
  expect(type2.map((c) => c.code)).not.toContain('2566314');
  expect(
    type2.every((c) =>
      /(?:type2|\btype[- ]2(?![0-9]))/i.test(
        `${c.description ?? ''} ${c.shortDescription ?? ''} ${c.matchedTerm ?? ''}`,
      ),
    ),
  ).toBe(true);
});
