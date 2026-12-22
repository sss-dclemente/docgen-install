# Bulk and scheduled generation

Generate one document per record for a whole set of records, for example month-end statements for
every account in a view. It works as a **Power Automate pattern**, not as an engine feature. A cloud
flow calls `sss_GenerateDocument` once per record, the same call the **Generate** button makes. There
is no queue, no batch endpoint and no cache in the engine. Each document is generated, stored and
reported on its own, so one bad record never stops the rest.

| | |
|---|---|
| **What ships** | `SSSDocGenBulk_managed.zip`, an optional solution that installs on top of `SSSDocGen` |
| **Flows** | *SSS DocGen - Bulk generate (on demand)*: manual trigger. *SSS DocGen - Bulk generate (scheduled)*: monthly recurrence. Both are imported **off**. |
| **Also in it** | 1 connection reference (`sss_DocGenBulkDataverse`) and 6 environment variable definitions (`sss_DocGenBulk*`), with no values |
| **Per record** | `sss_GenerateDocument` with `Attach = true` and an `IdempotencyKey`, then a retry policy and a per-record outcome |
| **Per run** | A `Run_summary` (succeeded / replayed / warnings / severe warnings / failed). The run is marked **Failed** if any record failed or produced a severe warning. |

> **Status: imported and run once, in dev (2026-11-28).** Version 1.0.0.0 imported cleanly into a
> dev environment on top of `SSSDocGen` 1.0.0.12, both flows turned on, and the §8 checklist
> passed on a 6-record set. Throughput (§6) is still an estimate. Run §8 in your own dev
> environment before you rely on it in production.

---

## 1. Prerequisites

1. **SSSDocGen is installed and working.** One document generated from the **Generate** button
   proves the engine, the plugin, the app registration and the template. Do that first. Bulk
   adds nothing that would fix a single-document failure.
2. **`sss_GenerateDocument` has the `IdempotencyKey` request parameter.** Without it, a retried
   record stores a second copy of its document. Each flow checks this before it generates
   anything and stops with `IdempotencyKeyNotInstalled` if the parameter is missing. To check it
   yourself, call `GET {env-url}/api/data/v9.2/customapirequestparameters?$filter=uniquename eq 'IdempotencyKey'&$select=uniquename`.
   It should return at least one row. `SSSDocGen` **1.0.0.11** and later declare it; on an older
   install, upgrade `SSSDocGen` or ask SSS for the schema migration on that environment.
3. **A Power Automate licence that covers premium connectors.** The Dataverse connector is premium.
   A scheduled flow uses its **owner's** licence and request limits. An instant (on-demand) flow uses
   the licence and limits of **whoever runs it**. Either of these covers it:
   - **Power Automate Premium** for that user (40,000 Power Platform requests per 24 h), or
   - a **Power Automate Process** licence assigned to the flow (250,000 per 24 h, per flow).

   A Dynamics 365 Enterprise or Professional licence covers Dataverse in flows only *in the
   context of* that Dynamics 365 app. That is Microsoft's rule, not ours: check it against the
   [Power Automate licensing FAQ](https://learn.microsoft.com/power-platform/admin/power-automate-licensing/faqs).
   A Microsoft 365 or Office 365 seeded licence does **not** cover a premium connector.
4. **The connection's user** is the user DocGen sees as the caller. That user needs:
   - the **SSS DocGen User** role, which grants the custom API's execute privilege;
   - read on the table you generate for, and on every record in the set. This matters whenever
     the deployment's caller check is set to enforce: a record that user cannot read **fails**, it is
     not skipped;
   - read on *System View* (`savedquery`) if you use record set type `view`, and on
     *Custom API Request Parameter* for the check in step 2.

   Use a named service account, not someone's personal login. The run's Dataverse limits are that
   user's limits (§6).

---

## 2. Install

1. Import `SSSDocGenBulk_managed.zip` into the environment, **after** `SSSDocGen`.
2. When the import asks for connections, bind **SSS DocGen Bulk - Dataverse** to a Dataverse
   connection for the user from §1.4. Create the connection first if it does not exist.
3. For the scheduled flow, set the six environment variables (§4). The on-demand flow does not
   read them.
4. Turn on the flow or flows you will use. Both are imported off, so nothing runs until you do
   this.

To run several different schedules, for example statements monthly and invoices weekly, use
**Save As** on the scheduled flow in your own unmanaged solution and point the copy at its own
values. Keep the managed original unchanged so an upgrade can replace it.

---

## 3. On demand

Open **SSS DocGen - Bulk generate (on demand)** → **Run**, and fill in:

| Input | Example | Notes |
|---|---|---|
| Template code | `account-statement-openchecks` | The `sss_documenttemplate` code |
| Table | `accounts` | The Web API **entity set** name (plural), not the logical name |
| Id column | `accountid` | Primary key of that table |
| Record set type | `view` / `fetchxml` / `filter` | How to read *Record set* |
| Record set | see below | |
| Batch label | `2026-11-statements` | **Required.** Part of every record's idempotency key (§5) |
| Parameters | `{"asOf":"2026-11-30"}` | Optional. Passed to every call as `Parameters`. It must be a JSON object. |

Record set, by type:

- **`view`**: the id (`savedqueryid`) of a **system** view on that table, which you can copy
  from the view's URL. Its FetchXML is read at run time, so editing the view changes the next run.
  Personal views are not supported.
- **`fetchxml`**: a FetchXML query on that table. The primary key comes back on its own, so you
  do not need to add it as an attribute.
- **`filter`**: an OData `$filter` on that table, for example
  `statecode eq 0 and _parentaccountid_value eq null`.

`view` and `fetchxml` read **one page of up to 5,000 rows**, because the List rows action does not
page FetchXML. If a run gets back a full page, it stops with `RecordSetTooLarge` before it generates
anything, so it never quietly does only the first 5,000. `filter` pages up to 100,000 rows.

Batch labels may contain letters, digits and `- . :`. Spaces, `_`, `/` and `\` are turned into
`-`, and the label is cut to 40 characters. It is required because the idempotency key depends on
it (§5).

---

## 4. Scheduled

Fires on the **1st of each month at 06:00 (GMT Standard Time, so Lisbon/London)**, starting 1
January 2027. Change the recurrence in the designer if you need a different schedule.

| Environment variable | Example |
|---|---|
| `sss_DocGenBulkTemplateCode` | `account-statement-openchecks` |
| `sss_DocGenBulkTable` | `accounts` |
| `sss_DocGenBulkIdColumn` | `accountid` |
| `sss_DocGenBulkRecordSetType` | `view` |
| `sss_DocGenBulkRecordSet` | `00000000-0000-0000-0000-000000000000` (a `savedqueryid`) |
| `sss_DocGenBulkParameters` | `{"asOf":"{periodEnd}"}`. Defaults to `{}` (none) from 1.0.0.1 |

In *Parameters*, `{periodEnd}` becomes the last day of the previous month and `{runDate}` becomes
the run date, both as `yyyy-MM-dd`. That is how a statement run on 1 December can be *as of*
30 November.

Prefer a **view** id here. Changing a view needs no change to the flow, and a long FetchXML
string is more likely to hit the environment variable's length limit. The batch label is
`sched-<run date>`, for example `sched-20261201`.

**All six need a value, or the flow cannot be turned on.** Power Automate refuses to activate a
flow that reads an environment variable with no value, and an empty string counts as no value.
`sss_DocGenBulkParameters` ships with default `{}` from 1.0.0.1, so leave it unset when the
template takes no parameters (on 1.0.0.0, set it to `{}`).

If one of the other five is wrong, the run stops at `InvalidSettings` before it generates
anything.

---

## 5. Retries without duplicates

Each record's key is `<template code>:<batch label>:<record id>`, for example
`account-statement-openchecks:2026-11-statements:3f2504e0-4f89-11d3-9a0c-0305e82c3301`. It is
passed as `IdempotencyKey`. Before the API stores a note, it looks for a note it already wrote on
that record under that key. If it finds one, it returns that note and stores nothing.

What that buys you:

- **Retries inside a run are free.** That covers the connector's own retries and the flow's
  back-off loop (§7): attempt 2 of a record that actually succeeded on attempt 1 stores nothing.
- **Resubmitting a run fills gaps.** Run again with the same batch label: on demand, use the
  same label; scheduled, resubmit **on the same day**. Records that already have their document
  are reported as **Replayed**, and only the missing ones are stored.
- **A new batch label is a new batch.** Use one when you really do want every document
  generated again.

Its limits are the engine's (see *IdempotencyKey* in
[usage-and-customization.md](usage-and-customization.md)):

- **It covers a retry that comes after the first try, not one that runs at the same time.** The
  loop never sends one record twice at once. Two flows, or two runs, with the same label at the
  same moment can still store two copies.
- **A replay still renders.** It is cheaper on storage, not on compute.
- It applies to the default **note** (`annotation`) delivery. A template that delivers to blob
  storage or SharePoint ignores the key, so a retry there stores another copy.
- A replayed record creates no email either. For a template whose email delivery is `send`, a
  retry or resubmit therefore never sends the same customer a second email.

---

## 6. Limits and throughput

**Concurrency: 4.** That is the loop's *degree of parallelism*, and it is set on purpose. The
limiting factor is **Dataverse service protection on the connection user**, not the DocGen
engine.

- Each record is one synchronous `sss_GenerateDocument` request. The plugin holds that request open
  for the whole render, usually 8–20 s. It gives up at 100 s, inside Dataverse's 120 s ceiling for
  plugins.
- Dataverse allows one user **1,200 s of combined execution time per 5 minutes, per web server**.
  That is 4 request-seconds per second. Four calls in flight use the whole budget. Eight calls get
  `429`s back, and the connector has to retry them. Some environments have several web servers and
  get more, but don't count on it.
- At 4 calls the engine is nowhere near its limits. Four renders in flight need about two
  container replicas (one scale step per 3 concurrent requests). The service scales to 20 replicas,
  and each replica accepts up to 6 renders before it sheds load.

| Measure | Value | Where it comes from |
|---|---|---|
| Throughput, warm | **~1,000–1,800 documents/hour** | 4 in flight ÷ 8–15 s each. This is an estimate, not a measurement. Time your own template on a sample. |
| First documents after idle | +10–20 s | The service scales to zero and starts cold. It costs once per run, not once per record. |
| Records per run, `view` / `fetchxml` | 5,000 | One FetchXML page (§3) |
| Records per run, `filter` | 100,000 | List rows pagination ceiling |
| Actions per record | ~4–5, plus retries | Each one counts as a Power Platform request |
| Records per 24 h, Power Automate Premium | ~8,000 | 40,000 requests ÷ ~5 |
| Records per 24 h, Process licence | ~50,000 | 250,000 requests ÷ ~5 |

Read as planning numbers: 500 month-end statements take **about 20–30 minutes**, and 5,000 take
**about 3–5 hours**.

**When this stops being enough:**

- **One connection user caps a run at roughly 1,000–2,000 documents/hour.** Raising the
  concurrency does not raise that cap, because the cap is the Dataverse budget. To go faster,
  split the record set across flows that use **different connection users**, each with its own
  budget, or run overnight.
- **Above about 8,000 records a day per Premium user**, assign a Process licence to the flow.
- **A set that must finish in under an hour at more than about 1,500 documents**, or more than
  about 10,000 documents a day, is the point where this pattern stops being the right tool. Tell
  SSS. A native batch path is a product decision we would take on real volumes, not a setting.

**Changing the concurrency.** Open the flow → *For_each_record* → **Settings** → **Concurrency
control**. Going lower is always safe. Going above 8 mostly adds `429` retries. Above 20, renders can
queue past the plugin's deadline at the engine.

---

## 7. What each record goes through

1. **Generate** (`sss_GenerateDocument`). The connector retries `429` and `5xx` responses itself,
   up to 3 more times, with exponential back-off between 10 s and 2 min.
2. If the failure is **retryable**, the record waits **30 s, then 60 s, then 90 s** and tries again,
   up to **4 attempts** in all. Retryable failures are: *DocGen service at capacity*, a timeout, a
   network error, an HTTP 502/503/504 from the DocGen API, or a plugin sandbox timeout. The flow
   needs its own retry loop for these because the plugin reports DocGen's own failures as a
   Dataverse error (4xx), and Power Automate's retry policy does not retry 4xx. Every other failure
   is final for that record: template not found, invalid input, record not readable.
3. An **outcome** is recorded for the record. The loop then goes on to the next record, whatever
   happened to this one.

| Outcome | Meaning | Counted as clean? |
|---|---|---|
| `Succeeded` | Stored, with no warnings | Yes |
| `Replayed` | Already stored under this key earlier, so nothing new was stored | Yes |
| `Warning` | Stored, with warnings that do not suggest wrong content (for example *draft email failed*, or a missing remittance block) | Yes, but listed |
| `SevereWarning` | Stored, but **probably wrong**: truncated data, rows duplicated, or computed values rendering empty. These are the warnings that make the **Generate** button ask "Download it anyway?". | **No** |
| `Failed` | Nothing stored | **No** |

---

## 8. Reading a run

Open the run. **`Run_summary`** has the counts and the first 50 record ids in each of
`failedRecords`, `severeRecords` and `warningRecords`, with the error or warning text and the
idempotency key.

- **Run succeeded**: every record is `Succeeded`, `Replayed` or `Warning`. Read the warnings
  anyway.
- **Run failed at `Not_clean` (`BulkRunNotClean`)**: at least one record failed or has a severe
  warning. The message has the counts. Fix the cause, then **resubmit**. Stored documents come back
  `Replayed`, and only the missing ones are generated. A `SevereWarning` document **is** stored.
  Fix the data or the template, then delete that note or run that record again with a new batch
  label.
- **Run failed before the loop**: the run stopped before it generated anything. The causes are
  `InvalidSettings`, `IdempotencyKeyNotInstalled`, `RecordSetTooLarge`, invalid *Parameters* JSON,
  or a Dataverse error listing the records.

**Verification checklist for the first run in a new environment** (do this in dev):

1. Run on demand with a view of 3–5 records and a new batch label. Expect 3–5 notes, each with
   `DocGen-Idempotency-Key:` in its text, and a green run.
2. Resubmit the same run. Expect every record to come back `Replayed`, with **no** new notes.
3. Add a record id that the connection user cannot read, or that does not exist. Expect that
   record to be `Failed`, the others to be stored, and the run to be red.
4. Turn on the scheduled flow with the variables set and test it with **Run**. Expect
   `sched-<today>` as the batch label.

---

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Flow is off after import and cannot be turned on | Its connection reference is not bound. Open **Solutions → SSS DocGen Bulk → Connection references** and set a connection |
| Scheduled flow will not turn on: *Attribute 'value' was not found for environment variable …* | That variable has no value (§4). Every one of the six needs one. `sss_DocGenBulkParameters` defaults to `{}` from 1.0.0.1; on 1.0.0.0 set it to `{}` |
| `IdempotencyKeyNotInstalled` | Prerequisite 2. The parameter is missing in this environment |
| `InvalidSettings` | An input or variable is empty, the record set type is not `view` / `fetchxml` / `filter`, or the template code plus batch label is too long for the 128-character key |
| `RecordSetTooLarge` | The view or FetchXML returned 5,000 rows. Split it, or use type `filter` |
| Every record `Failed` with *Resource not found for the segment* | *Table* is the logical name (`account`), not the entity set name (`accounts`) |
| Every record `Failed` with *principal user is missing prvReadsss_documenttemplate* | The connection user lacks the **SSS DocGen User** role |
| Records `Failed` with *cannot read* | Caller enforcement: the connection user cannot read those records |
| Many attempts with *at capacity*, then success | Normal at the start of a run while the service scales out. Persistent across a whole run: lower the concurrency |
| `429` / *Number of requests exceeded* / *Combined execution time* | The connection user's Dataverse limit (§6). Lower the concurrency, or split the run across users |
| Run slowed down hours into a big batch | Power Platform request limit for the owner (§6). Assign a Process licence |
| `Run_summary` shows `reported` < `records` | The outcomes could not all be read back after the loop. The run is marked failed. Count the notes by key to see what was stored |
| Two notes with the same key on one record | Two runs with the same batch label ran at the same time (§5). Delete one copy |
