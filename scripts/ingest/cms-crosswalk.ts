/**
 * @fileoverview Import the extracted CMS quarterly NDC–HCPCS Section 508 files.
 * @module scripts/ingest/cms-crosswalk
 */
import type { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';

const quarters = new Map([
  ['january', { number: 1, start: '0101', end: '0331' }],
  ['april', { number: 2, start: '0401', end: '0630' }],
  ['july', { number: 3, start: '0701', end: '0930' }],
  ['october', { number: 4, start: '1001', end: '1231' }],
]);
const columns = [
  'HCPCS CODE',
  'SHORT DESCRIPTOR',
  'LABELER NAME',
  'NDC',
  'DRUG NAME',
  'HCPCS DOSAGE',
  'PKG SIZE',
  'PKG QTY',
  'BILLUNITS',
  'BILLUNITSPKG',
];

function column(value: string) {
  const name = value.toUpperCase().replaceAll(/\s+/g, ' ');
  if (/^_\d{4}_CODE$/.test(name)) return 'HCPCS CODE';
  if (name === 'SHORT DESCRIPTION') return 'SHORT DESCRIPTOR';
  if (name === 'NDC OR ALTERNATE ID') return 'NDC';
  return name;
}

function readRows(path: string) {
  const raw = readFileSync(path);
  const csv = new TextDecoder(
    raw.subarray(0, 3).equals(Buffer.from([239, 187, 191])) ? 'utf-8' : 'windows-1252',
  ).decode(raw);
  const rows: string[][] = parse(csv, { relax_column_count: true, skip_empty_lines: true });
  const headerAt = rows.findIndex((row) =>
    row.some((cell) => cell.trim().toUpperCase() === 'BILLUNITSPKG'),
  );
  const header = rows[headerAt]?.map((value) => value.trim());
  if (!header) throw new Error(`Missing CMS crosswalk header in ${path}`);
  const names = header.map(column);
  const positions = columns.map((name) => names.indexOf(name));
  if (positions.includes(-1) || header.length !== columns.length)
    throw new Error(`Unexpected CMS crosswalk columns in ${path}`);
  const alternate = header.some((name) => name.toUpperCase().includes('ALTERNATE ID'));
  return { rows: rows.slice(headerAt + 1), positions, alternate };
}

/** No files means this optional layer is absent. Never combine different quarters. */
export function ingestCrosswalk(db: Database, dir: string): void {
  const files = readdirSync(dir)
    .filter(
      (name) => /NDC\s*-\s*HCPCS Crosswalk.*\.csv$/i.test(name) && !/Introduction/i.test(name),
    )
    .sort();
  if (!files.length) return;
  const seen = new Set<string>();
  let quarter = '';
  db.transaction(() => {
    db.run(`CREATE TABLE cms_crosswalk (
      hcpcs TEXT NOT NULL, ndc TEXT NOT NULL, labeler TEXT, drug_name TEXT,
      hcpcs_dosage TEXT, units_per_package REAL, short_descriptor TEXT,
      package_size TEXT, package_quantity TEXT, item_units TEXT
    )`);
    const insert = db.prepare('INSERT INTO cms_crosswalk VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const file of files) {
      const date = /\b([a-z]+) (\d{4})\b/i.exec(file);
      const period = date?.[1] && quarters.get(date[1].toLowerCase());
      const year = date?.[2];
      if (!period || !year) throw new Error(`Missing CMS crosswalk quarter in ${file}`);
      const release = `${year} Q${period.number}`;
      if (quarter && release !== quarter)
        throw new Error(`Mixed CMS crosswalk quarters: ${quarter}, ${release}`);
      if (!quarter) {
        quarter = release;
        db.run(
          'CREATE TABLE cms_crosswalk_meta (quarter TEXT, effective_start TEXT, effective_end TEXT)',
        );
        db.run('INSERT INTO cms_crosswalk_meta VALUES (?,?,?)', [
          quarter,
          year + period.start,
          year + period.end,
        ]);
      }
      const { rows, positions, alternate } = readRows(join(dir, file));
      for (const row of rows) {
        if (row.every((value) => !value.trim())) continue;
        if (row.length !== positions.length)
          throw new Error(`Invalid CMS crosswalk row width in ${file}`);
        const cells = positions.map((i) => row[i]?.trim());
        const [code, descriptor, labeler, id, drug, dosage, size, quantity, item, units] = cells;
        if (code && /^\d{5}$/.test(code)) continue; // CPT
        if (!code || !/^[A-Z]\d{4}$/.test(code)) throw new Error(`Invalid HCPCS code in ${file}`);
        if (!id || !/^(?:\d{5}-\d{4}-\d{2}|\d{11})$/.test(id)) {
          if (alternate) continue;
          throw new Error(`Invalid package NDC in ${file}`);
        }
        if (units && (!/^\d+(?:\.\d+)?$/.test(units) || !Number.isFinite(Number(units))))
          throw new Error(`Invalid BILLUNITSPKG in ${file}`);
        const key = JSON.stringify(cells);
        if (seen.has(key)) continue;
        seen.add(key);
        insert.run(
          code,
          id.replaceAll('-', ''),
          labeler || null,
          drug || null,
          dosage || null,
          units ? Number(units) : null,
          descriptor || null,
          size || null,
          quantity || null,
          item || null,
        );
      }
    }
    if (!seen.size) throw new Error('CMS crosswalk has no HCPCS Level II package rows');
    db.run('CREATE INDEX cms_by_ndc ON cms_crosswalk(ndc,hcpcs)');
    db.run('CREATE INDEX cms_by_hcpcs ON cms_crosswalk(hcpcs,ndc)');
  })();
  console.log(`CMS NDC–HCPCS ${quarter}: ${seen.size} rows from ${files.length} files`);
}
