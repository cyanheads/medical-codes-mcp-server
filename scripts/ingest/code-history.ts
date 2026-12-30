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

/** Deleted rows carry retired PCS codes and their direct equivalents (empty string for NoPCS). */
function pcsDeletedCodes(file: string) {
  const rows: { code: string; target: string; effective: string }[] = [];
  for (const row of conversionRows(file, false)) {
    const change = row[5];
    if (change === 'New' || change === 'Revised') continue;
    const target = row[0]?.trim();
    const deleted = row[3]?.trim();
    const year = row[2]?.trim();
    const monthDay = row[7]?.trim();
    if (
      change !== 'Deleted' ||
      row.length !== 8 ||
      !target ||
      !(target === 'NoPCS' || pcsCode.test(target)) ||
      !deleted ||
      !pcsCode.test(deleted) ||
      !year ||
      !/^\d{4}$/.test(year) ||
      !monthDay ||
      !/^\d{2}\.\d{2}$/.test(monthDay)
    )
      throw new Error(`Invalid PCS conversion for ${deleted || target || '(empty)'}`);
    const effective = cmsDate.parse(`${year}-${monthDay.replaceAll('.', '-')}`);
    rows.push({
      code: deleted,
      target: target === 'NoPCS' ? '' : target,
      effective,
    });
  }
  return rows;
}

/** Locate the single FY ICD-10-CM conversion CSV in `dir`, if present. */
export function findCmConversionFile(dir: string, fy: string): string | undefined {
  if (!existsSync(dir)) return;
  const matches = readdirSync(dir).filter(
    (name) =>
      name.toUpperCase().includes(`ICD-10-CM-CONVERSION-TABLE-FY${fy}`) && /\.csv$/i.test(name),
  );
  if (matches.length > 1) throw new Error(`Multiple FY${fy} ICD-10-CM conversion files`);
  return matches[0] ? join(dir, matches[0]) : undefined;
}

/** Validated ICD-10-CM conversion rows shared by predecessor links and code start dates. */
function cmConversionEntries(file: string) {
  const rows: { code: string; date: string; previous: string }[] = [];
  for (const row of conversionRows(file, true)) {
    const target = row[0]?.trim();
    if (row.every((cell) => !cell) || target?.startsWith('Total New Codes')) continue;
    if (!target || !cmCode.test(target) || row.length !== 3)
      throw new Error(`Invalid CM conversion for ${target}`);
    rows.push({
      code: storageCode(target),
      date: effectiveDate(row[1] ?? ''),
      previous: row[2] ?? '',
    });
  }
  return rows;
}

/** Current ICD-10-CM codes and their YYYYMMDD effective dates from the FY conversion CSV. */
export function cmNewCodes(file: string): { code: string; effective: string }[] {
  const dates = new Map<string, string>();
  for (const { code, date } of cmConversionEntries(file)) {
    const effective = date.replaceAll('-', '');
    const previous = dates.get(code);
    if (previous && previous !== effective) {
      throw new Error(
        `Conflicting ICD-10-CM effective dates for ${code}: ${previous} vs ${effective}`,
      );
    }
    dates.set(code, effective);
  }
  return Array.from(dates, ([code, effective]) => ({ code, effective }));
}

function ingestConversions(db: Database, file: string, system: 'ICD10CM' | 'ICD10PCS') {
  db.run(`CREATE TABLE IF NOT EXISTS icd_conversion(
    system TEXT NOT NULL,code TEXT NOT NULL,target TEXT NOT NULL,effective TEXT NOT NULL,
    PRIMARY KEY(system,code,target,effective)) WITHOUT ROWID`);
  const insert = db.prepare('INSERT INTO icd_conversion VALUES(?,?,?,?) ON CONFLICT DO NOTHING');
  let count = 0;
  if (system === 'ICD10CM') {
    for (const { code: target, date, previous } of cmConversionEntries(file)) {
      for (const token of previous.split(/[,;&\n]|\band\b|\bor\b| \/ /i)) {
        const code = token.trim();
        // A range, category reference or None supplies no explicit predecessor.
        if (cmCode.test(code)) count += insert.run(system, storageCode(code), target, date).changes;
      }
    }
  } else {
    for (const { code, target, effective } of pcsDeletedCodes(file)) {
      count += insert.run(system, code, target, effective).changes;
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
  const cm = findCmConversionFile(dir, fy);
  const pcs = join(dir, 'icd10pcs_conversion_table.txt');
  const rx = join(dir, 'rxhistory');
  db.transaction(() => {
    if (cm) ingestConversions(db, cm, 'ICD10CM');
    if (existsSync(pcs)) ingestConversions(db, pcs, 'ICD10PCS');
    if (existsSync(rx)) ingestRxHistory(db, rx);
  })();
}
