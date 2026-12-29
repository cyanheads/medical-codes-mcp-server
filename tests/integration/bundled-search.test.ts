/**
 * @fileoverview Search costs that only surface on the full inclusion and title indexes.
 * @module tests/integration/bundled-search.test
 */
import { expect, it } from 'vitest';
import { ensureBundledIndex } from '../helpers/bundled-index.ts';

it('short-circuits long lists of joined terms on the full index', { timeout: 0 }, async () => {
  const service = await ensureBundledIndex();
  for (const count of [40, 1001]) {
    const query = Array.from({ length: count }, (_, i) => `a${i}`).join(' ');
    const start = process.threadCpuUsage();
    const page = service.searchFts(query, { limit: 50 });
    const spent = process.threadCpuUsage(start);
    expect(page).toEqual({ codes: [], hasMore: false, ...(count > 1000 && { unappliedTerms: 1 }) });
    // Rechecking every alternative on each CM code takes seconds even at 40 terms.
    expect((spent.user + spent.system) / 1000).toBeLessThan(1800);
  }
});

it('bounds the work of terms with many words on the full index', { timeout: 0 }, async () => {
  const service = await ensureBundledIndex();
  const ones = (words: number) => Array(words).fill('1').join(',');
  for (const query of [
    ones(10_000),
    Array.from({ length: 200 }, (_, i) => ones(i + 1)).join(' '),
  ]) {
    const start = process.threadCpuUsage();
    const page = service.searchFts(query, { limit: 50 });
    const spent = process.threadCpuUsage(start);
    expect(page.codes).toEqual([]);
    // The work follows the word limit, not the length of the query.
    expect((spent.user + spent.system) / 1000).toBeLessThan(1000);
  }
});
