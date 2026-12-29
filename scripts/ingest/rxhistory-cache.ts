/**
 * @fileoverview Read and validate RxNav status snapshots and their per-source remaps.
 * @module scripts/ingest/rxhistory-cache
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CONCEPT_TTYS } from './rxnorm-ttys.ts';

/** Public RxNav statuses retained outside the current concept set. */
export const STATUSES = ['Obsolete', 'Remapped', 'NotCurrent'] as const;
const id = z.string().regex(/^\d+$/);
const terms = new Set<string>(CONCEPT_TTYS);
const concept = z.object({ rxcui: id, tty: z.string(), name: z.string() });
const list = z.object({ minConceptGroup: z.object({ minConcept: z.array(concept).nonempty() }) });

/** Only keep the same eight term types as current RxNorm. */
export function statusConcepts(body: unknown) {
  return list.parse(body).minConceptGroup.minConcept.filter((c) => terms.has(c.tty));
}

const record = z.object({
  rxcui: id,
  body: z.object({
    rxcuiStatusHistory: z.object({
      metaData: z.object({ status: z.literal('Remapped') }),
      attributes: z.object({ rxcui: id }),
      derivedConcepts: z.object({
        remappedConcept: z
          .array(
            z.object({
              remappedRxCui: id,
              remappedActive: z.enum(['YES', 'NO']),
            }),
          )
          .nonempty(),
      }),
    }),
  }),
});

/** Project only public links. An atom archive can contain other source metadata. */
export function parseRemap(input: unknown) {
  const {
    rxcui,
    body: { rxcuiStatusHistory: h },
  } = record.parse(input);
  if (rxcui !== h.attributes.rxcui) throw new Error(`Mismatched history for RXCUI ${rxcui}`);
  // RxNav can repeat a link (1039197 → 876980). Keep distinct targets, never guess conflicting activity.
  const targets = new Map<string, (typeof h.derivedConcepts.remappedConcept)[number]>();
  for (const link of h.derivedConcepts.remappedConcept) {
    const prior = targets.get(link.remappedRxCui);
    if (prior && prior.remappedActive !== link.remappedActive)
      throw new Error(`Conflicting target status for RXCUI ${rxcui}`);
    targets.set(link.remappedRxCui, link);
  }
  return { rxcui, targets: [...targets.values()] };
}

/** Validate persisted rows before either resuming acquisition or building an index. */
export function readRemaps(dir: string, sources: Set<string>) {
  const file = join(dir, 'history.jsonl');
  const rows = new Map<string, ReturnType<typeof parseRemap>['targets']>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const { rxcui, targets } = parseRemap(JSON.parse(line));
      if (!sources.has(rxcui) || rows.has(rxcui))
        throw new Error(`Unexpected or duplicate remap for RXCUI ${rxcui}`);
      rows.set(rxcui, targets);
    }
  }
  return rows;
}
