/**
 * @fileoverview Detect optional layers on operator-supplied indexes.
 * @module services/code-index/index-table
 */
import type { SqliteDb } from './code-index-service.js';

/** A missing layer has no evidence for either a match or a miss. */
export function hasTable(db: SqliteDb, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
}
