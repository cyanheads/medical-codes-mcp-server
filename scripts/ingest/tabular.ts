/**
 * @fileoverview Build ICD-10-CM tabular notes, terms and navigation, and
 * section-specific ICD-10-PCS second axes from CMS release XML.
 * @module scripts/ingest/tabular
 */
import type { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parser } from 'sax';
import { storageCode } from '../../src/services/code-index/schema.ts';
import { CM_NOTE_TYPES } from '../../src/services/code-index/tabular.ts';

interface Element {
  attrs: Record<string, string>;
  name: string;
  pendingNotes?: string[] | undefined;
  source?: string;
  text: string;
}

interface VisRange {
  heading?: string;
  maxHeading?: string;
  maxValue?: string;
  minHeading?: string;
  minValue?: string;
}

interface VisCategory {
  heading?: string;
  ranges: VisRange[];
  value?: string;
}

const CM_NOTE_CONTAINERS = [
  'includes',
  'inclusionTerm',
  'excludes1',
  'excludes2',
  'codeFirst',
  'useAdditionalCode',
  'codeAlso',
  'notes',
  'sevenChrNote',
  'sevenChrDef',
] as const;

/** Explicit parent→child allowlist for complete ICD-10-CM tabular XML so new or relocated elements never drop silently. */
const CM_ALLOWED_CHILDREN: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['ICD10CM.tabular', new Set(['version', 'introduction', 'chapter'])],
  ['introduction', new Set(['introSection'])],
  ['introSection', new Set(['title', 'instruction'])],
  ['instruction', new Set(['note'])],
  ['chapter', new Set(['name', 'desc', 'sectionIndex', 'section', ...CM_NOTE_CONTAINERS])],
  ['sectionIndex', new Set(['sectionRef'])],
  ['section', new Set(['desc', 'diag', ...CM_NOTE_CONTAINERS])],
  ['diag', new Set(['name', 'desc', 'diag', 'visualImpairment', ...CM_NOTE_CONTAINERS])],
  ['includes', new Set(['note'])],
  ['inclusionTerm', new Set(['note'])],
  ['excludes1', new Set(['note'])],
  ['excludes2', new Set(['note'])],
  ['codeFirst', new Set(['note'])],
  ['useAdditionalCode', new Set(['note'])],
  ['codeAlso', new Set(['note'])],
  ['notes', new Set(['note'])],
  ['sevenChrNote', new Set(['note'])],
  ['sevenChrDef', new Set(['extension', 'note'])],
  ['visualImpairment', new Set(['visCategory'])],
  ['visCategory', new Set(['heading', 'value', 'visRange'])],
  ['visRange', new Set(['heading', 'visMax', 'visMin'])],
  ['visMax', new Set(['heading', 'value'])],
  ['visMin', new Set(['heading', 'value'])],
]);

/** Explicit parent→child allowlist for complete ICD-10-PCS tables XML. */
const PCS_ALLOWED_CHILDREN: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['ICD10PCS.tabular', new Set(['version', 'title', 'pcsTable'])],
  ['pcsTable', new Set(['axis', 'pcsRow'])],
  ['pcsRow', new Set(['axis'])],
  ['axis', new Set(['title', 'label', 'definition'])],
]);

/** Validate and flatten a `<visualImpairment>` table into one heading note plus one note per data category. */
function formatVisualImpairment(categories: readonly VisCategory[]): string[] {
  const header = categories.filter((c) => c.heading !== undefined);
  const data = categories.filter((c) => c.value !== undefined);
  if (
    header.length !== 1 ||
    data.length === 0 ||
    header.length + data.length !== categories.length ||
    categories.some((c) => c.heading !== undefined && c.value !== undefined)
  ) {
    throw new Error('Malformed visualImpairment table: expected one header and data categories');
  }
  const [head] = header;
  const headRange = head?.ranges.length === 1 ? head.ranges[0] : undefined;
  if (
    !head?.heading ||
    !headRange?.heading ||
    !headRange.maxHeading ||
    !headRange.minHeading ||
    headRange.maxValue ||
    headRange.minValue
  ) {
    throw new Error('Malformed visualImpairment table header');
  }
  const lines = [
    `${head.heading} — ${headRange.heading} (${headRange.maxHeading} / ${headRange.minHeading})`,
  ];
  for (const cat of data) {
    if (!cat.value || cat.ranges.length === 0) {
      throw new Error(`Malformed visualImpairment category ${cat.value ?? '(missing)'}`);
    }
    const ranges = cat.ranges.map((r) => {
      if (r.heading || r.maxHeading || r.minHeading) {
        throw new Error(`Malformed visualImpairment range in category ${cat.value}`);
      }
      if (r.maxValue && r.minValue) return `${r.maxValue} to ${r.minValue}`;
      if (r.maxValue) return r.maxValue;
      if (r.minValue) return r.minValue;
      throw new Error(`Malformed visualImpairment range in category ${cat.value}`);
    });
    lines.push(`Category ${cat.value}: ${ranges.join('; ')}`);
  }
  return lines;
}

/** Keep only the open path. SAX can split a single note across several text events. */
function readTabular(
  file: string,
  root: string,
  fy: string,
  allowed: ReadonlyMap<string, ReadonlySet<string>>,
  visit: (el: Element, stack: Element[]) => void,
  onOpen?: (name: string, stack: Element[]) => void,
) {
  const xml = parser(true, { strictEntities: true, xmlns: false });
  const stack: Element[] = [];
  let version: string | undefined;
  xml.ondoctype = () => {
    throw new Error('Unexpected DOCTYPE in tabular XML');
  };
  xml.onopentag = ({ name, attributes }) => {
    if (stack.length >= 32) throw new Error('Excessive tabular XML nesting');
    const parent = stack.at(-1);
    if (!parent) {
      if (name !== root || attributes.isAddenda === 'true') {
        throw new Error(`Expected a complete ${root} file`);
      }
    } else if (!allowed.get(parent.name)?.has(name)) {
      throw new Error(`Unexpected tabular XML element <${name}> under <${parent.name}>`);
    }
    onOpen?.(name, stack);
    stack.push({ name, attrs: attributes, text: '' });
  };
  xml.ontext = xml.oncdata = (text: string) => {
    const top = stack.at(-1);
    if (top) top.text += text;
  };
  xml.onclosetag = () => {
    const el = stack.pop();
    if (!el) throw new Error('Unexpected closing tag in tabular XML');
    el.text = el.text.trim();
    if (el.name === 'version' && stack.length === 1) version = el.text;
    visit(el, stack);
  };
  xml.write(readFileSync(file, 'utf8')).close();
  if (version !== fy) throw new Error(`Expected ${root} FY${fy}, got ${version}`);
}

function ingestCm(db: Database, file: string, fy: string) {
  db.run(`CREATE TABLE cm_navigation (
    ordinal INTEGER PRIMARY KEY, parent TEXT NOT NULL, code TEXT NOT NULL UNIQUE, kind TEXT, description TEXT
  );`);
  db.run('CREATE INDEX cm_navigation_parent ON cm_navigation(parent)');
  db.run(
    'CREATE TABLE cm_scopes (category TEXT, source TEXT, PRIMARY KEY(category,source)) WITHOUT ROWID',
  );
  db.run(
    'CREATE TABLE cm_notes (ordinal INTEGER PRIMARY KEY, source TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL)',
  );
  db.run('CREATE INDEX cm_notes_source ON cm_notes(source)');
  db.run("CREATE VIRTUAL TABLE cm_terms USING fts5(code UNINDEXED, term, tokenize='unicode61')");
  const addNode = db.query(
    'INSERT INTO cm_navigation(parent,code,kind,description) VALUES (?,?,?,?)',
  );
  const scope = db.query('INSERT INTO cm_scopes VALUES (?,?)');
  const note = db.query('INSERT INTO cm_notes(source,type,text) VALUES (?,?,?)');
  const term = db.query('INSERT INTO cm_terms VALUES (?,?)');
  const codes = new Set(
    db
      .query<{ code: string }, []>("SELECT code FROM codes WHERE system='ICD10CM'")
      .all()
      .map((r) => r.code),
  );
  const categories = new Set([...codes].filter((code) => code.length === 3));
  const summaries: string[] = [];
  let chapter = '';
  let block = '';
  let title = '';
  let members: string[] = [];
  let notes = 0;
  let terms = 0;
  let vis: {
    categories: VisCategory[];
    currentCategory?: VisCategory | undefined;
    currentRange?: VisRange | undefined;
  } | null = null;
  const flushPendingNotes = (diag: Element | undefined, target?: string) => {
    if (!diag?.pendingNotes?.length) return;
    const source = target ?? diag.source;
    if (!source) throw new Error('Pending diagnosis notes without source');
    for (const text of diag.pendingNotes) {
      note.run(source, 'note', text);
      notes++;
    }
    diag.pendingNotes = undefined;
  };
  readTabular(
    file,
    'ICD10CM.tabular',
    fy,
    CM_ALLOWED_CHILDREN,
    (el, stack) => {
      const parent = stack.at(-1);
      if (el.name === 'desc' && parent?.name === 'chapter') {
        const range = /\(([A-Z][0-9A-Z]{2}-[A-Z][0-9A-Z]{2})\)$/.exec(el.text)?.[1];
        if (!range) throw new Error(`Missing chapter range in ${el.text}`);
        chapter = parent.source = range;
        addNode.run('', chapter, 'chapter', el.text.slice(0, -chapter.length - 2).trimEnd());
      } else if (el.name === 'desc' && parent?.name === 'section') {
        const id = parent.attrs.id;
        if (!id || !el.text.endsWith(`(${id})`)) throw new Error(`Invalid section ${el.text}`);
        block = id;
        parent.source = id.includes('-') ? id : `block ${id}`;
        title = el.text.slice(0, -id.length - 2).trimEnd();
      } else if (el.name === 'name' && parent?.name === 'diag') {
        if (!codes.has(storageCode(el.text)))
          throw new Error(`Tabular diagnosis ${el.text} missing from ICD-10-CM order file`);
        parent.source = el.text;
        // Category membership follows the enclosing section even for J4B and K6A,
        // which appear below unrelated three-character diagnoses.
        if (el.text.length === 3) members.push(el.text);
      } else if (el.name === 'diag') {
        flushPendingNotes(el);
      } else if (el.name === 'heading' && vis) {
        if (!el.text) throw new Error('Empty heading in visualImpairment');
        if (parent?.name === 'visCategory' && vis.currentCategory)
          vis.currentCategory.heading = el.text;
        else if (parent?.name === 'visRange' && vis.currentRange)
          vis.currentRange.heading = el.text;
        else if (parent?.name === 'visMax' && vis.currentRange)
          vis.currentRange.maxHeading = el.text;
        else if (parent?.name === 'visMin' && vis.currentRange)
          vis.currentRange.minHeading = el.text;
        else throw new Error(`Unexpected heading under ${parent?.name ?? 'root'}`);
      } else if (el.name === 'value' && vis) {
        if (!el.text) throw new Error('Empty value in visualImpairment');
        if (parent?.name === 'visCategory' && vis.currentCategory)
          vis.currentCategory.value = el.text;
        else if (parent?.name === 'visMax' && vis.currentRange) vis.currentRange.maxValue = el.text;
        else if (parent?.name === 'visMin' && vis.currentRange) vis.currentRange.minValue = el.text;
        else throw new Error(`Unexpected value under ${parent?.name ?? 'root'}`);
      } else if (el.name === 'visRange' && vis?.currentCategory && vis.currentRange) {
        vis.currentCategory.ranges.push(vis.currentRange);
        vis.currentRange = undefined;
      } else if (el.name === 'visCategory' && vis?.currentCategory) {
        vis.categories.push(vis.currentCategory);
        vis.currentCategory = undefined;
      } else if (el.name === 'visualImpairment' && vis) {
        const category = stack.findLast(
          (ancestor) => ancestor.name === 'diag' && ancestor.source?.length === 3,
        )?.source;
        if (!category) throw new Error('visualImpairment outside a three-character category');
        const lines = formatVisualImpairment(vis.categories);
        flushPendingNotes(parent, category);
        for (const text of lines) {
          note.run(category, 'note', text);
          notes++;
        }
        vis = null;
      } else if (el.name === 'section') {
        if (!el.source) throw new Error('Missing ICD-10-CM section description');
        // Summary headings precede sibling sections through the section with
        // the same end marker. Position matters: M1A is inside M05-M14.
        if (!members.length) {
          summaries.push(block);
          return;
        }
        const range = block.includes('-');
        if (range) addNode.run(chapter, block, 'block', title);
        for (const category of members) {
          addNode.run(range ? block : chapter, category, null, null);
          categories.delete(category);
          for (const source of [chapter, ...summaries, el.source]) scope.run(category, source);
        }
        members = [];
        while (summaries.at(-1)?.endsWith(block.slice(-3))) summaries.pop();
      } else if (el.name === 'chapter' && summaries.length) {
        throw new Error(`Unclosed tabular summary section ${summaries.at(-1)}`);
      } else if (
        (el.name === 'note' || el.name === 'extension') &&
        parent &&
        parent.name !== 'instruction'
      ) {
        const owner = stack.at(-2);
        const source = owner?.source;
        const type =
          parent.name === 'sevenChrNote' || parent.name === 'sevenChrDef'
            ? 'seventhCharacter'
            : parent.name === 'notes'
              ? 'note'
              : parent.name;
        // R11.16 has an empty lead line followed by the actual codeAlso items.
        if (el.name === 'note' && !el.text) return;
        if (
          !source ||
          !CM_NOTE_TYPES.some((t) => t === type) ||
          !el.text ||
          (el.name === 'extension' && !el.attrs.char)
        ) {
          throw new Error(`Invalid tabular instruction under ${parent.name}`);
        }
        // Buffer a dotted diagnosis's <notes> until the next sibling arrives so a
        // WHO legend immediately preceding <visualImpairment> attaches to the category.
        if (parent.name === 'notes' && owner.name === 'diag' && source.includes('.')) {
          owner.pendingNotes ??= [];
          owner.pendingNotes.push(el.text);
          return;
        }
        note.run(source, type, el.name === 'extension' ? `${el.attrs.char} — ${el.text}` : el.text);
        notes++;
        if (owner.name === 'diag' && (type === 'includes' || type === 'inclusionTerm')) {
          term.run(storageCode(source), el.text);
          terms++;
        }
      }
    },
    (name, stack) => {
      const parent = stack.at(-1);
      if (parent?.name === 'diag' && parent.pendingNotes?.length && name !== 'visualImpairment') {
        flushPendingNotes(parent);
      }
      if (name === 'visualImpairment') vis = { categories: [] };
      else if (name === 'visCategory' && vis) vis.currentCategory = { ranges: [] };
      else if (name === 'visRange' && vis) vis.currentRange = {};
    },
  );
  if (!chapter || categories.size)
    throw new Error(`Incomplete ICD-10-CM tabular list: ${[...categories].join(', ')}`);
  console.log(`  ICD-10-CM tabular list: ${notes} instructions, ${terms} diagnosis terms`);
}

function ingestPcs(db: Database, file: string, fy: string) {
  db.run(
    'CREATE TABLE pcs_second_axis (section TEXT, value TEXT, meaning TEXT NOT NULL, PRIMARY KEY(section,value)) WITHOUT ROWID',
  );
  const insert = db.query('INSERT INTO pcs_second_axis VALUES (?,?,?)');
  const meanings = new Map<string, string>();
  const tables = new Set(
    db
      .query<{ code: string }, []>(
        "SELECT code FROM codes WHERE system='ICD10PCS' AND length(code)=3",
      )
      .all()
      .map((r) => r.code),
  );
  let section = '';
  let pair = '';
  readTabular(file, 'ICD10PCS.tabular', fy, PCS_ALLOWED_CHILDREN, (el, stack) => {
    if (el.name === 'pcsTable') {
      if (!pair) throw new Error('Missing ICD-10-PCS second axis');
      section = pair = '';
      return;
    }
    if (el.name !== 'label' || stack.at(-2)?.name !== 'pcsTable') return;
    const value = el.attrs.code;
    if (value?.length !== 1 || !el.text) throw new Error('Invalid ICD-10-PCS label');
    const pos = stack.at(-1)?.attrs.pos;
    if (pos === '1') section = value;
    if (pos === '2') {
      if (!section) throw new Error('Missing ICD-10-PCS section');
      pair = section + value;
      const prior = meanings.get(pair);
      if (prior && prior !== el.text) throw new Error(`Conflicting second-axis labels for ${pair}`);
      if (!prior) {
        meanings.set(pair, el.text);
        insert.run(section, value, el.text);
      }
    }
    if (pos === '3' && !tables.delete(pair + value))
      throw new Error(`Unexpected ICD-10-PCS table ${pair + value}`);
  });
  if (!meanings.size || tables.size)
    throw new Error(`Incomplete ICD-10-PCS tables: ${[...tables].join(', ')}`);
  console.log(`  ICD-10-PCS: ${meanings.size} section-specific position-2 labels`);
}

/** Optional release layers. Reject XML that disagrees with the indexed order files. */
export function ingestTabular(db: Database, dir: string, fy: string): void {
  db.transaction(() => {
    for (const file of readdirSync(dir)) {
      if (/^icd10cm[-_]tabular(?:[-_]\d{4})?\.xml$/i.test(file)) ingestCm(db, join(dir, file), fy);
      if (/^icd10pcs[-_]tables(?:[-_]\d{4})?\.xml$/i.test(file)) ingestPcs(db, join(dir, file), fy);
    }
  })();
}
