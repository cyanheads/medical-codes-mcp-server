/**
 * @fileoverview Search costs that only surface on the full inclusion and title indexes.
 * @module tests/integration/bundled-search.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it } from 'vitest';
import { searchCodesTool } from '@/mcp-server/tools/definitions/search-codes.tool.js';
import { ensureBundledIndex } from '../helpers/bundled-index.ts';
import { readCommonMark } from '../helpers/commonmark.ts';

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

it('matches compound occupational possessives and trailing-apostrophe queries on the full index (#123)', async () => {
  const service = await ensureBundledIndex();
  const expectContains = (query: string, expectedCode: string) => {
    const codes = service.searchFts(query, { limit: 50 }).codes.map((c) => c.code);
    expect(codes, query).toContain(expectedCode);
  };

  // All six table queries plus additional compound and plural-possessive queries.
  expectContains('coal workers pneumoconiosis', 'J60');
  expectContains("coal workers' pneumoconiosis", 'J60');
  expectContains("coal workers'. pneumoconiosis", 'J60');
  expectContains("coal workers.' pneumoconiosis", 'J60');
  expectContains('malt workers lung', 'J67.4');
  expectContains('rag pickers disease', 'A22.1');
  expectContains("farmers' lung", 'J67.0');
  expectContains('farmers’ lung', 'J67.0');
  expectContains("farmers'. lung", 'J67.0');
  expectContains("farmers.' lung", 'J67.0');
  expectContains("athletes' foot", 'B35.3');
  expectContains('wool sorters disease', 'A22.1');
  expectContains('hay makers lung', 'J67.0');
  expectContains('cork workers lung', 'J67.3');
  expectContains('cork handlers disease', 'J67.3');
  expect(
    service
      .searchFts('nurse maids elbow', { limit: 50 })
      .codes.some((c) => c.code.startsWith('S53.03')),
  ).toBe(true);

  for (const query of ["hodgkins' lymphoma", "hodgkins'. lymphoma", "hodgkins.' lymphoma"]) {
    const cm = service.searchFts(query, { system: 'ICD10CM', limit: 200 });
    expect(cm.codes, query).toHaveLength(112);
    expect(cm.codes[0]?.code, query).toBe('C81');
  }

  // Existing trailing-apostrophe and prime queries stay unchanged.
  expect(service.searchFts("graves' disease", { limit: 20 }).codes.map((c) => c.code)).toEqual([
    'E05.0',
  ]);
  expect(service.searchFts("colles' fracture", { limit: 200 }).codes).toHaveLength(52);
  expect(
    service.searchFts("legionnaires' disease", { limit: 20 }).codes.map((c) => c.code),
  ).toEqual(['A48.1', 'A48.2']);
  expect(
    service.searchFts("flax dressers' disease", { limit: 20 }).codes.map((c) => c.code),
  ).toEqual(['J66.1']);
  expect(service.searchFts("5'-nucleotidase", { limit: 20 }).codes.map((c) => c.code)).toEqual([
    '2747307',
  ]);
  expect(service.searchFts("riboflavin 5'-phosphate", { limit: 200 }).codes).toHaveLength(14);
});

it('matches dotted COVID-19 vaccine variants in Tier 0 with exact dotted-form parity (#124)', async () => {
  const service = await ensureBundledIndex();
  const pairs: [string, string, number][] = [
    ['jn1', 'jn.1', 13],
    ['covid vaccine jn1', 'covid vaccine jn.1', 13],
    ['covid vaccine jn1.', 'covid vaccine jn.1', 13],
    ['kp2', 'kp.2', 11],
    ['covid vaccine kp2', 'covid vaccine kp.2', 11],
    ['ba5', 'ba.5', 8],
    ['covid vaccine ba5', 'covid vaccine ba.5', 8],
    ['ba4', 'ba.4', 8],
    ['lp8', 'lp.8', 13],
    ['xbb1', 'xbb.1', 13],
  ];
  for (const [joined, dotted, count] of pairs) {
    const joinedCodes = service.searchFts(joined, { limit: 50 }).codes.map((c) => c.code);
    const dottedCodes = service.searchFts(dotted, { limit: 50 }).codes.map((c) => c.code);
    expect(joinedCodes, joined).toHaveLength(count);
    expect(joinedCodes, `${joined} vs ${dotted}`).toEqual(dottedCodes);
  }
});

it('emits medcode_get_code pointers on non-empty pages for pasted codes on the full index (#125)', async () => {
  await ensureBundledIndex();
  const run = async (args: Record<string, unknown>) => {
    const res = await runToolContract(searchCodesTool, args as never);
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as { codes: { code: string }[]; notice?: string };
    const text = readCommonMark(
      res.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
    );
    if (sc.notice) {
      expect(text).toContain(sc.notice);
      expect(sc.notice).not.toContain('  ');
      expect(sc.notice).not.toContain('`');
    }
    return { sc, text };
  };

  for (const [query, expectedCodes, expectedNotice] of [
    ['I10', ['O10.0'], '"I10" is a code in ICD10CM. Use medcode_get_code to decode it.'],
    ['i10', ['O10.0'], '"i10" is a code in ICD10CM. Use medcode_get_code to decode it.'],
    ['I10.', ['O10.0'], '"I10." is a code in ICD10CM. Use medcode_get_code to decode it.'],
    ['N18', ['I12'], '"N18" is a code in ICD10CM. Use medcode_get_code to decode it.'],
    ['I50', ['I11'], '"I50" is a code in ICD10CM. Use medcode_get_code to decode it.'],
    ['C50', ['Z80.3', 'Z85.3'], '"C50" is a code in ICD10CM. Use medcode_get_code to decode it.'],
    [
      'B20',
      ['Z83.0'],
      '"B20" is a code in ICD10CM and ICD10PCS. Use medcode_get_code to decode it.',
    ],
    [
      'H1001',
      ['H1005'],
      '"H1001" is a code in ICD10CM and HCPCS. Use medcode_get_code to decode it. Pass one of them as system.',
    ],
    [
      'J0131',
      ['J0137', 'J0134', 'J0136'],
      '"J0131" is a code in ICD10CM and HCPCS. Use medcode_get_code to decode it. Pass one of them as system.',
    ],
  ] as const) {
    const { sc } = await run({ query });
    expect(
      sc.codes.map((c) => c.code),
      query,
    ).toEqual([...expectedCodes]);
    expect(sc.notice, query).toBe(expectedNotice);
  }

  // Self-matching pasted codes suppress the pointer on non-empty pages on both surfaces.
  for (const query of ['U07', 'U07.', 'I05', 'Y36.8', 'G2212', 'MODIFIER']) {
    const { sc, text } = await run({ query });
    expect(sc.codes.length, query).toBeGreaterThan(0);
    expect(sc.notice ?? '', query).not.toContain('medcode_get_code');
    expect(text, query).not.toContain('medcode_get_code');
  }

  // Non-empty notice composition: pasted-code pointer precedes date exclusion notice.
  const { sc: composed } = await run({ query: 'J0131', addedSince: '2016-01-01' });
  expect(composed.codes.map((c) => c.code)).toEqual(['J0137', 'J0134', 'J0136']);
  expect(composed.notice).toBe(
    '"J0131" is a code in ICD10CM and HCPCS. Use medcode_get_code to decode it. Pass one of them as system. RxNorm does not carry addition dates (addedDate) in this index and is excluded by addedSince.',
  );

  // Explicit system filter on non-empty pages suppresses pointers to excluded systems,
  // while keeping pointers when the pasted code belongs to the requested system and on empty pages.
  for (const args of [
    { query: 'mg', system: 'RXNORM', limit: 5 },
    { query: 'ct', system: 'ICD10CM', limit: 5 },
    { query: 'a', system: 'RXNORM', limit: 5 },
    { query: '161', system: 'HCPCS', limit: 5 },
  ]) {
    const { sc, text } = await run(args);
    expect(sc.codes.length, JSON.stringify(args)).toBeGreaterThan(0);
    expect(sc.notice ?? '', JSON.stringify(args)).not.toContain('medcode_get_code');
    expect(text, JSON.stringify(args)).not.toContain('medcode_get_code');
  }
  expect((await run({ query: 'B20', system: 'ICD10CM' })).sc.notice).toBe(
    '"B20" is a code in ICD10CM and ICD10PCS. Use medcode_get_code to decode it.',
  );
  expect((await run({ query: 'H1001', system: 'HCPCS' })).sc.notice).toBe(
    '"H1001" is a code in ICD10CM and HCPCS. Use medcode_get_code to decode it. Pass one of them as system.',
  );
  expect((await run({ query: 'I10', system: 'HCPCS' })).sc.notice).toBe(
    'No codes matched "I10" in HCPCS. "I10" is a code in ICD10CM. Use medcode_get_code to decode it.',
  );

  // Page 2+ omits non-empty pasted-code pointers so paginating past a page-1 self-match does not flip on.
  const modP1 = await runToolContract(searchCodesTool, { query: 'MODIFIER', limit: 5 } as never);
  const modP1Data = modP1.structuredContent as {
    codes: { code: string }[];
    nextCursor?: string;
    notice?: string;
  };
  expect(modP1Data.codes.map((c) => c.code)).toContain('MODIFIER');
  expect(modP1Data.nextCursor).toBeTruthy();
  expect(modP1Data.notice ?? '').not.toContain('medcode_get_code');
  const modP2 = await run({ query: 'MODIFIER', limit: 5, cursor: modP1Data.nextCursor });
  expect(modP2.sc.codes.length).toBeGreaterThan(0);
  expect(modP2.sc.notice ?? '').not.toContain('medcode_get_code');

  const c50P1 = await runToolContract(searchCodesTool, { query: 'C50', limit: 1 } as never);
  const c50P1Data = c50P1.structuredContent as {
    codes: { code: string }[];
    nextCursor?: string;
    notice?: string;
  };
  expect(c50P1Data.codes.map((c) => c.code)).toEqual(['Z80.3']);
  expect(c50P1Data.notice).toBe('"C50" is a code in ICD10CM. Use medcode_get_code to decode it.');
  const c50P2 = await run({ query: 'C50', limit: 1, cursor: c50P1Data.nextCursor });
  expect(c50P2.sc.codes.map((c) => c.code)).toEqual(['Z85.3']);
  expect(c50P2.sc.notice ?? '').not.toContain('medcode_get_code');
});
