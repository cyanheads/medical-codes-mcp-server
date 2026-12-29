/**
 * @fileoverview Exercise release boundaries on one immutable bundled index.
 * @module tests/integration/code-validity.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { browseHierarchyTool } from '@/mcp-server/tools/definitions/browse-hierarchy.tool.js';
import { checkCodeTool } from '@/mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { searchCodesTool } from '@/mcp-server/tools/definitions/search-codes.tool.js';
import { bundledRows, ensureBundledIndex } from '../helpers/bundled-index.ts';
import { readCommonMark } from '../helpers/commonmark.ts';

beforeAll(async () => {
  await ensureBundledIndex();
});
afterEach(() => {
  vi.useRealTimers();
});

function day(date: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${date}T00:00:00Z`));
}

function text(result: Awaited<ReturnType<typeof runToolContract>>) {
  return readCommonMark(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
}

describe('dated code validity', () => {
  it.each([
    ['2026-12-31', 'C8002', 'valid_billable'],
    ['2027-01-01', 'C8002', 'terminated'],
    ['2026-12-31', 'C1610', 'valid_not_billable'],
    ['2027-01-01', 'C1610', 'valid_billable'],
    ['2027-03-31', 'J7065', 'valid_not_billable'],
    ['2027-04-01', 'J7065', 'valid_billable'],
    ['2027-04-02', 'J7065', 'valid_billable'],
    ['2027-03-31', 'L30.8', 'valid_billable'],
    ['2027-04-01', 'L30.8', 'valid_header'],
    ['2027-03-31', 'L30.81', 'valid_not_billable'],
    ['2027-04-01', 'L30.81', 'valid_billable'],
    ['2027-03-31', '02703Z7', 'valid_not_billable'],
    ['2027-04-01', '02703Z7', 'valid_billable'],
    ['2026-10-01', 'XW0U3CC', 'valid_billable'],
    ['2026-10-01', 'XW0U4CC', 'valid_billable'],
  ])('%s %s is %s on check and decode', async (date, code, status) => {
    day(date);
    const result = await runToolContract(checkCodeTool, { code });
    const billable = status === 'valid_billable';
    expect(result.structuredContent).toMatchObject({ code, status, billable });
    expect(text(result)).toContain(billable ? 'Yes' : 'No');
    if (status === 'valid_not_billable') {
      const start = code === 'C1610' ? '2027-01-01' : '2027-04-01';
      expect(result.structuredContent).toMatchObject({ whyNot: expect.stringContaining(start) });
      expect(text(result)).toContain(start);
    }
    if (code === 'L30.8' && billable) {
      const { whyNot } = result.structuredContent as { whyNot: string };
      expect(whyNot).toMatch(/header on 2027-04-01/);
      expect(text(result)).toContain(whyNot);
    }
    const decode = await runToolContract(getCodeTool, getCodeTool.input.parse({ codes: [code] }));
    expect(decode.structuredContent).toMatchObject({
      found: [{ code, billable, header: status === 'valid_header' }],
    });
    expect(text(decode)).toContain(`billable: ${billable ? 'yes' : 'no'}`);
  });

  it.each(['2027-03-31', '2027-04-01'])(
    'filters and traverses the L30.8 transition on %s',
    async (date) => {
      day(date);
      const active = date === '2027-04-01';
      const search = await runToolContract(
        searchCodesTool,
        searchCodesTool.input.parse({
          query: 'specified dermatitis',
          billableOnly: true,
          system: 'ICD10CM',
          limit: 200,
        }),
      );
      expect(text(search)).toContain(active ? 'L30.89' : 'L30.8');
      expect(search.structuredContent).toMatchObject({
        codes: expect.arrayContaining([
          expect.objectContaining({ code: active ? 'L30.89' : 'L30.8' }),
        ]),
      });
      expect(search.structuredContent).not.toMatchObject({
        codes: expect.arrayContaining([
          expect.objectContaining({ code: active ? 'L30.8' : 'L30.89' }),
        ]),
      });
      const browse = await runToolContract(browseHierarchyTool, {
        node: 'L30.8',
        system: 'ICD10CM',
      });
      expect(browse.structuredContent).toMatchObject({
        codes: ['L30.81', 'L30.89'].map((code) => ({
          code,
          billable: active,
          addedDate: '2027-04-01',
        })),
      });
      expect(text(browse)).toContain('2027-04-01');
      const map = await runToolContract(mapCodesTool, {
        from: 'L30.8',
        direction: 'billable_descendants',
      });
      expect(map.structuredContent).toMatchObject({
        hits: active ? [{ value: 'L30.81' }, { value: 'L30.89' }] : [],
      });
      expect(text(map)).toContain(active ? 'L30.89' : 'billable');
    },
  );

  it('keeps modifiers separate from procedures even on a last valid day', async () => {
    day('2027-01-01');
    const check = await runToolContract(checkCodeTool, { code: 'jz' });
    expect(check.structuredContent).toMatchObject({
      status: 'valid_not_billable',
      billable: false,
      whyNot: expect.stringMatching(/modifier/i),
    });
    expect(text(check)).toMatch(/procedure/i);
    const lookup = await runToolContract(
      getCodeTool,
      getCodeTool.input.parse({ codes: ['JZ'], includeHierarchy: true }),
    );
    expect(lookup.structuredContent).toMatchObject({
      found: [
        { chapter: 'MODIFIER', parent: 'MODIFIER', addedDate: '2023-01-01', billable: false },
      ],
    });
    expect(text(lookup)).toContain('Zero drug amount discarded');
    for (const billableOnly of [false, true]) {
      const search = await runToolContract(
        searchCodesTool,
        searchCodesTool.input.parse({
          query: 'drug amount discarded',
          chapter: 'modifier',
          system: 'HCPCS',
          billableOnly,
        }),
      );
      expect(search.structuredContent).toMatchObject({
        codes: billableOnly
          ? []
          : expect.arrayContaining([expect.objectContaining({ code: 'JZ' })]),
      });
      expect(text(search).includes('JZ')).toBe(!billableOnly);
    }
  });

  it.each(['2027-03-31', '2027-04-01'])('warns after the release window on %s', async (date) => {
    day(date);
    const check = await runToolContract(checkCodeTool, { code: 'J0129' });
    expect(check.structuredContent).toMatchObject({
      releaseId: 'HCPCS 2027 January',
      effectiveStart: '2027-01-01',
      effectiveEnd: '2027-03-31',
    });
    expect(text(check)).toContain('HCPCS 2027 January');
    for (const r of [
      check,
      await runToolContract(getCodeTool, getCodeTool.input.parse({ codes: ['J0129', 'J0000X'] })),
      await runToolContract(mapCodesTool, { from: 'J0129', direction: 'children' }),
      await runToolContract(browseHierarchyTool, { system: 'HCPCS', node: 'J0129' }),
      await runToolContract(
        searchCodesTool,
        searchCodesTool.input.parse({ query: 'zzzznonexistent', system: 'HCPCS' }),
      ),
    ]) {
      expect(r.isError).toBeFalsy();
      if (date === '2027-04-01') {
        expect(r.structuredContent).toMatchObject({
          notice: expect.stringContaining('2027-03-31'),
        });
        expect(text(r)).toContain('2027-03-31');
      } else
        expect(r.structuredContent).not.toMatchObject({
          notice: expect.stringContaining('2027-03-31'),
        });
    }
    const rx = await runToolContract(checkCodeTool, { code: '6809' });
    expect(rx.structuredContent).toMatchObject({ status: 'valid', effectiveEnd: null });
    expect(rx.structuredContent).not.toHaveProperty('notice');
  });
});

describe('modifier end dates', () => {
  // MA was added 2020-01-01 and ended 2024-12-31. It never bills on its own, before or after.
  it.each([
    ['2024-12-31', 'valid_not_billable', /modifier/i],
    ['2025-01-01', 'terminated', /2024-12-31/],
  ])('reads modifier MA on %s as %s', async (date, status, whyNot) => {
    day(date);
    const check = await runToolContract(checkCodeTool, { code: 'MA', system: 'HCPCS' });
    expect(check.structuredContent).toMatchObject({
      status,
      billable: false,
      lastValidDate: '2024-12-31',
      whyNot: expect.stringMatching(whyNot),
    });
    expect(text(check)).toMatch(whyNot);
    const decode = await runToolContract(
      getCodeTool,
      getCodeTool.input.parse({ codes: ['MA'], system: 'HCPCS' }),
    );
    expect(decode.structuredContent).toMatchObject({
      found: [{ billable: false, addedDate: '2020-01-01', lastValidDate: '2024-12-31' }],
    });
    expect(text(decode)).toContain('addedDate: 2020-01-01, lastValidDate: 2024-12-31');
  });
});

describe('expired releases in mixed results and misses', () => {
  const occurrences = (value: string, part: string) => value.split(part).length - 1;

  it.each([
    ['2027-03-31', []],
    ['2027-04-01', ['HCPCS 2027 January']],
    [
      '2027-10-01',
      ['ICD-10-CM FY2027 (April update)', 'ICD-10-PCS FY2027 (April update)', 'HCPCS 2027 January'],
    ],
  ])('names each expired release once in a mixed decode on %s', async (date, expired) => {
    day(date);
    const result = await runToolContract(
      getCodeTool,
      getCodeTool.input.parse({ codes: ['J0129', 'G0556', 'E11.9', '0DTJ4ZZ', '6809'] }),
    );
    const { found, notice = '' } = result.structuredContent as {
      found: unknown[];
      notice?: string;
    };
    expect(found).toHaveLength(5);
    expect(occurrences(notice, ' ended on ')).toBe(expired.length);
    for (const release of expired) {
      expect(occurrences(notice, `${release} ended on `)).toBe(1);
      expect(text(result)).toContain(`${release} ended on `);
    }
  });

  it('leaves the other systems out of a decode that reads none of the expired release', async () => {
    day('2027-04-01');
    const result = await runToolContract(
      getCodeTool,
      getCodeTool.input.parse({ codes: ['E11.9', '6809'] }),
    );
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it.each(['2027-03-31', '2027-04-01'])('qualifies misses by the release on %s', async (date) => {
    day(date);
    const misses = [
      await runToolContract(checkCodeTool, { code: 'J9999Z', system: 'HCPCS' }),
      await runToolContract(
        getCodeTool,
        getCodeTool.input.parse({ codes: ['J9999Z'], system: 'HCPCS' }),
      ),
      await runToolContract(mapCodesTool, {
        from: 'J9999Z',
        direction: 'children',
        system: 'HCPCS',
      }),
      await runToolContract(browseHierarchyTool, { system: 'HCPCS', node: 'J9999Z' }),
    ];
    for (const miss of misses) {
      expect(miss.isError).toBe(true);
      const { error } = miss.structuredContent as { error: { message: string } };
      expect(error.message.includes('HCPCS 2027 January ended on 2027-03-31')).toBe(
        date === '2027-04-01',
      );
      expect(text(miss)).toContain(error.message);
    }
  });
});

describe('billable descendants, page by page', () => {
  async function walk(args: Record<string, unknown>) {
    const values: string[] = [];
    let pages = 0;
    let cursor: string | undefined;
    do {
      const result = await runToolContract(mapCodesTool, {
        ...args,
        direction: 'billable_descendants',
        ...(cursor ? { cursor } : {}),
      } as never);
      expect(result.isError).toBeFalsy();
      const page = result.structuredContent as {
        hits: { billable: boolean; header: boolean; value: string }[];
        nextCursor?: string;
      };
      const rendered = text(result);
      for (const hit of page.hits) {
        expect(hit).toMatchObject({ billable: true, header: false });
        expect(rendered).toContain(hit.value);
        values.push(hit.value);
      }
      pages++;
      cursor = page.nextCursor;
    } while (cursor);
    return { pages, values };
  }

  // Counts are the billable lines under each prefix in the CMS April order files.
  it.each([
    ['S82.66', 'ICD10CM', 1, 16, 'S82.66XA'],
    ['S82', 'ICD10CM', 200, 3096, 'S82.66XA'],
    ['B00', undefined, 1, 15, 'B00.9'],
    ['B00', 'ICD10PCS', 1, 4, 'B00B0ZZ'],
    ['0DT', 'ICD10PCS', 200, 106, '0DTJ4ZZ'],
  ])(
    'walks %s (system %s) at limit %i to %i distinct codes',
    async (from, system, limit, count, member) => {
      day('2027-04-01');
      const { pages, values } = await walk({ from, limit, ...(system ? { system } : {}) });
      expect(values).toHaveLength(count);
      expect(new Set(values).size).toBe(count);
      expect(pages).toBe(Math.ceil(count / limit));
      expect(values).toContain(member);
      expect(values).not.toContain(from);
    },
  );

  it('keeps only the HCPCS C codes valid on the day', async () => {
    day('2027-01-01');
    const rows = await bundledRows<{ code: string }>(
      `SELECT code FROM codes WHERE system = 'HCPCS' AND header = 0 AND chapter = 'C'
         AND effective <= '20270101' AND (terminated IS NULL OR terminated >= '20270101')
        ORDER BY code`,
    );
    const { values } = await walk({ from: 'C', system: 'HCPCS', limit: 200 });
    expect(values).toHaveLength(390);
    expect(values).toEqual(rows.map((row) => row.code));
    expect(values).not.toContain('C1300');
  });

  it('tells ended children, a leaf and a page past the end apart', async () => {
    day('2027-01-01');
    const call = async (args: Record<string, unknown>) => {
      const result = await runToolContract(mapCodesTool, {
        direction: 'billable_descendants',
        ...args,
      } as never);
      expect(result.structuredContent).toMatchObject({ hits: [] });
      const { notice } = result.structuredContent as { notice: string };
      expect(text(result)).toContain(notice);
      return notice;
    };
    expect(await call({ from: 'MODIFIER', system: 'HCPCS' })).toContain('no billable descendants');
    const leaf = await call({ from: 'E11.9' });
    expect(leaf).not.toContain('no billable descendants');
    const past = await call({
      from: 'S82.66',
      cursor: Buffer.from(JSON.stringify({ offset: 500, limit: 50 })).toString('base64url'),
    });
    expect(past).toContain('past the last billable_descendants result');
  });
});
