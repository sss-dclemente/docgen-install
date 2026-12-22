# SSS DocGen — Usage & Customization Guide

How to **use** DocGen to generate documents, and how to **customize** it — add or edit
templates, add or change datasets, edit the HTML, change labels, and push the changes to
Dataverse. This is the day-to-day companion to the deep-dive docs:

- [`plugin-registration.md`](plugin-registration.md) — wiring the `sss_GenerateDocument` custom API to the plugin
- [`tenant-setup.md`](tenant-setup.md) — standing up a new Azure/Dataverse environment (read before deploying)
- [`../templates/README.md`](../templates/README.md) — the template catalog & `manifest.json` schema

---

## 1. Mental model — how a document is produced

A template is **configuration data**, not code. Everything a document needs lives in a
template folder under `templates/<group>/<code>/` and is **seeded** into two Dataverse
tables (`sss_documenttemplate` + child `sss_templatedataset`). At generation time the API
reads those rows, runs the queries, shapes the data, renders HTML, and prints a PDF.

```
templates/<group>/<code>/          →  npm run seed  →  Dataverse
  manifest.json                                          sss_documenttemplate  (1 row)
  datasets/*.xml   (FetchXML)                            sss_templatedataset   (N rows)
  template.html    (Handlebars)
  sample.json      (preview data)

Runtime (per request):
  sss_GenerateDocument(Code, EntityId, [Attach], [Output], [Parameters])  ← MDA / Power Automate / Code App / Power Pages
     └─► plugin (thin proxy, Entra token) ─► POST /render {code, entityId, attach?, output?, parameters?}
            1. TemplateStore   read sss_documenttemplate by sss_code
            2. DatasetRunner   run each FetchXML (@entityId@ → the record id)
            3. TreeBuilder     nest child rows under parents (sss_parentkeyfield)
            4. Enricher        add totals, aging, billName, labels, …  (business logic)
            5. Handlebars      template.html + tree → HTML
            6. PdfRenderer     HTML → PDF (Playwright Chromium)
            7. Delivery        the template's target: annotation on the record (+ draft or
                               sent email), Azure Blob returning a short-lived link, or the
                               record's SharePoint folder returning the file URL
         ◄─ { correlationId, fileBase64, fileName, annotationId, location, content, warnings }

  Output=data stops after step 4 (no Handlebars, no browser); Output=xlsx after step 4 plus the
  file-name pattern; Output=html stops after step 5; Output=docx converts step 5's HTML (no browser).
```

**The golden rule:** business logic lives in the **Enricher** (`src/SssDocGen.Api/Services/Enricher.cs`),
never in templates. Templates only lay out values the tree already contains.
Templates/datasets are **config data** and must be changed in the repo, then seeded — never
hand-edited in production except as a hotfix that is then committed back.

---

## 2. Using DocGen — generating a document

The only public entry point is the Dataverse custom API **`sss_GenerateDocument`**. Two inputs are
required; `Attach`, `Output`, `Parameters`, `IdempotencyKey`, `PdfPassword`, `PdfPermissions` and
`MergeWith` are optional.

| Direction | Parameter | Type | Notes |
|---|---|---|---|
| In | `Code` | String | Template code (the folder name, e.g. `account-statement-openchecks`) |
| In | `EntityId` | String | Target record id (GUID) — the record the document is generated *for* |
| In | `Attach` | Boolean | Optional, default **false**. When true the PDF is also persisted as an annotation on the record. Left false, nothing is stored — so interactive generation and preview accrue no Dataverse storage. |
| In | `Output` | String | Optional, default **`pdf`**. Where the pipeline stops: `pdf`, `html`, `data`, `xlsx` or `docx` — see below. |
| In | `Parameters` | String | Optional. A JSON object of dataset tokens, e.g. `{"since":"2025-11-16"}` — see [Dataset parameters](#dataset-parameters) and [Runtime prompts](#runtime-prompts--asking-the-user-before-generating). |
| In | `IdempotencyKey` | String | Optional. Your name for this logical document, so a **retry** does not store a second copy of it — see below. Letters, digits and `- . :` only, 128 characters max; anything else returns **400**. |
| In | `PdfPassword` | String | Optional, `Output=pdf` only. Password needed to open the PDF (AES-256). Taken from the request only — never stored on the template, never logged. See [PDF password and merge](#pdf-password-permissions-and-merge). |
| In | `PdfPermissions` | String | Optional, `Output=pdf` only. Comma list of what the PDF allows: `print`, `copy`, `edit`, `annotate`, or `none`. Anything not listed is denied. Absent = all allowed. |
| In | `MergeWith` | String | Optional, `Output=pdf` only. Comma list of up to 5 template codes, rendered for the same `EntityId` and `Parameters` and appended in order. |
| Out | `FileBase64` | String | The file, base64-encoded: PDF, XLSX or DOCX. Null for `html` and `data`. |
| Out | `FileName` | String | Suggested file name — `<pattern>.pdf`/`.html`/`.xlsx`/`.docx`, or `<code>.json` for `data` |
| Out | `AnnotationId` | String | Id of the note the PDF was attached to. Null unless `Attach` was true **and** the template delivers to `annotation`. |
| Out | `Location` | String | Where the document was stored when the template's delivery target returns a link instead of writing a note (Azure Blob). Null for the `annotation` target and when `Attach` is false. |
| Out | `Content` | String | Rendered HTML (`Output=html`) or the enriched data tree as JSON (`Output=data`). Null for `pdf`, `xlsx`, `docx`. |
| Out | `Warnings` | String | Newline-separated non-fatal problems found while generating, or null when there were none. **A response with warnings still produced a document** — see below. |

#### Dates and the business time zone

`Clock:BusinessTimeZone` decides what "today" means. It is empty by default, which means UTC — the
container's own zone, and what shipped before the setting existed. **Set it.** Left at UTC, a
deployment serving a customer west of UTC rolls over to the next date during their working afternoon:
a statement generated at 17:05 in Los Angeles on 31 March prints "April 1", files itself as
`…_2026-04-01.pdf`, and moves every 30-day invoice into the Over 30 bucket a day early.

Two consequences worth knowing when you set it:

- **Values the enrichers compute and the timestamps they print move together.** Aging buckets,
  `ageDays`, `resolutionDays`, `isOverdue`, `{{today}}`, `schedule.*` and `resolution.at` are all in
  the business zone. Elapsed durations such as `hoursToFirstResponse` are not affected — no zone
  changes a duration. A Dataverse column a template prints *directly*, without going through an
  enricher, is still whatever Dataverse returned, which is UTC.
- **Licence enforcement moves with it.** The one licensing outcome that refuses a render compares the
  term and grace end against the same clock, so an enforcing key expires at midnight in the business
  zone rather than at midnight UTC. For a zone ahead of UTC that is earlier in absolute terms; for one
  behind, later. Set the zone deliberately rather than discovering this from a 403.

#### PDF password, permissions and merge

`MergeWith` renders each listed template as a full document of its own — its own datasets, culture,
caller check and trial watermark — against the same `EntityId` and `Parameters`, then appends it.
The package is named and delivered as the first template; each appended template's warnings come back
prefixed `[code]`. All of it runs in the one request, so mind the plug-in's 120 s ceiling.

`PdfPassword` and `PdfPermissions` apply to the final (merged) PDF. Without a password the PDF opens
freely and only the permissions are restricted; the owner password is random and discarded, so the
restrictions cannot be lifted — generate again instead. Permissions are honoured by compliant viewers,
not enforced by cryptography. In Power Automate, mark the step's inputs **Secure inputs** so the
password does not appear in run history.

#### `IdempotencyKey` — making a retry safe

Without a key, every call that sets `Attach=true` writes a new note. That is correct for a genuine
re-generation and expensive for a *retry*: the stored PDF lands in Dataverse file capacity at roughly
$2/GB/month and compounds ([`cost-efficiency.md`](cost-efficiency.md)), so a request that timed out
and was sent again leaves two copies of one invoice on the record and charges for the second one
every month from then on. A Power Automate retry policy makes that four copies, not two.

Pass an `IdempotencyKey` and the API looks for a note it already wrote under that key on that record
before it creates one. If it finds it, nothing is stored, the existing `AnnotationId` comes back, and
`Warnings` says so. Use something stable per logical document and unstable between documents — a
Power Automate run id, or the record id joined to the run — not a constant.

Two bounds worth knowing before you rely on it:

- **It closes the sequential retry, not the simultaneous one.** Two identical requests *in flight at
  the same time* both look, both find nothing, and both create: `annotation` has no unique constraint
  to lose the race on. The case it is built for is the one that actually happens — an attempt that
  already failed or timed out, tried again afterwards.
- **It is about the stored copy, not the render.** A replayed call still renders, and still returns
  the freshly rendered `FileBase64`. What it does not do is store it twice.

Templates that deliver to `blob` or `sharepoint` need no key: the path is a function of template (or
record folder), record and file name, so a retry overwrites the same file rather than adding one.

**A key matters most with `sss_emaildelivery = send`.** The email is created after the note, so a
retry under the same key finds that note and returns before the email step — the customer is not sent
the document twice. Without a key, a retry sends again.

With `Attach=false` a key is accepted and does nothing, because nothing is stored and there is
therefore nothing to deduplicate. That is deliberate rather than an oversight — unlike `Attach` with
a non-`pdf` output, which returns 400, a key here suppresses no side effect the caller asked for, and
rejecting it would break a caller that templates the same key across both preview and persist calls.

#### `Output` modes

| Value | Stops after | Returns | Use it for |
|---|---|---|---|
| `pdf` (default) | the whole pipeline | `FileBase64` | normal document generation |
| `html` | the Handlebars body render | `Content` = HTML | iterating on layout — **no browser is started**, so this skips both the PDF render and the ~10-20 s cold start |
| `data` | enrichment | `Content` = the enriched tree as JSON | discovering what fields a template can actually read |
| `xlsx` | enrichment (+ file-name pattern) | `FileBase64` = workbook | the data behind a document in Excel: one sheet per dataset, one per child list (`invoice.lines`, keyed by `parent row`), and a `values` sheet for enricher fields and totals |
| `docx` | the Handlebars body render, converted to Word | `FileBase64` = document | an editable copy for a user to adjust before sending. An approximation of the PDF: flex/grid, `position` and print CSS do not survive, and only `data:` images are embedded |

`data` mode renders no Handlebars at all — neither the body nor the file-name pattern — so it works
on a template whose `template.html` is still a placeholder. That is the point: it is how you find
out what data you have *before* writing the template. It is also the only way to see the
enrichment fields (`today`, `todayLong`, `totals`, `aging`, `billName`, `clientNumber`,
`paymentTermsText`, `flags`, `billAddress`), which are computed by the enrichers and appear in
**no** FetchXML.

> **`remit` is produced by the remittance loader**, a pipeline stage that runs before enrichment
> (not an enricher — it reads Dataverse, and enrichers are pure functions over the tree). It lands
> at the **tree root**, so reference it as `{{../remit.x}}` from inside the root `{{#each}}`.
> Values come from the `sss_remittance` table: the row linked to the statement's account when one
> exists, else the org-wide default row (the one with no account). Remittance values are CLIENT
> data — they are seeded per deployment from a local, gitignored file (`npm run seed-remittance`,
> see `remittance.sample.json`), never from the repository. `remit.checkAddress` is an **array of
> lines** — render it with `{{#each}}`, because HTML escaping would print a `<br>` inside a value
> as literal text. A missing remittance row emits a warning in the response instead of silently
> rendering the PAYMENT & REMITTANCE block blank.
>
> **This replaces details that were once hard-coded into the template**, back when nothing
> produced `remit.*`. Before deploying, seed `sss_remittance` — otherwise the block renders blank
> again, which is exactly the failure the hard-coding was working around.

#### Which enricher applies

Three enrichers ship, and which values you get depends on them:

| Enricher | Applies to | Provides |
|---|---|---|
| `CommonEnricher` | **every** template | `today`, `todayLong` — at the **tree root** |
| `RemitEnricher` | **every** template | `remit` (payment & remittance block, from `sss_remittance`) — at the **tree root** |
| `StatementEnricher` | `sss_family = statement` | `totals`, `aging`, `flags`, `billName`, `billAddress`, `clientNumber`, `amountDueLabel`, `creditBalanceMessage`, `paymentTermsText` — on **each root-dataset row** |

Two things follow, and both bite template authors:

- **Scope.** `StatementEnricher` writes per **row**, not at the tree root. A template must therefore
  be inside `{{#each <rootDataset>}}` to see those values — referencing `{{billName}}` at root
  renders empty. `CommonEnricher`'s two values are the opposite: they are root-level, so from inside
  an `{{#each}}` you need `{{../todayLong}}`.
- **Selection.** `StatementEnricher` matches **only** on the template's declared family
  (`sss_family`, seeded from each `manifest.json`). The historical "the code contains
  *statement*" fallback is gone — a template without `sss_family = statement` gets the two
  every-template enrichers only.

`today`/`todayLong` deliberately live in `CommonEnricher` rather than behind a family gate, because
**every** practice-pro `fileNamePattern` references `{{today}}` — a value the file name depends on
cannot be optional.

> **The common case of a template binding a computed value nothing produces is now reported.** The
> render still succeeds, but the response carries a warning naming the template and the values that
> will render empty (see *Warnings* below). Combined with `npm run lint-template`, that replaces what
> used to be a silent blank. A template whose family has no enricher but which binds nothing beyond
> `CommonEnricher` is correct and stays silent — the warning is about unmet bindings, not about
> which enrichers happened to resolve.
>
> Read it as a useful check, not a guarantee. It compares the *names* the shipped enrichers produce
> against the names your template references inside `{{ }}`, and it does not model scope: a per-row
> value referenced at the tree root (or the reverse — see **Scope** above) renders empty without
> being reported, and a dataset column sharing a name with a computed value can be reported although
> it renders fine. No warning means nothing obvious was missed; it does not mean every binding
> resolved. `Output=data` still settles it.

Use `Output=data` to see exactly what a given code really resolves.

A call can also come back **429 Too Many Requests** with a `Retry-After` header. That is not a
misconfiguration: the replica was already running its maximum concurrent renders and shed this one
rather than queueing it behind a wait the caller would abandon anyway. Retry after the advertised
delay. If a whole batch fails this way, submit it in smaller groups — see
[`cost-efficiency.md`](cost-efficiency.md) for why a month-end batch of thousands needs a queue-based
path rather than a bigger replica ceiling.

`Attach` is only valid with `Output=pdf`; combining it with `html`, `data`, `xlsx` or `docx` returns
**400**; those are returned to the caller only. An unrecognised `Output` also returns **400**, listing the valid
values.

#### Warnings

The engine's dangerous failure mode is not an exception — it is a document that renders
**successfully but wrongly**, which nobody notices. `Warnings` surfaces the cases where that can
happen. A warning never fails the request; it says *you got a document, and here is why it may be
wrong*.

| Warning | What happened | Why it matters |
|---|---|---|
| Dataset hit the row cap | A FetchXML query returned the 50,000-row maximum | The data is **truncated** — the document is incomplete, silently |
| Parent key could not be resolved | A child dataset's `parentKeyField` matched nothing on the parent | All child rows were attached to **every** parent row, so rows are duplicated. The output looks plausible and is wrong |
| No enricher applies | The template references a computed value name (`paymentTermsText`, `totals`, `aging`, …) that no enricher applying to it produces — normally because its `sss_family` has no enricher. The warning names the values. The match is by name and ignores scope, so it catches the common case rather than every one | Those placeholders render **empty** on a document that otherwise looks complete. Absence of this warning is not a guarantee that every binding resolved |
| Draft email failed | The note was created but the draft email was not | The document is stored; only the email is missing |
| Email not sent | `send` template: the note and draft were created, but no sender queue is configured, no recipient was found, or `SendEmail` was refused. The warning says which | Nothing reached the customer. The draft is kept — fix the cause, or send it by hand |
| More than one SharePoint location | `sharepoint` template: the record has several document locations; the oldest was used | The PDF is in that folder, which may not be the one users look in |
| Payment QR (EPC/SEPA) omitted | An `{{epcQr}}` input failed validation (bad IBAN, non-EUR currency, amount with more than 2 decimals, …); the message names which | The invoice has no payment code. That is deliberate — a code that pays the wrong account or amount is worse |
| Unknown template culture / culture override | `sss_culture` or a `culture="…"` argument is not a specific culture the host knows | Amounts and dates render in the default en-US layout — not wrong values, wrong style for the client |

Worth wiring into a Power Automate flow: branch on `Warnings` being non-empty rather than assuming
that a 200 means the document is correct. In particular, the first two are indistinguishable from a
healthy result by inspecting the PDF alone.

> A **null** `EmailId` is *not* a warning by itself — it also means "draft email disabled", which is
> the default and normal case. Only the explicit warning distinguishes a failure from the default.

> **Disclosure warning.** `data` returns everything the datasets selected, including fields the
> template deliberately omits — a wider surface than `pdf`. Be clear about what actually gates
> that: **the caller's Dataverse privileges do not apply.** Every FetchXML query runs on the API's
> own connection (`AuthType=ClientSecret`, `Program.cs:21-29`), as an app user holding **Global**
> read across `account`, `Invoice` and the `psa_*` tables. No caller identity is forwarded from the
> plugin, nothing sets `CallerId`, and nothing checks the caller's access to the target record.
> Invoking the message requires its execute privilege (`executeprivilegename`, see
> `security-and-compliance.md` §4.2), so the gate is *who holds that privilege* — not what the
> caller can see in the app. This is the product's deliberate privilege boundary rather than a gap
> awaiting a patch (§4.1): treat `sss_GenerateDocument` as granting read across the tables its
> templates query, and do not expose Data mode on an end-user button.

### From Power Automate
> **Generating for many records?** Don't build the loop yourself — import the optional
> `SSSDocGenBulk` solution, which already carries the idempotency key, retry policy, concurrency and
> run summary described here: [bulk-generation.md](bulk-generation.md).

Add a **Perform an unbound action** step → action `sss_GenerateDocument` → set `Code` and
`EntityId`. Use `FileBase64` to attach/email, or set `Attach` to true to have the API store the
note itself. Setting `Output` to `data` gives you the record's data as JSON with no document at
all, if a flow needs the shaped data rather than a file.

**Always pass `IdempotencyKey` when `Attach` is true.** A flow action's default retry policy
re-sends on 429, 5xx and timeout, and without a key every re-send stores another note and PDF.
Build the key from the flow run id joined to the record id, for example the expression

```
concat(workflow()['run']['name'], ':', triggerOutputs()?['body/accountid'])
```

(the run `name` is the run id, e.g. `08584…`; swap in whichever field holds the record id). The
API accepts letters, digits and `- . :` only, up to 128 characters, so a run id plus a GUID
(about 36 + 1 + 36) fits and a `/`, `_`, space or `%` is rejected with 400. The run id is
stable across the retries of one action, which a platform correlation id is not; a manual
resubmit is a new run and a new key, which is right — that is a genuine re-generation. The environment
must have had the schema migration run (SSS does this per environment) for the key to reach the plug-in at all — on an
unmigrated one it is silently dropped. See `IdempotencyKey` above for what it does not cover
(simultaneous requests; the replayed call still renders).

#### Performance checklist for your own flows

The limit is Dataverse service protection on the flow's connection user, not the engine:
[bulk-generation.md §6](bulk-generation.md#6-limits-and-throughput) has the numbers.

1. **Many records:** use `SSSDocGenBulk`, or copy its pattern. Don't invent a new loop.
2. **Apply to each:** Settings → **Concurrency control** on, degree **4** per connection user.
   Sequential (the default) is slow; 20 or 50 turns into `429`s. Two DocGen calls in parallel
   branches of one flow share the same budget, so count them too.
3. **Retries:** the action's retry policy covers Dataverse `429`/5xx, but the plug-in's own
   "is at capacity", "timed out after" and "a network error occurred" errors arrive as a 4xx
   (IsvAborted) and are not retried. Wrap the action in a **Do until** (4 attempts, delay 30, 60,
   90 s), as the bulk flow does, and always pass `IdempotencyKey`.
4. **Triggers:** on *When a row is added, modified or deleted*, set **Select columns** to the one
   column that matters (e.g. `statuscode`) and a **trigger condition** such as
   `@equals(triggerOutputs()?['body/statuscode'], 2)`. Otherwise every save of the record
   generates another document.
5. **List rows:** **Select columns** = the id only, filter server-side, turn **Pagination** on with
   a threshold, and use **Row count** while testing.
6. **Payload:** with `Attach` true you rarely need `FileBase64`. Don't pass it through Compose or
   variables: every reference copies the whole file into run history, and an action fails above
   100 MB.
7. **Timing:** run large batches off-peak. The first call after idle costs 10–20 s once per run,
   not per record.
8. **Above ~1,500 documents/hour:** split the records across flows with **different connection
   users**, each with its own budget.

### From a model-driven app / Code App / Power Pages
In a model-driven app, the **Generate Document** button on the form does all of this for you: it
finds the active templates for the table, lets the user pick one when there are several, asks for
any [runtime prompts](#runtime-prompts--asking-the-user-before-generating), and downloads the PDF.
The solution ships it on `invoice`; `npm run register-commands` adds it to every other table a
template targets ([`tenant-setup.md`](tenant-setup.md) §5.6).

From a Code App or Power Pages, call the same unbound action via the Web API:

```http
POST {env-url}/api/data/v9.2/sss_GenerateDocument
Content-Type: application/json

{ "Code": "account-statement-openchecks", "EntityId": "3f2504e0-4f89-11d3-9a0c-0305e82c3301" }
```

Response contains `FileBase64`, `FileName`, `AnnotationId`, `Content`, `Warnings`. A `Code` that
doesn't exist — **or that names a deactivated template** — returns **404 "Template not found"**; a missing/blank `Code` or empty `EntityId` returns
**400**. First call after idle **cold-starts ~10-20 s** (the container scales to zero) — though
`Output=html` and `Output=data` avoid the PDF render, so they are far faster once warm.

### The runtime `/render` contract (internal)
The plugin forwards to `POST /render` on the container app with an Entra client-credentials
token. You normally never call this directly — go through `sss_GenerateDocument` — but it's
the same contract with camelCase names:
`{ code, entityId, attach?, output?, parameters? }` in /
`{ correlationId, fileBase64, fileName, annotationId, content, warnings }` out, and there is an anonymous `GET /healthz`
for probes. See `src/SssDocGen.Api/Program.cs`.

**`entityId` is a string, not a GUID.** Every template today targets a Dataverse row, so in
practice you pass a GUID — but a non-Dataverse source (Business Central, F&O virtual entities)
keys on an int or a code, and a GUID-typed field made those unreachable. The empty GUID is still
rejected, because it is what an uninitialised `Guid` serialises to.

**`attach` requires a GUID.** An annotation hangs off an `EntityReference`, so a document keyed on
a non-Dataverse id can only be returned to the caller. Sending both is a 400, not a silent no-op.

### Dataset parameters
`parameters` is an optional string→string map, substituted into dataset FetchXML as `@name@` — the
same mechanism as `@entityId@`. It is what a document scoped to something other than a single record
needs: a timesheet week, a statement period, an as-of date for aging.

```jsonc
{ "code": "po-timesheet", "entityId": "<resource-guid>",
  "parameters": { "weekStart": "2026-07-20", "weekEnd": "2026-07-26" } }
```

```xml
<condition attribute="msdyn_date" operator="on-or-after" value="@weekStart@" />
<condition attribute="msdyn_date" operator="on-or-before" value="@weekEnd@" />
```

Rules, all enforced at the API edge (`DatasetTokens`):

- Names are identifiers — letter first, then letters/digits/underscore, max 64.
- `entityId` is **reserved**. A parameter that could retarget the record the whole document is
  built from is not a parameter, it is a different request.
- Values are XML-escaped before substitution. Everything here is caller-supplied and lands inside
  a FetchXML document, so without escaping a value containing `'/>` closes the `<condition>` and
  the rest becomes query syntax — an authenticated caller choosing which rows the document is
  built from.
- A token with no matching parameter is left in place. Invalid FetchXML fails loudly at Dataverse;
  blanking it would return a plausible, wrong document instead.

Through the custom API, pass the same thing as a JSON object in the `Parameters` string:
`{"weekStart":"2026-07-20"}`. The plugin splices it into the request body — a Dataverse
`Dictionary` cannot be serialised to a JSON object by the plugin's `DataContractJsonSerializer`,
which renders it as an array of key/value pairs.

### Runtime prompts — asking the user before generating
A template can **declare** the parameters its datasets need, and the model-driven **Generate
Document** button then asks for them in a small dialog before calling the API. Declare them in
`manifest.json`:

```jsonc
"parameters": [
  { "name": "since", "label": "Work orders created since", "type": "date", "default": "today-365" }
]
```

- `type` is `date`, `text` or `boolean`. The dialog shows a date picker, a text box or a checkbox.
  Dates go to the API as `YYYY-MM-DD`, booleans as `"true"`/`"false"`.
- `default` is optional. For a date: `YYYY-MM-DD`, `today`, or `today` with a day offset
  (`today-30`, `today+7`), evaluated in the user's browser calendar.
- Every prompt must be answered. An unanswered one would leave its `@token@` in the FetchXML and
  fail at Dataverse, so the dialog refuses to submit instead.
- The answers reach the datasets exactly like any other [dataset parameter](#dataset-parameters)
  (`@since@`), and the template can print them: supplied parameters appear at the **tree root** as
  `parameters`, so from inside the root `{{#each}}` it is `{{../parameters.since}}`. The key is added
  only when parameters were sent, so `Output=data` for a request without them is unchanged.
- `seed` writes the declaration to `sss_documenttemplate.sss_parameters` (JSON). `seed` and
  `lint-template` both **refuse** a malformed declaration, and a dataset `@token@` that no prompt
  declares — the button could never fill it. Power Automate callers must pass the same names in
  `Parameters`; a declared token they omit fails the render the same way.
- A template with **no** `parameters` key generates exactly as before: same request, no dialog. The
  column exists in solution 1.0.0.9 or after `migrate-schema` step 9; until then the button treats
  every template as prompt-free.

`fs-customer-asset-history` is the first template to use it. How the dialog works: the button
(`sss_docgen_generate.js`) reads `sss_parameters`; when there are prompts it opens
`sss_docgen_prompt.html` with `Xrm.Navigation.navigateTo`. An HTML web resource dialog cannot hand a
value back to its opener, so that page loads the same script and calls the same `SssDocGen._run`
with the answers — one implementation of the request, the warnings confirm and the download. Labels
are written as text, never as markup; values travel as a JSON string the API XML-escapes.

### The no-code way to edit templates: the config page
Non-developers edit templates through the **Document Templates** generative page in the
**Mission Control** model-driven app — master-detail CRUD over `sss_documenttemplate` and
`sss_templatedataset` (code, name, target entity, file-name pattern, HTML body, per-dataset
FetchXML), bilingual EN/PT. See [`../genpages/docgen-template-config/README.md`](../genpages/docgen-template-config/README.md).
Prefer the repo + `seed` flow for anything you want version-controlled; the page is for quick
edits and hotfixes (commit those back).

---

## 3. Local development setup

Prereqs: **Node 18+** and the **.NET 10 SDK**.

```bash
npm ci                       # installs handlebars + dotenv (see package.json)
dotnet build sss-docgen.sln  # builds the engine + plugin
dotnet test                  # 100+ unit/integration tests
```

To seed or capture data you need Dataverse credentials in a `.env.<env>` file at the repo
root (git-ignored). `--env dev` loads `.env.dev`, `--env tst` loads `.env.tst`, etc.:

```dotenv
# .env.dev
DATAVERSE_URL=https://your-org.crm.dynamics.com
TENANT_ID=<entra-tenant-guid>
CLIENT_ID=<app-registration-client-id>
CLIENT_SECRET=<client-secret>
```

The npm scripts (`package.json`):

| Command | What it does |
|---|---|
| `npm run preview <group/code>` | Render `template.html` against `sample.json` locally → HTML (no Dataverse) |
| `npm run lint-template <code>` | Check a template's bindings against its sample data; `-- --all` for every template |
| `npm run test:tools`           | Unit tests for the Node tooling (`node:test`, no extra dependencies) |
| `npm run seed <code>`          | Preflights the datasets against org metadata, then idempotently upserts the template folder into Dataverse |
| `npm run capture-sample <code>`| Capture the enriched data tree for one record → `sample.json` (no Dataverse writes; synthetic-data environments only) |
| `npm run lint-literals`        | Fail on bank details, phone numbers or embedded logos hard-coded into `templates/` |

---

## 4. Anatomy of a template folder

```
templates/practice-pro-365/account-statement-openchecks/
  manifest.json                 # code, target entity, file-name pattern, dataset graph
  datasets/
    ts_invoice.xml              # root dataset FetchXML (order 0)
    ts_invoiceitemsummary.xml   # child datasets (order 1..n)
    account.xml
    openinvoices.xml
    openchecks.xml
  template.html                 # Handlebars → HTML (the visual layout)
  sample.json                   # representative tree for `npm run preview`
  sample-credit.json            # (optional) extra preview scenario, e.g. credit balance
  logo.png                      # (optional) brand asset; wordmarks are text by default
```

Templates are grouped by product: `templates/practice-pro-365/…` and `templates/unit4-psa/…`.
The **code** is the leaf folder name and is what callers pass as `Code`.

### `manifest.json`
Full field reference is in [`../templates/README.md`](../templates/README.md). The shape:

```jsonc
{
  "code": "account-statement-openchecks",          // = folder name = the API Code
  "name": "Account Statement - Standalone (...)",   // sss_name (display)
  "family": "statement",                            // selects the enricher (see below)
  "deliveryTarget": "annotation",                   // annotation | blob | sharepoint (optional)
  "emailDelivery": "draft",                         // none | draft | send — annotation only (optional)
  "culture": "pt-PT",                               // number/date layout (optional; omit = en-US)
  "targetEntity": "ts_invoice",                     // entity EntityId points at
  "fileNamePattern": "Statement_{{ts_invoice.0.ts_accountid.name}}_{{today}}",
  "datasets": [
    { "name": "ts_invoice", "order": 0, "parentDataset": null, "parentKeyField": null,
      "fetchXmlFile": "datasets/ts_invoice.xml" },
    { "name": "account", "order": 2, "parentDataset": "ts_invoice",
      "parentKeyField": "ts_accountid.accountid", "fetchXmlFile": "datasets/account.xml" }
    // …
  ]
}
```

- **Root dataset** (`parentDataset: null`) runs first; its rows become the top of the tree
  (`{{#each ts_invoice}}`).
- **Child datasets** are nested under their parent by `parentKeyField` (the child-side key
  the TreeBuilder matches against the parent). `order` controls execution order — roots
  before children so a parent always exists when its child attaches.
- `fileNamePattern` is itself rendered with Handlebars against the final tree, then sanitized
  and given a `.pdf` extension (`DocumentGenerator.SanitizeFileName`).
- **`parameters`** (optional) declares runtime prompts the Generate button asks for — see §2
  *Runtime prompts*.
- **`family`** picks which enricher computes derived values. `statement` selects
  `StatementEnricher` (totals, aging, `billName`, `paymentTermsText`); any other value selects
  none, so the template gets only `CommonEnricher` output (`today`, `todayLong`). Omitting the
  key falls back to the historical rule — "does the code contain *statement*" — which exists
  only for rows seeded before the column did. Set it explicitly on new templates.
- **`deliveryTarget`** (`sss_deliverytarget`) — where `attach=true` stores the PDF. `annotation`
  (default): a note on the record. `blob`: Azure Blob, returns a short-lived link.
  `sharepoint`: the record's SharePoint document location (the Documents tab folder), returns the
  file URL; needs `enableSharePointDelivery` and the Graph grant in `docs/tenant-setup.md` §5.7, and
  fails — rather than falling back to a note — when the record has no folder yet.
- **`emailDelivery`** (`sss_emaildelivery`) — with the `annotation` target only: `none`, `draft`
  (a draft email with the PDF attached, for a person to review) or `send` (that email is sent from
  the `Delivery:EmailSenderQueueId` queue to the record — account/contact/lead — or its
  `customerid`). Omitted ⇒ the environment's `Delivery:CreateDraftEmail` (default: no email), which
  is exactly the pre-F26 behaviour. Setting `draft`/`send` on a `blob` or `sharepoint` template is a
  render error. `send` never loses the document: if it cannot send, the draft stays and a warning
  says why.
- **`culture`** (`sss_culture`) sets how `{{currency}}`, `{{number}}`, `{{formatDate}}` and
  `{{todayLong}}` are laid out — see [§7 Culture](#culture-eu-formatting). Omit it and the
  template renders exactly as it always has.

---

## 5. Adding a new template

1. **Create the folder** under the right product group:
   `templates/practice-pro-365/<new-code>/` (and a `datasets/` subfolder).

2. **Write `manifest.json`** — set `code` (= folder name), `name`, `targetEntity`, a
   `fileNamePattern`, and the `datasets[]` graph. If your datasets match an existing set,
   copy them from a sibling template (see the *Dataset dedupe analysis* in
   `templates/README.md` — the 12 legacy templates collapse into 3 unique dataset sets).

3. **Add the FetchXML files** in `datasets/` (see §6). Use `@entityId@` wherever the query
   filters on the target record id.

4. **Capture sample data first**, before writing the template — that way you know what fields
   you actually have:
   ```bash
   npm run capture-sample <new-code> -- --entity-id <guid> --env dev
   ```
   This calls the API with `Output=data`, so the capture is the **enriched** tree exactly as the
   engine builds it — `totals`, `aging`, `billName`, `clientNumber`, `paymentTermsText`, `flags`
   and the rest included. Nothing needs hand-adding. It works even though `template.html` does
   not exist yet, because `data` mode renders no Handlebars.

   > **Synthetic data only.** `sample.json` is committed to git, so capture from an environment
   > whose data is synthetic. The tool refuses to run against production and warns for anything
   > not known to be synthetic.

   **No org to capture from?** Generate the sample instead, the way the 14 D365 starters' samples
   are made. Write the dataset rows FLAT, exactly as the executor returns them — dotted link-entity
   aliases still dotted, a lookup as its GUID plus `<attr>@name`, an option set as its int plus
   `<attr>@formatted` — in `tests/SssDocGen.Tests/SampleRows/<code>.rows.json`
   (`{ "parameters": {…}?, "datasets": { "<name>": [ {…} ] } }`), then run
   ```bash
   SLDOCGEN_WRITE_SAMPLES=1 dotnet test --filter SampleFixtureTests
   ```
   `SampleFixtureTests` runs the rows through the real `TreeBuilder` and enrichers (fixed clock,
   2026-11-16) and writes `sample.json`. Without the variable it fails when a committed sample has
   drifted from what the engine produces, when a fixture uses a column its FetchXML does not select,
   or when a child dataset lands under no parent. Put every column on the **first** row of each list:
   `lint-template` checks an `{{#each}}` body against the first item. A generated sample proves the
   template's shape, not that its FetchXML works in a real org — keep the template `draft`.

5. **Write `template.html`** (see §7) against the captured data.

6. **Preview locally** until it looks right:
   ```bash
   npm run preview <new-code>                     # renders sample.json → tools/.preview/<code>.html
   npm run preview <new-code> -- --data sample-credit.json --open
   ```
   A bare code, `<group>/<code>`, and `templates/<group>/<code>` all work — for `preview`,
   `seed` and `capture-sample` alike.

   To iterate against *live* data without waiting for a PDF, use `Output=html` (the Document
   Templates config page exposes this as a preview mode).

7. **Lint it** — this is what catches the mistakes preview hides, because Handlebars renders an
   unresolved binding as an empty string rather than failing:
   ```bash
   npm run lint-template <new-code>
   npm run lint-template -- --all      # the whole catalog
   ```
   It reports three kinds of finding, and the distinction is the point:

   | Kind | Meaning |
   |---|---|
   | `error` | a path in an **output** position (`{{x}}`, or a helper argument) that does not exist |
   | `ok` | a path used only as a **block condition** (`{{#if x}}`) — absence is the question being asked, not a defect |
   | `unknown` | a path inside `{{#each}}` over a collection that is empty in the sample, so it cannot be checked |

   A key that exists but is `null` is fine; only a **missing** key is an error. That matters because
   the enricher deliberately writes nulls (`creditBalanceMessage`), and Dataverse omits empty
   attributes entirely rather than nulling them.

   A **structural** check also runs, and it needs no sample data at all — so it works on a template
   that has never been captured. It cross-references every `{{#each}}` subject against the
   manifest and catches two mistakes that are otherwise invisible: iterating a **child** dataset at
   root scope (where it is always empty), and iterating a dataset the manifest does not declare.

8. **Dry-run the seed, then apply:**
   ```bash
   npm run seed <new-code> -- --env dev --dry-run   # shows planned creates/updates
   npm run seed <new-code> -- --env dev             # applies; run twice → 2nd = "no changes"
   ```

   Both forms **preflight first**: every table and column your datasets reference is checked against
   the target org's metadata. This is the step that catches a column logical name you verified
   against documentation but never against an org — the failure would otherwise surface at render,
   in front of whoever pressed the button.

   A template that fails preflight is **skipped**, not fatal, so a repo containing Field Service
   templates still seeds its other products into an org without Field Service. The run exits `2`
   when anything was skipped, so CI fails rather than reporting success on a partial deployment.

   | Flag | Use it when |
   |---|---|
   | *(none)* | A real deployment org. Failing templates are skipped — don't seed what cannot render. |
   | `--preflight-warn` | A **config-only** org. Problems are reported, nothing is withheld, exit 0. |
   | `--no-preflight` | The metadata read itself is the problem. Skips the check entirely. |

   **A config-only org needs `--preflight-warn`.** If you keep an environment that holds template
   configuration but not the business tables the templates query — a staging or authoring org —
   preflight will fail every one of them and the skipping default withholds the rows that org
   exists to hold. That is the case the flag is for.

9. If the template needs computed values that don't yet exist in the tree, add them to the
   **Enricher** (§8) — do not compute them in the template.

Seeding is **idempotent** and driven by the `sss_code` alternate key: the template row is
upserted, dataset children are matched by `sss_name` (changed → PATCH, new → POST, removed
from the manifest → deleted as orphans). A second run with no local changes writes nothing.

---

## 6. Adding & changing datasets

A dataset is a **FetchXML** query stored as `datasets/<name>.xml` and listed in the manifest.

### Rules
- **`@entityId@` placeholder** — put it as the filter value wherever the query targets the
  record `EntityId` points at. At runtime the DatasetRunner replaces every `@entityId@` with
  the real GUID. Legacy queries used the zero-GUID `{00000000-…-000000000000}`; the converter
  swapped those for `@entityId@`, and any new query must do the same.
  ```xml
  <condition attribute="ts_invoiceid" operator="eq" value="@entityId@" />
  ```
- **Paging is automatic** — 5000-row pages, 50k hard cap; do not add `page`/`count` yourself.
- **Parent linkage** — a child dataset declares `parentDataset` (whose rows it nests under)
  and `parentKeyField` (the child-side key). The TreeBuilder matches the child key to a
  parent attribute (exact, then by last dotted segment, then by prefix). Aliased dotted keys
  like `ts_accountid.accountid` are expanded into nested objects, so
  `parentKeyField: "ts_accountid.accountid"` links a child to the parent's account lookup.
- **Alias the child's foreign key to the parent's primary-id name.** This is the single most
  common way a new template goes silently wrong. `ResolveParentSideKey` matches exact name, then
  last dotted segment, then prefix — so a child whose FK is named differently from the parent's PK
  (`msdyn_workorderservice.msdyn_workorder` vs `msdyn_workorderid`; `email.regardingobjectid` vs
  `incidentid`) resolves to nothing, and **every child row attaches to every parent row**. The
  document renders, looks plausible, and is wrong. Alias it in the child query:
  ```xml
  <attribute name="msdyn_workorder" alias="msdyn_workorderid" />
  ```
  Then set `parentKeyField` to the alias. All three D365 product sets (Field Service, Customer
  Service, Project Operations) needed this on nearly every child dataset.
- **A child with no lookup to its parent becomes a second root.** Where no direct FK exists —
  `msdyn_project` off an `invoice`/`quote`/`salesorder` header — declare it as another root
  (`parentDataset: null`) with `<fetch distinct="true">` and an inner `link-entity` back to
  `@entityId@`, rather than inventing a parent key. See `po-project-invoice`.
- **Keep queries logic-light** — select the columns the template/enricher need; don't try to
  do sums or grouping in FetchXML that the Enricher/Handlebars helpers already do.

### To add a dataset to a template
1. Add `datasets/<name>.xml`.
2. Add an entry to `manifest.json` → `datasets[]` with `name`, `order`, `parentDataset`,
   `parentKeyField`, `fetchXmlFile`. Ensure roots have lower `order` than their children.
3. `npm run preview …` (update `sample.json` to include the new dataset's rows) → `npm run seed … --dry-run` → seed.

### To change a dataset
Edit the `.xml`. On the next seed, the changed FetchXML is PATCHed onto the existing
`sss_templatedataset` row (matched by `sss_name`). Renaming a dataset = delete-old +
create-new (the old name becomes an orphan and is removed) — update every `parentDataset`
reference and the `template.html` that iterates it.

---

## 7. Editing the HTML template

`template.html` is a **Handlebars** document rendered by
`src/SssDocGen.Api/Services/HandlebarsRenderer.cs`. The local `preview` tool mirrors those
helpers exactly (`tools/preview.mjs`), so what you see in preview is what the API renders.

### The data available to the template
The root context is the tree: the **root dataset name** (e.g. `ts_invoice`) is an array of
rows, plus everything the Enricher added. Inside `{{#each ts_invoice}}` each row also carries
its nested child datasets and the enrichment fields:

| Path | Source | Example |
|---|---|---|
| `{{#each ts_invoice}}` | root dataset rows | one document per invoice |
| `account`, `openinvoices`, `openchecks`, … | nested child datasets | `{{#each account}}` |
| `billName`, `billAddress[]`, `clientNumber` | Enricher (bill-to resolution) | `{{billName}}` |
| `totals.outstanding` / `.unappliedPayments` / `.amountDue` | Enricher | `{{currency totals.amountDue}}` |
| `aging.current` / `.over30` / `.over60` / `.over90` / `.over180` / `.outstanding` | Enricher | `{{currency aging.over90}}` |
| `flags.isCreditBalance` | Enricher | `{{#if flags.isCreditBalance}}` |
| `amountDueLabel`, `creditBalanceMessage`, `paymentTermsText` | Enricher (labels) | see §9 |
| `today` (`yyyy-MM-dd`), `todayLong` (`MMMM d, yyyy`) | Enricher (tree root) | `{{../todayLong}}` |

Use `../` to reach the tree root from inside `{{#each}}` (e.g. `{{../todayLong}}`).

Remittance details (online URL, check payee, bank/ABA/acct, phone) come from the `sss_remittance`
table via `{{../remit.*}}`, never from the template. They were briefly hard-coded, back when
nothing in the engine produced them; that shipped one firm's live wire instruction to every tenant
that installed the template, and `npm run lint-literals` now fails the build on any bank detail,
phone number or embedded logo in `templates/`. Seed the table before deploying — a missing row
renders the block blank and emits a warning.

### Handlebars helpers (parity between C# and preview)

| Helper | Behavior |
|---|---|
| `{{currency x}}` | en-US `$#,##0.00`; negatives in parentheses; null/unparsable → `$0.00`. With a culture: that culture's layout and symbol (`1.234,56 €`) |
| `{{currency x symbol}}` | same layout with the record's own symbol, e.g. `{{currency amount txcurrency.symbol}}`; blank or unresolved symbol falls back to `$` (or, with a culture, to the culture's symbol). The symbol passed in always wins |
| `{{dataUri x}}` / `{{dataUri x "image/jpeg"}}` | byte[], base64 string or existing `data:` URI → a `data:` URI for `<img src>`; `""` when absent or not an allowed image type |
| `{{number x}}` / `{{number x 2}}` | thousands separators; default up to 2 decimals with trailing zeros trimmed; `x 2` fixes 2 decimals; unparsable → `""`. Culture-aware |
| `{{formatDate x "M/d/yyyy"}}` | .NET-style date tokens; default `M/d/yyyy` (with a culture: its short date, `17/11/2026`); bad input → `""` |
| `… culture="de-DE"` | on `currency` / `number` / `formatDate`: overrides the template culture for that one call |
| `{{rfReference number}}` / `… group=true` | ISO 11649 creditor reference (`RF46FT20260042` / `RF46 FT20 2600 42`) from a document number, for `epcQr reference=`; `""` and a warning when it cannot be built whole |
| `{{epcQr name iban amount currency text=… }}` | EPC069-12 SEPA credit-transfer QR as a `data:` URI; `""` **and a warning** when any input fails validation. See [Payment QR](#sepa-payment-qr-epcqr) |
| `{{markdown x}}` | Markdown → HTML, written **unescaped** (a double-stash on purpose). Markup in the source is escaped, so a value cannot inject tags of its own; empty or absent → `""` |
| `{{sum array "prop.path"}}` | decimal sum over a dotted path |
| `{{max array "prop.path"}}` | largest value under a dotted path; `0` when the list holds no numbers (the true maximum even when every value is negative) |
| `{{pct value max}}` | `value` as a percentage of `max`, `"0"`..`"100"`, 2 dp with trailing zeros trimmed; clamped, and `"0"` when `max` is zero or less |
| `{{qr text}}` | an SVG QR code as a `data:` URI for `<img src>`; `""` when there is nothing to encode |
| `{{#groupBy array "prop.path"}}` | iterates groups with context `{ key, items }` |
| `{{#if (eq a b)}}` / `ne` / `gt` / `gte` / `lt` | numeric compare when both parse as numbers, else string |

**Markdown.** `{{markdown description}}` is how a user-editable column becomes formatted content
in a document — headings, bullets, bold, links. `psa-hours` binds the invoice `description` this
way, and only when that field is non-empty.

*It is a double-stash on purpose.* The helper writes a safe string, so the tags it produces are
not escaped again. The value is still untrusted: the API runs Markdig with `DisableHtml` (raw
HTML comes out as text, and `javascript:` / `data:` / `vbscript:` links are stripped), and
`tools/preview.mjs` escapes HTML first and then renders a smaller subset (headings, bold, italic,
code, lists, links, paragraphs). Writing `{{{description}}}` would inject the field verbatim. A
Dataverse text column does end up holding whole HTML documents, `<style>` included, which then
restyle the page around them. Bind the column through this helper.

*A single newline is a line break.* The column is a textarea. The API turns soft breaks into
hard ones, and the preview joins lines in a paragraph with `<br>`.

*The template owns the type scale.* The field supplies structure; the template's CSS decides
what that structure looks like (`.delivered` in `templates/unit4-psa/psa-hours/template.html`).
Preview and the API agree on **bold** and lists. They are not byte-identical — do not diff the
two HTML strings.

**Images.** `{{dataUri}}` inlines an image that is already in the tree; nothing fetches a file or
image column, so the dataset must select the column that holds it. It is deliberately strict,
because the output lands inside `src="…"`: the MIME type must be in the image whitelist
(`png`, `jpeg`, `gif`, `webp`, `bmp`, `svg+xml`) and the payload must be base64. Anything else
renders `""`, so guard the tag with `{{#if}}` and let the template fall back rather than showing a
broken image.

```handlebars
{{#if signature}}<img class="signature" src="{{signature}}" alt="Customer signature">{{/if}}
```

**Charts.** There is no chart library and there cannot be one: the renderer runs with JavaScript
disabled and aborts every request the page makes off-document (`PdfRenderer.cs`), so Chart.js, a
CDN `<script>` and a remote image are all dead ends. Charts are drawn instead with plain CSS and
**inline SVG**, which need neither — `PrintBackground=true` and `print-color-adjust: exact` mean
backgrounds, gradients and fills all survive into the PDF.

What `{{pct}}` adds is the arithmetic. Handlebars has none, so before it a template could only
draw a bar for a field that already *was* a percentage — which is why the one chart in
`templates/` is bound to `msdyn_progress`. Scale any measure against the largest row instead:

```handlebars
{{#each msdyn_actual}}
  <tr>
    <td>{{[msdyn_transactionclassification@formatted]}}</td>
    <td class="bar-cell">
      <span class="bar"><i style="width:{{pct msdyn_amount (max ../msdyn_actual "msdyn_amount")}}%"></i></span>
    </td>
    <td class="num">{{currency msdyn_amount}}</td>
  </tr>
{{/each}}
```

```css
.bar   { display: inline-block; width: 90pt; height: 6pt; background: var(--brand-rule); }
.bar > i { display: block; height: 6pt; background: var(--brand-primary); }
```

For **vertical columns**, keep it in CSS rather than reaching for SVG — flex bottom-alignment
turns the same percentage into a height and needs no coordinates at all:

```handlebars
<div class="cols">
  {{#each months}}<div class="col"><i style="height:{{pct revenue (max ../months "revenue")}}%"></i>
    <span>{{label}}</span></div>{{/each}}
</div>
```

```css
.cols   { display: flex; align-items: flex-end; gap: 8pt; height: 70pt; }
.col    { flex: 1; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; }
.col > i { display: block; width: 100%; background: var(--brand-primary); }
```

### Culture (EU formatting)

A template's **culture** — `"culture": "pt-PT"` in `manifest.json`, seeded to the `sss_culture`
column — sets the layout of the three formatting helpers and of the enricher's `todayLong`:

| | no culture (default) | `pt-PT` | `de-DE` | `en-GB` |
|---|---|---|---|---|
| `{{currency 1234.56 "€"}}` | `€1,234.56` | `1.234,56 €` | `1.234,56 €` | `€1,234.56` |
| `{{currency -1234.56 "€"}}` | `(€1,234.56)` | `-1.234,56 €` | `-1.234,56 €` | `-€1,234.56` |
| `{{number 1234.5}}` | `1,234.5` | `1.234,5` | `1.234,5` | `1,234.5` |
| `{{formatDate d}}` | `11/17/2026` | `17/11/2026` | `17.11.2026` | `17/11/2026` |
| `{{todayLong}}` | `November 17, 2026` | `17 de novembro de 2026` | `17. November 2026` | `17 November 2026` |

Rules worth knowing:

- **No culture is not en-US.** A template without one renders the historical layout byte-for-byte
  — accounting parentheses, `M/d/yyyy` — which every live practice-pro and unit4 template relies
  on. Setting `"culture": "en-US"` asks for ICU's en-US, which writes negatives as `-$1.00`.
- **The symbol you pass wins.** The culture decides *where* the symbol goes and which separators
  are used; the record's `transactioncurrency` decides *which* symbol. A pt-PT template rendering a
  USD invoice prints `1.234,56 $`, not `€`. In a template with a culture, `lint-template` rejects a
  `{{currency}}` without a symbol argument for exactly that reason.
- **pt-PT groups thousands with a dot** (`1.234,56 €`). That is a deliberate override (owner
  decision, 2026-11-17): CLDR/ICU ship a no-break space for pt-PT. The override table is
  `TemplateCulture.GroupSeparatorOverrides`, mirrored in `tools/preview.mjs`; every other culture is
  ICU's data unchanged (fr-FR keeps its narrow no-break space). The space before `€` is an ordinary
  space, so keep money cells `white-space: nowrap`.
- **Explicit date formats keep their token order.** `formatDate d "MMMM d, yyyy"` under pt-PT gives
  `novembro 17, 2026`. Write the culture's own pattern (`"d 'de' MMMM 'de' yyyy"`) or use the default.
  `lint-template` rejects a month-before-day format where the effective culture (template, or
  `culture=` on the call) writes the day first; ISO `yyyy-MM-dd` and en-US templates are untouched.
- **Per call:** `{{currency x sym culture="de-DE"}}` overrides the template culture for one value.
- **Unknown names** (`pt_PT`, `xx-YY`, or a neutral `pt`) fall back to the default layout and add a
  warning to the response; `lint-template` reports them as errors before they ship.
- **Not localised:** `{{pct}}` (it is a CSS width and must keep a `.`), `{{today}}` (ISO, feeds file
  names), the input data (Dataverse values stay invariant — the culture changes output only),
  `*@formatted` values (Dataverse formats those itself, in the application user's settings), and the
  text enrichers write in languages without an entry in `EnricherText` (see §9b — Portuguese has
  one; others print the English). Template text is in whatever language you write it — culture is
  formatting, not translation.
- The file-name pattern renders under the same culture.

**The culture data ships with the app.** ICU — the library and CLDR data behind every culture's
separators, patterns and month names — is app-local: `src/SssDocGen.Api/AppLocalIcu.props` pins
`Microsoft.ICU.ICU4C.Runtime` (72.1.0.3) and switches .NET to it, for the API and the test project
alike. Before that, output came from the host's libicu, and hosts disagreed: the CI runner printed
en-GB's long date as "Monday, 5 January 2026", the API image (ICU 74) as "Monday 5 January 2026", so
bumping the image digest could change a document with no code change. Now the dev box, CI and
production format identically, and changing ICU is a deliberate edit to that file which
`RenderGoldenTests` turns into a reviewable diff. Against the image's ICU 74 the switch changed one
thing in the whole golden matrix and every template: en-GB's standard long date (`"D"`) gains the
comma. The image is published `-r linux-x64`, so only that platform's ~38 MB of ICU binaries ship;
the package has no macOS build, so the switch is off when building on a Mac (that box then uses its
system ICU). `CultureFormattingTests` asserts the process really mapped the app-local libraries,
and its pt-PT expectations fail outright under invariant globalization.

**Demo:** `templates/d365-sales/sales-invoice-pt` is `sales-invoice` with Portuguese labels, A4,
`"culture": "pt-PT"` and a SEPA payment slip beside the totals. `sales-quote-pt` and
`sales-order-confirmation-pt` are the same treatment of the quote and the order confirmation.
`npm run preview <code>` renders each from its synthetic `sample.json`;
[`images/sales-invoice-pt-preview.png`](images/sales-invoice-pt-preview.png) is the invoice as the
real PDF prints it (rasterised from Chromium's output, not a screen capture — a screen capture once
hid that the slip had spilled onto a second page). `npm run preview <code> -- --culture de-DE`
renders any template under another culture without editing its manifest.

### SEPA payment QR (`{{epcQr}}`)

`{{epcQr name iban amount currency}}` draws the European Payments Council "SEPA credit transfer"
QR (EPC069-12, also sold as GiroCode) that banking apps across the euro area scan to prefill a
transfer. Optional hash arguments: `text=` (unstructured remittance text, ≤ 140), `reference=`
(a structured ISO 11649 `RF…` creditor reference — one or the other, not both) and `bic=`.

**Prefer `reference=` built with `{{rfReference}}`.** A structured reference is what the
beneficiary's bank matches the transfer to the invoice on; free text arrives as whatever the
payer's app passed along. `rfReference` turns the document number into one — its letters and
digits, upper-cased, behind `RF` and two check digits — and refuses (`""` + a warning) when the
number has no letters or digits or more than 21 of them, rather than truncating it into a reference
that could match another document. Use the same call on the page and in the QR, so they agree:

```handlebars
<img class="qr" src="{{epcQr ../remit.checkPayee ../remit.acct totalamount txcurrency.code reference=(rfReference invoicenumber)}}">
<div>Referência de pagamento: {{rfReference invoicenumber group=true}}</div>   <!-- RF46 FT20 2600 42 -->
```

```handlebars
{{#if ../remit.acct}}
<div class="pay">
  <img class="qr" src="{{epcQr ../remit.checkPayee ../remit.acct totalamount txcurrency.code reference=(rfReference invoicenumber)}}"
       alt="Pagar com a app do banco">
  <div>IBAN {{../remit.acct}} · Referência {{invoicenumber}}</div>
</div>
{{/if}}
```

```css
.pay .qr { width: 30mm; height: 30mm; }
.pay img[src=""] { display: none; }   /* refused input renders "" — hide it, don't draw a broken image */
```

**It validates everything and refuses rather than guesses**, because a payment code that pays the
wrong account or amount is worse than no code. On any failure it renders `""` and adds one warning
to the response (`Payment QR (EPC/SEPA) omitted: …`, the IBAN masked to `PT…0155`):

- **IBAN** — spaces removed, upper-cased; must be from a SEPA-scheme country, have that country's
  length, and pass its ISO 7064 mod-97 check digits.
- **currency** — required, and must be `EUR`: the format has no other. Pass the record's
  `txcurrency.code`, so a USD invoice gets no code instead of a euro one.
- **amount** — 0.01 to 999 999 999.99 and **at most 2 decimals; never rounded** (Dataverse's
  `12.3400` is fine, `12.3450` is refused). Always written with a `.` decimal, whatever the culture.
- **name** ≤ 70 characters, **text** ≤ 140, no line breaks or control characters in either (a line
  break would shift every later field); **BIC** 8 or 11 characters when given; `reference` must pass
  the `RF` checksum; whole payload ≤ 331 bytes.

The symbol is version 002 (BIC optional), UTF-8, error correction **exactly M** (unlike `{{qr}}`,
which lets the encoder raise it), version ≤ 13 — as EPC069-12 specifies. `EpcPaymentQrTests` decode the
image and check the level.

Where the beneficiary and IBAN come from is the template's choice. The demo uses the org's
`sss_remittance` row: `sss_checkpayee` as the beneficiary and `sss_acct` holding the IBAN. That is
the convention for EU clients (owner decision, 2026-11-17): `sss_acct` holds the IBAN, and no
separate IBAN/BIC columns are planned. Pass `bic=` from the template when a client needs it.

Inline `<svg>` is for the shapes you author yourself — an axis, a plotted line, a rotated label,
a stamp — because SVG *x* positions need multiplication and `{{pct}}` is the only arithmetic
there is. A `viewBox="0 0 W 100"` makes the percentage a usable height directly, provided the
bars grow from a `<g transform="translate(0,100) scale(1,-1)">` group so nothing has to subtract
from 100. For a pie or donut, CSS `conic-gradient` needs no helper at all.

**QR codes.** `{{qr text}}` encodes any string as an SVG QR code and returns it as a `data:` URI.
The obvious use is the remittance payment page, which the `sss_remittance` row already carries:

```handlebars
{{#if ../remit.onlineUrl}}
  <img class="qr" src="{{qr ../remit.onlineUrl}}" alt="Scan to pay online">
{{/if}}
```

```css
.qr { width: 32mm; height: 32mm; }   /* the SVG has a viewBox and no intrinsic size */
```

Guard it with `{{#if}}` like `{{dataUri}}`: an unconfigured URL renders `""`, and so does a payload
too long to encode (roughly 2,300 bytes), because an invoice without its payment code beats an
invoice that failed to generate. The four-module quiet zone is inside the image — do not crop it,
and do not rely on CSS padding instead, because a border or a coloured panel can sit against the
`<img>` and stop a reader locking on.

Two things worth knowing before this is pointed at something regulated:

- The **preview's QR is not pixel-identical to the PDF's.** Both encode the same text at the same
  version and size, but the two encoders pick different mask patterns, so the modules land
  differently. Both scan to the same string; don't diff the images.
- **ECC level M is a minimum, not an exact level** — the encoder raises it when a larger level fits
  without growing the symbol. Free redundancy for a payment URL, but the Portuguese AT invoice QR
  specification pins M exactly, so that case would need a different encoder call.

And on that: **`{{qr}}` draws a QR, it does not compose one.** The AT invoice code
([Portaria 195/2020](https://info.portaldasfinancas.gov.pt/pt/destaques/Paginas/Codigo_QR_20201029.aspx))
requires field `Q`, four characters of the SAF-T signature hash, and field `R`, the software
certificate number the AT issues to a certified billing program. DocGen is a renderer and is
neither, so the payload has to arrive already built by whatever system is the certified issuer;
this helper turns it into an image and nothing more.

Two things to know. `{{pct}}` **clamps to 0–100**, because the output is a CSS width and 137%
is a broken layout while a negative width is invalid CSS Chromium drops entirely — so state
over-budget explicitly (`{{#if (gt actual planned)}}` to colour the bar red) rather than
expecting the width to show it. And `{{max}}`, not `{{sum}}`, is normally the scale: a column of
bars measured against their total is a stacked bar chart, not a bar chart.

Numeric array indexing works in the C# renderer as `{{items.0.name}}`; the preview tool
normalizes that to the handlebars-js form automatically, so **write for the C# renderer**
(`ts_invoice.0.ts_accountid.name`).

Branding (colors, fonts, logo wordmark) lives in the single `:root { --brand-* }` block at the
top of `template.html` — edit those tokens, not scattered hex.

**Fonts.** A `font-family` the container image does not have is not an error anywhere: Chromium
walks the stack in silence and the document renders in whatever it lands on. Every template here
names `"Lato", "Helvetica Neue", Arial, "Liberation Sans"` and, until `fonts-lato` was added to
the image, every one of them was quietly rendering in Liberation Sans. Installed families are:

| Family | Package | Notes |
|---|---|---|
| Lato | `fonts-lato` | the brand face the `--font-brand` token names |
| Liberation Sans / Serif / Mono | `fonts-liberation` | metric-compatible substitutes for Arial / Times / Courier |
| DejaVu Sans / Serif / Mono | `fonts-dejavu-core` | wide glyph coverage; the fallback for symbols and diacritics |

To use anything else, add its package to `src/SssDocGen.Api/Dockerfile` and this table — nothing
is downloaded at render time, and `DocumentedLimitsTests` fails if the two lists disagree. A
webfont can also be embedded directly in the template as a base64 `@font-face` `src`, which needs
no image change but adds its weight to every generated PDF.

### Print pagination (multi-page documents)

The final step is Chromium printing the HTML to PDF (`PdfRenderer.cs`, `PreferCSSPageSize=true`,
so the template's `@page` owns size + margins). Any template whose rows can spill onto a second
page needs explicit page-break rules — **don't rely on the browser's defaults**, which vary by
Chromium version and by the data. The classic failures are a **line row splitting** across the
boundary and a **totals/summary block being torn** (e.g. `Subtotal`/`Tax` on one page, `Total
Due` orphaned at the top of the next). Guard against both:

```css
/* repeat the table header on every page */
table.lines thead      { display: table-header-group; }
/* never split a row across a page break */
table.lines tbody tr   { break-inside: avoid; }
/* keep a totals / summary / footer block whole (moves as a unit to the next page) */
.totals, .footer       { break-inside: avoid; }
```

Other useful primitives: `break-before: page` / `break-after: page` to force a break (the
statement templates use `.page-break { break-before: page }` between invoices), and
`break-inside: avoid` on any block (a remittance panel, a signature box) that must never be
split. **Verify with real data volumes** — render a record with enough rows to cross a page
boundary and check the seam, not just a one-page sample. (`psa-invoice` carries exactly these
rules for its lines table, totals, and footer.)

### Running header / footer, and "Page 3 of 7"

Chromium implements neither the CSS `@page` margin boxes nor `counter(page)`, so a page number
is unreachable from the stylesheet. It offers exactly one route — a header and footer HTML
fragment it draws in the page margins — and a template opts into it by declaring either block:

```handlebars
<template id="pdf-footer">
  <div style="font-size:8pt;font-family:Arial,sans-serif;color:#666;width:100%;padding:0 0.6in">
    <span style="float:left">Invoice {{invoice.0.invoicenumber}}</span>
    <span style="float:right">Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
  </div>
</template>
```

`<template id="pdf-header">` is the same thing at the top. Put either anywhere in the body:
`<template>` contents are inert, so the block never renders as part of the document, and
Handlebars has already filled in the data by the time `PdfRenderer` lifts it out — which is how
the footer above can name its own invoice. Declare neither and nothing changes.

Chromium renders these in an **isolated context**, and the surprises all follow from that:

- **The document's CSS is not visible** — no `--brand-*` custom properties, no classes. Inline
  every style, including `font-family`, which otherwise falls back to a serif.
- **An unstyled block draws at font-size zero**, i.e. invisibly. Always set `font-size`.
- **`pageNumber` and `totalPages` are filled in by Chromium** wherever those class names appear.
- **Remote subresources are never fetched** — not blocked, not attempted. An image must be a
  `data:` URI; inline `<svg>` works.
- **The block draws in the `@page` margin**, so leave room for it: a footer wants roughly
  `0.75in`–`0.8in` of bottom margin, against the `0.6in` most templates use.

### Describing a layout change in plain language

You don't have to write Handlebars yourself. Templates are edited by handing a **clear
request** to whoever (or whatever — a developer or an AI assistant) edits `template.html`. A
good request names three things:

1. **Which template** — the `code` (e.g. `psa-invoice`).
2. **Where** — the section or columns ("the lines table", "the Bill To heading", "the totals box").
3. **What** — the change, and *what data to show*. If the data isn't already in the template's
   datasets, it can't appear — say so and it becomes a dataset change first (§6).

Well-formed requests, and what each one changes under the hood:

| What you say | What changes |
|---|---|
| "On `psa-invoice`, rename the **Bill To** heading to **Client**." | Static label text in `template.html` (§9a) |
| "Add a **Tax** column to the lines table, after Amount." | New `<th>` + `<td>` cell; the field must exist on the line rows (else add it to `datasets/lines.xml`, §6) |
| "Show **quantities with no decimals**." | `{{number quantity}}` → `{{number quantity 0}}` |
| "Show the invoice date as **2026-07-23**, not Jul 23, 2026." | `{{formatDate createdon "MMM d, yyyy"}}` → `"yyyy-MM-dd"` |
| "Only show the **Project** box when there's a project number." | Wrap it in `{{#if project.number}} … {{/if}}` |
| "Sort the lines **newest first**." | This is a **dataset** change — the `<order>` in `datasets/lines.xml`, not the template |
| "Make the accent color **navy**." | The `--brand-*` tokens in the `:root` block (§7) |
| "**Group** lines with the same project item and unit price into one row, summing quantity and amount." | Group + sub-total in the lines loop — worked below |

Requests that need data the datasets don't return (a new column, a different grouping key, a
value from another table) are a **dataset change first** (§6), then a template change. If you
ask for a field that isn't there, the safe outcome is an empty cell — so name the source.

### Worked example — group invoice lines (`psa-invoice`)

**The request:** *"On the `psa-invoice` template, group all invoice lines that share the same
project item **and** the same unit price into a single row. Show the summed quantity and the
summed amount for each group; keep the unit price."*

**First, the data must support it.** Grouping by "project item" only works if each line row
carries that value. Today `datasets/lines.xml` selects `productdescription`, `quantity`,
`priceperunit`, `extendedamount` — there is **no project-item column**, so add it to the
FetchXML first (a §6 dataset change), e.g. `<attribute name="ts_projectitem" />` (use your
org's real schema name). If "same project item" is effectively "same description", you can skip
this and group by `productdescription`, which is already present.

**Then the template.** The `groupBy` helper groups by **one** key, so group by project item,
then by unit price *inside* it; `sum` totals each innermost group. Replace the lines loop:

```handlebars
<!-- BEFORE: one row per line -->
{{#each lines}}
<tr>
  <td>{{#if productdescription}}{{productdescription}}{{else}}&mdash;{{/if}}</td>
  <td class="num">{{number quantity}}</td>
  <td class="num">{{currency priceperunit}}</td>
  <td class="num">{{currency extendedamount}}</td>
</tr>
{{/each}}
```

```handlebars
<!-- AFTER: one row per (project item, unit price) group -->
{{#groupBy lines "ts_projectitem"}}
  {{#groupBy items "priceperunit"}}
  <tr>
    <td>{{#if items.0.productdescription}}{{items.0.productdescription}}{{else}}&mdash;{{/if}}</td>
    <td class="num">{{number (sum items "quantity")}}</td>
    <td class="num">{{currency key}}</td>
    <td class="num">{{currency (sum items "extendedamount")}}</td>
  </tr>
  {{/groupBy}}
{{/groupBy}}
```

- The **inner** `key` is the shared `priceperunit`; `items` are all lines with that project
  item *and* price. `{{sum items "quantity"}}` and `{{sum items "extendedamount"}}` add them up.
- Swap `ts_projectitem` for the real project-item field (or `productdescription` if grouping by
  description). `{{number (sum …)}}` / `{{currency (sum …)}}` are subexpressions — helpers
  feeding helpers.
- The **totals box is unaffected** — `totallineitemamount`/`totaltax`/`totalamount` are
  invoice-level fields, so regrouping the display rows doesn't change the invoice total.

> **This doesn't break the "logic lives in the Enricher" rule.** `groupBy`/`sum` here are
> *presentation-layer regrouping* — collapsing already-correct rows for display, while the
> authoritative figures (the invoice total, tax) stay pre-computed in the data and are merely
> rendered. That's the boundary: **cosmetic** roll-ups of existing rows are fine in a template.
> Anything **business-critical** — a subtotal that drives a payment, a tax calculation, a value
> presented as authoritative, or grouping by a rule that could change — belongs in the
> **Enricher** (§8) or the **dataset**, with the template rendering the pre-shaped rows/values.
> If the document's *correctness* would depend on the template's arithmetic, move it out of the
> template.

Preview it before seeding (`psa-invoice` needs a `sample.json` first — capture one with
`npm run capture-sample psa-invoice -- --entity-id <guid> --env dev`, which already includes the
enrichment fields), then `npm run seed psa-invoice -- --env dev`.

---

## 8. Enrichment — computed values & business logic

All derived numbers, addresses, and labels are computed in
`src/SssDocGen.Api/Services/Enricher.cs` (`StatementEnricher`) so templates stay logic-light.
An enricher applies to a template based on its **code**: `StatementEnricher.AppliesTo` returns
true when the code contains `"statement"`. It computes, per invoice row: `totals`, `flags`,
`amountDueLabel`, `creditBalanceMessage`, `paymentTermsText`, `billName`, `billAddress`,
`clientNumber`, and the six `aging` buckets — plus `today`/`todayLong` at the tree root.

**When to touch the Enricher:** any time a template needs a value that isn't a raw dataset
column — a sum, a formatted address, a conditional label, a bucket. Add it here, cover it with
a test (`dotnet test`), and reference it from the template. Register new enricher classes in
DI (`Program.cs`, `AddSingleton<IEnricher, …>`); the `EnricherRegistry` resolves all that
`AppliesTo(code)` for a given template.

---

## 9. Changing labels

"Labels" come in three flavors — know which one you're editing:

### a) Static text baked into `template.html`
Section headings, column headers, banners, footer text ("STATEMENT OF ACCOUNT", "ACCOUNT
SUMMARY", "Invoice Detail", "Aging Summary", "Thank you for your business!", table `<th>`s,
etc.) are literal HTML in `template.html`. To change one, edit the text in the file,
`npm run preview` to check, then `npm run seed`. These are per-template.

### b) Dynamic labels computed by the Enricher
Some labels change with the data and are therefore fields, not literals:

| Field | Values / logic (in `Enricher.cs`) |
|---|---|
| `amountDueLabel` | `"CREDIT BALANCE"` when the account is in credit, else `"NET AMOUNT DUE"` |
| `creditBalanceMessage` | the credit-balance sentence when in credit, else `null` (template guards with `{{#if}}`) |
| `paymentTermsText` | `"upon receipt"` when terms = 0 days, else `"within N days"` |

**In the template's language.** These strings, and the case chronology's activity kinds
(`Email`, `Phone call`), come from `EnricherText` (`src/SssDocGen.Api/Services/EnricherText.cs`),
chosen by the language of the template culture (`sss_culture`). No culture, or a language without
an entry, gives the English above exactly as it has always printed. Entries exist for Portuguese,
Spanish, French, German, Italian and Dutch (any region: `pt-BR`, `de-AT`, `nl-BE` share their
language's entry). **Only Portuguese has been read by a native speaker**; have the others read on a
rendered statement before a client in that language sees one. Portuguese:

| Field | English | Portuguese |
|---|---|---|
| `amountDueLabel` | `NET AMOUNT DUE` / `CREDIT BALANCE` | `VALOR LÍQUIDO A PAGAR` / `SALDO CREDOR` |
| `creditBalanceMessage` | Your account reflects a credit balance. No payment is required at this time. | A sua conta apresenta um saldo credor. Não é necessário efetuar qualquer pagamento de momento. |
| `paymentTermsText` | `upon receipt` / `within 30 days` (frame: "Payment is due …") | `a pronto` / `a 30 dias` / `a 1 dia` (frame: "Pagamento …") |
| chronology `kind` | `Email` / `Phone call` | `Email` / `Chamada telefónica` |

Each language's `paymentTermsText` completes its own frame — `Pago …` (es), `Paiement …` (fr),
`Zahlbar …` (de), `Pagamento …` (it), `Betaling …` (nl): "Pago a 30 días", "Paiement à réception",
"Zahlbar innerhalb von 30 Tagen", "Pagamento a vista", "Betaling binnen 30 dagen".

To change the wording, or add a language, edit `EnricherText` (one record per language), update
`EnricherTextTests`, `dotnet test`, and redeploy the API. Changing them in the template is not
possible — they're supplied by the engine.

### c) Bilingual UI labels on the config page
Field labels, buttons, and headings on the **Document Templates** generative page are EN/PT
strings in `genpages/docgen-template-config/docgen-template-config.tsx`. Edit them there and
redeploy the page per [`../genpages/docgen-template-config/README.md`](../genpages/docgen-template-config/README.md).
These affect the maker UI only, not the generated documents.

---

## 10. Shipping changes to an environment

1. Make and preview changes locally (`preview`, `dotnet test`).
2. **Engine first when the template calls a new or changed helper, Enricher, or API.** Deploy
   the new container image before seeding. Handlebars.Net throws `HandlebarsRuntimeException`
   on an unresolved helper. Seeding `psa-hours` (it binds `{{markdown description}}`) against an
   image that does not register `markdown` fails every generation of that template. A config-only
   change, with no new helper, skips this step. The helper is already in the API on current
   `main`; this order still applies to any environment whose running image predates it.
3. **Then seed** template/dataset config: `npm run seed <code> -- --env dev` (dry-run first;
   run twice to confirm idempotency). Repeat for `tst`, then `prd`.
4. **Never** hand-edit template rows in production except as a hotfix, and **commit the fix
   back** to source so the next seed doesn't overwrite it.

A merged/finished template row in prod is authoritative only until the next seed — the repo
is the source of truth.

---

## 11. Troubleshooting & gotchas

| Symptom | Likely cause / fix |
|---|---|
| `404 Template not found` | `Code` doesn't match any `sss_code`; seed the template, check the folder name |
| `HandlebarsRuntimeException` / unknown helper | The template was seeded before the image that registers the helper. Deploy the image, then seed. For `psa-hours`, that helper is `markdown` |
| `preview: Template not found` | The code doesn't match any `templates/**/manifest.json`. A bare code, `<group>/<code>` and `templates/<group>/<code>` are all accepted |
| Preview looks right, PDF is empty/odd | Enrichment fields missing at runtime, or a helper edge case — confirm the field is produced by the Enricher for this `code` (`AppliesTo`) |
| Child rows attach to *every* parent | `parentKeyField` didn't resolve — check the child key exists on the parent dataset. The API logs a warning for this; see the container logs in Log Analytics |
| Seed reports unexpected deletes | A dataset was removed/renamed in the manifest → its old row is an orphan; intended renames are fine |
| First request slow (~10-20 s) | Cold start — the container scales to zero by design |
| Template returns 404 but exists | It is **deactivated**. The API only serves active rows, matching what the command-bar button already showed |
| Document renders but looks wrong | Check `Warnings` in the response before the template — a truncated dataset or an unresolved parent key produces plausible, wrong output |
| `RenderGoldenTests` fails with **ENGINE CHANGE** | A template and its sample are byte-for-byte unchanged, yet render differently: a renderer, helper or culture-data change moved what a document prints. Find the cause before regenerating — see below |
| `RenderGoldenTests` fails with "a template or sample changed" | Expected after editing a `template.html` or `sample*.json`: `npm run preview <code>`, check it, then `SLDOCGEN_WRITE_GOLDEN=1 dotnet test --filter RenderGoldenTests` and commit `tests/SssDocGen.Tests/Golden/` |
| `500 invalid parent` on the annotation | `targetEntity` must have notes (annotations) enabled and the app user needs Create-on-Note |

**Golden snapshots (`tests/SssDocGen.Tests/Golden/`).** `RenderGoldenTests` pins what the engine
prints, because a successful render with a wrong value is the failure nothing else catches:

- `helper-matrix.txt` — `currency` / `number` / `formatDate` / `pct` over a fixed grid of values,
  symbols, formats and cultures, one call per line. The `(none)` block is the historical en-US layout
  the live templates use; it was checked line for line against the engine before template cultures
  existed. A change here shows in review as exactly which outputs moved.
- `templates.txt` — every `template.html` rendered under its manifest culture against an empty tree
  and each committed sample, stored as hashes of output **and inputs**. That is what lets the test
  say *engine change* (inputs same, output different) apart from *template edited* (inputs changed).

Regenerating is a claim that every changed line is intended.

---

## Quick reference

```bash
# Preview a template locally (bare code, group/code or templates/group/code; sample.json by default)
npm run preview account-statement-openchecks
npm run preview account-statement-openchecks -- --data sample-credit.json --open
# Render under another culture without editing the manifest (writes <code>.<culture>.html; "none" = no culture)
npm run preview sales-invoice-pt -- --culture de-DE

# Check a template's bindings against its sample data (-- --all for the whole catalog)
npm run lint-template account-statement-openchecks

# Capture sample data (ENRICHED tree via Output=data; no writes; synthetic-data envs only)
npm run capture-sample account-statement-openchecks -- --entity-id <guid> --env dev

# Generate sample.json from flat fixture rows through the real engine (no org needed)
SLDOCGEN_WRITE_SAMPLES=1 dotnet test --filter SampleFixtureTests

# Re-take the render golden snapshots after an intended template / helper change
SLDOCGEN_WRITE_GOLDEN=1 dotnet test --filter RenderGoldenTests

# Add the Generate Document button to every table an active template targets (dry-run first)
npm run register-commands -- --env dev --dry-run

# Seed config to Dataverse (idempotent; dry-run first) — bare code OK, or --all
npm run seed account-statement-openchecks -- --env dev --dry-run
npm run seed account-statement-openchecks -- --env dev
npm run seed -- --all --env dev

# Build & test the engine
dotnet build sss-docgen.sln && dotnet test
```
