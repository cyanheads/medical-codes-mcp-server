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
import { readCommonMark } from '../helpers/commonmark.ts';
import { withIsolatedIndex } from '../helpers/isolated-index.ts';

function seedTabularDb(
  dbPath: string,
  xmlDir: string,
  rows: readonly {
    billable: boolean;
    code: string;
    header: boolean;
    parent: string | null;
    system: 'ICD10CM' | 'ICD10PCS';
  }[],
): void {
  execFileSync(
    'bun',
    [
      '-e',
      `import {createDbWriter} from './scripts/_db-writer.ts';
      import {ingestTabular} from './scripts/ingest/tabular.ts';
      const rows = JSON.parse(process.argv[3]);
      const w = createDbWriter(process.argv[1]);
      const counts = new Map();
      for (const row of rows) {
        w.addCode({...row, chapter: row.code[0], longDesc: row.code, shortDesc: null, effective: null, terminated: null});
        counts.set(row.system, (counts.get(row.system) ?? 0) + 1);
      }
      for (const [system, codeCount] of counts) {
        w.writeMeta({system, codeCount, releaseId: 'fixture', effectiveStart: null, effectiveEnd: null, sourceUrl: null});
      }
      ingestTabular(w.db, process.argv[2], '2027');
      w.finalize();`,
      dbPath,
      xmlDir,
      JSON.stringify(rows),
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  );
}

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

it('keeps ordinary dotted subcategory notes on their own code', async () => {
  await withIsolatedIndex(
    'medcode-tabular-sub-',
    (subDir, subDb) => {
      writeFileSync(
        join(subDir, 'icd10cm_tabular_2027.xml'),
        `<ICD10CM.tabular><version>2027</version>
          <chapter><desc>Symptoms (R00-R99)</desc>
            <section id="R40-R46"><desc>Cognition (R40-R46)</desc>
              <diag><name>R40</name><desc>Somnolence</desc>
                <diag><name>R40.2</name><desc>Coma</desc>
                  <notes><note>One code from each subcategory is required</note></notes>
                  <diag><name>R40.24</name><desc>Glasgow coma scale</desc></diag>
                </diag>
              </diag>
            </section>
          </chapter>
        </ICD10CM.tabular>`,
      );
      seedTabularDb(
        subDb,
        subDir,
        (
          [
            ['R40', null],
            ['R402', 'R40'],
            ['R4024', 'R402'],
          ] as const
        ).map(([code, parent]) => ({
          system: 'ICD10CM',
          code,
          parent,
          billable: code === 'R4024',
          header: code !== 'R4024',
        })),
      );
    },
    async () => {
      const getMod = await import('@/mcp-server/tools/definitions/get-code.tool.js');
      const out = await runToolContract(getMod.getCodeTool, {
        codes: ['R40', 'R40.2', 'R40.24'],
        includeNotes: true,
      });
      const { found } = out.structuredContent as {
        found: { code: string; notes?: { from: string; text: string; type: string }[] }[];
      };
      expect(found[0]?.notes).toEqual([]);
      expect(found[1]?.notes).toEqual([
        { type: 'note', from: 'R40.2', text: 'One code from each subcategory is required' },
      ]);
      expect(found[2]?.notes).toEqual([
        { type: 'note', from: 'R40.2', text: 'One code from each subcategory is required' },
      ]);
    },
  );
});

it('attributes visualImpairment and its preceding WHO notes to H54 while preserving H54.8 and unrelated dotted notes', async () => {
  await withIsolatedIndex(
    'medcode-tabular-h54-',
    (subDir, subDb) => {
      writeFileSync(
        join(subDir, 'icd10cm_tabular_2027.xml'),
        `<ICD10CM.tabular><version>2027</version>
          <chapter><desc>Eye (H00-H59)</desc>
            <section id="H53-H54"><desc>Visual disturbances (H53-H54)</desc>
              <diag><name>H54</name><desc>Blindness and low vision</desc>
                <notes><note>For definition of visual impairment categories see table below</note></notes>
                <codeFirst><note>any associated underlying cause of the blindness</note></codeFirst>
                <excludes1><note>amaurosis fugax (G45.3)</note></excludes1>
                <diag><name>H54.0</name><desc>Blindness, both eyes</desc>
                  <inclusionTerm><note>Visual impairment categories 3, 4, 5 in both eyes.</note></inclusionTerm>
                </diag>
                <diag><name>H54.7</name><desc>Unspecified visual loss</desc>
                  <inclusionTerm><note>Visual impairment category 9 NOS</note></inclusionTerm>
                </diag>
                <diag><name>H54.8</name><desc>Legal blindness, as defined in USA</desc>
                  <inclusionTerm><note>Blindness NOS according to USA definition</note></inclusionTerm>
                  <excludes1><note>legal blindness with specification of impairment level (H54.0-H54.7)</note></excludes1>
                  <notes>
                    <note>The table below gives a classification of severity of visual impairment recommended by a WHO Study Group on the Prevention of Blindness, Geneva, 6-10 November 1972.</note>
                    <note>The term 'low vision' in category H54 comprises categories 1 and 2 of the table, the term 'blindness' categories 3, 4 and 5, and the term 'unqualified visual loss' category 9.</note>
                    <note>If the extent of the visual field is taken into account, patients with a field no greater than 10 but greater than 5 around central fixation should be placed in category 3 and patients with a field no greater than 5 around central fixation should be placed in category 4, even if the central acuity is not impaired.</note>
                  </notes>
                  <visualImpairment>
                    <visCategory>
                      <heading>Category of visual impairment</heading>
                      <visRange>
                        <heading>Visual acuity with best possible correction</heading>
                        <visMax><heading>Maximum less than:</heading></visMax>
                        <visMin><heading>Minimum equal to or better than:</heading></visMin>
                      </visRange>
                    </visCategory>
                    <visCategory>
                      <value>1</value>
                      <visRange><visMax><value>6/18</value></visMax><visMin><value>6/60</value></visMin></visRange>
                      <visRange><visMax><value>3/10(0.3)</value></visMax><visMin><value>1/10(0.1)</value></visMin></visRange>
                      <visRange><visMax><value>20/70</value></visMax><visMin><value>20/200</value></visMin></visRange>
                    </visCategory>
                    <visCategory>
                      <value>4</value>
                      <visRange><visMax><value>1/60(finger counting at one meter)</value></visMax><visMin><value>Light perception</value></visMin></visRange>
                      <visRange><visMax><value>1/50(0.02)</value></visMax></visRange>
                      <visRange><visMax><value>5/300</value></visMax></visRange>
                    </visCategory>
                    <visCategory>
                      <value>5</value>
                      <visRange><visMax><value>No light perception</value></visMax></visRange>
                    </visCategory>
                    <visCategory>
                      <value>9</value>
                      <visRange><visMax><value>Undetermined or unspecified</value></visMax></visRange>
                    </visCategory>
                  </visualImpairment>
                </diag>
              </diag>
            </section>
          </chapter>
          <chapter><desc>Special (U00-U85)</desc>
            <section id="U00-U49"><desc>Provisional (U00-U49)</desc>
              <diag><name>U09</name><desc>Post COVID-19 condition</desc>
                <diag><name>U09.9</name><desc>Post COVID-19 condition, unspecified</desc>
                  <notes><note>This code enables establishment of a link with COVID-19.</note></notes>
                </diag>
              </diag>
            </section>
          </chapter>
        </ICD10CM.tabular>`,
      );
      seedTabularDb(
        subDb,
        subDir,
        (
          [
            ['H54', null],
            ['H540', 'H54'],
            ['H540X33', 'H540'],
            ['H547', 'H54'],
            ['H548', 'H54'],
            ['U09', null],
            ['U099', 'U09'],
          ] as const
        ).map(([code, parent]) => ({
          system: 'ICD10CM',
          code,
          parent,
          billable: code.length >= 4,
          header: code.length === 3,
        })),
      );
    },
    async () => {
      const getMod = await import('@/mcp-server/tools/definitions/get-code.tool.js');
      const out = await runToolContract(getMod.getCodeTool, {
        codes: ['H54', 'H54.0X33', 'H54.7', 'H54.8', 'U09', 'U09.9'],
        includeNotes: true,
      });
      const { found } = out.structuredContent as {
        found: { code: string; notes?: { from: string; text: string; type: string }[] }[];
      };
      const expectedWhoAndTable = [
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
        const notes = found[idx]?.notes ?? [];
        expect(notes.slice(-expectedWhoAndTable.length)).toEqual(expectedWhoAndTable);
      }
      // H54.8 retains its own inclusionTerm and excludes1 on H54.8.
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
      // U09.9's note stays on U09.9 and is not lifted to U09.
      expect(found[4]?.notes).toEqual([]);
      expect(found[5]?.notes).toEqual([
        {
          type: 'note',
          from: 'U09.9',
          text: 'This code enables establishment of a link with COVID-19.',
        },
      ]);
      // CommonMark rendering preserves every emitted note verbatim.
      const rendered = readCommonMark(
        out.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
      );
      for (const entry of expectedWhoAndTable) {
        expect(rendered).toContain(`note (from H54): ${entry.text}`);
      }
    },
  );
});

it.each([
  [
    'unknown CM element',
    'icd10cm_tabular_2027.xml',
    `<ICD10CM.tabular><version>2027</version><chapter><desc>A (A00-A09)</desc><section id="A00"><desc>A (A00)</desc><diag><name>A00</name><surprise>x</surprise></diag></section></chapter></ICD10CM.tabular>`,
    /Unexpected tabular XML element <surprise> under <diag>/,
  ],
  [
    'unexpected CM nesting (visualImpairment under section)',
    'icd10cm_tabular_2027.xml',
    `<ICD10CM.tabular><version>2027</version><chapter><desc>A (A00-A09)</desc><section id="A00"><desc>A (A00)</desc><visualImpairment/><diag><name>A00</name></diag></section></chapter></ICD10CM.tabular>`,
    /Unexpected tabular XML element <visualImpairment> under <section>/,
  ],
  [
    'unexpected CM child under leaf element',
    'icd10cm_tabular_2027.xml',
    `<ICD10CM.tabular><version>2027</version><chapter><desc>A (A00-A09)</desc><section id="A00"><desc>A (A00)</desc><diag><name>A00</name><notes><note><new>added</new></note></notes></diag></section></chapter></ICD10CM.tabular>`,
    /Unexpected tabular XML element <new> under <note>/,
  ],
  [
    'malformed visualImpairment without heading or data',
    'icd10cm_tabular_2027.xml',
    `<ICD10CM.tabular><version>2027</version><chapter><desc>A (A00-A09)</desc><section id="A00"><desc>A (A00)</desc><diag><name>A00</name><visualImpairment><visCategory><value>1</value><visRange/></visCategory></visualImpairment></diag></section></chapter></ICD10CM.tabular>`,
    /visualImpairment/,
  ],
  [
    'unknown PCS element',
    'icd10pcs_tables_2027.xml',
    `<ICD10PCS.tabular><version>2027</version><pcsTable><extra>x</extra><axis pos="1"><label code="0">S</label></axis><axis pos="2"><label code="D">G</label></axis><axis pos="3"><label code="T">R</label></axis></pcsTable></ICD10PCS.tabular>`,
    /Unexpected tabular XML element <extra> under <pcsTable>/,
  ],
  [
    'unexpected PCS nesting (label directly under pcsTable)',
    'icd10pcs_tables_2027.xml',
    `<ICD10PCS.tabular><version>2027</version><pcsTable><axis pos="1"><label code="0">S</label></axis><axis pos="2"><label code="D">G</label></axis><axis pos="3"><label code="T">R</label></axis><label code="X">Bad</label></pcsTable></ICD10PCS.tabular>`,
    /Unexpected tabular XML element <label> under <pcsTable>/,
  ],
])('rejects %s during tabular ingest', (_label, fileName, xml, pattern) => {
  const badDir = mkdtempSync(join(tmpdir(), 'medcode-tabular-bad-'));
  try {
    writeFileSync(join(badDir, fileName), xml);
    const badDb = join(badDir, 'bad.db');
    expect(() =>
      seedTabularDb(badDb, badDir, [
        { system: 'ICD10CM', code: 'A00', parent: null, billable: false, header: true },
        { system: 'ICD10PCS', code: '0DT', parent: null, billable: false, header: true },
      ]),
    ).toThrow(pattern);
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});
