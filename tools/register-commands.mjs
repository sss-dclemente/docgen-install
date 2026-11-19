// tools/register-commands.mjs — put the "Generate Document" button on every table a template targets
// (roadmap F27 / BACKLOG Q19), in ONE environment, as an optional step after the solution import.
//
// Why a per-environment step and not the managed solution. A modern command (appaction) names its
// table, and a solution that carries a command on msdyn_workorder cannot be imported where Field
// Service is not installed: the table is a missing dependency and the import fails. The 14 D365
// starter templates target tables from four separately-licensed apps (Sales, Customer Service,
// Field Service, Project Operations), so carrying their buttons would turn "install DocGen" into
// "install DocGen after all four apps" — and the one button the solution does carry, on `invoice`,
// already makes it depend on msdynce_Sales (solution/src/Other/Solution.xml, MissingDependencies).
// This tool instead asks the environment what it has and only adds what fits, so the base solution
// stays installable everywhere and a Field Service-only customer gets Field Service buttons.
//
// What it does, per table:
//   1. which tables: the distinct sss_targetentity of the ACTIVE templates in the environment (what
//      the button itself would find), or with --from-manifests the targetEntity of every manifest
//      in this repo; --entity narrows either list to the named tables;
//   2. skip a table the environment does not have (its product is not installed);
//   3. skip a table that already has a command calling SssDocGen.generate (the shipped invoice one,
//      or an earlier run of this tool) — so a second run writes nothing;
//   4. otherwise create a form command-bar appaction, shaped like the shipped one
//      (solution/src/appactions/sss__GenerateInvoice!...): JavaScript action SssDocGen.generate in
//      sss_docgen_generate.js with PrimaryControl, table-scoped, no app module — which Microsoft
//      documents as "table specific commands that display in all apps containing the table".
//   Then one PublishAllXml so the commands go live, unless --no-publish.
//
// --solution <name> places the commands in an existing unmanaged solution (e.g. one per product
// line, exported from dev and imported downstream). It refuses SSSDocGen for the reason above.
//
// UNVERIFIED against a live org: the create body follows the appaction table reference
// (learn.microsoft.com .../reference/entities/appaction) and the exported XML of the shipped command,
// but this repo has never created an appaction through the Web API. Run --dry-run first; the
// first real run in dev is the owner's manual verification step (see the PR / docs/tenant-setup.md §5.6).
//
// Usage:
//   node tools/register-commands.mjs --env dev [--dry-run] [--from-manifests] [--entity <table>]...
//                                    [--solution <uniquename>] [--no-publish]

import fs from "node:fs";
import path from "node:path";
import { loadEnv, getConfig, createClient, odataQuote, announceTarget } from "./dataverse.mjs";
import { discoverTemplateDirs } from "./templates.mjs";

export const WEB_RESOURCE = "sss_docgen_generate.js";
export const FUNCTION_NAME = "SssDocGen.generate";
const BASE_SOLUTION = "SSSDocGen";

const LOCATION_FORM = 0; // appaction.location: Form
const CONTEXT_ENTITY = 1; // appaction.context: Entity
const ONCLICK_JAVASCRIPT = 2; // appaction.onclickeventtype: JavaScript
const TYPE_STANDARD_BUTTON = 0;
const VISIBILITY_NONE = 0; // always shown on the form, as the shipped command is
const PRIMARY_CONTROL = '[{"type":5}]'; // the parameter SssDocGen.generate(primaryControl) expects
const SEQUENCE = 100100005.5; // the shipped command's position

/** The unique name this tool gives the command on a table. */
export const uniqueNameFor = (entity) => `sss_DocGenGenerate_${entity}`;

/** The appaction body for one table. Exported for the tests, which pin it against the shipped XML. */
export function commandBody(entity, entityId, webResourceId) {
  return {
    uniquename: uniqueNameFor(entity),
    name: `DocGenGenerate_${entity}`,
    buttonlabeltext: "Generate Document",
    buttontooltiptitle: "Generate Document",
    buttontooltipdescription: "Generate a PDF from one of this table's DocGen templates.",
    context: CONTEXT_ENTITY,
    contextvalue: entity,
    "ContextEntity@odata.bind": `/entities(${entityId})`,
    location: LOCATION_FORM,
    type: TYPE_STANDARD_BUTTON,
    visibilitytype: VISIBILITY_NONE,
    hidden: false,
    isdisabled: false,
    isgrouptitlehidden: false,
    sequence: SEQUENCE,
    onclickeventtype: ONCLICK_JAVASCRIPT,
    onclickeventjavascriptfunctionname: FUNCTION_NAME,
    onclickeventjavascriptparameters: PRIMARY_CONTROL,
    "OnClickEventJavaScriptWebResourceId@odata.bind": `/webresourceset(${webResourceId})`,
  };
}

export function parseArgs(argv) {
  const args = { env: undefined, dryRun: false, fromManifests: false, entities: [], solution: undefined, publish: true };
  const value = (flag, i) => {
    const v = argv[i];
    if (!v || v.startsWith("-")) throw new Error(`${flag} expects a value, got '${v ?? "(nothing)"}'.`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--env") args.env = value(a, ++i);
    else if (a.startsWith("--env=")) args.env = a.slice("--env=".length);
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--from-manifests") args.fromManifests = true;
    else if (a === "--entity") args.entities.push(value(a, ++i).toLowerCase());
    else if (a === "--solution") args.solution = value(a, ++i);
    else if (a === "--no-publish") args.publish = false;
    else if (a === "--") continue;
    else throw new Error(`Unknown argument '${a}'.`);
  }
  if (args.env !== undefined && (!args.env || args.env.startsWith("-"))) {
    throw new Error(`--env expects an environment name, got '${args.env}'.`);
  }
  if (args.solution && args.solution.toLowerCase() === BASE_SOLUTION.toLowerCase()) {
    throw new Error(
      `--solution ${BASE_SOLUTION} is refused: commands on first-party tables would make the base solution ` +
        "depend on the apps that own them, and it would no longer import where they are missing. " +
        "Use a separate solution, e.g. one per product line.",
    );
  }
  return args;
}

/** Distinct, sorted, lower-cased targetEntity of every manifest in the repo. */
export function manifestEntities(dirs = discoverTemplateDirs()) {
  const set = new Set();
  for (const dir of dirs) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    if (typeof m.targetEntity === "string" && m.targetEntity) set.add(m.targetEntity.toLowerCase());
  }
  return [...set].sort();
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error("Usage: node tools/register-commands.mjs --env <name> [--dry-run] [--from-manifests] [--entity <table>]... [--solution <name>] [--no-publish]");
    process.exit(1);
  }
  loadEnv(args.env);
  const config = getConfig();
  announceTarget("register-commands", config, args.env);
  const client = createClient(config);
  const headers = args.solution ? { "MSCRM.SolutionUniqueName": args.solution } : {};
  const say = (action, entity, detail) =>
    console.log(`${args.dryRun ? "[dry-run] " : ""}${action.toUpperCase().padEnd(6)} ${entity}${detail ? ` — ${detail}` : ""}`);

  const wr = await client.get(`webresourceset?$filter=name eq '${odataQuote(WEB_RESOURCE)}'&$select=webresourceid`);
  const webResourceId = wr.body?.value?.[0]?.webresourceid;
  if (!webResourceId) {
    throw new Error(`${WEB_RESOURCE} is not in this environment. Import the SSSDocGen solution first.`);
  }

  let entities;
  if (args.fromManifests) {
    entities = manifestEntities();
  } else {
    const rows = await client.get("sss_documenttemplates?$select=sss_targetentity&$filter=statecode eq 0");
    entities = [...new Set((rows.body?.value ?? [])
      .map((r) => (r.sss_targetentity ?? "").trim().toLowerCase())
      .filter(Boolean))].sort();
  }
  if (args.entities.length) entities = entities.filter((e) => args.entities.includes(e));
  if (!entities.length) {
    console.log(args.fromManifests
      ? "No manifest targets a table matching --entity."
      : "No active template in this environment targets a table (seed templates first, or pass --from-manifests).");
    return;
  }

  let created = 0;
  let skipped = 0;
  for (const entity of entities) {
    const meta = await client.get(`entities?$filter=logicalname eq '${odataQuote(entity)}'&$select=entityid`);
    const entityId = meta.body?.value?.[0]?.entityid;
    if (!entityId) {
      say("skip", entity, "table not in this environment (its app is not installed)");
      skipped++;
      continue;
    }
    const existing = await client.get(
      `appactions?$filter=contextvalue eq '${odataQuote(entity)}' and onclickeventjavascriptfunctionname eq '${FUNCTION_NAME}'&$select=uniquename`,
    );
    const found = existing.body?.value?.[0]?.uniquename;
    if (found) {
      say("skip", entity, `already has a DocGen command (${found})`);
      skipped++;
      continue;
    }
    if (!args.dryRun) await client.post("appactions", commandBody(entity, entityId, webResourceId), { headers });
    say("create", entity, `form command '${uniqueNameFor(entity)}'${args.solution ? ` in ${args.solution}` : ""}${args.dryRun ? "" : " — done"}`);
    created++;
  }

  if (created && !args.dryRun && args.publish) {
    await client.post("PublishAllXml", {});
    console.log("Published.");
  }
  console.log(args.dryRun
    ? `\nPlan: ${created} create, ${skipped} skip. Run without --dry-run to apply.`
    : `\n${created} command(s) created, ${skipped} skipped.${created && !args.publish ? " Not published (--no-publish)." : ""}`);
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith("register-commands.mjs")) {
  main().catch((err) => {
    console.error(`register-commands failed: ${err.message}`);
    process.exit(1);
  });
}
