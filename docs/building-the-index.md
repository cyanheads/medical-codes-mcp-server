# Building the bundled index

`data/medical-codes.db` is the single SQLite + FTS5 file the server opens read-only at startup. It ships in the npm package and Docker image but, at over 100 MB, is not committed to git.

## Getting a prebuilt copy

Take it from the npm package (`data/medical-codes.db`), or from the `medical-codes-mcp-server.mcpb` bundle attached to each [GitHub Release](https://github.com/cyanheads/medical-codes-mcp-server/releases), a zip archive holding the index at `data/medical-codes.db`. Rebuild only when refreshing to a new federal release.

## Rebuilding

The build script never downloads source files. Prepare one directory:

1. Extract these `.gov` source files into it under their published names. All sit at the top level except the October baseline.

   | File | Source | Supplies |
   |:--|:--|:--|
   | `icd10cm_order_<FY>.txt`, `icd10pcs_order_<FY>.txt` | [CMS ICD-10 files](https://www.cms.gov/medicare/coding-billing/icd-10-codes), April update when published | Codes, titles and billing flags |
   | `october/` with both October order files | The same page | The start date of each code the April files add |
   | `icd10cm_tabular_<FY>.xml` | April code tables on the same page | Chapters, blocks, tabular notes and inclusion terms |
   | `icd10pcs_tables_<FY>.xml` | April PCS code tables on the same page | Section and second-axis labels |
   | `…ICD-10-CM-CONVERSION-TABLE-FY<FY>….csv`, `icd10pcs_conversion_table.txt` | Conversion tables on the same page | Replacements of retired codes (CM rows and PCS `Deleted` rows) and FY2016+ start dates of current CM and PCS codes |
   | `HCPC<year>_<quarter>_ANWEB….txt` | [CMS HCPCS quarterly update](https://www.cms.gov/medicare/coding-billing/healthcare-common-procedure-system) | Level II codes and modifiers. The name sets the release label and dates. |
   | `…<month> <year>… NDC-HCPCS Crosswalk….csv` | [CMS ASP pricing files](https://www.cms.gov/medicare/payment/part-b-drugs/asp-pricing-files) | Package links and billing units. The names set the quarter, so keep one quarter only. |

   With an April order file, always include `october/`. Without it the build has no start dates and marks the April codes billable at once.
2. Cache RxNorm, RxClass and the RxNorm history into it with the three fetchers, one at a time. Point each at an empty directory: all three resume an existing cache rather than refetch it.
3. Run the build against the directory.

```sh
bun run scripts/ingest/fetch-rxnav.ts --out <dir>/rxnav        # RxNorm, from the keyless RxNav API
bun run scripts/ingest/fetch-rxclass.ts --rxnav <dir>/rxnav --out <dir>/rxclass   # RxClass, after RxNorm
bun run scripts/ingest/fetch-rxhistory.ts --out <dir>/rxhistory   # retired RXCUIs and their replacements
bun run scripts/build-index.ts --from-dir <dir> --fy 2027       # --fy labels the ICD-10-CM/PCS releases
```

A missing tabular, conversion, crosswalk or history source leaves that layer out of the index without failing the build. The build parses the source files and caches and emits the single `.db` file. RxNorm is dated by the time its RxNav fetch completed and the RxClass sources by theirs, both recorded in the caches, so a rebuild from the same caches reports the same dates.

All of this happens at build time; the server never downloads anything. To run against a custom-built or externally mounted database, set `MEDCODE_DB_PATH` to its absolute path.
