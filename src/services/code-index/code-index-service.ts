/**
 * @fileoverview The code-index service — the single source of truth for the
 * server. Opens the bundled SQLite + FTS5 database read-only at startup and
 * exposes typed query methods the six tools compose: decode, search, validate,
 * crosswalk, and hierarchy-browse. No network, no tenant state — the corpus is
 * global, read-only, and built at package-build time.
 * @module services/code-index/code-index-service
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { internalError } from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService, runtimeCaps } from '@cyanheads/mcp-ts-core/utils';

import { getServerConfig } from '@/config/server-config.js';
import { type CmsPackage, cmsCrosswalk, isCmsDirection, mapCms } from './cms-crosswalk.js';
import { explainMiss, noMatch } from './code-miss.js';
import {
  detectSystems,
  ICD10PCS_PARTIAL_RE,
  isIcd9cmForm,
  isIcd10cmDisplayForm,
  isPossibleIcd9cmVCode,
  isRxcuiForm,
  ndcCandidates,
} from './detect.js';
import { quoteValue } from './echo.js';
import { hasTable } from './index-table.js';
import { relatedDrugs } from './related-drugs.js';
import { RxClassNames } from './rxclass-names.js';
import {
  displayCode,
  ICD10CM_MAX_LENGTH,
  ICD10CM_PLACEHOLDER,
  ICD10PCS_CODE_LENGTH,
  ICD10PCS_TABLE_ROW_LENGTH,
  icd10cmParent,
  icd10pcsTableRow,
  RXCLASS_TABLES,
  storageCode,
} from './schema.js';
import { chapterGuidance, type SearchFilters, searchSql } from './search.js';
import { drugNamePatterns, MAX_QUERY_TERMS } from './search-query.js';
import { fetchPage, hasAnyRow } from './sql-page.js';
import { type BrowseCode, cmNavigation, cmNotes } from './tabular.js';
import {
  type BuildMetaRow,
  type CheckStatus,
  type CodeRow,
  DRUG_DIRECTIONS,
  type MapDirection,
  type Page,
  type PcsAxisRow,
  RXCLASS_CLASS_TYPES,
  RXCLASS_SOURCES,
  type RxClassSourceRow,
  type RxClassType,
  SYSTEM_IDS,
  SYSTEM_LABELS,
  SYSTEM_TRAITS,
  type SystemId,
} from './types.js';
import { billablePredicate, formatDate, isBillableNow, todayYyyymmdd } from './validity.js';

/**
 * Uniform read-only SQLite handle the service queries through. Both drivers
 * (`bun:sqlite` under Bun, `better-sqlite3` under Node/Vitest) are normalized to
 * this `query(sql) → { all, get }` shape by {@link openDriver} — the only place
 * the two driver APIs differ (`.query()` vs `.prepare()`).
 */
export interface SqliteDb {
  close(): void;
  query(sql: string): SqliteStatement;
}
interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

/** `better-sqlite3` Database surface used here — `.prepare()` prepares a statement. */
interface BetterDb {
  close(): void;
  prepare(sql: string): SqliteStatement;
}

/**
 * Open the bundled DB read-only with whichever driver the runtime provides, and
 * normalize it to {@link SqliteDb}. Bun uses the built-in `bun:sqlite`; Node uses
 * the `better-sqlite3` optional dep.
 * Both are loaded via variable-specifier dynamic import so the project typechecks
 * without `bun-types` and builds without `better-sqlite3` resolved at compile time.
 */
async function openDriver(dbPath: string): Promise<SqliteDb> {
  if (runtimeCaps.isBun) {
    const BUN_SQLITE = 'bun:sqlite';
    const { Database } = (await import(BUN_SQLITE)) as {
      Database: new (path: string, opts: { readonly: boolean }) => SqliteDb;
    };
    const db = new Database(dbPath, { readonly: true });
    return { query: (sql) => db.query(sql), close: () => db.close() };
  }

  const BETTER_SQLITE3 = 'better-sqlite3';
  let mod: { default: new (path: string, opts: object) => BetterDb };
  try {
    mod = (await import(BETTER_SQLITE3)) as typeof mod;
  } catch (err) {
    throw internalError(
      'medical-codes-mcp-server needs a SQLite driver. Install the better-sqlite3 optional dependency for Node or run the server with Bun for built-in SQLite support.',
      { dbPath },
      { cause: err },
    );
  }
  const db = new mod.default(dbPath, { readonly: true, fileMustExist: true });
  return { query: (sql) => db.prepare(sql), close: () => db.close() };
}

/** A decoded code with display form and derived flags, the shape tools return. */
export interface DecodedCode {
  /** Code start, when known independently of the release window. */
  addedDate: string | null;
  /** Null when the code's system has no billing concept (see {@link SYSTEM_TRAITS}). */
  billable: boolean | null;
  chapter: string | null;
  code: string;
  description: string | null;
  header: boolean;
  /** CMS HCPCS termination date, inclusive. Null when no date is on record. */
  lastValidDate: string | null;
  shortDescription: string | null;
  system: SystemId;
}

/** A decoded code plus its immediate hierarchy neighbours. */
export interface DecodedCodeWithHierarchy extends DecodedCode {
  children: DecodedCode[];
  /** True when the code has more immediate children than `children` carries (the list was capped). */
  childrenTruncated: boolean;
  parent: string | null;
}

/** Result of a validity check — discriminated status plus optional why-not. */
export interface CheckResult {
  /**
   * Other bundled systems that also contain this exact code string, absent when
   * there are none. See {@link Resolution.alsoIn} — the same disclosure, carried
   * onto a successful check so a caller who meant the other system can see it.
   */
  alsoIn?: SystemId[];
  code: string;
  lastValidDate: string | null;
  /**
   * True on an `unknown` result whose value is a National Drug Code — one
   * `medcode_get_code` decodes to its RxNorm product, or a well-formed one no
   * bundled drug maps to (see {@link CodeIndexService.ndcReading}). NDC
   * is a package identifier, not a code in a bundled system, so there is no
   * validity verdict to give; the flag lets the caller point at the NDC decode.
   */
  ndc?: true;
  /** A more specific next step for a recognized miss. */
  recovery?: string;
  /** Direct successors published for an identifier missing from the current release. */
  replacedBy?: string[];
  status: CheckStatus;
  system: SystemId;
  whyNot?: string;
}

/** One crosswalk hit with the edge/provenance that produced it. */
export interface MapHit extends Partial<CmsPackage> {
  /** Only hierarchy targets carry the same date and billing fields as a decode. */
  addedDate?: string | null;
  billable?: boolean | null;
  /** The RxClass class type, on the class directions' hits only. */
  classType?: RxClassType;
  /**
   * The target's RxNorm concept type: `IN` / `PIN` / `MIN` on ingredient hits and
   * `BN` on brand hits (carried straight off the edge's `rxnorm_rel.target_type`),
   * and the concept's term type (its `codes.chapter`) on `name_to_rxcui`,
   * `ndc_to_rxcui`, `rxcui_to_products` and `class_to_rxcuis` hits. Absent on every other direction —
   * hierarchy targets are codes, `rxcui_to_ndc` targets are packages, and class
   * targets are classes, none of which has an RxNorm concept type.
   */
  conceptType?: string;
  description?: string;
  header?: boolean;
  lastValidDate?: string | null;
  /** Distinct directly linked RXCUIs, including contraindication edges. */
  memberCount?: number;
  /** The RxClass relationship (lowercased rela), on the class directions' hits only. */
  relation?: string;
  /**
   * The system or relationship that answered (e.g. 'ICD10CM', 'has_ingredient');
   * on the class directions, the RxClass source asserting the edge (e.g. 'MEDRT').
   */
  source: string;
  system: SystemId | null;
  value: string;
  /**
   * On `rxcui_to_classes` only: the ingredient RXCUI a product inherits the class
   * through. Absent when the class attaches to the source RXCUI itself.
   */
  via?: string;
}

/** A class node the `class_to_rxcuis` source resolved to (one ID can name a class in two types). */
export interface ClassNode {
  className: string;
  classType: RxClassType;
}

/** The RxClass layer's provenance: its size and one row per bundled source. */
export interface ClassLayerInfo {
  /** Every class node bundled, including hierarchy nodes with no direct member. */
  classCount: number;
  edgeCount: number;
  sources: RxClassSourceRow[];
}

/**
 * A resolved crosswalk page. `pastEnd` marks the one empty page that is NOT a
 * source without edges: the direction does have results, but this page's offset
 * starts beyond the last of them. It is absent on a source whose edge set is
 * genuinely empty, so the two cannot be worded alike.
 */
export interface MapPage {
  /**
   * Other bundled systems the SOURCE value also exists in, absent when there are
   * none. See {@link Resolution.alsoIn}. Only the hierarchy directions resolve a
   * source through the system path, so the drug directions never carry it.
   */
  alsoIn?: SystemId[];
  /** A header with children need not have any currently billable descendants. */
  hasChildren?: boolean;
  hasMore: boolean;
  hits: MapHit[];
  kind: 'ok';
  pastEnd?: boolean;
  resolvedSystem: SystemId | null;
  /**
   * On `class_to_rxcuis` only: the class node(s) the source ID names, whatever
   * `classType` filtered — what an empty page's notice names.
   */
  sourceClasses?: ClassNode[];
  /**
   * Source term type where an empty result or a derived hit needs qualification.
   */
  sourceConceptType?: string;
}

/** A FTS search hit. */
export interface SearchHit extends DecodedCode {
  matchedTerm?: string;
}

/**
 * What {@link CodeIndexService.resolveSystems} decided for one code string.
 *
 * `systems` is the resolution itself — empty (not found), one (unambiguous), or
 * several (ambiguous). `alsoIn` names the bundled systems that hold the same code
 * string but were NOT chosen, and is empty unless `systems` holds exactly one
 * entry that the shape narrowing, the ICD-10-CM display form, or an explicit
 * `system` selected over other members. It is a disclosure, never an input to the
 * choice: the resolution is identical with and without it.
 */
interface Resolution {
  alsoIn: SystemId[];
  systems: SystemId[];
}

const FALLBACK_DB_FILENAME = 'medical-codes.db';

/**
 * An SQL sort key putting class types in {@link RXCLASS_CLASS_TYPES} order — EPC,
 * MOA, PE first, so a drug's pharmacologic classes lead its disease relations —
 * for the class column `column`. Inlined from the closed class-type enum.
 */
function classTypeOrder(column: string): string {
  const arms = RXCLASS_CLASS_TYPES.map((type, i) => `WHEN '${type}' THEN ${i}`).join(' ');
  return `CASE ${column} ${arms} END`;
}

/**
 * Resolve the bundled DB path. An explicit `MEDCODE_DB_PATH` wins; otherwise the
 * packaged `data/medical-codes.db`, resolved relative to this module's location
 * so it works from both `src/` (tests, bun) and `dist/` (production build).
 */
function resolveDbPath(): string {
  const configured = getServerConfig().dbPath;
  if (configured) return configured;
  const here = dirname(fileURLToPath(import.meta.url));
  // here is …/src/services/code-index or …/dist/services/code-index → up 3 to root.
  return join(here, '..', '..', '..', 'data', FALLBACK_DB_FILENAME);
}

/** Whether a bundled system carries addition and/or termination dates in the open index. */
export interface SystemDateCoverage {
  addedDate: boolean;
  lastValidDate: boolean;
}

/**
 * Read-only handle over the bundled medical-codes index. Constructed once in
 * `setup()`. All query methods are synchronous SQLite reads — fast enough to
 * call inline from handlers.
 */
export class CodeIndexService {
  private readonly db: SqliteDb;
  readonly dbPath: string;
  private readonly rowByCode: SqliteStatement;
  private readonly classNames: RxClassNames;
  private systemDates?: ReadonlyMap<SystemId, SystemDateCoverage>;

  private constructor(db: SqliteDb, dbPath: string) {
    this.db = db;
    this.dbPath = dbPath;
    // Membership probes run once per candidate system. Node prepares each query afresh.
    this.rowByCode = db.query('SELECT * FROM codes WHERE system = ? AND code = ?');
    this.classNames = new RxClassNames(db);
  }

  /**
   * Open the bundled DB read-only and assert it is a populated build. Fails fast
   * (throws) on a missing file, an unreadable DB, or an empty `build_meta` — a
   * broken bundle should crash loudly at startup, not serve empty results.
   */
  static async open(): Promise<CodeIndexService> {
    const dbPath = resolveDbPath();
    if (!existsSync(dbPath)) {
      throw internalError(
        `Bundled code index not found at ${dbPath}. The package ships data/medical-codes.db; set MEDCODE_DB_PATH to override, or rebuild it with \`bun run scripts/build-index.ts\`.`,
        { dbPath },
      );
    }

    const db = await openDriver(dbPath);

    const meta = db.query('SELECT COUNT(*) AS n FROM build_meta').get() as { n: number };
    if (!meta || meta.n === 0) {
      db.close();
      throw internalError(
        `Bundled code index at ${dbPath} has no build_meta rows — the database is empty or corrupt.`,
        { dbPath },
      );
    }

    // A connection-private table that tokenizes as codes_fts does, so ftsPhrases reads
    // each query token's terms from the tokenizer itself (temp writes are allowed on a
    // read-only connection; the table goes with the connection).
    db.query("CREATE VIRTUAL TABLE temp.query_terms USING fts5(x, tokenize = 'unicode61')").run();
    db.query(
      "CREATE VIRTUAL TABLE temp.query_terms_vocab USING fts5vocab(temp, query_terms, 'instance')",
    ).run();

    logger.info(
      'Code index opened',
      requestContextService.createRequestContext({
        operation: 'CodeIndexOpen',
        additionalContext: { dbPath, systems: meta.n },
      }),
    );
    return new CodeIndexService(db, dbPath);
  }

  /**
   * `tokens` less every one whose phrase the full-text index reads the same as an
   * earlier token's, in order. unicode61 folds case and diacritics and splits on
   * punctuation, so `fever`, `fever,`, and `FÉVER` are one phrase, `"fever"*`, and one
   * predicate: the terms each token makes are read from a table tokenized as
   * `codes_fts` is, never restated in code, so the comparison follows the SQLite
   * build's own tables.
   */
  ftsPhrases(tokens: readonly string[]): string[] {
    if (tokens.length === 0) return [];
    this.loadQueryTerms(tokens);
    const terms = tokens.map((): string[] => []);
    for (const row of this.db
      .query('SELECT doc, term FROM temp.query_terms_vocab ORDER BY doc, "offset"')
      .all() as { doc: number; term: string }[]) {
      terms[row.doc]?.push(row.term);
    }
    const seen = new Set<string>();
    return tokens.filter((_, i) => {
      const phrase = (terms[i] ?? []).join(' ');
      if (seen.has(phrase)) return false;
      seen.add(phrase);
      return true;
    });
  }

  /**
   * The leading `tokens` whose words total at most {@link MAX_QUERY_TERMS}, as the
   * tokenizer splits them. None when one token alone holds more, since no stored text
   * is that long and every term must match.
   */
  private withinWordLimit(tokens: readonly string[]): string[] {
    this.loadQueryTerms(tokens);
    let total = 0;
    let end = tokens.length;
    for (const { doc, words } of this.db
      .query('SELECT doc, COUNT(*) AS words FROM temp.query_terms_vocab GROUP BY doc ORDER BY doc')
      .all() as { doc: number; words: number }[]) {
      if (words > MAX_QUERY_TERMS) return [];
      total += words;
      if (total > MAX_QUERY_TERMS) end = Math.min(end, doc);
    }
    return tokens.slice(0, end);
  }

  /** Replace the private tokenizer table's rows with `tokens`, each keyed by its position. */
  private loadQueryTerms(tokens: readonly string[]): void {
    this.db.query('DELETE FROM temp.query_terms').run();
    this.db
      .query('INSERT INTO temp.query_terms(rowid, x) SELECT key, value FROM json_each(?)')
      .run(JSON.stringify(tokens));
  }

  /**
   * Release the SQLite file handle. Called from `createApp({ teardown })` — the
   * driver holds the bundled DB open for the process lifetime, and a shutdown
   * that exits explicitly cuts the handle rather than closing it.
   */
  close(): void {
    this.db.close();
    logger.info(
      'Code index closed',
      requestContextService.createRequestContext({
        operation: 'CodeIndexClose',
        additionalContext: { dbPath: this.dbPath },
      }),
    );
  }

  /** Map a raw `codes` row (snake_case, 0/1 ints) to a typed CodeRow. */
  private static toCodeRow(raw: Record<string, unknown>): CodeRow {
    return {
      system: raw.system as SystemId,
      code: raw.code as string,
      shortDesc: (raw.short_desc as string | null) ?? null,
      longDesc: (raw.long_desc as string | null) ?? null,
      billable: Number(raw.billable ?? 0),
      header: Number(raw.header ?? 0),
      ...(typeof raw.header_from === 'string' ? { headerFrom: raw.header_from } : {}),
      chapter: (raw.chapter as string | null) ?? null,
      parent: (raw.parent as string | null) ?? null,
      effective: (raw.effective as string | null) ?? null,
      terminated: (raw.terminated as string | null) ?? null,
    };
  }

  /**
   * Project a CodeRow into the display shape tools return. A field the system's
   * release does not carry ({@link SYSTEM_TRAITS}) decodes to `null` rather than
   * the placeholder the row stores for it, and the long-description fallback
   * never reaches for a short description the system does not have.
   */
  private static decode(row: CodeRow): DecodedCode {
    const traits = SYSTEM_TRAITS[row.system];
    const shortDescription = traits.shortDescription ? row.shortDesc : null;
    return {
      system: row.system,
      code: displayCode(row.system, row.code),
      shortDescription,
      description: row.longDesc ?? shortDescription,
      billable: traits.billing ? isBillableNow(row, todayYyyymmdd()) : null,
      header: CodeIndexService.isHeader(row),
      chapter: row.chapter,
      addedDate: row.effective ? formatDate(row.effective) : null,
      lastValidDate: row.system === 'HCPCS' && row.terminated ? formatDate(row.terminated) : null,
    };
  }

  /**
   * Whether a row is a non-billable header. The stored flag marks the ICD-10-CM
   * categories and the HCPCS range buckets. An ICD-10-PCS table row is stored with
   * `header` 0, since the order file's flag at that position marks completeness,
   * yet it is the non-billable node its complete codes sit below, exactly as a
   * range bucket is, so it reads as a header here: on every decode, and as
   * `valid_header` on a check.
   */
  private static isHeader(row: CodeRow): boolean {
    if (row.headerFrom) return todayYyyymmdd() >= row.headerFrom;
    return (
      row.header === 1 ||
      (row.system === 'ICD10PCS' && row.code.length === ICD10PCS_TABLE_ROW_LENGTH)
    );
  }

  /** Lexically-plausible systems for a raw code (no DB hit). */
  detectSystem(rawCode: string): SystemId[] {
    return detectSystems(rawCode);
  }

  /** Fetch the raw row for a code in a specific system, or null. */
  private getRow(code: string, system: SystemId): CodeRow | null {
    const raw = this.rowByCode.get(system, code) as Record<string, unknown> | undefined;
    return raw ? CodeIndexService.toCodeRow(raw) : null;
  }

  /**
   * Find which systems actually contain a code string. Narrows by lexical shape
   * first (cheap), then confirms membership in the DB. The lexical candidates
   * may overlap (a letter+4-digit code is shaped like both ICD-10-CM and HCPCS);
   * DB membership is the real disambiguator — a code present in exactly one
   * system is unambiguous regardless of shape overlap.
   *
   * The shape filter narrows, it does not decide: {@link detectSystems} describes
   * COMPLETE codes, while the index also materializes header rows that no complete
   * shape matches — the HCPCS letter buckets (`J`) and the 3-character ICD-10-PCS
   * table rows (`001`, `00B`). Those are real rows that browse and search hand
   * back, so when the shape-narrowed candidates yield no member the search widens
   * to every bundled system and lets membership alone answer. Widening only ever
   * turns a not-found into an answer: a value the shape pass can already answer
   * never reaches it, so no existing resolution is re-routed. Where the widened
   * set holds two systems the caller gets `ambiguous`, the same verdict the
   * overlapping-shape case produces.
   *
   * The shape pass still DECIDES when it matches only one of several member
   * systems, and `alsoIn` exists to disclose exactly that. 61 code strings in the
   * shipped index land there: the 3-character ICD-10-PCS table rows that are also
   * ICD-10-CM categories (`B00` is Plain Radiography of the central nervous system
   * AND herpesviral infections), where only the ICD-10-CM pattern admits a
   * 3-character letter+2-digit value. Widening those would turn 61 working single
   * answers into `ambiguous`, so the resolution stays as it is and the excluded
   * member rides alongside it — all three callers carry `alsoIn` out to their tool
   * surface, so a successful answer names the other system holding the string.
   *
   * The dot is the other signal that decides. A value written in ICD-10-CM display
   * form ({@link isIcd10cmDisplayForm}: `A01.00`) that would otherwise resolve as
   * ambiguous with ICD-10-CM among the candidates resolves to ICD-10-CM, the only
   * system whose codes carry a dot, and the other holders ride along in `alsoIn`.
   * It applies only to an ambiguous outcome, so it never re-routes a value that
   * resolves to one system or turns a not-found into an answer: the strings the
   * shipped index holds in both ICD-10-CM and HCPCS are the values it moves, in
   * dotted form only — `A0100` undotted is still ambiguous. RxNorm reads the dot
   * the other way: a dot between two digits keeps a value out of it altogether
   * ({@link isRxcuiForm}), in both the shape pass and membership. A dot where
   * ICD-9-CM writes one ({@link isIcd9cmForm}: `E880.9`, `00.1`) keeps a value out of
   * every system the same way.
   *
   * An explicit `system` is authoritative for the choice, but membership is still
   * evaluated across every system so `alsoIn` means the same thing on both paths.
   */
  private resolveSystems(rawCode: string, explicit?: SystemId): Resolution {
    const members = this.systemsHolding(rawCode);

    let systems: SystemId[];
    if (explicit) {
      systems = members.includes(explicit) ? [explicit] : [];
    } else {
      const shaped = detectSystems(rawCode).filter((sys) => members.includes(sys));
      systems = shaped.length > 0 ? shaped : members;
      if (systems.length > 1 && systems.includes('ICD10CM') && isIcd10cmDisplayForm(rawCode)) {
        systems = ['ICD10CM'];
      }
    }

    // Nothing resolved ⇒ nothing to disclose: `alsoIn` qualifies an answer, and
    // without one there is no answer to qualify (an explicit `system` the value is
    // absent from is a not-found, not a hit with a footnote). When the resolution
    // is already `ambiguous` every member is named as a candidate, so the filter
    // leaves alsoIn empty on its own.
    const alsoIn = systems.length > 0 ? members.filter((sys) => !systems.includes(sys)) : [];
    return { systems, alsoIn };
  }

  /**
   * Every bundled system whose index holds this exact code string, by DB
   * membership alone — no shape narrowing, no explicit `system`. What a miss under
   * an explicit `system` names as the system that does hold the code. Lookup is
   * dot-blind, except that RxNorm holds no value with a dot between two digits
   * ({@link isRxcuiForm}): `724.2` is ICD-9-CM's way of writing a code, not RXCUI 7242.
   * And no system holds a value in ICD-9-CM form ({@link isIcd9cmForm}): `E880.9`
   * and `00.1` are ICD-9-CM codes, not ICD-10-CM `E88.09` or the ICD-10-PCS row `001`.
   */
  systemsHolding(rawCode: string): SystemId[] {
    if (isIcd9cmForm(rawCode)) return [];
    const code = storageCode(rawCode);
    return SYSTEM_IDS.filter(
      (sys) => (sys !== 'RXNORM' || isRxcuiForm(rawCode)) && this.getRow(code, sys) !== null,
    );
  }

  /**
   * Decode one code. Returns `{ kind: 'found' }` with the row, `'ambiguous'`
   * with the colliding systems, or `'not_found'`. When `system` is given it is
   * authoritative; otherwise membership across detected systems decides. A found
   * row carries {@link Resolution.alsoIn} — the other bundled systems holding the
   * same code string, which the caller must surface so a single answer to a
   * colliding string is not read as the only meaning.
   */
  getByCode(
    rawCode: string,
    system?: SystemId,
  ):
    | { kind: 'found'; row: CodeRow; alsoIn: SystemId[] }
    | { kind: 'ambiguous'; systems: SystemId[] }
    | { kind: 'not_found' } {
    const code = storageCode(rawCode);
    const { systems, alsoIn } = this.resolveSystems(rawCode, system);
    const [sys] = systems;
    if (!sys) return { kind: 'not_found' };
    if (systems.length > 1) return { kind: 'ambiguous', systems };
    const row = this.getRow(code, sys);
    return row ? { kind: 'found', row, alsoIn } : { kind: 'not_found' };
  }

  /**
   * Decode a National Drug Code to its RxNorm product(s) via `ndc_map` — the
   * offline first-class NDC decode. NDC is an identifier, not a bundled system,
   * so it is resolved here rather than through {@link getByCode}'s system path.
   *
   *  - `found` — one or more `RXNORM` rows the NDC maps to (usually one).
   *  - `no_match` — an UNAMBIGUOUS NDC (hyphenated) that isn't in the bundled
   *    RxNorm set. A hyphenated drug code is never an RXCUI, so this is a
   *    real NDC miss, not a fall-through case.
   *  - `not_ndc` — the input isn't NDC-shaped, OR is a bare-digit NDC candidate
   *    with no map hit (it may instead be an RXCUI — the caller tries that next).
   */
  getByNdc(
    rawCode: string,
  ):
    | { kind: 'found'; ndc: string; rows: CodeRow[] }
    | { kind: 'no_match'; ndc: string }
    | { kind: 'not_ndc' } {
    const { candidates, unambiguous } = ndcCandidates(rawCode);
    if (candidates.length === 0) return { kind: 'not_ndc' };

    const { matched, rxcuis } = this.ndcMapLookup(candidates);
    if (rxcuis.size === 0)
      return unambiguous ? { kind: 'no_match', ndc: matched } : { kind: 'not_ndc' };

    const rows: CodeRow[] = [];
    for (const rxcui of rxcuis) {
      const row = this.getRow(rxcui, 'RXNORM');
      if (row) rows.push(row);
    }
    if (rows.length === 0)
      return unambiguous ? { kind: 'no_match', ndc: matched } : { kind: 'not_ndc' };
    return { kind: 'found', ndc: matched, rows };
  }

  /**
   * Read a value no bundled system holds as a National Drug Code, for the misses
   * that must say what it is. `mapped` carries the RxNorm products {@link getByNdc}
   * decodes it to; `unmapped` is a well-formed spelling — hyphenated in an FDA
   * segment configuration, or bare 10/11 digits — that no bundled drug maps to,
   * with its 11-digit key when the spelling fixes one; null is no NDC spelling.
   * Unlike getByNdc, a bare 10/11-digit miss reads as `unmapped` rather than
   * `not_ndc`: getByNdc leaves it open because the value might still be an RXCUI,
   * but a caller asking here has already found it in no bundled system, and no CPT
   * code (five characters) takes that shape.
   */
  ndcReading(
    value: string,
  ): { kind: 'mapped'; rows: CodeRow[] } | { kind: 'unmapped'; normalized: string | null } | null {
    const ndc = this.getByNdc(value);
    if (ndc.kind === 'found') return { kind: 'mapped', rows: ndc.rows };
    const [only, ...rest] = ndcCandidates(value).candidates;
    if (!only) return null;
    return { kind: 'unmapped', normalized: rest.length === 0 ? only : null };
  }

  /**
   * The not-found explanation for a value {@link ndcReading} reads as an NDC — a
   * package identifier `checkCode` has no verdict for — or null when it reads as
   * none, so every other value keeps its system-shaped message.
   */
  private ndcWhyNot(value: string): string | null {
    const ndc = this.ndcReading(value);
    if (!ndc) return null;
    const identity = `${quoteValue(value)} is a National Drug Code (NDC) — a package identifier, not a code in any bundled code system, so it has no validity or billing verdict.`;
    if (ndc.kind === 'unmapped') {
      return `${identity} It is well-formed, but no bundled drug maps to it${normalizedNote(ndc.normalized)}. ${NDC_COVERAGE}`;
    }
    const products = ndc.rows.map((row) =>
      row.longDesc ? `${row.code} (${row.longDesc})` : row.code,
    );
    return `${identity} It decodes to RxNorm product ${products.join(', ')}.`;
  }

  /**
   * Resolve every RXCUI any of the candidate 11-digit NDCs maps to in `ndc_map`,
   * tracking the candidate that actually hit (for the no-match NDC echo). Shared
   * by {@link getByNdc} and the `ndc_to_rxcui` crosswalk so the map query stays
   * identical between the two NDC paths.
   */
  private ndcMapLookup(candidates: string[]): { matched: string; rxcuis: Set<string> } {
    const rxcuis = new Set<string>();
    let matched = candidates[0] ?? '';
    for (const ndc of candidates) {
      const hits = this.db.query('SELECT rxcui FROM ndc_map WHERE ndc = ?').all(ndc) as {
        rxcui: string;
      }[];
      if (hits.length > 0) {
        matched = ndc;
        for (const h of hits) rxcuis.add(h.rxcui);
      }
    }
    return { matched, rxcuis };
  }

  /**
   * Immediate children of a code within its system, one page at a time —
   * {@link childrenQuery} says which rows those are. `hasMore` reports whether
   * children beyond this page exist, so callers can paginate or disclose
   * truncation exactly; `pastEnd` marks an empty page whose offset starts beyond
   * the last child of a code that has some (see {@link MapPage.pastEnd}).
   */
  childrenOf(
    system: SystemId,
    parentCode: string,
    page: Page,
  ): { children: DecodedCode[]; hasMore: boolean; pastEnd: boolean } {
    const { sql, params } = this.childrenQuery(system, parentCode);
    const { rows, hasMore } = fetchPage(this.db, sql, params, page);
    return {
      children: rows.map((r) => CodeIndexService.decode(CodeIndexService.toCodeRow(r))),
      hasMore,
      pastEnd: rows.length === 0 && page.offset > 0 && hasAnyRow(this.db, sql, params),
    };
  }

  /**
   * The query selecting a code's immediate children, in code order. Derived at
   * query time from the stored rows, which are read as they are:
   *
   *  - ICD-10-PCS: the complete codes that begin with a table row, read as a
   *    half-open range seek on the primary key. A complete code has none.
   *  - ICD-10-CM: the codes whose stored parent is this code, together with the
   *    codes whose stored parent is a placeholder-X level below it that the
   *    release does not hold as a code ({@link paddingLevels}) — `S82.66XA` is a
   *    child of `S82.66`, past the absent `S82.66X`.
   *  - HCPCS and RxNorm: the codes whose stored parent is this code.
   *
   * Each is one query under `ORDER BY code`, a total order — `(system, code)` is
   * the primary key — so offset pages walk a child set merged across several
   * stored parents without skipping or repeating a code. `INDEXED BY` holds the
   * parent index in place: without it SQLite reads the system's whole primary-key
   * partition in code order to spare itself a sort, about 98,000 rows on every
   * ICD-10-CM children call.
   */
  private childrenQuery(system: SystemId, code: string): { sql: string; params: unknown[] } {
    if (system === 'ICD10PCS') {
      return {
        sql: `SELECT * FROM codes WHERE system = 'ICD10PCS' AND code > ? AND code < ? AND length(code) = ${ICD10PCS_CODE_LENGTH} ORDER BY code`,
        params: [code, prefixUpperBound(code)],
      };
    }
    const parents = system === 'ICD10CM' ? [code, ...this.paddingLevels(code)] : [code];
    return {
      sql: `SELECT * FROM codes INDEXED BY idx_codes_parent WHERE system = ? AND parent IN (${parents.map(() => '?').join(', ')}) ORDER BY code`,
      params: [system, ...parents],
    };
  }

  /**
   * The placeholder-X levels directly below an ICD-10-CM code that the release
   * does not hold as codes but some code names as its stored parent: `S8266X`
   * below `S8266`, and `O320XX` below `O320` (past `O320X`, which nothing names).
   * A level the release does hold (`T360X`) is a code with children of its own,
   * so the run stops there. Empty for most codes, which keep a single stored
   * parent to read.
   */
  private paddingLevels(code: string): string[] {
    const levels: string[] = [];
    for (
      let level = `${code}${ICD10CM_PLACEHOLDER}`;
      level.length < ICD10CM_MAX_LENGTH;
      level += ICD10CM_PLACEHOLDER
    ) {
      if (this.getRow(level, 'ICD10CM')) break;
      if (
        hasAnyRow(
          this.db,
          "SELECT 1 AS hit FROM codes INDEXED BY idx_codes_parent WHERE system = 'ICD10CM' AND parent = ?",
          [level],
        )
      ) {
        levels.push(level);
      }
    }
    return levels;
  }

  /**
   * The parent a hierarchy tool reports for a row, derived at query time:
   *
   *  - ICD-10-CM: the nearest ancestor the release holds as a code — its stored
   *    parent, or past a placeholder-X level that is not a code (`S82.66XA` →
   *    `S82.66`, never the absent `S82.66X`).
   *  - ICD-10-PCS: a complete code's table row (`0DTJ4ZZ` → `0DT`). A table row has
   *    none, since sections and body systems are not codes.
   *  - HCPCS: the stored range bucket. RxNorm: none.
   *
   * Null when there is none, so no tool reports a parent `getByCode` cannot decode.
   */
  private parentOf(row: CodeRow): CodeRow | null {
    if (row.system === 'ICD10CM') {
      for (let ancestor = icd10cmParent(row.code); ancestor; ancestor = icd10cmParent(ancestor)) {
        const parent = this.getRow(ancestor, 'ICD10CM');
        if (parent) return parent;
      }
      return null;
    }
    const parentCode = row.system === 'ICD10PCS' ? icd10pcsTableRow(row.code) : row.parent;
    return parentCode ? this.getRow(parentCode, row.system) : null;
  }

  /**
   * Decode with parent + immediate children attached. The children list is
   * capped at `childrenLimit` (the server cap by default); `childrenTruncated`
   * discloses when a code has more children than were attached, so a batched
   * decode never silently hides a large child set — the caller retrieves the rest
   * via `medcode_map_codes` children for that node (or `medcode_browse_hierarchy`,
   * outside ICD-10-PCS).
   */
  getByCodeWithHierarchy(
    row: CodeRow,
    childrenLimit: number = getServerConfig().maxResults,
  ): DecodedCodeWithHierarchy {
    const base = CodeIndexService.decode(row);
    const parent = this.parentOf(row);
    const { children, hasMore } = this.childrenOf(row.system, row.code, {
      offset: 0,
      limit: childrenLimit,
    });
    return {
      ...base,
      parent: parent ? displayCode(parent.system, parent.code) : null,
      children,
      childrenTruncated: hasMore,
    };
  }

  /** Search one ranked set, or list dated codes in date order without a query. */
  searchFts(
    queryText: string | undefined,
    filters: SearchFilters,
  ): { codes: SearchHit[]; hasMore: boolean; unappliedTerms?: number } {
    const plan = searchSql(this.db, queryText, filters, {
      phrases: (tokens) => this.ftsPhrases(tokens),
      withinWordLimit: (tokens) => this.withinWordLimit(tokens),
    });
    if (!plan) return { codes: [], hasMore: false };
    const { rows, hasMore } = fetchPage(this.db, plan.sql, plan.params, {
      offset: filters.offset ?? 0,
      limit: filters.limit,
    });
    return {
      codes: rows.map((r) => ({
        ...CodeIndexService.decode(CodeIndexService.toCodeRow(r)),
        ...(typeof r.matched_term === 'string' && { matchedTerm: r.matched_term }),
      })),
      hasMore,
      ...(plan.unappliedTerms && { unappliedTerms: plan.unappliedTerms }),
    };
  }

  /** Explain a chapter that no row in scope carries, independently of the other filters. */
  chapterGuidance(chapter: string, system?: SystemId): string | undefined {
    return chapterGuidance(this.db, chapter, system);
  }

  /**
   * Whether each bundled system carries at least one `effective` (`addedDate`) or
   * `terminated` (`lastValidDate`) date in this index, computed lazily once in
   * canonical `SYSTEM_IDS` order.
   */
  dateCoverage(): ReadonlyMap<SystemId, SystemDateCoverage> {
    if (!this.systemDates) {
      const hasEffective = this.db.query(
        'SELECT 1 AS hit FROM codes WHERE system = ? AND effective IS NOT NULL LIMIT 1',
      );
      const hasTerminated = this.db.query(
        'SELECT 1 AS hit FROM codes WHERE system = ? AND terminated IS NOT NULL LIMIT 1',
      );
      const map = new Map<SystemId, SystemDateCoverage>();
      for (const { system } of this.listSystems()) {
        map.set(system, {
          addedDate: Boolean(hasEffective.get(system)),
          lastValidDate: Boolean(hasTerminated.get(system)),
        });
      }
      this.systemDates = map;
    }
    return this.systemDates;
  }

  /**
   * Validate a code's existence, currency, and billability. Existence vs.
   * validity are split: a non-billable or terminated code is a *successful*
   * status with a why-not, NOT a failure, and a current code in a system with no
   * billing concept (RxNorm) is `valid` with no why-not. Only a code absent from
   * the named system, or with no `system` from every bundled system, is `unknown`
   * — flagged `ndc` when the value is a National Drug Code rather than a code,
   * naming the other bundled system that holds it when an explicit `system` missed
   * one, and otherwise naming every system the value's shape fits.
   */
  checkCode(
    rawCode: string,
    system?: SystemId,
  ): { kind: 'resolved'; result: CheckResult } | { kind: 'ambiguous'; systems: SystemId[] } {
    const code = storageCode(rawCode);
    const { systems: present, alsoIn } = this.resolveSystems(rawCode, system);
    if (present.length > 1) return { kind: 'ambiguous', systems: present };

    if (present.length === 0) {
      const shapes = detectSystems(rawCode);
      // Echo a best-guess system for the caller's orientation, if shape suggests one.
      const detected = system ?? shapes[0];
      const trimmed = rawCode.trim();
      // An NDC is a package identifier, not a code in any bundled system, so it
      // lands here — but the shape and RxNorm messages below would misname it, a
      // bare 10/11-digit one as a possible CPT code. It is read by the same test
      // medcode_get_code and medcode_map_codes use, so all three name a value as a
      // decoded or a well-formed-but-unmapped NDC alike.
      const ndcWhyNot = this.ndcWhyNot(trimmed);
      const holders = system ? this.systemsHolding(trimmed) : [];
      const section = system === 'ICD10PCS' ? this.pcsSectionNote(trimmed) : null;
      const detail =
        ndcWhyNot || holders.length || section ? null : this.explainCodeMiss(trimmed, system);
      if (detail?.kind === 'history') {
        return {
          kind: 'resolved',
          result: {
            system: detail.system,
            code: detail.code,
            status: 'terminated',
            lastValidDate: null,
            whyNot: detail.message,
            ...(detail.replacedBy ? { replacedBy: detail.replacedBy } : {}),
          },
        };
      }
      const whyNot =
        ndcWhyNot ??
        detail?.message ??
        (system
          ? this.explicitSystemMiss(trimmed, system, holders, section)
          : this.autoDetectedMiss(trimmed, shapes));
      return {
        kind: 'resolved',
        result: {
          system: detected ?? 'ICD10CM',
          code: trimmed.toUpperCase(),
          status: 'unknown',
          lastValidDate: null,
          ...(ndcWhyNot ? { ndc: true as const } : {}),
          ...(detail?.recovery ? { recovery: detail.recovery } : {}),
          whyNot: withVCodeGuidance(whyNot, trimmed),
        },
      };
    }

    // Exactly one system remains (zero and >1 handled above); resolveSystems only
    // returns systems whose row exists, so getRow cannot be null here.
    const [sys] = present;
    const row = sys ? this.getRow(code, sys) : null;
    if (!row)
      return {
        kind: 'resolved',
        result: { system: sys ?? 'ICD10CM', code, status: 'unknown', lastValidDate: null },
      };

    // Identity + the cross-system disclosure, shared by all five verdicts — the
    // status is what differs between them, not who answered.
    const base = {
      system: row.system,
      code: displayCode(row.system, row.code),
      lastValidDate: row.system === 'HCPCS' && row.terminated ? formatDate(row.terminated) : null,
      ...(alsoIn.length > 0 ? { alsoIn } : {}),
    };

    // A termination date is the last date the code may be used (the CMS HCPCS
    // record layout's definition), compared with today at call time: the index can
    // be older than a termination it carries, so its build-date `billable` flag is
    // never what decides a row with a date (see isBillableNow).
    const today = todayYyyymmdd();
    if (row.terminated && row.terminated < today) {
      return {
        kind: 'resolved',
        result: {
          ...base,
          status: 'terminated',
          whyNot: `Code terminated — its last valid date was ${formatDate(row.terminated)}; no longer valid for current claims.`,
        },
      };
    }
    if (row.effective && row.effective > today) {
      return {
        kind: 'resolved',
        result: {
          ...base,
          status: 'valid_not_billable',
          whyNot: `Not yet effective. The first valid date is ${formatDate(row.effective)}.`,
        },
      };
    }
    if (CodeIndexService.isHeader(row)) {
      return {
        kind: 'resolved',
        result: {
          ...base,
          status: 'valid_header',
          whyNot:
            'Valid category/header, but not billable — submit a more specific child code instead.',
        },
      };
    }
    // A system with no billing concept has no billable/not-billable verdict to
    // give — its stored flag is a placeholder, so it must not reach the test below.
    if (!SYSTEM_TRAITS[row.system].billing) {
      return { kind: 'resolved', result: { ...base, status: 'valid' } };
    }
    if (row.system === 'HCPCS' && row.chapter === 'MODIFIER') {
      return {
        kind: 'resolved',
        result: {
          ...base,
          status: 'valid_not_billable',
          whyNot: `Report this modifier with a procedure code. It cannot be billed alone.${base.lastValidDate ? ` Its last valid date is ${base.lastValidDate}.` : ''}`,
        },
      };
    }
    if (isBillableNow(row, today)) {
      // A scheduled end, or a split into more specific codes, leaves the code billable until its date.
      const whyNot = row.terminated
        ? `Scheduled for termination — its last valid date is ${formatDate(row.terminated)}; not valid for claims after that date.`
        : row.headerFrom
          ? `Becomes a non-billable category/header on ${formatDate(row.headerFrom)}. Submit a more specific child code from that date.`
          : undefined;
      return {
        kind: 'resolved',
        result: { ...base, status: 'valid_billable', ...(whyNot ? { whyNot } : {}) },
      };
    }
    return {
      kind: 'resolved',
      result: {
        ...base,
        status: 'valid_not_billable',
        whyNot:
          'Valid code, but not flagged billable in this release — verify a more specific code is not required before submitting.',
      },
    };
  }

  /** After ruling out current holders, NDCs and PCS sections, explain a miss consistently across tools. */
  explainCodeMiss(trimmed: string, system?: SystemId) {
    return explainMiss(this.db, trimmed, system, this);
  }

  /** Shape is only a hint. A dotted CM code names CM alone even if the storage key fits HCPCS. */
  private autoDetectedMiss(trimmed: string, shapes: SystemId[]): string {
    if (shapes.includes('ICD10CM') && isIcd10cmDisplayForm(trimmed)) {
      return `${noMatch('ICD10CM', trimmed)} in the bundled release.`;
    }
    if (shapes.length > 0) return `${noMatch(shapes, trimmed)} in the bundled release.`;
    const noShape = `${quoteValue(trimmed)} is not present in any bundled code system (ICD-10-CM, ICD-10-PCS, HCPCS Level II, RxNorm), and matches no bundled code shape.`;
    return isIcd9cmForm(trimmed) ? `${noShape} ${ICD9CM_NOTE}` : noShape;
  }

  private explicitSystemMiss(
    trimmed: string,
    system: SystemId,
    holders: SystemId[],
    section: string | null,
  ): string {
    if (holders.length > 0) {
      const held = `${noMatch(system, trimmed)} — ${heldElsewhere(holders)} to check it there.`;
      return section ? `${held} ${section}` : held;
    }
    const generic = `${noMatch(system, trimmed)} in the bundled release.`;
    if (section) return `${generic} ${section}`;
    return isIcd9cmForm(trimmed) ? `${generic} ${ICD9CM_NOTE}` : generic;
  }

  /**
   * Crosswalk a value across systems or within a hierarchy. Every direction
   * resolves here. The tool guards the CMS directions on `cmsCrosswalk()`, the drug
   * directions on `hasRxNorm()` and the class directions on `hasClassLayer()`
   * (graceful fallbacks for a build without those tables) before calling.
   * `classType` narrows the class directions and is ignored by every other.
   */
  mapCode(
    from: string,
    direction: MapDirection,
    system?: SystemId,
    page: Page = { offset: 0, limit: getServerConfig().maxResults },
    classType?: RxClassType,
  ): MapPage | { kind: 'ambiguous'; systems: SystemId[] } | { kind: 'source_not_found' } {
    if (isCmsDirection(direction)) return mapCms(this.db, from, direction, page);
    if (
      direction === 'parents' ||
      direction === 'children' ||
      direction === 'billable_descendants'
    ) {
      const { systems: present, alsoIn } = this.resolveSystems(from, system);
      const [sys] = present;
      if (!sys) return { kind: 'source_not_found' };
      if (present.length > 1) return { kind: 'ambiguous', systems: present };
      const code = storageCode(from);
      const row = this.getRow(code, sys);
      if (!row) return { kind: 'source_not_found' };
      // Carried onto every hierarchy page: the crosswalk walked ONE system's
      // hierarchy, and a caller who meant the other one gets nothing else to see.
      const disclosure = alsoIn.length > 0 ? { alsoIn } : {};

      const hit = (target: DecodedCode): MapHit => ({
        source: target.system,
        system: target.system,
        value: target.code,
        ...(target.description ? { description: target.description } : {}),
        billable: target.billable,
        header: target.header,
        addedDate: target.addedDate,
        lastValidDate: target.lastValidDate,
      });
      const base = { kind: 'ok' as const, ...disclosure, resolvedSystem: sys };
      if (direction === 'parents') {
        const parent = this.parentOf(row);
        return {
          ...base,
          hasMore: false,
          hits: parent ? [hit(CodeIndexService.project(parent))] : [],
        };
      }
      if (direction === 'children') {
        const { children, hasMore, pastEnd } = this.childrenOf(sys, code, page);
        return { ...base, hasMore, pastEnd, hits: children.map(hit) };
      }
      if (sys === 'RXNORM') return { ...base, hasMore: false, hits: [] };

      // HCPCS modifiers are under MODIFIER, never their first letter.
      const bounds = sys === 'HCPCS' ? 'c.parent = ?' : 'c.code > ? AND c.code < ?';
      const keys = sys === 'HCPCS' ? [code] : [code, prefixUpperBound(code)];
      const filter = billablePredicate(todayYyyymmdd(), this.db);
      const sql = `SELECT c.* FROM codes c WHERE c.system = ? AND ${bounds} AND ${filter.sql} ORDER BY c.code`;
      const params = [sys, ...keys, ...filter.params];
      const { rows, hasMore } = fetchPage(this.db, sql, params, page);
      const pastEnd = !rows.length && page.offset > 0 && hasAnyRow(this.db, sql, params);
      const hasChildren =
        !rows.length &&
        !pastEnd &&
        hasAnyRow(this.db, `SELECT 1 FROM codes c WHERE c.system = ? AND ${bounds}`, [
          sys,
          ...keys,
        ]);
      return {
        ...base,
        hasMore,
        pastEnd,
        hasChildren,
        hits: rows.map((raw) => hit(CodeIndexService.project(CodeIndexService.toCodeRow(raw)))),
      };
    }

    if (direction === 'rxcui_to_classes') return this.classesOf(from, page, classType);
    if (direction === 'class_to_rxcuis') return this.membersOf(from, page, classType);
    if (direction === 'name_to_classes') return this.classNames.search(from, page, classType);

    // Drug directions — RxNorm-backed. The tool short-circuits these with
    // `direction_unavailable` only when the RxNorm tables are absent from the
    // build; with RxNorm bundled (the shipped default) they resolve here.
    return this.mapDrug(from, direction, page);
  }

  /**
   * An RXCUI's RxClass classes, one page at a time. RxClass attaches most classes
   * to ingredients, so a drug product (`SCD`/`SBD`/`GPCK`/`BPCK`) also carries the
   * classes of the ingredients its `has_ingredient` edges name, with `via` naming
   * the ingredient — upward only: an ingredient never inherits its products'
   * product-level classes (VA, CSA schedule).
   *
   * One hit per class × source × relation. When the same edge is reached more than
   * once, the source's own edge wins (no `via`), then an `IN` over its `PIN`, then
   * the lowest RXCUI — so `861007`, whose `IN` 6809 and `PIN` 235743 carry the same
   * MED-RT edges, lists each once, via 6809. The dedupe runs in SQL ahead of
   * `ORDER BY (type order, class name, class ID, source, relation)`, which is a
   * total order over the deduped set, so offset pages neither skip nor repeat.
   * The source is read through {@link rxcuiOf}, so `6809.` lists metformin's
   * classes and `724.2` is no RXCUI at all.
   */
  private classesOf(
    from: string,
    page: Page,
    classType?: RxClassType,
  ): MapPage | { kind: 'source_not_found' } {
    const rxcui = rxcuiOf(from);
    if (rxcui === null) return { kind: 'source_not_found' };
    const typeFilter = classType ? ' AND e.class_type = ?' : '';
    const typeParams = classType ? [classType] : [];
    const sql = `WITH candidate AS (
        SELECT e.class_type, e.class_id, e.source, e.relation, NULL AS via, 0 AS via_rank
          FROM rxclass_edge e
         WHERE e.rxcui = ?${typeFilter}
        UNION ALL
        SELECT e.class_type, e.class_id, e.source, e.relation, r.target AS via,
               CASE r.target_type WHEN 'IN' THEN 1 WHEN 'PIN' THEN 2 ELSE 3 END AS via_rank
          FROM rxnorm_rel r
          JOIN rxclass_edge e ON e.rxcui = r.target
         WHERE r.rxcui = ? AND r.rel = 'has_ingredient'${typeFilter}
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY class_type, class_id, source, relation
                    ORDER BY via_rank, length(via), via) AS pick
          FROM candidate
      )
      SELECT r.class_type, r.class_id, r.source, r.relation, r.via, k.class_name
        FROM ranked r
        JOIN rxclass_class k ON k.class_type = r.class_type AND k.class_id = r.class_id
       WHERE r.pick = 1`;
    const params = [rxcui, ...typeParams, rxcui, ...typeParams];
    const { rows, hasMore } = fetchPage(
      this.db,
      `${sql} ORDER BY ${classTypeOrder('r.class_type')}, k.class_name, r.class_id, r.source, r.relation`,
      params,
      page,
    );
    const pastEnd = rows.length === 0 && page.offset > 0 && hasAnyRow(this.db, sql, params);
    // An empty result is only an unmapped source when the RXCUI is not a bundled
    // concept: a brand name, or a concept no bundled source classifies, resolves.
    const source = rows.length === 0 && !pastEnd ? this.getRow(rxcui, 'RXNORM') : null;
    if (rows.length === 0 && !pastEnd && !source) return { kind: 'source_not_found' };
    return {
      kind: 'ok',
      resolvedSystem: 'RXNORM',
      hasMore,
      pastEnd,
      ...(source?.chapter ? { sourceConceptType: source.chapter } : {}),
      hits: rows.map((r) => ({
        source: r.source as string,
        system: null,
        value: r.class_id as string,
        description: r.class_name as string,
        classType: r.class_type as RxClassType,
        relation: r.relation as string,
        ...(r.via ? { via: r.via as string } : {}),
      })),
    };
  }

  /**
   * An RxClass class's direct member RXCUIs, one page at a time, each with its
   * RxNorm name and term type. Direct only: a class whose members all attach to
   * its subclasses (`N0000193873` "Diuretic") resolves with no members. The class
   * ID is matched as {@link storedClassId} spells it, across types — a few MeSH
   * IDs name both a `CHEM` and a `DISEASE` class — and `classType` narrows to one.
   * `ORDER BY (type order, RXCUI as a number, source, relation)` is a total order
   * for one class ID.
   */
  private membersOf(
    from: string,
    page: Page,
    classType?: RxClassType,
  ): MapPage | { kind: 'source_not_found' } {
    const classId = storedClassId(from);
    const sourceClasses = this.classNodes(classId);
    if (sourceClasses.length === 0) return { kind: 'source_not_found' };
    const typeFilter = classType ? ' AND e.class_type = ?' : '';
    const params = classType ? [classId, classType] : [classId];
    const sql = `SELECT e.rxcui, e.class_type, e.source, e.relation, c.long_desc, c.chapter
        FROM rxclass_edge e
        JOIN codes c ON c.system = 'RXNORM' AND c.code = e.rxcui
       WHERE e.class_id = ?${typeFilter}`;
    const { rows, hasMore } = fetchPage(
      this.db,
      `${sql} ORDER BY ${classTypeOrder('e.class_type')}, length(e.rxcui), e.rxcui, e.source, e.relation`,
      params,
      page,
    );
    return {
      kind: 'ok',
      resolvedSystem: null,
      sourceClasses,
      hasMore,
      pastEnd: rows.length === 0 && page.offset > 0 && hasAnyRow(this.db, sql, params),
      hits: rows.map((r) => ({
        source: r.source as string,
        system: 'RXNORM' as const,
        value: r.rxcui as string,
        ...(r.long_desc ? { description: r.long_desc as string } : {}),
        ...(r.chapter ? { conceptType: r.chapter as string } : {}),
        classType: r.class_type as RxClassType,
        relation: r.relation as string,
      })),
    };
  }

  /** The class nodes an RxClass class ID names ({@link storedClassId}), in class-type order. */
  classNodes(classId: string): ClassNode[] {
    const rows = this.db
      .query(
        `SELECT class_type, class_name FROM rxclass_class WHERE class_id = ? ORDER BY ${classTypeOrder('class_type')}`,
      )
      .all(storedClassId(classId)) as { class_name: string; class_type: string }[];
    return rows.map((r) => ({ classType: r.class_type as RxClassType, className: r.class_name }));
  }

  /**
   * Whether this build carries the RxClass class layer. An index built before the
   * layer existed (a custom `MEDCODE_DB_PATH`) has none of its tables, and one
   * built from sources with no RxClass cache has the tables and no rows — neither
   * carries the layer, so an empty one must not answer every RXCUI as unclassified.
   * The schema is read first, since counting rows in a missing table would throw.
   */
  hasClassLayer(): boolean {
    return (
      RXCLASS_TABLES.every((table) => hasTable(this.db, table)) &&
      hasAnyRow(this.db, 'SELECT 1 FROM rxclass_edge', [])
    );
  }

  /**
   * The RxClass layer's size and per-source provenance — each source's RxClass
   * version and fetch time, and the classes and edges it contributes — or null
   * when the build has no class layer.
   */
  classLayer(): ClassLayerInfo | null {
    if (!this.hasClassLayer()) return null;
    const rows = this.db
      .query('SELECT source, version, class_count, edge_count, fetched_at FROM rxclass_source')
      .all() as {
      class_count: number;
      edge_count: number;
      fetched_at: string;
      source: RxClassSourceRow['source'];
      version: string | null;
    }[];
    const order = new Map(RXCLASS_SOURCES.map((s, i) => [s, i]));
    const sources = rows
      .map((r) => ({
        source: r.source,
        version: r.version,
        classCount: Number(r.class_count),
        edgeCount: Number(r.edge_count),
        fetchedAt: r.fetched_at,
      }))
      .sort((a, b) => (order.get(a.source) ?? 99) - (order.get(b.source) ?? 99));
    const classes = this.db.query('SELECT COUNT(*) AS n FROM rxclass_class').get() as { n: number };
    return {
      classCount: Number(classes.n),
      edgeCount: sources.reduce((sum, s) => sum + s.edgeCount, 0),
      sources,
    };
  }

  /** Conditional exclusion on a miss shaped like CPT or HCPCS Level I. */
  outOfScopeNote(): string {
    return this.hasRxNorm()
      ? 'If this is a CPT or HCPCS Level I code, those are out of scope — this server bundles ICD-10-CM, ICD-10-PCS, HCPCS Level II, and RxNorm.'
      : 'RxNorm is not present in this build, and CPT / HCPCS Level I are out of scope — this build carries ICD-10-CM, ICD-10-PCS, and HCPCS Level II.';
  }

  /**
   * The meaning of the ICD-10-PCS section a value names (`0` → "Medical and
   * Surgical"), or null when it names none. Read from the position-1 rows of
   * `pcs_axes`, the table medcode_browse_hierarchy lists the sections from, so a
   * value counts as a section exactly when the browse hands it back as one.
   */
  pcsSection(value: string): string | null {
    const row = this.db
      .query('SELECT meaning FROM pcs_axes WHERE position = 1 AND value = ?')
      .get(storageCode(value)) as { meaning: string } | undefined;
    return row?.meaning ?? null;
  }

  /**
   * The sentence for an ICD10PCS miss on an ICD-10-PCS section value — one a
   * caller took from medcode_browse_hierarchy and passed back as a code — or null
   * for any other value. medcode_check_code, medcode_get_code, and
   * medcode_map_codes all word that miss with it, in place of the CPT sentence a
   * one-digit section value would otherwise draw.
   */
  pcsSectionNote(trimmed: string): string | null {
    const meaning = this.pcsSection(trimmed);
    return meaning
      ? `${quoteValue(trimmed)} is the ICD-10-PCS section "${meaning}", not a code. ${PCS_SECTION_GUIDANCE}`
      : null;
  }

  /** Whether the RxNorm tables carry any rows (i.e. RxNorm is bundled in this build). */
  hasRxNorm(): boolean {
    const row = this.db.query('SELECT COUNT(*) AS n FROM rxnorm_rel').get() as { n: number };
    return (row?.n ?? 0) > 0;
  }

  /**
   * RxNorm crosswalk resolution. `source_not_found` means the SOURCE did not
   * resolve — a name matching no concept, an NDC absent from the map, an RXCUI
   * that is not a bundled concept. It never means the source resolved and simply
   * has no edges: an ingredient, precise-ingredient, multiple-ingredient, or
   * brand-name concept carries no `has_ingredient` edge and no package NDC, and
   * those are empty results with a notice, exactly as a leaf code's children are.
   * Nor does it mean the requested page came back empty, which the paginated
   * directions separate out as {@link MapPage.pastEnd}. The RXCUI-reading
   * directions read the source through {@link rxcuiOf}, as `classesOf` does.
   */
  private mapDrug(
    from: string,
    direction: MapDirection,
    page: Page,
  ): MapPage | { kind: 'source_not_found' } {
    const value = from.trim();
    switch (direction) {
      case 'name_to_rxcui': {
        const patterns = drugNamePatterns(value);
        if (!patterns.length) return { kind: 'source_not_found' };
        const names = patterns
          .map((pattern) =>
            pattern.includes('/') && !pattern.includes(' / ')
              ? "replace(long_desc, ' / ', '/') LIKE ? ESCAPE '\\'"
              : "long_desc LIKE ? ESCAPE '\\'",
          )
          .join(' OR ');
        const match = `system = 'RXNORM' AND (${names})`;
        const { rows, hasMore } = fetchPage(
          this.db,
          `SELECT code, long_desc, chapter FROM codes
             WHERE ${match}
             ORDER BY length(code), code`,
          patterns,
          page,
        );
        const pastEnd =
          rows.length === 0 &&
          hasAnyRow(this.db, `SELECT 1 AS hit FROM codes WHERE ${match}`, patterns);
        if (rows.length === 0 && !pastEnd) return { kind: 'source_not_found' };
        return {
          kind: 'ok',
          resolvedSystem: 'RXNORM',
          hasMore,
          pastEnd,
          hits: rows.map((r) => ({
            source: 'RXNORM',
            system: 'RXNORM' as const,
            value: r.code as string,
            description: r.long_desc as string,
            ...(r.chapter ? { conceptType: r.chapter as string } : {}),
          })),
        };
      }
      case 'ndc_to_rxcui': {
        // Normalize to the 11-digit form(s) the map stores (RxNav emits 11-digit)
        // so a 10-digit hyphenated NDC off a package label resolves. Only the FDA
        // segment configurations ndcCandidates() recognizes are looked up — the
        // same test medcode_get_code decodes with — so a spelling the decode refuses
        // cannot resolve here by having its digits stripped.
        const { candidates } = ndcCandidates(value);
        if (candidates.length === 0) return { kind: 'source_not_found' };
        const { rxcuis } = this.ndcMapLookup(candidates);
        if (rxcuis.size === 0) return { kind: 'source_not_found' };
        return {
          kind: 'ok',
          resolvedSystem: 'RXNORM',
          hasMore: false,
          // Project each mapped RXCUI back through its RXNORM concept row so a
          // decoded package carries the product's name and term type (generic,
          // branded, or pack), not a bare identifier the caller has to spend a
          // second decode on.
          hits: [...rxcuis].map((rxcui) => {
            // The name is long_desc alone: an RxNorm row's short_desc is its term type.
            const row = this.getRow(rxcui, 'RXNORM');
            return {
              source: 'NDC',
              system: 'RXNORM' as const,
              value: rxcui,
              ...(row?.longDesc ? { description: row.longDesc } : {}),
              ...(row?.chapter ? { conceptType: row.chapter } : {}),
            };
          }),
        };
      }
      case 'rxcui_to_ndc': {
        const rxcui = rxcuiOf(value);
        if (rxcui === null) return { kind: 'source_not_found' };
        // A single product can carry thousands of package NDCs (the bundled corpus
        // tops out near 3,500 for one RXCUI), so this direction paginates like the
        // drug-name crosswalk. `ORDER BY ndc` is a total order over the returned
        // column, so offset pages neither skip nor repeat a package.
        const { rows, hasMore } = fetchPage(
          this.db,
          'SELECT ndc FROM ndc_map WHERE rxcui = ? ORDER BY ndc',
          [rxcui],
          page,
        );
        // Three causes reach an empty page and only the last is an unmapped
        // source: an offset past the last package, a real concept that carries no
        // packages at all (every IN/PIN/MIN/BN, plus generics with none listed),
        // and an RXCUI absent from the index.
        const pastEnd =
          rows.length === 0 &&
          hasAnyRow(this.db, 'SELECT 1 AS hit FROM ndc_map WHERE rxcui = ?', [rxcui]);
        const source = !rows.length && !pastEnd ? this.getRow(rxcui, 'RXNORM') : null;
        if (!rows.length && !pastEnd && !source) return { kind: 'source_not_found' };
        return {
          ...(source?.chapter ? { sourceConceptType: source.chapter } : {}),
          kind: 'ok',
          resolvedSystem: 'RXNORM',
          hasMore,
          pastEnd,
          hits: rows.map((r) => ({ source: 'NDC', system: null, value: r.ndc as string })),
        };
      }
      case 'rxcui_to_products':
      case 'rxcui_to_ingredients':
      case 'rxcui_to_brands': {
        const rxcui = rxcuiOf(value);
        const source = rxcui === null ? null : this.getRow(rxcui, 'RXNORM');
        if (!source) return { kind: 'source_not_found' };
        return relatedDrugs(this.db, source, direction, page);
      }
      default:
        return { kind: 'source_not_found' };
    }
  }

  /** True when `direction` needs the RxNorm tables. */
  static isDrugDirection(direction: MapDirection): boolean {
    return DRUG_DIRECTIONS.includes(direction);
  }

  /** CMS package files have a separate effective quarter from the HCPCS code set. */
  cmsCrosswalk() {
    return cmsCrosswalk(this.db);
  }

  /** ICD-10-CM tabular instructions for a resolved storage code, if indexed. */
  notesFor(code: string) {
    return cmNotes(this.db, code);
  }

  /**
   * Browse from CM chapters, HCPCS range buckets or PCS sections. A node in
   * ICD-9-CM form names no node in any system ({@link systemsHolding}), so it is
   * `unknown_node`, named as ICD-9-CM's, never walked as the code its characters
   * spell undotted; RxNorm, which has no hierarchy to look a node up in, keeps its
   * empty answer.
   */
  browse(
    system: SystemId,
    node: string | undefined,
    page: Page,
  ):
    | { kind: 'codes'; codes: BrowseCode[]; hasMore: boolean; legacy?: boolean }
    | { kind: 'axes'; axes: PcsAxisRow[]; hasMore: boolean }
    | { kind: 'unknown_node'; reason?: string } {
    if (node && system !== 'RXNORM' && isIcd9cmForm(node)) {
      return {
        kind: 'unknown_node',
        reason: `${noMatch(system, node)} in the bundled release. ${ICD9CM_NOTE}`,
      };
    }

    if (system === 'ICD10PCS') {
      return this.browsePcs(node, page);
    }

    if (system === 'RXNORM') {
      // RxNorm is a flat drug vocabulary in this index — concepts carry no prefix
      // parent, so there is no hierarchy to walk. Return empty (rather than a
      // meaningless capped dump of all concepts) and let the tool steer the caller
      // to search_codes / get_code / map_codes via its notice.
      return { kind: 'codes', codes: [], hasMore: false };
    }

    if (system === 'ICD10CM' && (!node || node.includes('-'))) {
      const navigation = cmNavigation(this.db, node, page, (code) => {
        const row = this.getRow(code, 'ICD10CM');
        if (!row) throw new Error('The ICD-10-CM tabular index and code list disagree.');
        return CodeIndexService.project(row);
      });
      if (navigation) return navigation;
    }
    if (!node) {
      // Top level: codes with no parent (roots). For legacy ICD10CM these are 3-char
      // categories; for HCPCS the single-letter range buckets (if seeded) or the
      // distinct chapters. `ORDER BY code` is unique (the table primary key), so
      // the page is deterministic and offset/limit walk it cleanly.
      const { rows, hasMore } = fetchPage(
        this.db,
        'SELECT * FROM codes WHERE system = ? AND parent IS NULL ORDER BY code',
        [system],
        page,
      );
      return {
        kind: 'codes',
        ...(system === 'ICD10CM' ? { legacy: true } : {}),
        codes: rows.map((r) => CodeIndexService.decode(CodeIndexService.toCodeRow(r))),
        hasMore,
      };
    }

    const code = storageCode(node);
    if (!this.getRow(code, system)) return { kind: 'unknown_node' };
    const { children, hasMore } = this.childrenOf(system, code, page);
    return { kind: 'codes', codes: children, hasMore };
  }

  /**
   * PCS sections and section-specific second axes lead into table rows and
   * complete codes. Later labels depend on more than the table prefix.
   * A complete 7-character code that exists likewise has no deeper axis to browse,
   * so it too returns empty axes — distinguished from a code absent from the index,
   * which is `unknown_node`, as is a node outside the PCS axis alphabet and a node
   * no bundled code begins with.
   */
  private browsePcs(
    node: string | undefined,
    page: Page,
  ):
    | { kind: 'codes'; codes: DecodedCode[]; hasMore: boolean }
    | { kind: 'axes'; axes: PcsAxisRow[]; hasMore: boolean }
    | { kind: 'unknown_node'; reason?: string } {
    const partial = node ? storageCode(node) : '';
    // A node outside the 34-value axis alphabet (`I`, `O`, punctuation, `.` — which
    // storageCode strips to nothing) cannot prefix any PCS code at any position, so
    // it is rejected here rather than silently walked as if it were a valid partial
    // path. Purely lexical, and it runs ahead of the length branch so an existing
    // complete code is still resolved by DB membership, never by shape alone.
    if (node && !ICD10PCS_PARTIAL_RE.test(partial)) {
      return {
        kind: 'unknown_node',
        reason: `${quoteValue(node)} is not a valid ICD-10-PCS node: every axis value is a digit 0-9 or a letter A-Z excluding I and O (which would read as 1 and 0).`,
      };
    }
    if (partial.length >= 7) {
      // A complete PCS code (length 7) is a real node with nothing left to browse —
      // its positions 2–7 are fully specified, and they are context-dependent so
      // there is no next axis to enumerate. Return empty axes when it exists (the
      // tool words the notice for a complete node); reserve `unknown_node` for a
      // code that genuinely isn't in the index — checking existence FIRST, rather
      // than erroring on length alone.
      return this.getRow(partial, 'ICD10PCS')
        ? { kind: 'axes', axes: [], hasMore: false }
        : { kind: 'unknown_node' };
    }
    // The alphabet check alone is far too permissive: only a subset of the axis values
    // opens a code, and every later position is constrained by the ones before it, so
    // the large majority of in-alphabet combinations name no path at all. Without this
    // a fabricated node draws the same empty-axes success and context-dependent notice
    // a real partial path gets — the misleading-success the alphabet guard above only
    // half removes. Membership comes from `codes`, the same table (and the same source
    // file) the complete-code branch checks, so the two agree on what the release holds
    // rather than coupling the guard to the separately-sourced `pcs_axes`.
    if (node && partial && !this.pcsPrefixExists(partial)) {
      return {
        kind: 'unknown_node',
        reason: `No ICD-10-PCS code in this release begins with ${quoteValue(node)} — each axis position is only valid in the context of the values that precede it, so most character combinations are not real paths.`,
      };
    }
    if (partial.length >= ICD10PCS_TABLE_ROW_LENGTH) {
      const { children, hasMore } = this.childrenOf('ICD10PCS', partial, page);
      return { kind: 'codes', codes: children, hasMore };
    }
    if (partial.length === 2) {
      const { rows, hasMore } = fetchPage(
        this.db,
        `SELECT * FROM codes WHERE system = 'ICD10PCS' AND code >= ? AND code < ? AND length(code) = ? ORDER BY code`,
        [partial, prefixUpperBound(partial), ICD10PCS_TABLE_ROW_LENGTH],
        page,
      );
      return {
        kind: 'codes',
        codes: rows.map((r) => CodeIndexService.project(CodeIndexService.toCodeRow(r))),
        hasMore,
      };
    }
    if (partial && !hasTable(this.db, 'pcs_second_axis')) {
      return { kind: 'axes', axes: [], hasMore: false };
    }
    const { rows, hasMore } = fetchPage(
      this.db,
      partial
        ? 'SELECT 2 AS position, value, meaning FROM pcs_second_axis WHERE section = ? ORDER BY value'
        : 'SELECT position, value, meaning FROM pcs_axes WHERE position = 1 ORDER BY value',
      partial ? [partial] : [],
      page,
    );
    return {
      kind: 'axes',
      axes: rows.map((r) => ({
        position: Number(r.position),
        value: r.value as string,
        meaning: r.meaning as string,
      })),
      hasMore,
    };
  }

  /**
   * Whether any bundled ICD-10-PCS code begins with `prefix`. Expressed as a half-open
   * range rather than `GLOB 'prefix*'` so SQLite seeks the `(system, code)` primary key
   * instead of scanning the system's partition — a bound GLOB pattern does not get the
   * prefix optimization. `prefix` has already passed {@link ICD10PCS_PARTIAL_RE}, so
   * {@link prefixUpperBound} applies.
   */
  private pcsPrefixExists(prefix: string): boolean {
    return !!this.db
      .query(
        "SELECT 1 AS hit FROM codes WHERE system = 'ICD10PCS' AND code >= ? AND code < ? LIMIT 1",
      )
      .get(prefix, prefixUpperBound(prefix));
  }

  /** Warn about expired data once per relevant system, including a scoped miss. */
  releaseNotice(systems: readonly string[] = SYSTEM_IDS): string {
    const today = formatDate(todayYyyymmdd());
    return this.listSystems()
      .flatMap(({ system, releaseId, effectiveEnd }) =>
        systems.includes(system) && effectiveEnd && today > effectiveEnd
          ? [
              `${releaseId} ended on ${effectiveEnd}. Check a newer release for changes after that date.`,
            ]
          : [],
      )
      .join(' ');
  }

  /** Provenance for every bundled system. */
  listSystems(): BuildMetaRow[] {
    const rows = this.db.query('SELECT * FROM build_meta ORDER BY system').all() as Record<
      string,
      unknown
    >[];
    const order = new Map(SYSTEM_IDS.map((s, i) => [s, i]));
    return rows
      .map((r) => ({
        system: r.system as SystemId,
        releaseId: r.release_id as string,
        effectiveStart: (r.effective_start as string | null) ?? null,
        effectiveEnd: (r.effective_end as string | null) ?? null,
        codeCount: Number(r.code_count ?? 0),
        sourceUrl: (r.source_url as string | null) ?? null,
        builtAt: r.built_at as string,
      }))
      .sort((a, b) => (order.get(a.system) ?? 99) - (order.get(b.system) ?? 99));
  }

  /** Expose the decode projection for tools that already hold a CodeRow. */
  static project(row: CodeRow): DecodedCode {
    return CodeIndexService.decode(row);
  }
}

/**
 * The exclusive upper bound of the codes beginning with `prefix`, for a half-open
 * `code >= prefix AND code < bound` range seek on the primary key: the prefix with
 * its final code unit incremented. Valid for an ICD-10-PCS prefix, whose final
 * character is at most `Z` (the axis alphabet, {@link ICD10PCS_PARTIAL_RE}), under
 * SQLite's default BINARY collation.
 */
function prefixUpperBound(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

/**
 * The sentence for a miss on a value in ICD-9-CM form ({@link isIcd9cmForm}) that
 * no bundled system holds. medcode_check_code, medcode_get_code, and
 * medcode_map_codes all append it, so the value reads the same whichever tool it
 * was sent to.
 */
export const ICD9CM_NOTE =
  'ICD-9-CM codes (diagnoses written NNN.NN, external causes ENNN.N, procedures NN.NN) are not bundled — find the current ICD-10-CM or ICD-10-PCS code by description with medcode_search_codes.';

/** A spelling shared with bundled systems cannot identify the intended vocabulary. */
export const V_CODE_NOTE =
  'Check the source system. A V code can have a different meaning in ICD-9-CM. ICD-9-CM is not bundled. For an ICD-9-CM record, search by description with medcode_search_codes.';

/** Keep the original miss or ambiguity and its recovery alongside the V-code hint. */
export function withVCodeGuidance(message: string, raw: string): string {
  return isPossibleIcd9cmVCode(raw) ? `${message} ${V_CODE_NOTE}` : message;
}

/** Where an ICD-10-PCS section value goes instead, closing {@link CodeIndexService.pcsSectionNote}. */
export const PCS_SECTION_GUIDANCE =
  'medcode_browse_hierarchy lists the sections (system ICD10PCS, no node); find a complete 7-character ICD-10-PCS code by description with medcode_search_codes.';

/**
 * The RXCUI a drug or class direction's source names — its digits, with any dot
 * at either end dropped — or null when {@link isRxcuiForm} rules it out.
 */
function rxcuiOf(value: string): string | null {
  return isRxcuiForm(value) ? storageCode(value) : null;
}

/**
 * The clause naming the other bundled systems that hold a code an explicit
 * `system` missed, ending on the re-call — the caller appends its own purpose
 * ("to check it there", "to decode it there").
 */
export function heldElsewhere(holders: SystemId[]): string {
  return `it is a code in ${holders.map((sys) => SYSTEM_LABELS[sys]).join(' and ')}. Re-call with system ${holders.map((sys) => `"${sys}"`).join(' or ')}`;
}

/**
 * An RxClass class ID as the layer stores it: trimmed and uppercased, with a
 * one-digit CVX vaccine code zero-padded (`3` → `03`), the form CDC publishes and
 * RxClass keys on. CVX codes are the only all-digit class IDs, and `0` ("Vaccine
 * Groups") is the only one-digit one, so the padding names no other class.
 */
function storedClassId(raw: string): string {
  const id = raw.trim().toUpperCase();
  return /^[1-9]$/.test(id) ? `0${id}` : id;
}

/** The ` (normalized <key>)` clause, when the NDC spelling fixes a single 11-digit key. */
function normalizedNote(normalized: string | null): string {
  return normalized ? ` (normalized ${normalized})` : '';
}

/**
 * The miss for a well-formed NDC no bundled drug maps to (see
 * {@link CodeIndexService.ndcReading}). medcode_get_code and every
 * medcode_map_codes direction word it alike, so a value reads the same whichever
 * tool it was sent to.
 */
export function unmappedNdcMessage(value: string, normalized: string | null): string {
  return `${quoteValue(value)} is a valid NDC format but no bundled drug maps to it${normalizedNote(normalized)}. ${NDC_COVERAGE}`;
}

/** A missing package link says nothing about a package's regulatory status. */
export const NDC_COVERAGE =
  'The RxNorm index covers current packages only. A miss does not establish discontinuation.';

// ─── Init / Accessor ────────────────────────────────────────────────────────

let _service: CodeIndexService | undefined;

/** Open the bundled index and cache the handle. Called once from `setup()`. */
export async function initCodeIndexService(): Promise<void> {
  _service = await CodeIndexService.open();
}

/**
 * Close the cached handle and clear it. Called once from `teardown()`; a
 * shutdown that never opened the index is a no-op, so it is safe on the
 * startup-failure path too.
 */
export function closeCodeIndexService(): void {
  _service?.close();
  _service = undefined;
}

/** Return the initialized service, throwing if `setup()` hasn't run. */
export function getCodeIndexService(): CodeIndexService {
  if (!_service) {
    throw new Error('CodeIndexService not initialized — call initCodeIndexService() in setup()');
  }
  return _service;
}
