/**
 * @fileoverview Name lookup over the immutable RxClass snapshot.
 * @module services/code-index/rxclass-names
 */
import type { MapPage, SqliteDb } from './code-index-service.js';
import type { Page, RxClassType } from './types.js';

interface NamedClass {
  classType: RxClassType;
  description: string;
  memberCount: number;
  tokens: string[];
  value: string;
}

function tokens(name: string): string[] {
  return name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Read and tokenize the fixed class list once per open index, on first use. */
export class RxClassNames {
  private readonly db: SqliteDb;
  private classes?: NamedClass[];

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /** Each term can match any word, including a word another term already matched. */
  search(
    from: string,
    page: Page,
    classType?: RxClassType,
  ): MapPage | { kind: 'source_not_found' } {
    const terms = [...new Set(tokens(from))];
    if (!terms.length) return { kind: 'source_not_found' };
    this.classes ??= this.load();
    const result: MapPage = { kind: 'ok', resolvedSystem: null, hasMore: false, hits: [] };
    let seen = 0;
    for (const row of this.classes) {
      if (classType && row.classType !== classType) continue;
      if (!terms.every((term) => row.tokens.some((word) => word.startsWith(term)))) continue;
      if (seen++ < page.offset) continue;
      if (result.hits.length === page.limit) {
        result.hasMore = true;
        break;
      }
      const { value, description, classType: type, memberCount } = row;
      result.hits.push({
        system: null,
        source: 'RxClass',
        value,
        description,
        classType: type,
        memberCount,
      });
    }
    if (!seen) return { kind: 'source_not_found' };
    result.pastEnd = result.hits.length === 0;
    return result;
  }

  private load(): NamedClass[] {
    /**
     * The same member can have several relations. Match the direct membership
     * join used by class_to_rxcuis, preserving classes without a linked drug.
     */
    const rows = this.db
      .query(`SELECT k.class_type AS classType,k.class_id AS value,k.class_name AS description,
         (SELECT count(DISTINCT e.rxcui) FROM rxclass_edge e
            JOIN codes c ON c.system='RXNORM' AND c.code=e.rxcui
           WHERE e.class_id=k.class_id AND e.class_type=k.class_type) AS memberCount
        FROM rxclass_class k ORDER BY memberCount DESC,k.class_type,k.class_name,k.class_id`)
      .all() as Omit<NamedClass, 'tokens'>[];
    return rows.map((row) => ({ ...row, tokens: tokens(row.description) }));
  }
}
