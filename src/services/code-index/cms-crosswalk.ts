/**
 * @fileoverview CMS package lookups, independent of RxNorm's active product set.
 * @module services/code-index/cms-crosswalk
 */
import type { MapPage, SqliteDb } from './code-index-service.js';
import { ndcCandidates } from './detect.js';
import { hasTable } from './index-table.js';
import { storageCode } from './schema.js';
import { fetchPage, hasAnyRow } from './sql-page.js';
import type { MapDirection, Page } from './types.js';
import { formatDate, todayYyyymmdd } from './validity.js';

/** One crosswalk row. A blank measurement stays unknown. */
export interface CmsPackage {
  drugName: string | null;
  hcpcs: string;
  hcpcsDosage: string | null;
  labeler: string | null;
  ndc: string;
  unitsPerPackage: number | null;
}

/** Identify lookups that require the CMS layer, including on RxNorm-free builds. */
export function isCmsDirection(
  direction: MapDirection,
): direction is 'ndc_to_hcpcs' | 'hcpcs_to_ndc' {
  return direction === 'ndc_to_hcpcs' || direction === 'hcpcs_to_ndc';
}

/** Legacy operator indexes can lack the entire crosswalk. */
export function cmsCrosswalk(db: SqliteDb) {
  if (!hasTable(db, 'cms_crosswalk_meta') || !hasTable(db, 'cms_crosswalk')) return null;
  const meta = db.query('SELECT * FROM cms_crosswalk_meta').get() as
    | { quarter: string; effective_start: string; effective_end: string }
    | undefined;
  if (!meta) return null;
  return {
    quarter: meta.quarter,
    effectiveStart: formatDate(meta.effective_start),
    effectiveEnd: formatDate(meta.effective_end),
    sourceUrl: 'https://www.cms.gov/medicare/payment/part-b-drugs/asp-pricing-files',
  };
}

/** CMS publishes a quarterly window distinct from a code's own validity. */
export function cmsWindowNotice(layer: NonNullable<ReturnType<typeof cmsCrosswalk>>): string {
  const today = formatDate(todayYyyymmdd());
  if (today >= layer.effectiveStart && today <= layer.effectiveEnd) return '';
  return `The CMS NDC–HCPCS crosswalk ${today < layer.effectiveStart ? 'is not yet effective' : 'has expired'} (${layer.quarter}, ${layer.effectiveStart} through ${layer.effectiveEnd} inclusive).`;
}

/** Never treat omission from the Part B files as proof of no corresponding code. */
export const CMS_MISS = 'is not in the CMS crosswalk. CMS does not list every drug or package.';

/** Forward lookup includes every FDA padding candidate. Only reverse lookup pages. */
export function mapCms(
  db: SqliteDb,
  from: string,
  direction: 'ndc_to_hcpcs' | 'hcpcs_to_ndc',
  page: Page,
): MapPage | { kind: 'source_not_found' } {
  const forward = direction === 'ndc_to_hcpcs';
  const keys = forward ? ndcCandidates(from).candidates : [storageCode(from)];
  if (!keys.length) return { kind: 'source_not_found' };
  const match = forward ? `x.ndc IN (${keys.map(() => '?').join(',')})` : 'x.hcpcs = ?';
  const sql = `SELECT x.ndc,x.hcpcs,x.labeler,x.drug_name AS drugName,x.hcpcs_dosage AS hcpcsDosage,
    x.units_per_package AS unitsPerPackage,c.long_desc AS description
    FROM cms_crosswalk x LEFT JOIN codes c ON c.system='HCPCS' AND c.code=x.hcpcs
    WHERE ${match} ORDER BY x.ndc,x.hcpcs,x.rowid`;
  type Row = CmsPackage & { description: string | null };
  const { rows, hasMore } = forward
    ? { rows: db.query(sql).all(...keys) as Row[], hasMore: false }
    : fetchPage<Row>(db, sql, keys, page);
  const pastEnd =
    !forward &&
    !rows.length &&
    page.offset > 0 &&
    hasAnyRow(db, 'SELECT 1 FROM cms_crosswalk WHERE hcpcs=?', keys);
  if (
    !rows.length &&
    !pastEnd &&
    (forward || !hasAnyRow(db, "SELECT 1 FROM codes WHERE system='HCPCS' AND code=?", keys))
  )
    return { kind: 'source_not_found' };
  return {
    kind: 'ok',
    resolvedSystem: forward ? null : 'HCPCS',
    hasMore,
    pastEnd,
    hits: rows.map(({ description, ...row }) => ({
      ...row,
      source: 'CMS',
      system: forward ? 'HCPCS' : null,
      value: forward ? row.hcpcs : row.ndc,
      ...(forward && description ? { description } : {}),
    })),
  };
}
