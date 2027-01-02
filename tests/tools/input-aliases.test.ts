/**
 * @fileoverview Argument-key normalization, the stage that runs between the wire
 * and the Zod parse. An undeclared root key whose case-folded form (`-`/`_`
 * stripped, lowercased) names exactly one declared key is rewritten to it, so a
 * caller that reached for `billable_only` gets the `billableOnly` filter it meant
 * instead of a rejection it has to guess its way out of.
 *
 * This is deliberately narrow, and the boundaries are the point:
 *
 *  - it rewrites only when the declared key is ABSENT — a call that sends both
 *    keeps the declared value and the leftover alias is rejected by name, since
 *    the two could disagree and nothing can decide which the caller meant;
 *  - it never invents a target: a key that folds to no declared key, or that is
 *    simply a misspelling, still fails loudly;
 *  - `inputSchema` is byte-identical either way, so the advertised contract stays
 *    the declared spelling and no client learns to send the alias.
 * @module tests/tools/input-aliases.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { resolveSystemToken, systemSchema } from '@/mcp-server/tools/definitions/_schema.js';
import { browseHierarchyTool } from '@/mcp-server/tools/definitions/browse-hierarchy.tool.js';
import { checkCodeTool } from '@/mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import { mapCodesTool } from '@/mcp-server/tools/definitions/map-codes.tool.js';
import { searchCodesTool } from '@/mcp-server/tools/definitions/search-codes.tool.js';
import { ensureIndex } from '../helpers/index-fixture.ts';

/**
 * An alias is undeclared by construction, so it cannot be expressed at
 * `runToolContract`'s typed `input`. The cast is confined here — every call
 * hands the runner a raw argument bag, which is what a client sends.
 */
const callWithRawArgs = runToolContract as unknown as (
  tool: unknown,
  args: Record<string, unknown>,
) => ReturnType<typeof runToolContract>;

beforeAll(async () => {
  await ensureIndex();
});

describe('argument-key normalization', () => {
  it.each([
    ['E11', 'children'],
    ['198440', 'rxcui_to_ingredients'],
  ])('maps code %s through the from field on %s', async (code, direction) => {
    const canonical = await callWithRawArgs(mapCodesTool, { from: code, direction });
    expect(canonical.structuredContent).toMatchObject({
      from: code,
      direction,
      hits: expect.any(Array),
    });
    const aliased = await callWithRawArgs(mapCodesTool, { code, direction });
    expect(aliased.structuredContent).toEqual(canonical.structuredContent);
    expect(aliased.content).toEqual(canonical.content);
  });

  it.each([
    [{ code: 'E11', from: 'E11' }, 'code'],
    [{ code: ' ' }, 'from'],
    [{ code: 'E11', stray: true }, 'stray'],
  ])('rejects invalid map source %j', async (args, field) => {
    const reply = await callWithRawArgs(mapCodesTool, { ...args, direction: 'children' });
    expect(reply.structuredContent).toMatchObject({
      error: {
        code: -32602,
        message: expect.stringContaining(field),
        data: { reason: 'invalid_arguments' },
      },
    });
    expect(reply.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(field) })]),
    );
  });

  it('advertises from as the required mapping source', () => {
    const schema = z.toJSONSchema(mapCodesTool.input, { io: 'input' });
    expect(schema.required).toEqual(['from', 'direction']);
    expect(schema.properties).not.toHaveProperty('code');
  });
  it.each([
    [checkCodeTool, { code: 'E11.9' }, { system: '' }],
    [getCodeTool, { code: 'E11.9' }, { system: '' }],
    [searchCodesTool, { query: 'cholera' }, { system: '' }],
    [mapCodesTool, { from: '161', direction: 'rxcui_to_classes' }, { classType: '', system: '' }],
    [mapCodesTool, { from: 'E11', direction: 'children' }, { classType: '', system: '' }],
  ] as const)('omits empty optional enums on %s', async (tool, args, empty) => {
    const omitted = await callWithRawArgs(tool, args);
    const supplied = await callWithRawArgs(tool, { ...args, ...empty });
    expect(supplied.isError).toBeFalsy();
    expect(supplied.structuredContent).toEqual(omitted.structuredContent);
    expect(supplied.content).toEqual(omitted.content);
  });

  it('still requires the browse system and rejects whitespace-only filters', async () => {
    for (const [tool, args] of [
      [browseHierarchyTool, { system: '' }],
      [checkCodeTool, { code: 'E11.9', system: '  ' }],
    ] as const) {
      const reply = await callWithRawArgs(tool, args);
      expect(reply.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(reply.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining('system') }),
        ]),
      );
    }
  });

  it('accepts code as a synonym for a batch of one', async () => {
    const canonical = await callWithRawArgs(getCodeTool, { codes: ['A00.0'] });
    const aliased = await callWithRawArgs(getCodeTool, { code: 'A00.0' });
    expect(aliased.isError).toBeFalsy();
    expect(aliased.structuredContent).toEqual(canonical.structuredContent);
    expect(aliased.content).toEqual(canonical.content);
  });

  it.each([
    [{ code: 'A00.0', codes: ['E11.9'] }, 'code'],
    [{ code: ' ' }, 'codes'],
    [{ code: 'A00.0', stray: true }, 'stray'],
    [{ code: Array.from({ length: 51 }, () => 'A00.0') }, 'codes'],
  ])('rejects invalid or conflicting aliased inputs %j', async (args, field) => {
    const reply = await callWithRawArgs(getCodeTool, args);
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent).toMatchObject({
      error: {
        code: -32602,
        data: { reason: 'invalid_arguments' },
        message: expect.stringContaining(field),
      },
    });
    expect(reply.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining('invalid_arguments'),
        }),
      ]),
    );
  });
  it('applies a snake_case alias of a declared camelCase filter', async () => {
    const aliased = await callWithRawArgs(searchCodesTool, {
      query: 'cholera',
      billable_only: true,
    });
    const declared = await callWithRawArgs(searchCodesTool, {
      query: 'cholera',
      billableOnly: true,
    });

    expect(aliased.isError).toBeFalsy();
    // The filter actually ran: the echoed appliedFilters and the returned rows
    // match the declared-spelling call exactly, rather than the unfiltered set.
    expect(aliased.structuredContent).toEqual(declared.structuredContent);
    expect(
      (aliased.structuredContent as { appliedFilters: { billableOnly: boolean } }).appliedFilters
        .billableOnly,
    ).toBe(true);
  });

  it('carries the alias through to a flag that changes the returned shape', async () => {
    const aliased = await callWithRawArgs(getCodeTool, {
      codes: ['A00.0'],
      include_hierarchy: true,
    });

    expect(aliased.isError).toBeFalsy();
    const [found] = (aliased.structuredContent as { found: Record<string, unknown>[] }).found;
    // `parent` / `children` / `childrenTruncated` are present only when the flag
    // was honored — the plain lookup omits all three.
    expect(found).toMatchObject({ code: 'A00.0', parent: 'A00', childrenTruncated: false });
    expect(found?.children).toEqual([]);
  });

  it('keeps the declared key when a call sends both, and rejects the leftover alias', async () => {
    const result = await callWithRawArgs(searchCodesTool, {
      query: 'cholera',
      billableOnly: false,
      billable_only: true,
    });

    expect(result.isError).toBe(true);
    const envelope = result.structuredContent as {
      error: { code: number; data?: { reason?: string }; message: string };
    };
    expect(envelope.error.code).toBe(-32602);
    expect(envelope.error.data?.reason).toBe('invalid_arguments');
    expect(envelope.error.message).toContain('billable_only');
  });

  it('still rejects a misspelling that folds to no declared key', async () => {
    const result = await callWithRawArgs(searchCodesTool, { query: 'cholera', billble_only: true });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32602, message: expect.stringContaining('billble_only') },
    });
  });

  it('advertises the original batch input schema without the singular alias', () => {
    const inputSchema = z.toJSONSchema(getCodeTool.input, { io: 'input' });
    expect(Object.keys(inputSchema.properties ?? {})).toEqual([
      'codes',
      'system',
      'includeNotes',
      'includeHierarchy',
    ]);
    expect(inputSchema.required).toEqual(['codes']);
    expect(inputSchema.properties?.codes).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: { type: 'string' },
    });
  });

  it('advertises only the declared spelling — no alias reaches inputSchema', () => {
    const schema = z.toJSONSchema(searchCodesTool.input, { io: 'input' }) as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).toContain('billableOnly');
    expect(Object.keys(schema.properties)).not.toContain('billable_only');
  });
});

describe('system label folding and canonical schema parity (#112, #127)', () => {
  it.each([
    ['ICD10CM', 'ICD10CM'],
    ['icd10cm', 'ICD10CM'],
    [' ICD10CM ', 'ICD10CM'],
    ['ICD-10-CM', 'ICD10CM'],
    ['icd-10-cm', 'ICD10CM'],
    ['ICD 10 CM', 'ICD10CM'],
    ['ICD\u201010\u2010CM', 'ICD10CM'],
    ['ICD\u201110\u2011CM', 'ICD10CM'],
    ['ICD\u201210\u2012CM', 'ICD10CM'],
    ['ICD\u201310\u2013CM', 'ICD10CM'],
    ['ICD\u201410\u2014CM', 'ICD10CM'],
    ['ICD\u201510\u2015CM', 'ICD10CM'],
    ['ICD\u221210\u2212CM', 'ICD10CM'],
    ['ICD_10_CM', 'ICD10CM'],
    ['ICD.10.CM', 'ICD10CM'],
    ['ICD10PCS', 'ICD10PCS'],
    ['ICD-10-PCS', 'ICD10PCS'],
    ['icd-10-pcs', 'ICD10PCS'],
    ['ICD 10 PCS', 'ICD10PCS'],
    ['\tICD_10_PCS\n', 'ICD10PCS'],
    ['HCPCS', 'HCPCS'],
    ['hcpcs', 'HCPCS'],
    ['HCPCS Level II', 'HCPCS'],
    ['hcpcs level ii', 'HCPCS'],
    ['HCPCS-Level-II', 'HCPCS'],
    ['HCPCS_Level_II', 'HCPCS'],
    ['RXNORM', 'RXNORM'],
    ['RxNorm', 'RXNORM'],
    ['rxnorm', 'RXNORM'],
    [' Rx-Norm ', 'RXNORM'],
  ] as const)('resolveSystemToken and systemSchema fold %j to %s', (raw, expected) => {
    expect(resolveSystemToken(raw)).toBe(expected);
    expect(systemSchema.parse(raw)).toBe(expected);
  });

  it.each([
    'ICD-10',
    'LOINC',
    'CPT',
    'ICD-9-CM',
    'HCPCS Level I',
    'HCPCS Level 2',
    '',
    '   ',
    '---',
    '__proto__',
    'constructor',
    'toString',
  ])('resolveSystemToken returns undefined and systemSchema rejects %j', (raw) => {
    expect(resolveSystemToken(raw)).toBeUndefined();
    expect(systemSchema.safeParse(raw).success).toBe(false);
  });

  it.each([123, true, null, undefined, [], {}])('systemSchema rejects non-string %j', (raw) => {
    expect(systemSchema.safeParse(raw).success).toBe(false);
  });

  it('omits null optional system across all four optional tools', async () => {
    for (const [tool, args] of [
      [checkCodeTool, { code: 'E11.9' }],
      [getCodeTool, { codes: ['E11.9'] }],
      [searchCodesTool, { query: 'cholera' }],
      [mapCodesTool, { from: 'E11', direction: 'children' }],
    ] as const) {
      const omitted = await callWithRawArgs(tool, args);
      const withNull = await callWithRawArgs(tool, { ...args, system: null });
      expect(withNull.isError).toBeFalsy();
      expect(withNull.structuredContent).toEqual(omitted.structuredContent);
      expect(withNull.content).toEqual(omitted.content);
    }
  });

  it('folds case-variant and whitespace-padded canonical IDs across all five tools', async () => {
    for (const [tool, base, canonical, variant] of [
      [checkCodeTool, { code: 'E11.9' }, 'ICD10CM', 'icd10cm'],
      [checkCodeTool, { code: 'E11.9' }, 'ICD10CM', ' ICD10CM '],
      [checkCodeTool, { code: '161' }, 'RXNORM', 'RxNorm'],
      [searchCodesTool, { query: 'cholera' }, 'ICD10CM', 'icd10cm'],
      [searchCodesTool, { query: 'acetaminophen' }, 'RXNORM', 'RxNorm'],
      [getCodeTool, { codes: ['E11.9'] }, 'ICD10CM', ' icd10cm '],
      [getCodeTool, { codes: ['J0120'] }, 'HCPCS', 'hcpcs'],
      [mapCodesTool, { from: 'E11', direction: 'children' }, 'ICD10CM', 'icd10cm'],
      [mapCodesTool, { from: '198440', direction: 'rxcui_to_classes' }, 'RXNORM', 'RxNorm'],
      [browseHierarchyTool, { node: '0DT' }, 'ICD10PCS', ' icd10pcs '],
      [browseHierarchyTool, {}, 'RXNORM', 'RxNorm'],
    ] as const) {
      const expected = await callWithRawArgs(tool, { ...base, system: canonical });
      const actual = await callWithRawArgs(tool, { ...base, system: variant });
      expect(actual.isError, `${variant} on ${tool.name}`).toBeFalsy();
      expect(actual.structuredContent).toEqual(expected.structuredContent);
      expect(actual.content).toEqual(expected.content);
    }
  });

  it('keeps canonical advertised inputSchema on all five system-taking tools', () => {
    for (const { tool, required, description } of [
      {
        tool: checkCodeTool,
        required: ['code'],
        description:
          "Force the lookup into this system. Omit to auto-detect from the code's shape.",
      },
      {
        tool: searchCodesTool,
        required: undefined,
        description: 'Restrict results to one system. Omit to search all bundled systems.',
      },
      {
        tool: getCodeTool,
        required: ['codes'],
        description:
          'Force every code to be looked up in this system, which also skips the NDC decode. Omit to auto-detect per code.',
      },
      {
        tool: mapCodesTool,
        required: ['from', 'direction'],
        description:
          'Select a hierarchy system or omit to auto-detect. CMS directions accept only HCPCS. RxNorm and RxClass directions accept only RXNORM.',
      },
      {
        tool: browseHierarchyTool,
        required: ['system'],
        description: 'The code system to browse.',
      },
    ] as const) {
      const jsonSchema = z.toJSONSchema(tool.input, {
        io: 'input',
        target: 'draft-2020-12',
      }) as Record<string, unknown>;
      const stdSchema = (
        tool.input as unknown as {
          '~standard': { jsonSchema: { input(opts: { target: string }): Record<string, unknown> } };
        }
      )['~standard'].jsonSchema.input({ target: 'draft-2020-12' });

      expect(jsonSchema, tool.name).toEqual(stdSchema);
      expect(jsonSchema, tool.name).not.toHaveProperty('$defs');
      expect(JSON.stringify(jsonSchema), tool.name).not.toContain('$ref');
      expect(jsonSchema.required, tool.name).toEqual(required);
      expect((jsonSchema.properties as Record<string, unknown>).system, tool.name).toEqual({
        type: 'string',
        enum: ['ICD10CM', 'ICD10PCS', 'HCPCS', 'RXNORM'],
        description,
      });
    }
  });

  it.each([
    [checkCodeTool, { code: 'E11.9' }, 'ICD10CM', 'ICD-10-CM'],
    [checkCodeTool, { code: 'E11.9' }, 'ICD10CM', 'icd-10-cm'],
    [checkCodeTool, { code: 'E11.9' }, 'ICD10CM', 'ICD 10 CM'],
    [checkCodeTool, { code: 'E11.9' }, 'ICD10CM', 'ICD\u201310\u2013CM'],
    [checkCodeTool, { code: 'E11.9' }, 'ICD10CM', 'ICD_10_CM'],
    [checkCodeTool, { code: 'A0100' }, 'HCPCS', 'HCPCS Level II'],
    [searchCodesTool, { query: 'I10' }, 'ICD10CM', 'ICD-10-CM'],
    [searchCodesTool, { query: 'resection' }, 'ICD10PCS', 'ICD-10-PCS'],
    [searchCodesTool, { query: 'injection' }, 'HCPCS', 'hcpcs level ii'],
    [getCodeTool, { codes: ['E11.9'] }, 'ICD10CM', 'ICD-10-CM'],
    [getCodeTool, { codes: ['0DTJ4ZZ'] }, 'ICD10PCS', 'ICD 10 PCS'],
    [getCodeTool, { codes: ['J0120'] }, 'HCPCS', 'HCPCS Level II'],
    [mapCodesTool, { from: 'E11', direction: 'children' }, 'ICD10CM', 'ICD-10-CM'],
    [mapCodesTool, { from: '0DT', direction: 'children' }, 'ICD10PCS', 'ICD-10-PCS'],
    [browseHierarchyTool, { node: '0DT' }, 'ICD10PCS', 'ICD-10-PCS'],
    [browseHierarchyTool, {}, 'HCPCS', 'HCPCS Level II'],
    [browseHierarchyTool, {}, 'ICD10CM', 'ICD-10-CM'],
    [browseHierarchyTool, {}, 'RXNORM', 'RxNorm'],
  ] as const)(
    'folds display label %s on %s identically to canonical %s',
    async (tool, base, canonical, label) => {
      const expected = await callWithRawArgs(tool, { ...base, system: canonical });
      const actual = await callWithRawArgs(tool, { ...base, system: label });
      expect(actual.isError).toBeFalsy();
      expect(actual.structuredContent).toEqual(expected.structuredContent);
      expect(actual.content).toEqual(expected.content);
    },
  );

  it('combines display-label system with inputAliases, blank optionals, and applicability checks', async () => {
    // get_code: singular code alias + display label
    const getCanonical = await callWithRawArgs(getCodeTool, {
      codes: ['E11.9'],
      system: 'ICD10CM',
    });
    const getCombined = await callWithRawArgs(getCodeTool, {
      code: 'E11.9',
      system: 'ICD-10-CM',
    });
    expect(getCombined.isError).toBeFalsy();
    expect(getCombined.structuredContent).toEqual(getCanonical.structuredContent);
    expect(getCombined.content).toEqual(getCanonical.content);

    // map_codes: code alias + display label + blank classType
    const mapCanonical = await callWithRawArgs(mapCodesTool, {
      from: 'E11',
      direction: 'children',
      system: 'ICD10CM',
    });
    const mapCombined = await callWithRawArgs(mapCodesTool, {
      code: 'E11',
      direction: 'children',
      system: 'ICD-10-CM',
      classType: '',
    });
    expect(mapCombined.isError).toBeFalsy();
    expect(mapCombined.structuredContent).toEqual(mapCanonical.structuredContent);
    expect(mapCombined.content).toEqual(mapCanonical.content);

    // map_codes: folded ICD-10-CM reaches handler and trips field_not_applicable on rxcui_to_classes
    const wrongSystem = await callWithRawArgs(mapCodesTool, {
      from: '198440',
      direction: 'rxcui_to_classes',
      system: 'ICD-10-CM',
    });
    expect(wrongSystem.isError).toBe(true);
    expect(wrongSystem.structuredContent).toMatchObject({
      error: { code: -32602, data: { reason: 'field_not_applicable' } },
    });
    expect(wrongSystem.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('field_not_applicable') }),
      ]),
    );

    // map_codes: system-token miss guidance shares Unicode dash and underscore normalization
    for (const [from, direction] of [
      ['ICD\u201310\u2013CM', 'parents'],
      ['ICD_10_CM', 'class_to_rxcuis'],
    ] as const) {
      const miss = await callWithRawArgs(mapCodesTool, { from, direction });
      expect(miss.isError).toBe(true);
      expect(miss.structuredContent).toMatchObject({
        error: {
          data: { reason: 'no_mapping' },
          message: expect.stringContaining('is a code system'),
        },
      });
    }
  });

  it('rejects an overlong garbage system string cleanly in linear time', async () => {
    const huge = '- '.repeat(40_000);
    const result = await callWithRawArgs(checkCodeTool, { code: 'E11.9', system: huge });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: -32602, data: { reason: 'invalid_arguments' } },
    });
  });
});
