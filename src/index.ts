#!/usr/bin/env node
/**
 * @fileoverview medical-codes-mcp-server MCP server entry point. Registers the
 * six medcode_* tools and opens the bundled SQLite + FTS5 code index read-only
 * in setup(). Offline, keyless, single-tenant — no runtime network I/O.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';

import { browseHierarchyTool } from './mcp-server/tools/definitions/browse-hierarchy.tool.js';
import { checkCodeTool } from './mcp-server/tools/definitions/check-code.tool.js';
import { getCodeTool } from './mcp-server/tools/definitions/get-code.tool.js';
import { listSystemsTool } from './mcp-server/tools/definitions/list-systems.tool.js';
import { mapCodesTool } from './mcp-server/tools/definitions/map-codes.tool.js';
import { searchCodesTool } from './mcp-server/tools/definitions/search-codes.tool.js';
import {
  closeCodeIndexService,
  initCodeIndexService,
} from './services/code-index/code-index-service.js';

await createApp({
  name: 'medical-codes-mcp-server',
  title: 'medical-codes-mcp-server',
  // No handler calls ctx.requestInput — every tool answers from the bundled
  // index in one round — so there is no session to keep and nothing degrades
  // under stateless. MCP_SESSION_MODE still overrides this for a deployment.
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  tools: [
    getCodeTool,
    searchCodesTool,
    checkCodeTool,
    mapCodesTool,
    browseHierarchyTool,
    listSystemsTool,
  ],
  skills: 'skills',
  instructions:
    'Offline, keyless US medical code lookup. Start with medcode_get_code for ICD-10-CM diagnoses, ICD-10-PCS inpatient procedures, HCPCS Level II codes and modifiers, or RxNorm RXCUIs. Supply system when known, omit it for direct NDC → product decode. Use includeNotes for ICD-10-CM tabular instructions. Search descriptions or dates with medcode_search_codes. Check release windows with medcode_list_systems before interpreting medcode_check_code. Verdicts use today in UTC. Non-billable and terminated codes return whyNot. Verify each historical replacedBy target separately. RxNorm has no billing verdict. Browse CM chapters and blocks or PCS sections, second axes and tables with medcode_browse_hierarchy. Use medcode_map_codes for parents, children, billable_descendants, CMS NDC ↔ HCPCS billing units, RxNorm names, products, ingredients, brands and NDCs, or RxClass names, IDs and direct members. Use product RXCUIs for DEA schedules and most VA classes. A ci_ relation means contraindication. CPT, CDT, ICD-9-CM and WHO base classifications are outside scope.',
  landing: {
    requireAuth: false,
    tagline:
      'Offline US healthcare code lookup and crosswalk — ICD-10-CM, ICD-10-PCS, HCPCS Level II, and RxNorm drugs, keyless and deterministic.',
    repoRoot: 'https://github.com/cyanheads/medical-codes-mcp-server',
    links: [
      {
        label: 'ICD-10-CM (CDC/NCHS)',
        href: 'https://www.cdc.gov/nchs/icd/icd-10-cm/index.html',
        external: true,
      },
      {
        label: 'ICD-10-PCS & HCPCS (CMS)',
        href: 'https://www.cms.gov/medicare/coding-billing/icd-10-codes',
        external: true,
      },
      {
        label: 'RxNorm (NLM)',
        href: 'https://www.nlm.nih.gov/research/umls/rxnorm/',
        external: true,
      },
    ],
  },
  async setup() {
    await initCodeIndexService();
  },
  teardown() {
    closeCodeIndexService();
  },
});
