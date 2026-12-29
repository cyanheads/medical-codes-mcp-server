/**
 * @fileoverview Index CMS conversion links and RxNav non-current concepts outside the searchable codes table.
 * @module scripts/ingest/code-history
 */
import type { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { storageCode } from '../../src/services/code-index/schema.ts';
import { formatDate } from '../../src/services/code-index/validity.ts';
import { readRemaps, STATUSES, statusConcepts } from './rxhistory-cache.ts';

const cmCode = /^[A-Z][A-Z0-9]{2}(?:\.?[A-Z0-9]{1,4})?$/;
const pcsCode = /^[0-9A-HJ-NP-Z]{7}$/;
const cmsDate = z.iso.date();

/** The CM preamble defines a bare year as October 1, including on historical rows. */
function effectiveDate(date: string) {
  const short = /^(\d{2})\/(\d{2})\/(\d{2}|\d{4})$/.exec(date);
  if (!short) return cmsDate.parse(`${date}-10-01`);
  const [, m, d, y] = short;
  return cmsDate.parse(`${y?.length === 2 ? '20' : ''}${y}-${m}-${d}`);
}

function conversionRows(file: string, cm: boolean) {
  const rows = z.array(z.array(z.string())).parse(
    parse(readFileSync(file), {
      bom: true,
      delimiter: cm ? ',' : '\t',
      relax_column_count: !cm,
      trim: true,
      skip_empty_lines: true,
    }),
  );
  const header = rows.findIndex((row) => /^Current code(?:\(s\))? assignment$/i.test(row[0] ?? ''));
  if (header < 0) throw new Error(`Missing conversion header in ${file}`);
  return rows.slice(header + 1);
}

/** New assignments include those with no explicit predecessor. Dates use YYYYMMDD for the codes table. */
export function pcsNewCodes(file: string) {
  const rows: { code: string; effective: string; predecessor: string | null }[] = [];
  for (const row of conversionRows(file, false)) {
    const target = row[0]?.trim();
    if (row[5] === 'Deleted' || row[5] === 'Revised') continue;
    // New rows can omit the comment column. Month/day is always last.
    const old = row[3];
    if (
      row[5] !== 'New' ||
      !target ||
      !pcsCode.test(target) ||
      !old ||
      !(old === 'NoPCS' || pcsCode.test(old)) ||
      ![7, 8].includes(row.length)
    )
      throw new Error(`Invalid PCS conversion for ${target}`);
    const date = cmsDate.parse(`${row[2]}-${row.at(-1)?.replaceAll('.', '-')}`);
    rows.push({
      code: target,
      effective: date.replaceAll('-', ''),
      predecessor: old === 'NoPCS' ? null : old,
    });
  }
  return rows;
}

function ingestConversions(db: Database, file: string, system: 'ICD10CM' | 'ICD10PCS') {
  db.run(`CREATE TABLE IF NOT EXISTS icd_conversion(
    system TEXT NOT NULL,code TEXT NOT NULL,target TEXT NOT NULL,effective TEXT NOT NULL,
    PRIMARY KEY(system,code,target,effective)) WITHOUT ROWID`);
  const insert = db.prepare('INSERT INTO icd_conversion VALUES(?,?,?,?) ON CONFLICT DO NOTHING');
  let count = 0;
  if (system === 'ICD10CM') {
    for (const row of conversionRows(file, true)) {
      const target = row[0]?.trim();
      if (row.every((cell) => !cell) || target?.startsWith('Total New Codes')) continue;
      if (!target || !cmCode.test(target) || row.length !== 3)
        throw new Error(`Invalid CM conversion for ${target}`);
      const date = effectiveDate(row[1] ?? '');
      for (const token of (row[2] ?? '').split(/[,;&\n]|\band\b|\bor\b| \/ /i)) {
        const code = token.trim();
        // A range, category reference or None supplies no explicit predecessor.
        if (cmCode.test(code))
          count += insert.run(system, storageCode(code), storageCode(target), date).changes;
      }
    }
  } else {
    for (const { code, effective, predecessor } of pcsNewCodes(file)) {
      if (!predecessor) continue;
      count += insert.run(system, predecessor, code, formatDate(effective)).changes;
    }
  }
  if (!count) throw new Error(`No ${system} conversions in ${file}`);
  console.log(`${system}: ${count} direct conversion links`);
}

function ingestRxHistory(db: Database, dir: string) {
  db.run(
    'CREATE TABLE rx_history(rxcui TEXT PRIMARY KEY, name TEXT, tty TEXT NOT NULL, status TEXT NOT NULL) WITHOUT ROWID',
  );
  db.run(
    'CREATE TABLE rx_remap(rxcui TEXT NOT NULL,target TEXT NOT NULL,active INTEGER NOT NULL,PRIMARY KEY(rxcui,target)) WITHOUT ROWID',
  );
  const insert = db.prepare('INSERT INTO rx_history VALUES(?,?,?,?)');
  const link = db.prepare('INSERT INTO rx_remap VALUES(?,?,?)');
  const sources = new Set<string>();
  for (const status of STATUSES) {
    const file = join(dir, `${status}.json`);
    const concepts = statusConcepts(JSON.parse(readFileSync(file, 'utf8')));
    for (const { rxcui, name, tty } of concepts) {
      insert.run(rxcui, name || null, tty, status);
      if (status === 'Remapped') sources.add(rxcui);
    }
    console.log(`RxNorm ${status}: ${concepts.length}`);
  }
  const rows = readRemaps(dir, sources);
  for (const source of sources) {
    const targets = rows.get(source);
    if (!targets)
      throw new Error(
        `Missing remap for RXCUI ${source}. Resume fetch-rxhistory.ts before building.`,
      );
    for (const target of targets)
      link.run(source, target.remappedRxCui, Number(target.remappedActive === 'YES'));
  }
}

/** Optional layers are absent on pre-history builds. A present, incomplete source fails the build. */
export function ingestCodeHistory(db: Database, dir: string, fy: string): void {
  const cm = readdirSync(dir).filter(
    (name) =>
      name.toUpperCase().includes(`ICD-10-CM-CONVERSION-TABLE-FY${fy}`) && /\.csv$/i.test(name),
  );
  if (cm.length > 1) throw new Error(`Multiple FY${fy} ICD-10-CM conversion files`);
  const pcs = join(dir, 'icd10pcs_conversion_table.txt');
  const rx = join(dir, 'rxhistory');
  db.transaction(() => {
    if (cm[0]) ingestConversions(db, join(dir, cm[0]), 'ICD10CM');
    if (existsSync(pcs)) ingestConversions(db, pcs, 'ICD10PCS');
    if (existsSync(rx)) ingestRxHistory(db, rx);
  })();
}
