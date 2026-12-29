/**
 * @fileoverview Build a small CMS package index without RxNorm for both runtime drivers.
 * @module tests/helpers/cms-fixture
 */
import { join } from 'node:path';
import { createDbWriter } from '../../scripts/_db-writer.ts';
import { ingestCrosswalk } from '../../scripts/ingest/cms-crosswalk.ts';

const dir = process.argv[2];
if (!dir) throw new Error('Pass the CMS test fixture directory');
const writer = createDbWriter(join(dir, 'cms.db'));
const codes = ['J0738', 'J0256', 'J0881', 'J0882', 'A0001'];
for (const code of codes) {
  writer.addCode({
    system: 'HCPCS',
    code,
    chapter: code.charAt(0),
    longDesc: `Full ${code}`,
    shortDesc: null,
    billable: true,
    header: false,
    parent: null,
    effective: null,
    terminated: null,
  });
}
writer.writeMeta({
  system: 'HCPCS',
  codeCount: codes.length,
  releaseId: 'fixture',
  effectiveStart: null,
  effectiveEnd: null,
  sourceUrl: null,
});
ingestCrosswalk(writer.db, dir);
writer.finalize();
