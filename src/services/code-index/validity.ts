/**
 * @fileoverview Inclusive UTC claim dates shared by row projection and SQL pagination.
 * @module services/code-index/validity
 */
import type { SqliteDb } from './code-index-service.js';
import type { CodeRow } from './types.js';

/** SQLite stores the sortable CMS form, without punctuation. */
export function todayYyyymmdd(): string {
  return new Date().toISOString().slice(0, 10).replaceAll('-', '');
}

/** Format a compact date for the wire, leaving an already formatted date alone. */
export function formatDate(value: string): string {
  return /^\d{8}$/.test(value)
    ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`
    : value;
}

/** Date-bearing HCPCS rows can change after the index is built. Modifiers never stand alone. */
export function isBillableNow(row: CodeRow, today: string): boolean {
  if (row.effective && row.effective > today) return false;
  if (row.terminated && row.terminated < today) return false;
  if (row.system === 'HCPCS') {
    if (row.chapter === 'MODIFIER') return false;
    if (row.effective || row.terminated) return true;
  }
  return row.billable === 1 || (row.headerFrom !== undefined && row.headerFrom > today);
}

/** SQL twin of isBillableNow for a codes table aliased as c. Apply before limiting a page. */
export function billablePredicate(today: string, db: SqliteDb): { sql: string; params: string[] } {
  // Operator-supplied indexes predating midyear transitions have no header_from column.
  const transitions = db
    .query("SELECT 1 FROM pragma_table_info('codes') WHERE name = 'header_from'")
    .get();
  const sql = `(c.effective IS NULL OR c.effective <= ?)
    AND (c.terminated IS NULL OR c.terminated >= ?)
    AND c.chapter IS NOT 'MODIFIER'
    AND (c.billable = 1 OR (c.system = 'HCPCS' AND (c.effective IS NOT NULL OR c.terminated IS NOT NULL))${transitions ? ' OR c.header_from > ?' : ''})`;
  return { sql, params: transitions ? [today, today, today] : [today, today] };
}
