// tools/seed.mjs — idempotent upsert of template folders into Dataverse.
//
// Usage:
//   npm run seed <code> -- --env dev|tst|prd [--dry-run] [--yes]
//   npm run seed -- --all --env dev [--dry-run]
//
//   --yes  required when the run would hard-delete dataset rows AND --env is not a known
//          non-production label (dev, tst, test, local, sandbox). --dry-run never needs it.
//
// Environment:
//   --env <name> loads `.env.<name>` from the repo root via dotenv (e.g. .env.dev, .env.tst,
//   .env.prd). If the file is missing — or --env is omitted — plain process environment
//   variables are used. Required vars: DATAVERSE_URL, TENANT_ID, CLIENT_ID, CLIENT_SECRET
//   (see tools/dataverse.mjs).
//
// Behavior (idempotent — a second run with no local changes performs ZERO writes):
//   * sss_documenttemplate is matched by alternate key sss_code: PATCHed when it exists, POSTed
//     when it does not.
//     Body: sss_name, sss_targetentity, sss_htmlbody (templates/<code>/template.html; when the
//     file is missing a placeholder body is seeded and noted), sss_filenamepattern.
//   * sss_templatedataset children are matched by sss_name: changed rows are PATCHed,
//     missing rows are POSTed (in manifest order, roots before children, so the
//     sss_parentdatasetid@odata.bind sibling always exists), and orphans are deleted.
//   * Field-by-field comparison skips writes when nothing changed.
//   * Each template's writes (row + datasets + orphan deletes) go out as ONE OData $batch change
//     set, so they succeed or fail together. Reads for all templates happen before any write.
//   * --dry-run prints the planned operations without writing.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadEnv, getConfig, createClient, odataLiteral, repoRoot, isNonProductionEnv, announceTarget,
} from "./dataverse.mjs";
import { discoverTemplateDirs, resolveTemplateDir } from "./templates.mjs";
import { preflight } from "./preflight.mjs";
import { validateParameters, serializeParameters } from "./template-parameters.mjs";

const PLACEHOLDER_BODY = "<!-- TODO: template pending migration -->";

const TEMPLATE_SELECT =
  "$select=sss_documenttemplateid,sss_code,sss_name,sss_targetentity,sss_htmlbody,sss_filenamepattern,sss_family,sss_deliverytarget";
const DATASET_SELECT =
  "$select=sss_templatedatasetid,sss_name,sss_fetchxml,sss_parentkeyfield,sss_orderindex,_sss_parentdatasetid_value";

function parseArgs(argv) {
  const args = {
    positionals: [], env: undefined, all: false, dryRun: false,
    noPreflight: false, preflightWarn: false, includeDrafts: false, yes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--env") args.env = argv[++i];
    else if (a.startsWith("--env=")) args.env = a.slice("--env=".length);
    else if (a === "--all") args.all = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--no-preflight") args.noPreflight = true;
    else if (a === "--preflight-warn") args.preflightWarn = true;
    else if (a === "--include-drafts") args.includeDrafts = true;
    else if (a === "--yes") args.yes = true;
    else if (a === "--") continue;
    else args.positionals.push(a);
  }
  return args;
}

function readTemplateFolder(dir) {
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`No manifest found in template folder '${dir}'.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const code = manifest.code ?? path.basename(dir);
  // The code becomes an alternate-key URL segment, sss_documenttemplates(sss_code='...'), where
  // only the quote is escaped. Restricting the alphabet is simpler and stricter than encoding it.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(code)) {
    throw new Error(
      `Template code '${code}' in '${dir}' must be lower-case letters, digits and hyphens.`,
    );
  }
  // Marked in the manifest rather than inferred from the DRAFT badge in the HTML: the badge is a
  // rendering detail someone will eventually remove, and "is this safe to put in front of a
  // client" must not depend on a CSS class surviving.
  const draft = manifest.draft === true;

  const htmlPath = path.join(dir, "template.html");
  let htmlBody = PLACEHOLDER_BODY;
  let htmlMissing = true;
  if (fs.existsSync(htmlPath)) {
    htmlBody = toLF(fs.readFileSync(htmlPath, "utf8"));
    htmlMissing = false;
  }

  const datasets = (manifest.datasets ?? [])
    .slice()
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((d) => ({
      name: d.name,
      order: d.order ?? 0,
      parentDataset: d.parentDataset ?? null,
      parentKeyField: d.parentKeyField ?? null,
      fetchXml: toLF(fs.readFileSync(path.join(dir, d.fetchXmlFile), "utf8")),
    }));

  // Refused before any request: a bad prompt declaration seeds fine and then fails on every click.
  const parameterProblems = validateParameters(manifest, datasets.map((d) => d.fetchXml));
  if (parameterProblems.length) {
    throw new Error(`Template '${code}' declares invalid parameters:\n  - ${parameterProblems.join("\n  - ")}`);
  }

  return { code, manifest, htmlBody, htmlMissing, datasets, draft };
}

// EOL-normalize both sides of every diff and every payload we write: checkouts can
// be CRLF (core.autocrlf) while Dataverse rows written via MCP/hotfix are LF.
const toLF = (s) => s.replace(/\r\n/g, "\n");
const norm = (v) =>
  v === undefined || v === null || v === "" ? null : typeof v === "string" ? toLF(v) : v;


/**
 * Read one template's current state and work out what seeding it would change. Reads only.
 * Everything a template needs written is returned as `ops`, in dependency order (template row,
 * datasets roots-first, parent-link clears, orphan deletes), to be sent as ONE `$batch` change set:
 * the new HTML and its FetchXML datasets land together or not at all.
 */
async function planTemplate(client, folder, { dryRun }) {
  const { code, manifest, htmlBody, htmlMissing, datasets } = folder;
  const counts = { create: 0, update: 0, delete: 0, unchanged: 0 };
  const ops = [];
  const deletes = []; // [{ name, id }] — rows seed would hard-delete
  const lines = []; // { done, would }
  const say = (done, would = done) => lines.push({ done, would });
  const add = (op) => {
    op.contentId = String(ops.length + 1);
    ops.push(op);
    return `$${op.contentId}`;
  };

  if (htmlMissing) {
    say(`note: template.html missing — seeding manifest-only with placeholder sss_htmlbody`);
  }

  // ---- sss_documenttemplate (alternate key) ---------------------------------
  const keyPath = `sss_documenttemplates(sss_code=${odataLiteral(code)})`;
  const desired = {
    sss_name: manifest.name ?? code,
    sss_targetentity: manifest.targetEntity ?? "",
    sss_htmlbody: htmlBody,
    sss_filenamepattern: manifest.fileNamePattern ?? "",
    // Only sent when the manifest declares it: an org whose solution predates the sss_family
    // column rejects the whole PATCH on an unknown property, and a manifest with no family is
    // asking for the engine's code-substring fallback anyway.
    ...(manifest.family ? { sss_family: manifest.family } : {}),
    // Same rule as sss_family: only sent when declared, so a repo without the key still seeds
    // against an org whose solution predates the column.
    ...(manifest.deliveryTarget ? { sss_deliverytarget: manifest.deliveryTarget } : {}),
    ...(manifest.emailDelivery ? { sss_emaildelivery: manifest.emailDelivery } : {}),
    // Same rule again. sss_culture is also left out of the $select below unless declared: the GET
    // would otherwise 400 on an org without the column, and seed would refuse every template.
    ...(manifest.culture ? { sss_culture: manifest.culture } : {}),
  };
  // Same rule again, and stricter: sent (and read back) only when the manifest has a `parameters`
  // key, because sss_parameters exists only after migrate-schema step 9. An empty array sends null,
  // which is how a template that used to prompt stops prompting.
  const parameters = serializeParameters(manifest);
  if (parameters !== undefined) desired.sss_parameters = parameters;
  const select = TEMPLATE_SELECT
    + (parameters !== undefined ? ",sss_parameters" : "")
    + (manifest.culture ? ",sss_culture" : "")
    // Same reason for sss_emaildelivery: only named when declared, so an org without it seeds.
    + (manifest.emailDelivery ? ",sss_emaildelivery" : "");

  const existingRes = await client.get(`${keyPath}?${select}`, { okStatuses: [404] });
  const existing = existingRes.status === 404 ? null : existingRes.body;
  const templateId = existing?.sss_documenttemplateid ?? null;

  const templateChanged =
    !existing || Object.entries(desired).some(([k, v]) => norm(existing[k]) !== norm(v));

  // How child rows point at the template: its id when it exists, else a reference to the
  // create request earlier in the same change set.
  let templateBind = templateId ? `/sss_documenttemplates(${templateId})` : null;
  if (!templateChanged) {
    counts.unchanged++;
    say(`sss_documenttemplate '${code}': unchanged`);
  } else if (existing) {
    counts.update++;
    // Optimistic concurrency: the config page edits this same row. Without If-Match, an edit made
    // between the GET above and this write is silently replaced by the repo's copy.
    const etag = existing["@odata.etag"] ?? existingRes.headers?.get?.("etag") ?? null;
    if (!etag) {
      throw new Error(
        `sss_documenttemplate '${code}': Dataverse returned no ETag, so seed cannot detect a concurrent edit; refusing to overwrite it blind.`,
      );
    }
    add({
      method: "PATCH",
      path: keyPath,
      body: desired,
      headers: { "If-Match": etag },
      label: `update sss_documenttemplate '${code}'`,
    });
    say(`sss_documenttemplate '${code}': updated (${templateId})`,
      `sss_documenttemplate '${code}': would UPDATE (PATCH sss_documenttemplates(sss_code='${code}'))`);
  } else {
    counts.create++;
    // POST, not the PATCH-upsert used before: inside a change set the new row's id is not known,
    // and the datasets below need to refer to it. A row created by someone else in the meantime
    // collides on the sss_code alternate key and fails the set, instead of being overwritten.
    templateBind = add({
      method: "POST",
      path: "sss_documenttemplates",
      body: { sss_code: code, ...desired },
      label: `create sss_documenttemplate '${code}'`,
    });
    say(`sss_documenttemplate '${code}': created`,
      `sss_documenttemplate '${code}': would CREATE (POST sss_documenttemplates, sss_code='${code}')`);
  }

  // ---- sss_templatedataset children ----------------------------------------
  let existingChildren = [];
  if (templateId) {
    const res = await client.get(
      `sss_templatedatasets?$filter=_sss_documenttemplateid_value eq ${templateId}&${DATASET_SELECT}`,
    );
    existingChildren = res.body?.value ?? [];
  } else if (dryRun) {
    say("", `(dry-run) template does not exist yet — all ${datasets.length} datasets would be created`);
  }

  const byName = new Map(existingChildren.map((c) => [c.sss_name, c]));
  // name -> { id (real row, or null while it is only a request in this set), bind }
  const refByName = new Map(
    existingChildren.map((c) => [
      c.sss_name,
      { id: c.sss_templatedatasetid, bind: `/sss_templatedatasets(${c.sss_templatedatasetid})` },
    ]),
  );

  for (const ds of datasets) {
    const parent = ds.parentDataset ? (refByName.get(ds.parentDataset) ?? null) : null;
    if (ds.parentDataset && !parent) {
      throw new Error(
        `Dataset '${ds.name}' references parent '${ds.parentDataset}' which was not found/created — check manifest ordering.`,
      );
    }
    const current = byName.get(ds.name);

    if (!current) {
      counts.create++;
      const bind = add({
        method: "POST",
        path: "sss_templatedatasets",
        body: {
          sss_name: ds.name,
          sss_fetchxml: ds.fetchXml,
          sss_parentkeyfield: ds.parentKeyField,
          sss_orderindex: ds.order,
          "sss_documenttemplateid@odata.bind": templateBind,
          ...(parent ? { "sss_parentdatasetid@odata.bind": parent.bind } : {}),
        },
        label: `create sss_templatedataset '${ds.name}'`,
      });
      refByName.set(ds.name, { id: null, bind });
      say(`sss_templatedataset '${ds.name}': created`,
        `sss_templatedataset '${ds.name}': would CREATE (parent: ${ds.parentDataset ?? "none"})`);
      continue;
    }

    const patch = {};
    if (norm(current.sss_fetchxml) !== norm(ds.fetchXml)) patch.sss_fetchxml = ds.fetchXml;
    if (norm(current.sss_parentkeyfield) !== norm(ds.parentKeyField))
      patch.sss_parentkeyfield = ds.parentKeyField;
    if ((current.sss_orderindex ?? 0) !== ds.order) patch.sss_orderindex = ds.order;
    const currentParent = norm(current._sss_parentdatasetid_value);
    const desiredParent = parent ? (parent.id ?? parent.bind) : null;
    let clearParent = false;
    if (currentParent !== desiredParent) {
      if (desiredParent) patch["sss_parentdatasetid@odata.bind"] = parent.bind;
      else clearParent = true;
    }

    if (Object.keys(patch).length === 0 && !clearParent) {
      counts.unchanged++;
      say(`sss_templatedataset '${ds.name}': unchanged`);
      continue;
    }

    counts.update++;
    const rowPath = `sss_templatedatasets(${current.sss_templatedatasetid})`;
    if (Object.keys(patch).length > 0) {
      add({ method: "PATCH", path: rowPath, body: patch, label: `update sss_templatedataset '${ds.name}'` });
    }
    if (clearParent) {
      add({
        method: "DELETE",
        path: `${rowPath}/sss_parentdatasetid/$ref`,
        label: `clear parent of sss_templatedataset '${ds.name}'`,
      });
    }
    const fields = [...Object.keys(patch), ...(clearParent ? ["sss_parentdatasetid (clear)"] : [])];
    say(`sss_templatedataset '${ds.name}': updated`,
      `sss_templatedataset '${ds.name}': would UPDATE [${fields.join(", ")}]`);
  }

  // ---- delete orphans (last: a row being re-parented above may still point at one) ----------
  const manifestNames = new Set(datasets.map((d) => d.name));
  for (const child of existingChildren) {
    if (manifestNames.has(child.sss_name)) continue;
    counts.delete++;
    deletes.push({ name: child.sss_name, id: child.sss_templatedatasetid });
    add({
      method: "DELETE",
      path: `sss_templatedatasets(${child.sss_templatedatasetid})`,
      label: `delete orphan sss_templatedataset '${child.sss_name}'`,
    });
    say(`sss_templatedataset '${child.sss_name}': deleted (orphan)`,
      `sss_templatedataset '${child.sss_name}': would DELETE (orphan)`);
  }

  return { code, counts, ops, deletes, lines };
}

/** Send a plan's writes as one change set, then report. Nothing is written if any request fails. */
async function applyPlan(client, plan, { dryRun }) {
  const log = (msg) => console.log(`  ${msg}`);
  if (!dryRun && plan.ops.length) {
    try {
      await client.batch(plan.ops);
    } catch (err) {
      const failed = plan.ops.find((o) => o.contentId === err.failedContentId);
      if (err.status === 412 && failed?.path.startsWith("sss_documenttemplates")) {
        throw new Error(
          failed.method === "PATCH"
            ? `sss_documenttemplate '${plan.code}' was edited in Dataverse after seed read it (HTTP 412, ETag mismatch). ` +
                `Nothing was written for this template. Review the change (config page), then re-run seed to compare against the current row.`
            : `sss_documenttemplate '${plan.code}' was created in Dataverse after seed read it (HTTP 412, sss_code already exists). ` +
                `Nothing was written for this template. Re-run seed.`,
          { cause: err },
        );
      }
      throw err;
    }
  }
  for (const l of plan.lines) {
    const text = dryRun ? l.would : l.done;
    if (text) log(text);
  }
  const { counts } = plan;
  const total = counts.create + counts.update + counts.delete;
  const verb = dryRun ? "planned" : "applied";
  log(
    total === 0
      ? `no changes (${counts.unchanged} unchanged)`
      : `${verb}: ${counts.create} create, ${counts.update} update, ${counts.delete} delete (${counts.unchanged} unchanged)`,
  );
  return counts;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv(args.env);

  let dirs;
  if (args.all) {
    dirs = discoverTemplateDirs();
  } else {
    dirs = args.positionals.map(resolveTemplateDir);
  }
  if (dirs.length === 0) {
    console.error("Usage: npm run seed <code|group/code> -- --env dev|tst|prd [--dry-run] [--yes]  (or --all)");
    process.exit(1);
  }

  let folders = dirs.map(readTemplateFolder); // fail fast on bad manifests before any writes

  // Draft templates carry a red DRAFT badge on every page (position:fixed, so it repeats) and
  // their bindings are inferred, not verified against a real record. `--all` used to install them
  // alongside the finished ones, which put a DRAFT-stamped invoice one button press from a
  // customer. Opt in explicitly, and never in production.
  const drafts = folders.filter((f) => f.draft);
  if (drafts.length && !args.includeDrafts) {
    console.log(
      `skipping ${drafts.length} draft template(s): ${drafts.map((f) => f.code).join(", ")}` +
        ` (pass --include-drafts to seed them into a non-production environment)`,
    );
    folders = folders.filter((f) => !f.draft);
  } else if (drafts.length && !isNonProductionEnv(args.env)) {
    // Refused unless --env names a known non-production environment. The earlier test was "the
    // label contains prd/prod", which let a production org under any other name through, and let
    // everything through when --env was omitted.
    console.error(
      `refusing to seed ${drafts.length} draft template(s) into '${args.env ?? "(no --env)"}'.` +
        ` Drafts are unverified and render a DRAFT badge on every page; --include-drafts needs` +
        ` --env dev, tst, test, local or sandbox.`,
    );
    process.exit(1);
  }

  // Two folders declaring one code would take turns overwriting the same Dataverse row, and
  // which one won would depend on directory order.
  const seen = new Map();
  for (const f of folders) {
    if (seen.has(f.code)) {
      console.error(`template code '${f.code}' is declared by more than one folder; refusing to seed either.`);
      process.exit(1);
    }
    seen.set(f.code, true);
  }
  if (folders.length === 0) {
    console.log("Nothing to seed.");
    return;
  }
  const config = getConfig();
  announceTarget("seed", config, args.env);
  const client = createClient(config);

  // Schema preflight (scoping doc P5). A template naming a table this org does not have — or a
  // column that does not exist on one it does — seeds perfectly and then fails at RENDER, in front
  // of whoever pressed the button. Checked here so it is a message at the terminal instead.
  //
  // A failing template is SKIPPED, not fatal: seeding a repo that contains Field Service templates
  // into an org without Field Service should still land the ones that do apply.
  let skipped = [];
  if (args.noPreflight) {
    console.log("preflight: skipped (--no-preflight)");
  } else {
    const problems = await preflight(client, folders, (m) => console.log(m));
    for (const [code, found] of problems) {
      console.error(`\npreflight FAILED for '${code}':`);
      for (const problem of found) console.error(`  - ${problem}`);
    }
    // --preflight-warn reports without withholding. This is the config-only environment: sss-prod
    // holds every template's CONFIGURATION, but the tables several of them query (the ts_* Practice
    // Pro set) live in the client's own org, so those templates can never render there and
    // preflight will always fail them. Skipping would block the staging workflow they exist for.
    if (args.preflightWarn) {
      if (problems.size) {
        console.error(
          `\n${problems.size} template(s) reported problems above; seeding anyway (--preflight-warn).\n`,
        );
      }
    } else {
      skipped = [...problems.keys()];
      if (skipped.length) {
        console.error(
          `\nSkipping ${skipped.length} template(s) that do not fit this environment: ${skipped.join(", ")}`,
        );
        console.error(
          "Re-run with --preflight-warn to seed them anyway (config-only environments), "
          + "or --no-preflight to skip the check entirely.\n",
        );
      }
    }
  }

  // Read everything first, write afterwards: a run that is going to be refused (or fail on a bad
  // manifest) must do so before the first template is touched.
  const plans = [];
  for (const folder of folders) {
    if (skipped.includes(folder.code)) continue;
    plans.push(await planTemplate(client, folder, { dryRun: args.dryRun }));
  }

  // Hard-deleting dataset rows that the manifest no longer lists is the one irreversible thing
  // seed does. Outside a known non-production environment it needs an explicit --yes, and the
  // refusal happens here, before any template has been written. --dry-run never needs it.
  const doomed = plans.flatMap((p) => p.deletes.map((d) => ({ code: p.code, ...d })));
  if (doomed.length && !args.yes && !isNonProductionEnv(args.env)) {
    const list = doomed.map((d) => `  - ${d.code}: sss_templatedataset '${d.name}' (${d.id})`).join("\n");
    if (args.dryRun) {
      console.log(`\nnote: a real run against '${args.env ?? "(no --env)"}' would be refused without --yes; it hard-deletes:\n${list}`);
    } else {
      console.error(
        `refusing to hard-delete ${doomed.length} sss_templatedataset row(s) in '${args.env ?? "(no --env)"}' without --yes:\n${list}\n` +
          `These rows are in Dataverse but no longer in the manifest. Nothing has been written. ` +
          `Re-run with --yes to delete them, or --dry-run to review the full plan.`,
      );
      process.exit(1);
    }
  }

  let totalWrites = 0;
  for (const plan of plans) {
    console.log(`${args.dryRun ? "[dry-run] " : ""}seeding '${plan.code}'...`);
    const ops = await applyPlan(client, plan, { dryRun: args.dryRun });
    totalWrites += ops.create + ops.update + ops.delete;
  }
  const seededCount = folders.length - skipped.length;
  console.log(
    totalWrites === 0
      ? `Done — no changes.${skipped.length ? ` ${skipped.length} template(s) skipped by preflight.` : ""}`
      : `Done — ${totalWrites} ${args.dryRun ? "planned" : "applied"} operation(s) across ${seededCount} template(s).` +
          (skipped.length ? ` ${skipped.length} skipped by preflight.` : ""),
  );

  // Non-zero when anything was skipped, so a CI seed step fails instead of reporting success on a
  // partial deployment.
  if (skipped.length) process.exit(2);
}

main().catch((err) => {
  console.error(`seed failed: ${err.message}`);
  process.exit(1);
});
