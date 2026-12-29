/**
 * @fileoverview Direct and product-derived RxNorm relationships.
 * @module services/code-index/related-drugs
 */
import type { MapPage, SqliteDb } from './code-index-service.js';
import { fetchPage, hasAnyRow } from './sql-page.js';
import type { CodeRow, Page } from './types.js';

/** Follow only explicit product links. A related brand can span several formulations. */
export function relatedDrugs(
  db: SqliteDb,
  source: CodeRow,
  direction: 'rxcui_to_ingredients' | 'rxcui_to_brands' | 'rxcui_to_products',
  page: Page,
): MapPage {
  const fromBrand = source.chapter === 'BN';
  const fromIngredient =
    source.chapter === 'IN' || source.chapter === 'PIN' || source.chapter === 'MIN';
  const result: MapPage = { kind: 'ok', resolvedSystem: 'RXNORM', hits: [], hasMore: false };
  if (direction === 'rxcui_to_products') {
    if (source.chapter) result.sourceConceptType = source.chapter;
    if (!fromBrand && !fromIngredient) return result;
    const rel = fromBrand ? 'has_tradename' : 'has_ingredient';
    // Generic drugs also carry brand edges, but are not instances of that brand.
    const types = fromBrand ? "'SBD','BPCK'" : "'SCD','SBD','GPCK','BPCK'";
    const match = `FROM rxnorm_rel r JOIN codes c ON c.system='RXNORM' AND c.code=r.rxcui
      WHERE r.target=? AND r.rel=? AND c.chapter IN (${types})`;
    const { rows, hasMore } = fetchPage<{
      code: string;
      long_desc: string | null;
      chapter: string;
    }>(
      db,
      `SELECT DISTINCT c.code,c.long_desc,c.chapter ${match}
       ORDER BY length(c.code),c.code`,
      [source.code, rel],
      page,
    );
    result.pastEnd =
      !rows.length && page.offset > 0 && hasAnyRow(db, `SELECT 1 ${match}`, [source.code, rel]);
    result.hasMore = hasMore;
    result.hits = rows.map((r) => ({
      system: 'RXNORM',
      source: rel,
      value: r.code,
      conceptType: r.chapter,
      ...(r.long_desc ? { description: r.long_desc } : {}),
    }));
    return result;
  }

  const toIngredients = direction === 'rxcui_to_ingredients';
  const rel = toIngredients ? 'has_ingredient' : 'has_tradename';
  const via =
    toIngredients && fromBrand
      ? 'has_tradename'
      : !toIngredients && fromIngredient
        ? 'has_ingredient'
        : null;
  if (toIngredients && fromBrand) result.sourceConceptType = 'BN';
  /**
   * A pack can add a second drug unrelated to the named brand. Ingredient → brand
   * retains all linked products, but brand → ingredient uses branded drugs alone.
   */
  const targets = via
    ? `SELECT DISTINCT target.target, target.target_type
       FROM rxnorm_rel link
       JOIN rxnorm_rel target ON target.rxcui=link.rxcui
       ${fromBrand ? "JOIN codes p ON p.system='RXNORM' AND p.code=link.rxcui AND p.chapter='SBD'" : ''}
       WHERE link.target=? AND target.rel=? AND link.rel=?`
    : 'SELECT target, target_type FROM rxnorm_rel WHERE rxcui=? AND rel=?';
  const rows = db
    .query(`SELECT r.target,r.target_type,c.long_desc FROM (${targets}) r
        LEFT JOIN codes c ON c.system='RXNORM' AND c.code=r.target
        ORDER BY r.target`)
    .all(source.code, rel, ...(via ? [via] : [])) as {
    target: string;
    target_type: string | null;
    long_desc: string | null;
  }[];
  result.hits = rows.map((r) => ({
    source: via ? `${via} / ${rel}` : rel,
    system: 'RXNORM',
    value: r.target,
    ...(r.long_desc ? { description: r.long_desc } : {}),
    ...(r.target_type ? { conceptType: r.target_type } : {}),
  }));
  return result;
}
