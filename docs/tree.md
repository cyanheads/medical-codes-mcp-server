# medical-codes-mcp-server - Directory Structure

Generated on: 2026-12-26 14:40:25

```text
medical-codes-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   └── template.md
├── docs/
│   ├── building-the-index.md
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── ingest/
│   │   ├── fetch-rxclass.ts
│   │   ├── fetch-rxnav.ts
│   │   └── parsers.ts
│   ├── _db-writer.ts
│   ├── build-changelog.ts
│   ├── build-fixture-db.ts
│   ├── build-index.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── medical-codes-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       └── definitions/
│   │           ├── _pagination.ts
│   │           ├── _render.ts
│   │           ├── _schema.ts
│   │           ├── browse-hierarchy.tool.ts
│   │           ├── check-code.tool.ts
│   │           ├── get-code.tool.ts
│   │           ├── list-systems.tool.ts
│   │           ├── map-codes.tool.ts
│   │           └── search-codes.tool.ts
│   ├── services/
│   │   └── code-index/
│   │       ├── code-index-service.ts
│   │       ├── detect.ts
│   │       ├── echo.ts
│   │       ├── schema.ts
│   │       └── types.ts
│   └── index.ts
├── tests/
│   ├── app/
│   │   └── server-wiring.test.ts
│   ├── fixtures/
│   │   └── rxclass/
│   │       ├── byrxcui-161.json
│   │       ├── byrxcui-1801150.json
│   │       ├── byrxcui-6809.json
│   │       ├── byrxcui-861007.json
│   │       ├── byrxcui-89717.json
│   │       ├── classes.json
│   │       └── versions.json
│   ├── fuzz/
│   │   └── code-inputs.fuzz.test.ts
│   ├── helpers/
│   │   ├── bundled-index.ts
│   │   ├── commonmark.ts
│   │   ├── echo-bound.ts
│   │   ├── get-code-pages.ts
│   │   └── index-fixture.ts
│   ├── ingest/
│   │   ├── parsers.test.ts
│   │   └── rxclass-parser.test.ts
│   ├── integration/
│   │   ├── bundled-class-directions.test.ts
│   │   ├── bundled-class-layer.test.ts
│   │   └── bundled-index-correctness.test.ts
│   ├── scripts/
│   │   ├── build-index.test.ts
│   │   ├── db-writer.test.ts
│   │   ├── fixture-class-layer.test.ts
│   │   ├── mcpbignore.test.ts
│   │   └── packaging-regex.test.ts
│   ├── services/
│   │   ├── code-index-lifecycle.test.ts
│   │   ├── code-index-service.test.ts
│   │   └── echo.test.ts
│   ├── smoke/
│   │   └── tool-surface.smoke.test.ts
│   └── tools/
│       ├── caller-echo.test.ts
│       ├── class-layer-absent.test.ts
│       ├── class-layer-empty.test.ts
│       ├── correctness-critical.test.ts
│       ├── error-envelope.test.ts
│       ├── format-rendering.test.ts
│       ├── hierarchy-traversal.test.ts
│       ├── input-aliases.test.ts
│       ├── medcode-tools.test.ts
│       ├── rxnorm-brands.test.ts
│       ├── rxnorm-output.test.ts
│       └── strict-inputs.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── .npmignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
