/**
 * @fileoverview Offset pagination and row probes shared by the index queries.
 * @module services/code-index/sql-page
 */
import type { SqliteDb } from './code-index-service.js';
import type { Page } from './types.js';

/**
 * One page of `sql`, which must end in a deterministic `ORDER BY`: `LIMIT ? OFFSET ?`
 * is appended. `hasMore` comes from fetching one row past the limit, so it stays
 * exact when the matches number exactly `limit`.
 */
export function fetchPage<Row = Record<string, unknown>>(
  db: SqliteDb,
  sql: string,
  params: readonly unknown[],
  page: Page,
): { rows: Row[]; hasMore: boolean } {
  const rows = db
    .query(`${sql} LIMIT ? OFFSET ?`)
    .all(...params, page.limit + 1, page.offset) as Row[];
  const hasMore = rows.length > page.limit;
  return { rows: hasMore ? rows.slice(0, page.limit) : rows, hasMore };
}

/**
 * Whether a query matches any row, ignoring the page window. An empty page alone
 * cannot tell "no mapping at all" from "this offset starts past the last result".
 */
export function hasAnyRow(db: SqliteDb, sql: string, params: readonly unknown[]): boolean {
  return !!db.query(`${sql} LIMIT 1`).get(...params);
}
