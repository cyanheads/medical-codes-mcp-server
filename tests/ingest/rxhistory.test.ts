/**
 * @fileoverview RxNav remaps resume from complete records. Network and timers are simulated.
 * @module tests/ingest/rxhistory.test
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fetchRxHistory } from '../../scripts/ingest/fetch-rxhistory.ts';
import { parseRemap } from '../../scripts/ingest/rxhistory-cache.ts';

function body(rxcui: string, activity: string[]) {
  return {
    rxcuiStatusHistory: {
      metaData: { status: 'Remapped' },
      attributes: { rxcui },
      derivedConcepts: {
        remappedConcept: activity.map((remappedActive) => ({
          remappedRxCui: '12',
          remappedActive,
        })),
      },
    },
  };
}

it('retries transient failures and fills a torn tail without requesting completed remaps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'remap-cache-'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  try {
    for (const status of ['Obsolete', 'NotCurrent', 'Remapped']) {
      const rows = ['1', '2'].map((rxcui) => ({ rxcui, tty: 'IN', name: '' }));
      writeFileSync(
        join(dir, `${status}.json`),
        JSON.stringify({ minConceptGroup: { minConcept: rows } }),
      );
    }
    const file = join(dir, 'history.jsonl');
    writeFileSync(file, `${JSON.stringify({ rxcui: '1', body: body('1', ['YES']) })}\n{"rxcui":`);
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '2' } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(body('2', ['YES'])));
    vi.stubGlobal('fetch', fetcher);
    const run = fetchRxHistory(dir);
    await vi.runAllTimersAsync();
    await run;
    await fetchRxHistory(dir);
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [url] of fetcher.mock.calls)
      expect(url).toBe('https://rxnav.nlm.nih.gov/REST/rxcui/2/historystatus.json');
    const ids = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => parseRemap(JSON.parse(line)).rxcui);
    expect(ids).toEqual(['1', '2']);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('refuses missing targets, conflicting activity flags and mismatched source IDs', () => {
  expect(() => parseRemap({ rxcui: '1', body: body('1', []) })).toThrow();
  expect(() => parseRemap({ rxcui: '1', body: body('1', ['YES', 'NO']) })).toThrow(/Conflicting/);
  expect(() => parseRemap({ rxcui: '1', body: body('2', ['YES']) })).toThrow(/Mismatched/);
});
