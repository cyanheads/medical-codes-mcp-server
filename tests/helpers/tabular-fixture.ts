/**
 * @fileoverview Build a small XML-backed hierarchy fixture with Bun for both drivers.
 * @module tests/helpers/tabular-fixture
 */
import { join } from 'node:path';
import { createDbWriter } from '../../scripts/_db-writer.ts';
import { ingestTabular } from '../../scripts/ingest/tabular.ts';

const dir = process.argv[2]!;
const w = createDbWriter(join(dir, 'test.db'));
for (const system of ['ICD10CM', 'ICD10PCS'] as const) {
  const codes =
    system === 'ICD10CM'
      ? ['T07', 'T20', 'T21', 'T32', 'T33', 'T200', 'T200XXA']
      : ['0DT', '0DTJ4ZZ', '027', '02703DZ', 'B00', 'B00B0ZZ'];
  for (const code of codes) {
    w.addCode({
      system,
      code,
      chapter: code.charAt(0),
      longDesc: code,
      shortDesc: null,
      billable: code.length === 7,
      header: code.length < 7,
      parent: code.startsWith('T200') ? code.slice(0, -1) : null,
      effective: null,
      terminated: null,
    });
  }
  w.writeMeta({
    system,
    codeCount: codes.length,
    releaseId: 'fixture',
    effectiveStart: null,
    effectiveEnd: null,
    sourceUrl: null,
  });
}
w.addPcsAxis(1, '0', 'Medical and Surgical');
w.addPcsAxis(1, 'B', 'Imaging');
ingestTabular(w.db, dir, '2027');
console.log(JSON.stringify(w.db.query('SELECT code, term FROM cm_terms ORDER BY rowid').all()));
w.finalize();
