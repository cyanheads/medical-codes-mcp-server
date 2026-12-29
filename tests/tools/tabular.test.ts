/**
 * @fileoverview CMS tabular XML through ingestion and both MCP output surfaces.
 * @module tests/tools/tabular.test
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { encodeNextCursor } from '@/mcp-server/tools/definitions/_pagination.js';
import { browseHierarchyTool } from '@/mcp-server/tools/definitions/browse-hierarchy.tool.js';
import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';
import {
  closeCodeIndexService,
  initCodeIndexService,
} from '@/services/code-index/code-index-service.js';

const dir = mkdtempSync(join(tmpdir(), 'medcode-tabular-'));
const cm = `<ICD10CM.tabular><version>2027</version>
  <chapter><desc>Injury (S00-T88)</desc><notes><note>Chapter instruction</note></notes>
    <section id="T07"><desc>Single (T07)</desc><excludes1><note>Block exclusion</note></excludes1>
      <diag><name>T07</name><notes><note>Category note</note></notes></diag>
    </section>
    <section id="T20-T32"><desc>Summary (T20-T32)</desc><includes><note>Summary note</note></includes></section>
    <section id="T20-T25"><desc>Burns (T20-T25)</desc><diag><name>T20</name>
      <inclusionTerm><note>Category only</note></inclusionTerm>
      <includes><note>Burn &amp; corrosion</note></includes>
      <useAdditionalCode><note>Lead:</note><note>First</note></useAdditionalCode>
      <useAdditionalCode><note>Second</note></useAdditionalCode>
      <diag><name>T20.0</name><sevenChrNote><note>Choose</note></sevenChrNote>
        <sevenChrDef><extension char="A">initial encounter</extension></sevenChrDef>
      </diag>
      <diag><name>T21</name></diag>
    </diag></section>
    <section id="T30-T32"><desc>Other (T30-T32)</desc><diag><name>T32</name></diag></section>
    <section id="T33-T34"><desc>Frostbite (T33-T34)</desc><diag><name>T33</name></diag></section>
  </chapter></ICD10CM.tabular>`;

function table(code: string, label: string) {
  return `<pcsTable><axis pos="1"><label code="${code[0]}">Section</label></axis>
    <axis pos="2"><label code="${code[1]}">${label}</label></axis>
    <axis pos="3"><label code="${code[2]}">Operation</label></axis></pcsTable>`;
}

let log: string;
beforeAll(async () => {
  writeFileSync(join(dir, 'icd10cm_tabular_2027.xml'), cm);
  writeFileSync(
    join(dir, 'icd10pcs_tables_2027.xml'),
    `<ICD10PCS.tabular><version>2027</version>
    ${table('0DT', 'Gastrointestinal System')}${table('027', 'Heart')}${table('B00', 'CNS')}
  </ICD10PCS.tabular>`,
  );
  log = execFileSync('bun', ['tests/helpers/tabular-fixture.ts', dir], { encoding: 'utf8' });
  vi.stubEnv('MEDCODE_DB_PATH', join(dir, 'test.db'));
  await initCodeIndexService();
});

afterAll(() => {
  closeCodeIndexService();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('indexes direct diagnosis terms only, in source order', () => {
  expect(log).toContain(
    '[{"code":"T20","term":"Category only"},{"code":"T20","term":"Burn & corrosion"}]',
  );
});

async function walk(system: 'ICD10CM' | 'ICD10PCS', node: string, keys: string[]) {
  let cursor: string | undefined;
  for (const [i, key] of keys.entries()) {
    const page = await runToolContract(browseHierarchyTool, {
      system,
      node,
      limit: 1,
      ...(cursor ? { cursor } : {}),
    });
    const result = page.structuredContent;
    expect(result).toMatchObject({ shown: 1, cap: 1, truncated: i + 1 < keys.length });
    if (system === 'ICD10PCS' && node.length < 2) {
      expect(result).toMatchObject({
        kind: 'axes',
        axes: [{ position: node.length + 1, value: key }],
      });
    } else {
      expect(result).toMatchObject({ kind: 'codes', codes: [{ code: key }] });
    }
    expect(JSON.stringify(page.content)).toContain(key);
    if (key.includes('-')) {
      const range = node ? 'block' : 'chapter';
      expect(result).toMatchObject({ codes: [{ range, header: true, billable: false }] });
      expect(JSON.stringify(page.content)).toContain(`${range} range (browse only)`);
    }
    cursor = (result as { nextCursor?: string }).nextCursor;
    expect(Boolean(cursor)).toBe(i + 1 < keys.length);
  }
  const past = await runToolContract(browseHierarchyTool, {
    system,
    node,
    cursor: encodeNextCursor({ offset: keys.length - 1, limit: 1 }),
  });
  expect(past.structuredContent).toMatchObject({
    shown: 0,
    notice: expect.stringContaining('past the last'),
  });
  expect(JSON.stringify(past.content)).toContain('past the last');
}

it('walks chapters, blocks and categories in source order and rejects summary ranges', async () => {
  await walk('ICD10CM', '', ['S00-T88']);
  await walk('ICD10CM', 's00-t88', ['T07', 'T20-T25', 'T30-T32', 'T33-T34']);
  await walk('ICD10CM', 'T20-T25', ['T20', 'T21']);
  await walk('ICD10CM', 'T20', ['T20.0']);
  const miss = await runToolContract(browseHierarchyTool, { system: 'ICD10CM', node: 'T20-T32' });
  expect(miss.structuredContent).toMatchObject({ error: { data: { reason: 'unknown_node' } } });
  expect(JSON.stringify(miss.content)).toContain('unknown_node');
});

it('pages PCS axes, tables and complete codes, with actual labels', async () => {
  await walk('ICD10PCS', '', ['0', 'B']);
  await walk('ICD10PCS', '0', ['2', 'D']);
  await walk('ICD10PCS', '0D', ['0DT']);
  await walk('ICD10PCS', '0DTJ4Z', ['0DTJ4ZZ']);
  const out = await runToolContract(browseHierarchyTool, { system: 'ICD10PCS', node: '0' });
  expect(out.structuredContent).toMatchObject({
    axes: [{ meaning: 'Heart' }, { meaning: 'Gastrointestinal System' }],
  });
  expect(JSON.stringify(out.content)).toContain('Gastrointestinal System');
});

it('preserves instruction order, scope and attribution independently of the code hierarchy', async () => {
  const codes = ['T20.0XXA', 'T21', 'T33', 'T07', 'T20', '0DT'];
  const plain = await runToolContract(getCodeTool, { codes });
  expect(JSON.stringify(plain.structuredContent)).not.toContain('"notes"');
  for (const includeHierarchy of [false, true]) {
    const out = await runToolContract(getCodeTool, { codes, includeNotes: true, includeHierarchy });
    const chapter = { type: 'note', from: 'S00-T88', text: 'Chapter instruction' };
    const summary = { type: 'includes', from: 'T20-T32', text: 'Summary note' };
    const { found } = out.structuredContent as { found: { notes?: unknown[] }[] };
    expect(found[0]?.notes).toEqual([
      chapter,
      summary,
      { type: 'includes', from: 'T20', text: 'Burn & corrosion' },
      ...['Lead:', 'First', 'Second'].map((text) => ({
        type: 'useAdditionalCode',
        from: 'T20',
        text,
      })),
      ...['Choose', 'A — initial encounter'].map((text) => ({
        type: 'seventhCharacter',
        from: 'T20.0',
        text,
      })),
    ]);
    expect(found[1]?.notes).toEqual([chapter, summary]);
    expect(found[2]?.notes).toEqual([chapter]);
    expect(found[3]?.notes).toEqual([
      chapter,
      { type: 'excludes1', from: 'block T07', text: 'Block exclusion' },
      { type: 'note', from: 'T07', text: 'Category note' },
    ]);
    expect(found[4]?.notes).toContainEqual({
      type: 'inclusionTerm',
      from: 'T20',
      text: 'Category only',
    });
    expect(found[5]).not.toHaveProperty('notes');
    expect(JSON.stringify(out.content)).toContain(
      'seventhCharacter (from T20.0): A — initial encounter',
    );
    expect(JSON.stringify(out.content)).toContain('excludes1 (from block T07): Block exclusion');
  }
});
