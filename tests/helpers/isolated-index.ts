/**
 * @fileoverview Test helper: run assertions against a temporary SQLite index in
 * an isolated Vitest module registry, restoring `MEDCODE_DB_PATH` and removing
 * the temp directory on exit.
 * @module tests/helpers/isolated-index
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

/**
 * Create a temp directory, let `build` populate `dbPath` inside it, initialize
 * a fresh `CodeIndexService` module instance against that DB, invoke `run`,
 * and guarantee cleanup of the service, module cache, env var, and temp dir.
 */
export async function withIsolatedIndex<T>(
  prefix: string,
  build: (dir: string, dbPath: string) => void | Promise<void>,
  run: () => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, 'index.db');
  const prev = process.env.MEDCODE_DB_PATH;
  try {
    await build(dir, dbPath);
    vi.resetModules();
    process.env.MEDCODE_DB_PATH = dbPath;
    const svcMod = await import('@/services/code-index/code-index-service.js');
    await svcMod.initCodeIndexService();
    try {
      return await run();
    } finally {
      svcMod.closeCodeIndexService();
      vi.resetModules();
    }
  } finally {
    if (prev === undefined) delete process.env.MEDCODE_DB_PATH;
    else process.env.MEDCODE_DB_PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}
