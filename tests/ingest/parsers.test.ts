/**
 * @fileoverview Unit tests for the fixed-width / RRF source parsers. Each parser
 * is exercised against a hand-built fixture slice matching the documented column
 * positions, including a sparse case (missing long description) and the
 * billable/terminated edge cases the service depends on.
 * @module tests/ingest/parsers.test
 */

import { describe, expect, it } from 'vitest';

import {
  hcpcsRelease,
  hcpcsSectionRows,
  parseHcpcsAnweb,
  parseIcd10cmOrder,
  parseIcd10pcsAxes,
  parseIcd10pcsOrder,
  parseRxNav,
} from '../../scripts/ingest/parsers.ts';

/** Build an ICD-10-CM/PCS order line by 1-based column positions. */
function orderLine(order: string, code: string, flag: string, short: string, long: string): string {
  const buf = ' '.repeat(76).split('');
  const put = (str: string, start1: number) => {
    for (let i = 0; i < str.length; i++) buf[start1 - 1 + i] = str[i]!;
  };
  put(order.padStart(5, '0'), 1);
  put(code.padEnd(7, ' '), 7);
  put(flag, 15);
  put(short.padEnd(60, ' ').slice(0, 60), 17);
  return `${buf.join('')} ${long}`;
}

/**
 * Build a HCPCS ANWEB line by the verified 1-based column positions (per the
 * CMS record-layout doc): pos 1-5 code, pos 6-10 sequence number, pos 11 record
 * id, pos 12-91 long, pos 92-119 short, pos 269-276 Code Added Date (effective),
 * pos 277-284 Action Effective Date, pos 285-292 Termination Date.
 */
function anwebLine(opts: {
  code: string;
  long: string;
  short?: string;
  effective?: string;
  /** Action Effective Date (pos 277-284) — a normal past date for active codes. */
  actionEffective?: string;
  /** Termination Date (pos 285-292) — blank = active. */
  terminated?: string;
  seq?: string;
  recId?: string;
}): string {
  const buf = ' '.repeat(292).split('');
  const put = (str: string, start1: number) => {
    for (let i = 0; i < str.length; i++) buf[start1 - 1 + i] = str[i]!;
  };
  put(opts.code.padEnd(5, ' '), 1);
  put((opts.seq ?? '00100').padEnd(5, ' '), 6);
  put(opts.recId ?? '3', 11);
  put(opts.long.padEnd(80, ' ').slice(0, 80), 12);
  put((opts.short ?? '').padEnd(28, ' ').slice(0, 28), 92);
  if (opts.effective) put(opts.effective, 269);
  if (opts.actionEffective) put(opts.actionEffective, 277);
  if (opts.terminated) put(opts.terminated, 285);
  return buf.join('');
}

describe('parseIcd10cmOrder', () => {
  it('parses billable leaf and non-billable header with derived parent/chapter', () => {
    const text = [
      orderLine(
        '12345',
        'E1140',
        '1',
        'Type 2 diab w neuro',
        'Type 2 diabetes mellitus with diabetic neuropathy, unspecified',
      ),
      orderLine('12300', 'E11', '0', 'Type 2 diabetes', 'Type 2 diabetes mellitus'),
    ].join('\n');
    const rows = parseIcd10cmOrder(text);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      system: 'ICD10CM',
      code: 'E1140',
      billable: true,
      header: false,
      parent: 'E114',
      chapter: 'E',
    });
    expect(rows[1]).toMatchObject({ code: 'E11', billable: false, header: true, parent: null });
  });

  it('falls back to short description when long is absent (sparse row)', () => {
    const text = orderLine('00001', 'A00', '0', 'Cholera', '');
    const [row] = parseIcd10cmOrder(text);
    expect(row?.longDesc).toBe('Cholera');
  });
});

describe('parseIcd10pcsOrder', () => {
  it('marks complete 7-char codes billable with null prefix parent', () => {
    const text = orderLine(
      '00001',
      '0DTJ4ZZ',
      '1',
      'Resection appendix',
      'Resection of Appendix, Perc Endo Approach',
    );
    const [row] = parseIcd10pcsOrder(text);
    expect(row).toMatchObject({
      system: 'ICD10PCS',
      code: '0DTJ4ZZ',
      billable: true,
      parent: null,
      chapter: '0',
    });
  });
});

describe('parseIcd10pcsAxes', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<ICD10PCS.tabular>
  <pcsTable>
    <axis pos="1" values="1"><title>Section</title><label code="0">Medical and Surgical</label></axis>
    <axis pos="2" values="1"><title>Body System</title><label code="0">Central Nervous System</label></axis>
    <axis pos="3" values="1"><title>Operation</title><label code="1">Bypass</label></axis>
  </pcsTable>
  <pcsTable>
    <axis pos="1" values="1"><title>Section</title><label code="B">Imaging</label></axis>
    <axis pos="2" values="1"><title>Body System</title><label code="0">Central Nervous System</label></axis>
  </pcsTable>
</ICD10PCS.tabular>`;

  it('extracts only the position-1 Section axis, deduped across tables', () => {
    const axes = parseIcd10pcsAxes(xml);
    // Only position 1 — positions 2-7 are context-dependent and not baked.
    expect(axes.every((a) => a.position === 1)).toBe(true);
    expect(axes).toEqual([
      { position: 1, value: '0', meaning: 'Medical and Surgical' },
      { position: 1, value: 'B', meaning: 'Imaging' },
    ]);
  });

  it('returns nothing for XML with no position-1 axes', () => {
    expect(parseIcd10pcsAxes('<ICD10PCS.tabular></ICD10PCS.tabular>')).toEqual([]);
  });
});

describe('parseHcpcsAnweb', () => {
  it('parses active and terminated codes, deriving billable from term date', () => {
    const text = [
      anwebLine({
        code: 'J0120',
        long: 'Injection, tetracycline, up to 250 mg',
        short: 'Tetracycline inj',
        effective: '20020101',
      }),
      anwebLine({
        code: 'K0552',
        long: 'Old supply code',
        short: 'Old supply',
        effective: '20100101',
        terminated: '20191231',
      }),
    ].join('\n');
    const rows = parseHcpcsAnweb(text, '20260101');
    expect(rows[0]).toMatchObject({ code: 'J0120', billable: true, terminated: null, parent: 'J' });
    expect(rows[1]).toMatchObject({ code: 'K0552', billable: false, terminated: '20191231' });
  });

  it('treats a future termination date as still billable', () => {
    const text = anwebLine({
      code: 'A4206',
      long: 'Syringe',
      short: 'Syringe',
      effective: '20200101',
      terminated: '20991231',
    });
    const [row] = parseHcpcsAnweb(text, '20260101');
    expect(row?.billable).toBe(true);
  });

  it('keeps a code billable on its termination date, the last date CMS allows it', () => {
    // CMS record layout field 29: "Last date for which a procedure or modifier
    // code may be used by Medicare providers."
    const text = anwebLine({
      code: 'C9145',
      long: 'Injection, aprepitant, (aponvie), 1 mg',
      short: 'Inj, aponvie, 1 mg',
      effective: '20230401',
      terminated: '20260331',
    });
    expect(parseHcpcsAnweb(text, '20260330')[0]).toMatchObject({ billable: true });
    expect(parseHcpcsAnweb(text, '20260331')[0]).toMatchObject({
      billable: true,
      terminated: '20260331',
    });
    expect(parseHcpcsAnweb(text, '20260401')[0]).toMatchObject({ billable: false });
  });

  it('reads the code from pos 1-5, not pos 4-8', () => {
    // Regression: a real code row has the code at pos 1-5 (no leading filler).
    const [row] = parseHcpcsAnweb(anwebLine({ code: 'J0120', long: 'Injection' }), '20260101');
    expect(row?.code).toBe('J0120');
  });

  it('does NOT treat the Action Effective Date (pos 277-284) as termination', () => {
    // Regression: active codes carry a past Action Effective Date at 277-284;
    // termination lives at 285-292. A populated 277-284 must not mark the code
    // terminated.
    const [row] = parseHcpcsAnweb(
      anwebLine({
        code: 'J0120',
        long: 'Injection, tetracycline',
        effective: '19860101',
        actionEffective: '20180101', // past — would falsely terminate if mis-read
      }),
      '20260101',
    );
    expect(row?.billable).toBe(true);
    expect(row?.terminated).toBeNull();
  });

  it('concatenates a long description split across sequence rows into one code', () => {
    // Regression: a code's long description spans a primary row (RECID 3) plus
    // continuation rows (RECID 4); they must merge into one row, not collide on
    // the primary key or truncate to the first chunk.
    const text = [
      anwebLine({
        code: 'A0080',
        long: 'Non-emergency transportation, per mile - vehicle provided by volunteer',
        short: 'Non-emer transport',
        seq: '00100',
        recId: '3',
        effective: '20020101',
      }),
      anwebLine({
        code: 'A0080',
        long: '(individual or organization), with no vested interest',
        seq: '00200',
        recId: '4',
      }),
    ].join('\n');
    const rows = parseHcpcsAnweb(text, '20260101');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.longDesc).toBe(
      'Non-emergency transportation, per mile - vehicle provided by volunteer ' +
        '(individual or organization), with no vested interest',
    );
    expect(rows[0]?.shortDesc).toBe('Non-emer transport');
  });

  it('reads modifier primary and continuation records without creating procedure codes', () => {
    const modifierLine = `   A1${'00100'}7${'Dressing for one wound'.padEnd(80)}`.padEnd(292);
    const continuation = '   A1002008(continued)';
    const rows = parseHcpcsAnweb([modifierLine, continuation].join('\n'), '20260101');
    expect(rows).toEqual([
      expect.objectContaining({
        code: 'A1',
        chapter: 'MODIFIER',
        parent: 'MODIFIER',
        header: false,
        billable: false,
        longDesc: 'Dressing for one wound (continued)',
      }),
    ]);
    // The October layout right-trims modifier continuation rows the same way.
    expect(parseHcpcsAnweb('   AQ002008(hpsa)', '20260101')).toEqual([]);
  });

  it('keeps future HCPCS rows searchable but inactive until the added date', () => {
    const row = anwebLine({
      code: 'J7065',
      long: 'Infusion',
      effective: '20270401',
      actionEffective: '20261230',
    });
    expect(parseHcpcsAnweb(row, '20270331')[0]).toMatchObject({
      effective: '20270401',
      billable: false,
    });
    expect(parseHcpcsAnweb(row, '20270401')[0]?.billable).toBe(true);
  });

  it('parses a right-trimmed file (October layout) to the same rows as a padded one (January layout)', () => {
    // The January file pads every row to 320 characters; the October file
    // right-trims them, so a continuation row ends at its last description
    // character (E0110's is 49 long) and the file uses CRLF line endings.
    const padded = [
      anwebLine({
        code: 'E0110',
        long: 'Crutches, forearm, includes crutches of various materials, adjustable or fixed,',
        short: 'Crutch forearm pair',
        seq: '00100',
        recId: '3',
        effective: '19860101',
        actionEffective: '19960101',
      }),
      anwebLine({
        code: 'E0110',
        long: 'pair, complete with tips and handgrips',
        seq: '00200',
        recId: '4',
      }),
    ];
    const trimmed = padded.map((line) => line.trimEnd());
    expect(trimmed[1]).toBe('E0110002004pair, complete with tips and handgrips');

    const fromPadded = parseHcpcsAnweb(padded.join('\n'), '20261024');
    const fromTrimmed = parseHcpcsAnweb(trimmed.join('\r\n'), '20261024');
    expect(fromTrimmed).toEqual(fromPadded);
    expect(fromTrimmed).toEqual([
      expect.objectContaining({
        code: 'E0110',
        longDesc:
          'Crutches, forearm, includes crutches of various materials, adjustable or fixed, pair, complete with tips and handgrips',
        shortDesc: 'Crutch forearm pair',
        effective: '19860101',
        terminated: null,
        billable: true,
      }),
    ]);
  });
});

describe('hcpcsRelease', () => {
  it.each([
    ['HCPC2026_JAN_ANWEB_01122026.txt', 'HCPCS 2026 January', '2026-01-01', '2026-03-31'],
    ['HCPC2026_APR_ANWEB_v2.txt', 'HCPCS 2026 April', '2026-04-01', '2026-06-30'],
    ['HCPC2026_JUL_ANWEB.txt', 'HCPCS 2026 July', '2026-07-01', '2026-09-30'],
    ['HCPC2026_OCT_ANWEB_09232026.txt', 'HCPCS 2026 October', '2026-10-01', '2026-12-31'],
    ['hcpc2027_jan_anweb.txt', 'HCPCS 2027 January', '2027-01-01', '2027-03-31'],
  ])('labels %s as %s, effective %s through %s', (fileName, releaseId, start, end) => {
    expect(hcpcsRelease(fileName)).toEqual({
      releaseId,
      effectiveStart: start,
      effectiveEnd: end,
    });
  });

  it('rejects a file name that names no year and quarter', () => {
    expect(() => hcpcsRelease('anweb.txt')).toThrow(/HCPC<year>_<JAN\|APR\|JUL\|OCT>_ANWEB/);
    expect(() => hcpcsRelease('HCPC2026_CONTR_ANWEB.txt')).toThrow(/quarter/);
  });
});

describe('parseRxNav', () => {
  it('maps concepts to RXNORM code rows, deduped by RXCUI', () => {
    const res = parseRxNav(
      [
        { rxcui: '161', name: 'acetaminophen', tty: 'IN' },
        { rxcui: '198440', name: 'Acetaminophen 500 MG Oral Tablet', tty: 'SCD' },
        { rxcui: '161', name: 'acetaminophen', tty: 'IN' }, // duplicate RXCUI — dropped
      ],
      [],
    );
    expect(res.codes).toHaveLength(2);
    expect(res.codes[0]).toMatchObject({
      system: 'RXNORM',
      code: '161',
      longDesc: 'acetaminophen',
      shortDesc: 'IN',
      chapter: 'IN',
      billable: false,
      header: false,
      parent: null,
    });
  });

  it('extracts the NDC map and ingredient/brand edges from products, deduped and digit-only', () => {
    const res = parseRxNav(
      [],
      [
        {
          rxcui: '198440',
          ndcs: ['11111-2222-33', '11111222233'], // hyphens stripped → identical key, deduped
          ingredients: [{ rxcui: '161', name: 'acetaminophen', tty: 'IN' }],
          brands: [{ rxcui: '202433', name: 'Tylenol', tty: 'BN' }],
        },
      ],
    );
    expect(res.ndcs).toEqual([{ ndc: '11111222233', rxcui: '198440' }]);
    expect(res.rels).toEqual([
      { rxcui: '198440', rel: 'has_ingredient', target: '161', targetType: 'IN' },
      { rxcui: '198440', rel: 'has_tradename', target: '202433', targetType: 'BN' },
    ]);
  });

  it('skips concepts missing an rxcui or name, and products missing an rxcui', () => {
    const res = parseRxNav(
      [
        { rxcui: '', name: 'no id', tty: 'IN' },
        { rxcui: '5', name: '', tty: 'IN' },
      ],
      [{ rxcui: '', ndcs: ['1'], ingredients: [], brands: [] }],
    );
    expect(res.codes).toEqual([]);
    expect(res.ndcs).toEqual([]);
  });
});

describe('hcpcsSectionRows', () => {
  it('emits one parentless header per distinct present letter, deduped and sorted', () => {
    const rows = hcpcsSectionRows(['J', 'J', 'E', 'A']);
    expect(rows.map((r) => r.code)).toEqual(['A', 'E', 'J']);
    expect(rows.find((r) => r.code === 'J')).toMatchObject({
      system: 'HCPCS',
      code: 'J',
      parent: null,
      header: true,
      billable: false,
      chapter: 'J',
      longDesc: 'Drugs administered other than oral method',
    });
  });

  it('falls back to a generic label for an unmapped letter so it is still browsable', () => {
    const [row] = hcpcsSectionRows(['Z']);
    expect(row?.longDesc).toBe('HCPCS Level II section Z');
  });

  it('returns nothing when no letters are present', () => {
    expect(hcpcsSectionRows([])).toEqual([]);
  });
});
