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
  source?: string;
  text: string;
}

/** Keep only the open path. SAX can split a single note across several text events. */
function readTabular(
  file: string,
  root: string,
  fy: string,
  visit: (el: Element, stack: Element[]) => void,
) {
  const xml = parser(true, { strictEntities: true, xmlns: false });
  const stack: Element[] = [];
  let version: string | undefined;
  xml.ondoctype = () => {
    throw new Error('Unexpected DOCTYPE in tabular XML');
  };
  xml.onopentag = ({ name, attributes }) => {
    if (stack.length >= 32) throw new Error('Excessive tabular XML nesting');
    if (!stack.length && (name !== root || attributes.isAddenda === 'true')) {
      throw new Error(`Expected a complete ${root} file`);
    }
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
  readTabular(file, 'ICD10CM.tabular', fy, (el, stack) => {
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
      note.run(source, type, el.name === 'extension' ? `${el.attrs.char} — ${el.text}` : el.text);
      notes++;
      if (owner.name === 'diag' && (type === 'includes' || type === 'inclusionTerm')) {
        term.run(storageCode(source), el.text);
        terms++;
      }
    }
  });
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
  readTabular(file, 'ICD10PCS.tabular', fy, (el, stack) => {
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
