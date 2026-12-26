/**
 * @fileoverview Code-shape auto-detection. Each bundled system has a distinct
 * lexical shape; `detectSystems` returns every system a raw code could belong
 * to so the caller can disambiguate (one match → route directly; multiple →
 * `ambiguous_system`; zero → unknown shape). The shape patterns for a single
 * system live together here, so the partial-node character class the ICD-10-PCS
 * hierarchy browse validates against sits beside the complete-code one it mirrors.
 * @module services/code-index/detect
 */

import { storageCode } from './schema.js';
import type { SystemId } from './types.js';

/**
 * ICD-10-CM: a letter, two digits, then optionally a dot and up to four more
 * alphanumerics. Tested against the dot-stripped storage form. The first
 * character is a letter (`U` excluded, so the emergency-use `U07`/`U09` chapters
 * do not match); the next two are digits (`A`/`B` also allowed in position 3);
 * trailing characters are alphanumeric. Real release codes fall outside this —
 * the `U07`/`U09` emergency-use chapters and the FY2026 `QA0…` genetic codes,
 * whose second character is a letter — which is why `resolveSystems` falls back
 * to DB membership rather than treating an unmatched shape as "not a code".
 */
const ICD10CM_RE = /^[A-TV-Z][0-9][0-9AB][0-9A-Z]{0,4}$/;

/**
 * ICD-10-PCS: exactly 7 characters, alphanumeric, drawn from digits 0-9 and
 * letters A-H,J-N,P-Z (the letters `I` and `O` are excluded by design to avoid
 * confusion with 1 and 0).
 */
const ICD10PCS_RE = /^[0-9A-HJ-NP-Z]{7}$/;

/**
 * A partial ICD-10-PCS node: one or more characters from the SAME 34-value axis
 * alphabet as {@link ICD10PCS_RE} — keep the two character classes in step. Every
 * position of every bundled PCS code draws from that set, so a value outside it
 * can never prefix a real code and is rejected rather than walked as a hierarchy
 * node. Length is deliberately unconstrained: this is a lexical test only, and the
 * caller (`browsePcs`) already discriminates complete codes from partial paths.
 */
export const ICD10PCS_PARTIAL_RE = /^[0-9A-HJ-NP-Z]+$/;

/**
 * HCPCS Level II: one letter A-V, then exactly four digits (e.g. `J0120`,
 * `E0110`). The leading-letter range A-V is what separates it from a generic
 * 5-char alphanumeric.
 */
const HCPCS_RE = /^[A-V][0-9]{4}$/;

/** RXCUI: a pure integer (RxNorm concept identifier). */
const RXCUI_RE = /^[0-9]+$/;

/**
 * An RXCUI as a caller may write it: digits, with dots allowed only before or
 * after them (`6809.` copied from the end of a sentence). Linear by construction:
 * anchored at both ends, and the dot and digit classes are disjoint, so each
 * character can match only one quantifier.
 */
const RXCUI_INPUT_RE = /^\.*[0-9]+\.*$/;

/**
 * Whether a raw value can name an RXCUI. A dot between two digits rules it out:
 * no RXCUI is written that way, while ICD-9-CM codes are, and reading `724.2`
 * dot-blind as `7242` turns ICD-9-CM lumbago into naloxone. A dot at either end
 * stays harmless, as it is for every other system. RxNorm's gate alone: the shape
 * test, RxNorm membership, and the RXCUI-reading map directions all read it.
 */
export function isRxcuiForm(rawCode: string): boolean {
  return RXCUI_INPUT_RE.test(rawCode.trim());
}

/**
 * Whether a raw value is a bare integer as the caller typed it — trimmed, but
 * with no dot stripped, so `432.39` is not one. Every CPT / HCPCS Level I code
 * the server cannot hold takes this shape, and so does every RXCUI.
 */
export function isBareInteger(rawCode: string): boolean {
  return RXCUI_RE.test(rawCode.trim());
}

/**
 * ICD-9-CM as it is written: a diagnosis `NNN.N` / `NNN.NN`, a procedure `NN.N` /
 * `NN.NN`, or an external cause `ENNN.N` in its stem ranges, E000–E030 and
 * E800–E999. Anchored, with a fixed alternation and bounded quantifiers, so linear.
 * The `V` forms are left out on purpose: `V70.0` is also an ICD-10-CM display form.
 * An external cause is never one, since its dot follows the fourth character, and
 * `E116.5` keeps its dot-blind reading as `E11.65`: no ICD-9-CM code has its stem.
 */
const ICD9CM_RE = /^(?:[0-9]{2,3}\.[0-9]{1,2}|E(?:0[0-2][0-9]|030|[89][0-9]{2})\.[0-9])$/i;

/**
 * Whether a raw value (trimmed) is written as an ICD-9-CM code. No bundled system
 * writes its codes that way — ICD-10-PCS and HCPCS codes carry no dot, and an
 * ICD-10-CM code carries it after the third character — so a value in this form
 * resolves in none of them, and its miss is named as ICD-9-CM, which is not bundled.
 * Read dot-blind, `E880.9` would decode as ICD-10-CM `E88.09` and `00.1` as the
 * ICD-10-PCS table row `001`, codes the caller never named.
 */
export function isIcd9cmForm(rawCode: string): boolean {
  return ICD9CM_RE.test(rawCode.trim());
}

/**
 * CMS ICD-9-CM v32, CMS32_DESC_LONG_DX.txt: V08 stands alone, other V diagnoses
 * have one or two digits after the category, with the dot omitted in storage.
 * Unlike the exclusive forms above, these spellings never rule out a lookup.
 * Every HCPCS V code fits the broad shape, so on an HCPCS hit limit the warning
 * to the intersection with the October 2026 HCPCS file. Recheck on index refresh.
 * @see https://www.cms.gov/medicare/coding/icd9providerdiagnosticcodes/downloads/icd-9-cm-v32-master-descriptions.zip
 */
export function isPossibleIcd9cmVCode(raw: string, resolvedSystem?: SystemId | null): boolean {
  const value = raw.trim();
  return resolvedSystem === 'HCPCS'
    ? /^V(?:25\.?[01][123]|26\.?(?:29|3[12]))$/i.test(value)
    : /^V(?:08|(?:0[1-9]|[1-8][0-9]|9[01])\.?[0-9]{1,2})$/i.test(value);
}

/** ICD-10-CM display form: one dot, right after the third character, with more after it. */
const ICD10CM_DISPLAY_RE = /^[^.]{3}\.[^.]+$/;

/**
 * Whether a raw value is written in ICD-10-CM display form (`A01.00`), as
 * `displayCode` renders a stored code. Only ICD-10-CM codes carry a dot, so
 * `resolveSystems` reads this as a preference for ICD-10-CM among the systems
 * that hold the value. It is read off the raw value because `storageCode` strips
 * the dot before every shape and membership test but RxNorm's, which makes
 * `A01.00` and `A0100` one string from there on.
 */
export function isIcd10cmDisplayForm(rawCode: string): boolean {
  return ICD10CM_DISPLAY_RE.test(rawCode.trim());
}

/**
 * Return every system whose shape the raw code matches, in canonical order.
 * Empty array ⇒ the code matches no COMPLETE code shape — which is not the same
 * as "not a code", since the index also materializes header rows (HCPCS letter
 * buckets, 3-character ICD-10-PCS table rows) that no complete shape describes.
 * This is a cheap narrowing; `resolveSystems` confirms against DB membership and
 * widens to every system when no shaped candidate is a member.
 *
 * The overlaps are deliberate. A 5-char HCPCS code and a short ICD-10-CM category
 * DO collide — `A0100` is shaped as both, and only membership separates the
 * typhoid leaf from the transport code — as does `J0120`, which is shaped as both
 * but exists in HCPCS alone. A 7-char alphanumeric is PCS-shaped and can also be a
 * 7-char CM code, and a 7-DIGIT integer is both RXCUI- and PCS-shaped, since the
 * PCS axis alphabet includes every digit; integers of any other length are
 * RXCUI-shaped alone. No bundled RXCUI collides with a PCS code, so membership
 * settles each of these to one system.
 *
 * Every shape is tested on the dot-stripped value except the RXCUI's, which is
 * {@link isRxcuiForm}: `250.00` fits no shape, and `104.9640` only ICD-10-PCS's. A
 * value in ICD-9-CM form ({@link isIcd9cmForm}) fits none: `E880.9` is no ICD-10-CM
 * or HCPCS code, though `E8809` is shaped as both.
 */
export function detectSystems(rawCode: string): SystemId[] {
  const code = storageCode(rawCode);
  if (code.length === 0 || isIcd9cmForm(rawCode)) return [];

  const matches: SystemId[] = [];
  if (ICD10CM_RE.test(code)) matches.push('ICD10CM');
  if (ICD10PCS_RE.test(code)) matches.push('ICD10PCS');
  if (HCPCS_RE.test(code)) matches.push('HCPCS');
  if (isRxcuiForm(rawCode)) matches.push('RXNORM');
  return matches;
}

/**
 * The only segment-width configurations the FDA assigns: the three 10-digit forms
 * (`4-4-2`, `5-3-2`, `5-4-1`) plus the normalized 11-digit `5-4-2`. Matched as an
 * exact tuple, not as per-segment upper bounds — an undersized segment is not a
 * short spelling of a valid NDC, it is a malformed identifier, and left-padding it
 * anyway turns junk like `2-152-1` into the real key `00002015201`, a package the
 * caller never named.
 * @see https://www.fda.gov/drugs/development-approval-process-drugs/national-drug-code-database-background-information
 */
const NDC_SEGMENT_WIDTHS: ReadonlySet<string> = new Set(['4-4-2', '5-3-2', '5-4-1', '5-4-2']);

/**
 * Expand a National Drug Code to the 11-digit HIPAA form(s) the `ndc_map` stores
 * (RxNav emits 11-digit). NDC is not a {@link SystemId} — it is an identifier the
 * server decodes to its RxNorm product (see `getByNdc`), so it is detected here
 * rather than in `detectSystems`. Returns the candidate 11-digit keys plus
 * whether the input is an UNAMBIGUOUS NDC.
 *
 * - **Hyphenated** `4-4-2` / `5-3-2` / `5-4-1` / `5-4-2`: the segment widths fix
 *   the 5-4-2 left-padding deterministically → one candidate, `unambiguous: true`
 *   (a hyphenated drug code is never an RXCUI, so a miss is a real NDC miss). Any
 *   other width combination is rejected outright.
 * - **Bare 11 digits**: already the 11-digit form → one candidate, but
 *   `unambiguous: false` — it also satisfies the RXCUI shape (no current RXCUI is
 *   that long, but the caller still falls back to RXCUI on a map miss).
 * - **Bare 10 digits**: segmentation unknown → the three standard `4-4-2` /
 *   `5-3-2` / `5-4-1` expansions, `unambiguous: false`.
 * - Anything else → no candidates (not NDC-shaped).
 */
export function ndcCandidates(rawCode: string): { candidates: string[]; unambiguous: boolean } {
  const trimmed = rawCode.trim();
  const segs = trimmed.split('-');

  if (segs.length === 3 && segs.every((s) => /^[0-9]+$/.test(s))) {
    const [a, b, c] = segs as [string, string, string];
    if (!NDC_SEGMENT_WIDTHS.has(`${a.length}-${b.length}-${c.length}`)) {
      return { candidates: [], unambiguous: false };
    }
    return {
      candidates: [a.padStart(5, '0') + b.padStart(4, '0') + c.padStart(2, '0')],
      unambiguous: true,
    };
  }

  if (/^[0-9]+$/.test(trimmed)) {
    if (trimmed.length === 11) return { candidates: [trimmed], unambiguous: false };
    if (trimmed.length === 10) {
      return {
        candidates: [
          `0${trimmed}`, // 4-4-2 → pad segment 1
          `${trimmed.slice(0, 5)}0${trimmed.slice(5)}`, // 5-3-2 → pad segment 2
          `${trimmed.slice(0, 9)}0${trimmed.slice(9)}`, // 5-4-1 → pad segment 3
        ],
        unambiguous: false,
      };
    }
  }
  return { candidates: [], unambiguous: false };
}
