/**
 * @fileoverview Read ICD-10-CM tabular instructions and browse-only ranges.
 * @module services/code-index/tabular
 */

import type { DecodedCode, SqliteDb } from './code-index-service.js';
import { hasTable } from './index-table.js';
import { displayCode } from './schema.js';
import { fetchPage } from './sql-page.js';
import type { Page } from './types.js';

/** Instruction families in the published ICD-10-CM tabular list. */
export const CM_NOTE_TYPES = [
  'includes',
  'inclusionTerm',
  'excludes1',
  'excludes2',
  'codeFirst',
  'useAdditionalCode',
  'codeAlso',
  'seventhCharacter',
  'note',
] as const;

/** An instruction attributed to the code or range on which it was printed. */
export interface CmNote {
  from: string;
  text: string;
  type: (typeof CM_NOTE_TYPES)[number];
}

/** Ranges never enter the code table or a decoded code's parent chain. */
export type BrowseCode = DecodedCode & { range?: 'chapter' | 'block' };

/**
 * Printed diagnoses are prefixes of the resolved storage code. This includes
 * unprinted extensions and excludes unrelated diagnoses nested in the XML.
 * The explicit ordinal keeps repeated groups and lead lines in publication order.
 */
export function cmNotes(db: SqliteDb, code: string): CmNote[] | undefined {
  if (!hasTable(db, 'cm_notes')) return undefined;
  const sources: string[] = [];
  for (let i = 3; i <= code.length; i++) sources.push(displayCode('ICD10CM', code.slice(0, i)));
  return db
    .query(`SELECT source AS "from", type, text FROM cm_notes
    WHERE (source IN (${sources.map(() => '?').join(',')})
        OR source IN (SELECT source FROM cm_scopes WHERE category = ?))
      AND (type <> 'inclusionTerm' OR source = ?)
    ORDER BY ordinal`)
    .all(...sources, code.slice(0, 3), displayCode('ICD10CM', code)) as CmNote[];
}

/** Return undefined only for legacy indexes, which browse directly from categories. */
export function cmNavigation(
  db: SqliteDb,
  node: string | undefined,
  page: Page,
  resolve: (code: string) => DecodedCode,
) {
  if (!hasTable(db, 'cm_navigation')) return;
  const parent = node?.trim().toUpperCase() ?? '';
  if (
    parent &&
    !db.query('SELECT 1 FROM cm_navigation WHERE code = ? AND kind IS NOT NULL').get(parent)
  ) {
    return { kind: 'unknown_node' as const };
  }
  const { rows, hasMore } = fetchPage<{
    code: string;
    kind: 'chapter' | 'block' | null;
    description: string;
  }>(
    db,
    'SELECT code, kind, description FROM cm_navigation WHERE parent = ? ORDER BY ordinal',
    [parent],
    page,
  );
  const codes = rows.map(
    (row): BrowseCode =>
      row.kind
        ? {
            system: 'ICD10CM',
            code: row.code,
            range: row.kind,
            description: row.description,
            shortDescription: null,
            chapter: null,
            header: true,
            billable: false,
            addedDate: null,
            lastValidDate: null,
          }
        : resolve(row.code),
  );
  return { kind: 'codes' as const, codes, hasMore };
}
