/**
 * @fileoverview Resume RxNav history acquisition in a single snapshot directory.
 * Run separately from other RxNav downloads (20 requests/s per IP across APIs).
 * bun run scripts/ingest/fetch-rxhistory.ts --out .sources/rxhistory
 * @see https://lhncbc.nlm.nih.gov/RxNav/TermsofService.html
 * @module scripts/ingest/fetch-rxhistory
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { parseRemap, readRemaps, STATUSES, statusConcepts } from './rxhistory-cache.ts';

/** A shared start gate covers retries as well as the initial requests. */
let nextStart = 0;
function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
async function request(path: string): Promise<unknown> {
  const deadline = AbortSignal.timeout(150000);
  for (let attempt = 0; ; attempt++) {
    while (performance.now() < nextStart) await delay(Math.ceil(nextStart - performance.now()));
    deadline.throwIfAborted();
    nextStart = performance.now() + 55;
    let waitMs = 1000 * 2 ** attempt;
    try {
      const response = await fetch(`https://rxnav.nlm.nih.gov/REST/${path}`, {
        signal: AbortSignal.any([deadline, AbortSignal.timeout(25000)]),
        headers: { 'User-Agent': 'medical-codes-mcp-server build (github.com/cyanheads)' },
      });
      if (response.ok) return await response.json();
      await response.body?.cancel();
      if (![408, 429, 500, 502, 503, 504].includes(response.status) || attempt === 4)
        throw new Error(`RxNav ${path} returned HTTP ${response.status}`);
      const seconds = Number(response.headers.get('retry-after'));
      if (seconds > 0) waitMs = Math.min(30000, seconds * 1000);
      if (response.status === 429) nextStart = performance.now() + waitMs;
    } catch (error) {
      if (
        deadline.aborted ||
        attempt === 4 ||
        !(error instanceof Error) ||
        !(error.name === 'TimeoutError' || error instanceof TypeError || 'code' in error)
      )
        throw error;
    }
    await delay(waitMs);
    deadline.throwIfAborted();
  }
}

/** Verify the full snapshot before returning. A failed source remains pending on the next invocation. */
export async function fetchRxHistory(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const sources = new Set<string>();
  for (const status of STATUSES) {
    const file = join(dir, `${status}.json`);
    const cached = existsSync(file);
    const body: unknown = cached
      ? JSON.parse(readFileSync(file, 'utf8'))
      : await request(`allstatus.json?status=${status}`);
    const concepts = statusConcepts(body);
    if (!cached) {
      writeFileSync(`${file}.tmp`, JSON.stringify(body));
      renameSync(`${file}.tmp`, file);
    }
    if (status === 'Remapped') for (const c of concepts) sources.add(c.rxcui);
  }
  const file = join(dir, 'history.jsonl');
  if (existsSync(file)) {
    const lines = readFileSync(file, 'utf8');
    if (!lines.endsWith('\n')) {
      // Only complete newline-delimited records are committed. Re-fetch a torn last row.
      writeFileSync(`${file}.tmp`, lines.slice(0, lines.lastIndexOf('\n') + 1));
      renameSync(`${file}.tmp`, file);
    }
  }
  const done = readRemaps(dir, sources);
  const pending = [...sources].filter((id) => !done.has(id)).values();
  async function worker() {
    for (const rxcui of pending) {
      const body = await request(`rxcui/${rxcui}/historystatus.json`);
      const row = { rxcui, body };
      const { targets } = parseRemap(row);
      appendFileSync(file, `${JSON.stringify(row)}\n`);
      done.set(rxcui, targets);
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: 8 }, worker));
  for (const result of workers) if (result.status === 'rejected') throw result.reason;
  if (done.size !== sources.size)
    throw new Error(`Incomplete history: ${done.size}/${sources.size} RXCUIs`);
  console.log(`RxNorm history: ${done.size} remapped RXCUIs`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: join(import.meta.dir, '../../.sources/rxhistory') },
    },
  });
  await fetchRxHistory(values.out);
}
