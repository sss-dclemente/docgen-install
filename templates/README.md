# DocGen Templates

Template configuration, edited by hand and seeded into Dataverse with `npm run seed`. The
Practice Pro manifests and datasets were first produced by a one-off converter from the legacy
definitions in `source-material/`; that converter has been removed, and these files are now the
source.

35 templates in six product folders: `practice-pro-365` (12), `unit4-psa` (6), `d365-sales` (7),
`d365-project-operations` (4), `d365-customer-service` (3), `d365-field-service` (3).
`psa-hours-invoice` is the sixth Unit4 PSA template.

**Draft templates.** A manifest with `"draft": true` is unverified: its bindings have not been
checked against a real record. `seed` hard-deletes dataset rows the manifest no longer lists; outside a non-production `--env` it asks for `--yes` first (see `docs/install.md` §5). `seed` skips drafts unless `--include-drafts` is passed with a
non-production `--env`. Draft today: 28 templates — 11 of the 12 Practice Pro templates and all 17 D365 starter
templates. The six Unit4 PSA templates are not marked draft. They are not verified against a live org. Do not mark them verified.

**Sample data.** 19 of 35 templates carry a `sample.json`, so `lint-template --all` checks bindings
on 19; CI holds the remaining gap with `--max-unchecked 16` (16 templates have no sample).

- `account-statement-openchecks` — the only template verified against real data.
- The 17 D365 starters — **synthetic** samples. Each is generated, not typed: flat dataset rows in
  `tests/SssDocGen.Tests/SampleRows/<code>.rows.json` (the shape `FetchXmlExecutor` returns) are run
  through the real `TreeBuilder` and enrichers by `SampleFixtureTests`, which fails if a committed
  `sample.json` drifts from what the engine produces, or if a fixture uses a column its FetchXML does
  not select. Regenerate with `SLDOCGEN_WRITE_SAMPLES=1 dotnet test --filter SampleFixtureTests`.

  A synthetic sample proves the template's **shape** — every binding resolves, child datasets land
  where `{{#each}}` looks, enricher outputs exist in the right scope — and `npm run preview <code>`
  renders a realistic demo document. It does **not** prove the FetchXML runs against a real org, that
  the columns exist in a given customer's schema (Field Service and Project Operations versions
  differ), or that real data looks like this. That is why these 17 stay `"draft": true`: a template
  leaves draft only after `capture-sample` against a real record. No customer data is in any
  fixture; names, addresses and figures are invented.
- `sales-invoice-pt`, `sales-quote-pt`, `sales-order-confirmation-pt` — pt-PT variants of the three
  Sales documents: same datasets and bindings, Portuguese labels, A4, `"culture": "pt-PT"`. The
  invoice adds the SEPA payment slip (EPC QR with an RF reference); `PaymentQrPdfTests` renders it to
  a real PDF and scans the QR off the page. Their fixtures (`SampleRows/*-pt.rows.json`) are in EUR
  with Portuguese descriptions, and also feed the remittance block (`"remit"`) the invoice binds.

**First client.** What is safe to name on an order, and what has to be generated in the client’s
non-production environment before go-live, is [`docs/first-client-templates.md`](../docs/first-client-templates.md).
This catalogue does not seed a production environment.

## Layout

```
templates/<product>/<code>/manifest.json
templates/<product>/<code>/template.html
templates/<product>/<code>/datasets/<datasetName>.xml   (pretty-printed FetchXML)
templates/<product>/<code>/sample.json                  (optional; enables the binding lint)
```

The catalogue below covers the Practice Pro set only.

## manifest.json schema

| Key | Type | Description |
| --- | --- | --- |
| `code` | string | Template code (folder name). |
| `name` | string | Original legacy file name (without `.txt`). |
| `deliveryTarget` | string | Where the document is stored when `attach` is true (`sss_deliverytarget`): `annotation` (note on the record, the default), `blob` (Azure Blob, returns a link) or `sharepoint` (the record's SharePoint document location, returns the file URL). Omitted ⇒ the environment default. |
| `emailDelivery` | string | Email alongside the note (`sss_emaildelivery`): `none`, `draft` (draft email with the PDF attached, for review) or `send` (that email is sent from the `Delivery:EmailSenderQueueId` queue). Only valid with the `annotation` target. Omitted ⇒ the environment default (`Delivery:CreateDraftEmail`). |
| `culture` | string | Formatting culture for `currency` / `number` / `formatDate` / `todayLong` (`sss_culture`), a specific culture such as `pt-PT`, `de-DE`, `en-GB`. Omitted ⇒ the historical en-US layout, byte-for-byte. `lint-template` rejects an unknown or neutral name, and in a template with a culture it requires every `{{currency}}` to pass a symbol. Seed sends it only when declared. |
| `family` | string | Selects the enricher (`sss_family`). `statement` → `StatementEnricher`; any other value → common values only. Omitted ⇒ engine falls back to matching "statement" in the code. |
| `targetEntity` | string | Primary entity the template is generated for (legacy `PrimaryEntity`). |
| `fileNamePattern` | string | Output document file name pattern with `{{...}}` placeholders. |
| `draft` | boolean | `true` until the template is proven against a real record (see *Draft templates* above). |
| `parameters` | array | Optional runtime prompts the Generate button asks for before generating: `{ name, label, type, default? }`, `type` one of `date` / `text` / `boolean`; a date default is `YYYY-MM-DD`, `today` or `today±N` (days). Each value substitutes into dataset FetchXML as `@name@` and is printable as `{{parameters.name}}` at the tree root. Seeded to `sss_parameters`; `seed` and `lint-template` refuse a malformed declaration or a dataset `@token@` nobody declares. Omit the key and the template behaves as before. See `docs/usage-and-customization.md` §2 *Runtime prompts*. |
| `datasets[]` | array | Datasets in execution order: root dataset(s) first, then children in source order. |
| `datasets[].name` | string | Dataset name (legacy `RegionName`). |
| `datasets[].order` | number | 0-based execution order. |
| `datasets[].parentDataset` | string \| null | Parent dataset name (legacy `Relationship.LinkToRegion`); `null` for root. |
| `datasets[].parentKeyField` | string \| null | Key field linking to the parent (legacy `Relationship.LinkFromField`); `null` for root. |
| `datasets[].fetchXmlFile` | string | Relative path to the FetchXML file. |

Every FetchXML file uses the `@entityId@` placeholder where the legacy queries carried the
zero-GUID filter value `{00000000-0000-0000-0000-000000000000}`.

## Templates

| Code | Target entity | Datasets | Root |
| --- | --- | --- | --- |
| `account-invoice` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `account-statement` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `account-statement-invoice` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices, openchecks | `ts_invoice` |
| `account-statement-openchecks` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices, openchecks | `ts_invoice` |
| `engagement-invoice` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `engagement-statement` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `engagement-statement-invoice` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `invoice-detailed` | `ts_invoice` | ts_invoice, ts_invoiceitem, account, openinvoices | `ts_invoice` |
| `invoice-summary` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `invoice-summary-billing-contact` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `invoice-summary-no-prev-balance` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |
| `invoice-summary-no-prev-balance-billing-contact` | `ts_invoice` | ts_invoice, ts_invoiceitemsummary, account, openinvoices | `ts_invoice` |

## Dataset dedupe analysis

The 12 templates collapse into 3 unique dataset sets (grouped by identical set of dataset names):

1. **{ account, openinvoices, ts_invoice, ts_invoiceitemsummary }** — `account-invoice`, `account-statement`, `engagement-invoice`, `engagement-statement`, `engagement-statement-invoice`, `invoice-summary`, `invoice-summary-billing-contact`, `invoice-summary-no-prev-balance`, `invoice-summary-no-prev-balance-billing-contact`
2. **{ account, openchecks, openinvoices, ts_invoice, ts_invoiceitemsummary }** — `account-statement-invoice`, `account-statement-openchecks`
3. **{ account, openinvoices, ts_invoice, ts_invoiceitem }** — `invoice-detailed`

## Migration status

| Code | HTML template | Status |
| --- | --- | --- |
| `account-statement-openchecks` | `template.html` | ✅ Migrated (reference; source docx `InvoiceSummaryNewDesign2 EB Rev 11_StatementOnly1.docx`), verified against `sample.json` / `sample-credit.json` |
| all other 11 codes | `template.html` (draft) | ⬜ Draft HTML exists and is marked `"draft": true`; layout not verified against the source docx, no `sample.json` |

Likely docx → code mapping for the remaining migrations (verify before migrating):
`...InvoiceOnly.docx` → account-invoice; `InvoiceSummaryNewDesign2 EB Rev 11.docx` → account-statement-invoice;
`InvoiceSummaryV6.docx` → invoice-summary; `InvoiceSummary_BillContactOnlyV3.docx` → invoice-summary-billing-contact;
`InvoiceSummaryNoPreviousBalanceV4.docx` → invoice-summary-no-prev-balance;
`InvoiceSummaryNoPreviousBalance_BillContactOnlyV3.docx` → invoice-summary-no-prev-balance-billing-contact;
`InvoiceProjectSummary_V3.docx` → invoice-detailed. Engagement variants reuse the corresponding
account docx layouts with engagement bill-to resolution (already handled by the enricher).
