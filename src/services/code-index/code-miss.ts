/**
 * @fileoverview Explanations for values no current code holds. History is never a hierarchy or search result.
 * @module services/code-index/code-miss
 */
import type { CodeIndexService, SqliteDb } from './code-index-service.js';
import { detectSystems, isIcd9cmForm, isRxcuiForm } from './detect.js';
import { quoteValue } from './echo.js';
import { hasTable } from './index-table.js';
import { displayCode, storageCode } from './schema.js';
import { SYSTEM_LABELS, type SystemId } from './types.js';

/**
 * The lead of a not-found message under a named system, or the systems a value's
 * shape fits, naming each missed system by its label so every miss reads alike:
 * RxNorm misses a concept, the others a code (`No ICD-10-PCS code or RxNorm
 * concept matches …`). Shared by `checkCode`, medcode_get_code, and
 * medcode_map_codes; the value is quoted as {@link quoteValue} bounds it.
 */
export function noMatch(systems: SystemId | readonly SystemId[], value: string): string {
  const list = typeof systems === 'string' ? [systems] : systems;
  const codeLabels = list.filter((sys) => sys !== 'RXNORM').map((sys) => SYSTEM_LABELS[sys]);
  const nouns = [
    ...(codeLabels.length > 0 ? [`${codeLabels.join(' or ')} code`] : []),
    ...(list.includes('RXNORM') ? [`${SYSTEM_LABELS.RXNORM} concept`] : []),
  ];
  return `No ${nouns.join(' or ')} matches ${quoteValue(value)}`;
}

type Miss =
  | {
      kind: 'history';
      system: SystemId;
      code: string;
      message: string;
      replacedBy?: string[];
      recovery: string;
    }
  | { kind: 'cpt' | 'hint'; message: string; recovery?: string };

function history(db: SqliteDb, code: string, system: SystemId): Miss | null {
  if (system === 'RXNORM') {
    if (!hasTable(db, 'rx_history')) return null;
    const row = db.query('SELECT name,tty,status FROM rx_history WHERE rxcui=?').get(code) as
      | { name: string | null; tty: string; status: string }
      | undefined;
    if (!row) return null;
    const targets = db
      .query(
        `SELECT r.target,r.active,h.status FROM rx_remap r LEFT JOIN rx_history h ON h.rxcui=r.target WHERE r.rxcui=? ORDER BY r.target`,
      )
      .all(code) as { target: string; active: number; status: string | null }[];
    const labels = targets.map((t) =>
      t.active ? t.target : `${t.target} (${t.status ?? 'inactive'})`,
    );
    return {
      kind: 'history',
      system,
      code,
      message: `RxNorm RXCUI ${code} (${row.tty}${row.name ? `, ${row.name}` : ''}) is ${row.status}${labels.length ? ` to ${labels.join(', ')}` : ''}.`,
      ...(targets.length ? { replacedBy: targets.map((t) => t.target) } : {}),
      recovery: 'Find a current RXCUI by drug name with medcode_map_codes direction name_to_rxcui.',
    };
  }
  if (!hasTable(db, 'icd_conversion')) return null;
  const links = db
    .query(`SELECT h.target,h.effective,c.code IS NULL AS absent FROM icd_conversion h
    LEFT JOIN codes c ON c.system=h.system AND c.code=h.target
    WHERE h.system=? AND h.code=? ORDER BY h.target,h.effective`)
    .all(system, code) as { target: string; effective: string; absent: number }[];
  if (!links.length) return null;
  const dates = new Map<string, { replacements: string[]; noEquivalent: boolean }>();
  const replacedBy = new Set<string>();
  for (const { target, effective, absent } of links) {
    const group = dates.get(effective) ?? { replacements: [], noEquivalent: false };
    if (!target) {
      group.noEquivalent = true;
    } else {
      const name = displayCode(system, target);
      replacedBy.add(name);
      group.replacements.push(absent ? `${name} (absent from the bundled release)` : name);
    }
    dates.set(effective, group);
  }
  const displayed = displayCode(system, code);
  const label = SYSTEM_LABELS[system];
  const message =
    replacedBy.size === 0
      ? `${label} ${displayed} retired effective ${[...dates.keys()].join(', ')} with no ${label} equivalent. These historical links do not establish which code applies to a claim.`
      : `${label} ${displayed} retired: ${Array.from(
          dates,
          ([date, { replacements, noEquivalent }]) =>
            replacements.length > 0
              ? `replaced effective ${date} by ${replacements.join(', ')}${noEquivalent ? ` (and no ${label} equivalent)` : ''}`
              : `effective ${date} with no ${label} equivalent`,
        ).join('; ')}. These historical links do not establish which code applies to a claim.`;
  return {
    kind: 'history',
    system,
    code: displayed,
    ...(replacedBy.size ? { replacedBy: [...replacedBy] } : {}),
    message,
    recovery: replacedBy.size
      ? `Check each replacement with medcode_check_code and system ${system}.`
      : system === 'ICD10PCS'
        ? 'Search current procedures with medcode_search_codes and system ICD10PCS.'
        : `Search current codes with medcode_search_codes and system ${system}.`,
  };
}

/** Count leaves in a primary-key range. A missing intermediate prefix need not be a real code. */
function completions(db: SqliteDb, code: string, system: 'ICD10CM' | 'ICD10PCS'): string | null {
  const { n } = db
    .query('SELECT COUNT(*) AS n FROM codes WHERE system=? AND code>=? AND code<? AND header=0')
    .get(system, code, `${code}[`) as { n: number };
  if (!n) return null;
  const count = `Possible ${SYSTEM_LABELS[system]} prefix with ${n} complete code${n === 1 ? '' : 's'}.`;
  for (let i = code.length - 1; i >= 3; i--) {
    const from = code.slice(0, i);
    if (db.query('SELECT 1 FROM codes WHERE system=? AND code=?').get(system, from)) {
      return `${count} Call medcode_map_codes with direction children, system ${system} and from ${displayCode(system, from)}.`;
    }
  }
  return count;
}

/** Only a genuine miss may use shape guidance. An explicit system restricts history and completion searches. */
export function explainMiss(
  db: SqliteDb,
  raw: string,
  system: SystemId | undefined,
  svc: CodeIndexService,
): Miss | null {
  if (isIcd9cmForm(raw)) return null;
  const trimmed = raw.trim();
  const code = storageCode(trimmed);
  const icd = (['ICD10CM', 'ICD10PCS'] as const).filter((id) => !system || id === system);
  if (/^[A-Z0-9]{3,7}$/.test(code)) {
    for (const id of icd) {
      if (id === 'ICD10PCS' && code.length !== 7) continue;
      const past = history(db, code, id);
      if (past) return past;
    }
  }
  const numeric = isRxcuiForm(trimmed);
  if (numeric && (!system || system === 'RXNORM')) {
    const past = history(db, code, 'RXNORM');
    /**
     * Hundreds of retired RXCUIs share a number with a CPT code in everyday use (93000 is an ECG).
     * Without a system, five digits stay a miss that names both readings.
     */
    if (past && !system && /^\d{5}$/.test(code))
      return {
        kind: 'hint',
        message: `No bundled code matches ${quoteValue(trimmed)}. ${svc.outOfScopeNote()} As an RXCUI it is not current: ${past.message}`,
        recovery:
          'Confirm the source vocabulary. For an RXCUI, re-call medcode_check_code with system RXNORM. CPT and HCPCS Level I codes are not bundled.',
      };
    if (past) return past;
  }
  if (numeric) {
    if (/^\d{2}$/.test(code) && (!system || system === 'HCPCS')) {
      const lead = system
        ? `${noMatch(system, trimmed)} in the bundled release.`
        : `No bundled code matches ${quoteValue(trimmed)}.`;
      return {
        kind: 'hint',
        message: `${lead} If this is a two-digit CPT modifier, CPT modifiers are not bundled — bundled HCPCS Level II modifiers all contain a letter.`,
        recovery:
          'CPT modifiers are not bundled. List bundled HCPCS Level II modifiers with medcode_browse_hierarchy (system HCPCS, node MODIFIER) or search them by description with medcode_search_codes (query, system HCPCS, chapter MODIFIER), or verify the procedure code itself.',
      };
    }
    const isCpt5 = /^\d{5}$/.test(code);
    if (!isCpt5 && system && system !== 'RXNORM') return null;
    const rx = svc.hasRxNorm();
    const searched = system ? [system] : detectSystems(trimmed);
    const labels = searched.filter((id) => id !== 'RXNORM' || rx);
    const lead = labels.length
      ? `${noMatch(labels, trimmed)}${labels.includes('RXNORM') ? '' : ' in the bundled release'}.`
      : `${quoteValue(trimmed)} looks like an RxNorm RXCUI${isCpt5 ? ' or a CPT / HCPCS Level I code' : ''}.`;
    if (isCpt5) {
      return { kind: 'cpt', message: `${lead} ${svc.outOfScopeNote()}` };
    }
    const note = rx
      ? 'Check the RXCUI against the current RxNorm release. This index covers ingredients, brand names, clinical and branded drugs and packs.'
      : 'RxNorm is not present in this build.';
    return { kind: 'hint', message: `${lead} ${note}` };
  }
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 46) end--;
  const bare = end === trimmed.length ? trimmed : trimmed.slice(0, end);
  if (/^\d{4}[AFMTU]$/i.test(bare)) {
    return {
      kind: 'cpt',
      message: `No bundled code matches ${quoteValue(trimmed)}. ${svc.outOfScopeNote()}`,
    };
  }
  const notes: string[] = [];
  if (system !== 'ICD10PCS' && /^D\d{4}$/i.test(bare))
    notes.push('If this is a dental CDT code, CDT is not bundled.');
  if (/^[A-Z0-9]{4,6}$/.test(code) && /[A-Z]/.test(code)) {
    for (const id of icd) {
      const hint = completions(db, code, id);
      if (hint) notes.push(hint);
    }
  }
  if (!notes.length) return null;
  const recovery = notes.join(' ');
  const searched = system ? [system] : detectSystems(trimmed);
  const lead = searched.length
    ? `${noMatch(searched, trimmed)} in the bundled release`
    : `No bundled code matches ${quoteValue(trimmed)}`;
  return {
    kind: 'hint',
    message: `${lead}. ${recovery}`,
    recovery,
  };
}
