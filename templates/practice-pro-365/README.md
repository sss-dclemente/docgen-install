# Practice Pro 365 templates (`ts_` model)

Document templates for the **Practice Pro 365** product, targeting its legacy
`ts_invoice` / `ts_engagement` billing model. Migrated from the original Aspose
Word (`.docx`) templates in `source-material/` — datasets were converted with
the legacy conversion tool; the HTML bodies are here.

## Status

| Template | HTML body |
| --- | --- |
| `account-statement-openchecks` | ✅ complete (converted from the extracted Aspose source) |
| all 11 others | ⚠️ **DRAFT** — see below |

The 11 draft `template.html` bodies were authored from each template's **datasets**
+ the API's **enricher** fields (`today`, `billName`, `billAddress`, `aging.*`,
`totals.*`, `creditBalanceMessage`, `paymentTermsText`, `openinvoices`, `openchecks`)
+ the completed `account-statement-openchecks` reference. Each carries a `DRAFT`
marker and an HTML comment at the top. The marker is a running header, drawn by Chromium
in the page margin on every page: as an element in the document it sat on top of the
INVOICE banner, and the margin is not reachable from document content at all.

**They are UNTESTED.** They could not be verified in this session because:
- the current environment (Unit4 PSA) has no `ts_invoice` — nothing to generate against;
- the original design source is the binary `.docx` files (only one was extracted to
  readable text), so the drafts approximate layout rather than reproduce it.

## To finish (in a Practice Pro 365 environment)

1. Stand up / connect a Practice Pro 365 environment that has the `ts_` model.
2. Seed these templates: `npm run seed --all --env <env>` (the seeder discovers them
   under this group folder) or `npm run seed <code> -- --env <env>`.
3. For each draft: generate against a real `ts_invoice`, compare to the original
   `.docx` in `source-material/`, and correct field bindings / layout. Confirm the
   enricher-computed fields (`aging.*`, `totals.*`, `billName`, …) resolve as expected.
4. Remove the `DRAFT` marker (the `<template id="pdf-header">` block + the comment above
   it) once verified. `EndToEndSmokeTests.UnverifiedTemplatesCarryTheirDraftMarker` asserts every
   template here still carries one, so
   removing it is a deliberate edit in two places rather than something that can slip out.

Field reference: see `account-statement-openchecks/template.html` (the working example)
and each template's `datasets/*.xml` for the exact `ts_` attributes available.
