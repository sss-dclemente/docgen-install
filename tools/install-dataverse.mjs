// tools/install-dataverse.mjs — the Dataverse half of infra/install.sh, over the Web API only.
//
// No pac, no PowerShell: every step is a Web API call made as the signed-in ADMIN, with the token
// install.sh gets from `az account get-access-token --resource $DATAVERSE_URL` (DATAVERSE_TOKEN, see
// tools/dataverse.mjs). That is what makes it work on a fresh tenant: nothing here authenticates as
// the DocGen app registration, whose application user this very tool creates.
//
// Every step is create-or-skip, so re-running install.sh after a failure part-way is safe.
//
// Usage (install.sh calls these in order; each exits non-zero with a message on failure):
//   node tools/install-dataverse.mjs preflight --manifest roles/<model>.json
//   node tools/install-dataverse.mjs import    --zip solution/dist/SSSDocGen_managed.zip --version 1.0.0.11
//   node tools/install-dataverse.mjs wait-key
//   node tools/install-dataverse.mjs env-vars  < NAME=VALUE lines on stdin (secrets never in argv)
//   node tools/install-dataverse.mjs app-user  --app-id <guid> --role "SSS DocGen API"
//   node tools/install-dataverse.mjs notes
//   node tools/install-dataverse.mjs usage
//   node tools/install-dataverse.mjs license   --key <SSSDG1...>
//
// Existing tools do the rest: sync-role.mjs (roles), seed.mjs (templates), health-check.mjs.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getConfig, createClient, odataLiteral, repoRoot } from "./dataverse.mjs";

export const SOLUTION = "SSSDocGen";
export const TEMPLATE_TABLE = "sss_documenttemplate";
export const TEMPLATE_KEY_COLUMN = "sss_code";

/** Solutions the package references but does not contain (install.md, Notes). `fatal: false`
 *  means the import still lands without it — only the invoice command bar button is affected. */
export const DEPENDENCIES = [
  { name: "AppModuleWebResources", fatal: true, why: "the DocGen Settings app icon; without it the import fails outright" },
  { name: "msdyn_AppFrameworkInfraExtensions", fatal: true, why: "the AppChannel app setting; without it the import fails outright" },
  { name: "msdynce_Sales", fatal: false, why: "the invoice table; without it only the invoice button is missing (install.md step 6)" },
];

/** Environment variables whose values must never be printed. */
export const SECRET_VARS = new Set(["sss_DocGenClientSecret", "sss_DocGenCallerSigningKey"]);
/**
 * Not solution root components, so import does not create them. Created here as Text
 * (type 100000000) when absent. Never Secret (100000005): a plug-in cannot call
 * RetrieveEnvironmentVariableSecretValue. This tool does not choose KeyVault mode;
 * docs/keyvault-cutover.md does, and only after a render.
 */
export const CREATED_VARS = new Set([
  "sss_DocGenCallerSigningKey",
  "sss_DocGenAuthMode",
  "sss_DocGenKeyVaultUri",
]);

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** -1 / 0 / 1 for dotted numeric versions ("1.0.0.9" < "1.0.0.11"). */
export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Call `probe` until it returns a non-undefined value, or throw after `timeoutMs`.
 * @template T
 * @param {() => Promise<T|undefined>} probe
 * @param {{what:string, intervalMs?:number, timeoutMs?:number, sleep?:(ms:number)=>Promise<void>, now?:()=>number}} o
 * @returns {Promise<T>}
 */
export async function poll(probe, { what, intervalMs = 10_000, timeoutMs = 20 * 60_000, sleep = sleepMs, now = Date.now }) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (now() >= deadline) throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}.`);
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------- preflight (read-only)

/**
 * Read-only checks before anything is written: the caller is a System Administrator, the
 * package's dependencies are installed, and the role manifest names tables/privileges this
 * environment has. Returns { problems, warnings }; problems are fatal.
 */
export async function preflight(client, manifest) {
  const problems = [];
  const warnings = [];

  const me = (await client.get("WhoAmI")).body;
  const roles = await client.get(
    `systemusers(${me.UserId})/systemuserroles_association?$select=name`,
  );
  if (!(roles.body?.value ?? []).some((r) => r.name === "System Administrator")) {
    problems.push(
      "The signed-in user does not hold 'System Administrator' directly in this environment " +
        "(a role held only through a team is not detected). It is needed to import the solution, create roles and the application user.",
    );
  }

  for (const dep of DEPENDENCIES) {
    const s = await client.get(`solutions?$select=uniquename,version&$filter=uniquename eq ${odataLiteral(dep.name)}`);
    if (!s.body?.value?.length) (dep.fatal ? problems : warnings).push(`Solution '${dep.name}' is not installed: ${dep.why}.`);
  }

  // The sss_* privileges only exist after the import, so they cannot be checked yet; everything
  // else in the manifest must resolve now, or sync-role fails after the import has landed.
  const names = (manifest.privileges ?? []).filter((n) => !/sss_/i.test(n));
  for (let i = 0; i < names.length; i += 40) {
    const chunk = names.slice(i, i + 40);
    const list = chunk.map((n) => JSON.stringify(n)).join(",");
    const res = await client.get(
      `privileges?$select=name&$filter=Microsoft.Dynamics.CRM.In(PropertyName='name',PropertyValues=${encodeURIComponent(`[${list}]`)})`,
    );
    const found = new Set((res.body?.value ?? []).map((p) => p.name.toLowerCase()));
    for (const n of chunk) if (!found.has(n.toLowerCase())) problems.push(`Privilege '${n}' does not exist here (its table is probably not installed).`);
  }
  for (const table of Object.keys(manifest.tables ?? {})) {
    const res = await client.get(`EntityDefinitions(LogicalName=${odataLiteral(table)})?$select=LogicalName`, { okStatuses: [404] });
    if (res.status === 404) problems.push(`Table '${table}' named by the role manifest does not exist here.`);
  }
  return { problems, warnings };
}

// ---------------------------------------------------------------------------- import

/**
 * ImportSolutionAsync, then poll the async operation. Skips when the installed version is the
 * same or newer. Returns "skipped" | "imported".
 */
export async function importSolution(client, { zipBase64, version, ...pollOpts }) {
  const installed = (await client.get(`solutions?$select=version&$filter=uniquename eq ${odataLiteral(SOLUTION)}`)).body?.value?.[0];
  if (installed && compareVersions(installed.version, version) >= 0) {
    console.log(`  ${SOLUTION} ${installed.version} already installed (package is ${version}); skipping import.`);
    return "skipped";
  }
  const res = await client.post("ImportSolutionAsync", {
    CustomizationFile: zipBase64,
    OverwriteUnmanagedCustomizations: false,
    PublishWorkflows: true, // activates the plug-in steps and processes in the package
    ImportJobId: randomUUID(),
  });
  const opId = res.body?.AsyncOperationId;
  if (!opId) throw new Error("ImportSolutionAsync returned no AsyncOperationId.");
  console.log(`  import started (async operation ${opId}); polling…`);
  await poll(async () => {
    const op = (await client.get(`asyncoperations(${opId})?$select=statecode,statuscode,message,friendlymessage`)).body;
    if (op.statecode !== 3) return undefined; // 3 = Completed
    if (op.statuscode === 30) return true; // Succeeded
    throw new Error(`Solution import failed (statuscode ${op.statuscode}): ${op.friendlymessage || op.message || "no message"}`);
  }, { what: "the solution import", ...pollOpts });
  return "imported";
}

/** Wait for the alternate key the custom API resolves templates by. */
export async function waitForKey(client, pollOpts = {}) {
  return poll(async () => {
    const res = await client.get(
      `EntityDefinitions(LogicalName=${odataLiteral(TEMPLATE_TABLE)})/Keys?$select=LogicalName,KeyAttributes,EntityKeyIndexStatus`,
    );
    // By column, not by name: a wrong name here waits the full 15 minutes on a healthy key.
    const key = (res.body?.value ?? []).find((k) => k.KeyAttributes?.join() === TEMPLATE_KEY_COLUMN);
    if (!key) return undefined;
    if (key.EntityKeyIndexStatus === "Active") return "Active";
    if (key.EntityKeyIndexStatus === "Failed") {
      throw new Error(`Alternate key ${key.LogicalName} failed to build. Fix duplicate sss_code values, then reactivate it (maker portal → table → Keys).`);
    }
    return undefined;
  }, { what: `the alternate key on ${TEMPLATE_KEY_COLUMN} to become Active`, intervalMs: 10_000, timeoutMs: 15 * 60_000, ...pollOpts });
}

// ---------------------------------------------------------------------------- environment variables

/** Parse NAME=VALUE lines (value may contain '='). Blank lines ignored. */
export function parseAssignments(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const i = line.indexOf("=");
    if (i < 1) throw new Error("env-vars expects NAME=VALUE lines on stdin.");
    out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}

/**
 * Set each variable's current value: create the value row when there is none, PATCH it when it
 * differs, leave it alone when it matches. Definitions in CREATED_VARS are created when missing;
 * any other missing definition means the solution is not imported, which is an error.
 * Returns { [schemaname]: "created" | "updated" | "unchanged" }.
 */
export async function setEnvironmentVariables(client, values) {
  const result = {};
  for (const [schema, value] of Object.entries(values)) {
    const q =
      `environmentvariabledefinitions?$select=environmentvariabledefinitionid,schemaname` +
      `&$filter=schemaname eq ${odataLiteral(schema)}` +
      `&$expand=environmentvariabledefinition_environmentvariablevalue($select=environmentvariablevalueid,value)`;
    let def = (await client.get(q)).body?.value?.[0];
    if (!def) {
      if (!CREATED_VARS.has(schema)) throw new Error(`Environment variable definition '${schema}' not found — is the solution imported?`);
      const created = await client.post(
        "environmentvariabledefinitions",
        { schemaname: schema, displayname: schema, type: 100000000 /* Text: the plug-in cannot read Secret */ },
        { headers: { Prefer: "return=representation" } },
      );
      def = { environmentvariabledefinitionid: created.body.environmentvariabledefinitionid, environmentvariabledefinition_environmentvariablevalue: [] };
    }
    const current = def.environmentvariabledefinition_environmentvariablevalue?.[0];
    if (!current) {
      await client.post("environmentvariablevalues", {
        schemaname: schema,
        value,
        "EnvironmentVariableDefinitionId@odata.bind": `/environmentvariabledefinitions(${def.environmentvariabledefinitionid})`,
      });
      result[schema] = "created";
    } else if (current.value !== value) {
      await client.patch(`environmentvariablevalues(${current.environmentvariablevalueid})`, { value });
      result[schema] = "updated";
    } else {
      result[schema] = "unchanged";
    }
    console.log(`  ${schema}: ${result[schema]}${SECRET_VARS.has(schema) ? " (value not shown)" : ` = ${value}`}`);
  }
  return result;
}

// ---------------------------------------------------------------------------- application user

async function rootBusinessUnit(client) {
  const id = (await client.get("businessunits?$select=businessunitid&$filter=_parentbusinessunitid_value eq null")).body?.value?.[0]?.businessunitid;
  if (!id) throw new Error("Root business unit not found.");
  return id;
}

/**
 * The application user for `appId` in the root business unit, with each named role associated.
 * Returns { userId, created, rolesAdded: string[] }.
 */
export async function ensureAppUser(client, { appId, roles }) {
  const bu = await rootBusinessUnit(client);
  let userId = (await client.get(`systemusers?$select=systemuserid&$filter=applicationid eq ${appId}`)).body?.value?.[0]?.systemuserid;
  const created = !userId;
  if (created) {
    const res = await client.post(
      "systemusers",
      { applicationid: appId, "businessunitid@odata.bind": `/businessunits(${bu})` },
      { headers: { Prefer: "return=representation" } },
    );
    userId = res.body.systemuserid;
  }
  const rolesAdded = [];
  for (const name of roles) {
    const roleId = (await client.get(
      `roles?$select=roleid&$filter=name eq ${odataLiteral(name)} and _businessunitid_value eq ${bu}`,
    )).body?.value?.[0]?.roleid;
    if (!roleId) throw new Error(`Role '${name}' not found in the root business unit — run sync-role --create first.`);
    const has = (await client.get(
      `systemusers(${userId})/systemuserroles_association?$select=roleid&$filter=roleid eq ${roleId}`,
    )).body?.value?.length;
    if (!has) {
      await client.post(`systemusers(${userId})/systemuserroles_association/$ref`, { "@odata.id": `${client.apiBase}roles(${roleId})` });
      rolesAdded.push(name);
    }
  }
  console.log(`  application user ${userId}: ${created ? "created" : "exists"}; roles added: ${rolesAdded.join(", ") || "none"}`);
  return { userId, created, rolesAdded };
}

// ---------------------------------------------------------------------------- notes on target tables

/** Distinct sss_targetentity across the seeded templates. */
export async function templateTargetTables(client) {
  const rows = (await client.get(`sss_documenttemplates?$select=sss_targetentity`)).body?.value ?? [];
  return [...new Set(rows.map((r) => r.sss_targetentity).filter(Boolean))].sort();
}

/**
 * HasNotes=true on each table (storing a document as a note fails with 0x80040205 otherwise —
 * tenant-setup.md §5.5). EntityDefinitions takes a PUT of the whole definition, not a PATCH of
 * one property, so the definition is read and written back. One PublishXml at the end.
 * Returns the tables that were changed.
 */
export async function enableNotes(client, tables) {
  const changed = [];
  for (const table of tables) {
    const def = (await client.get(`EntityDefinitions(LogicalName=${odataLiteral(table)})`, { okStatuses: [404] }));
    if (def.status === 404) { console.log(`  ${table}: not in this environment; skipped`); continue; }
    if (def.body.HasNotes) continue;
    const body = Object.fromEntries(Object.entries(def.body).filter(([k]) => !k.startsWith("@")));
    await client.request("PUT", `EntityDefinitions(${def.body.MetadataId})`, {
      body: { ...body, HasNotes: true },
      headers: { "MSCRM.MergeLabels": "true" },
    });
    changed.push(table);
  }
  if (changed.length) {
    const xml = `<importexportxml><entities>${changed.map((t) => `<entity>${t}</entity>`).join("")}</entities></importexportxml>`;
    await client.post("PublishXml", { ParameterXml: xml });
  }
  console.log(`  notes enabled on: ${changed.join(", ") || "none needed"} (checked ${tables.length})`);
  return changed;
}

// ---------------------------------------------------------------------------- usage + licence

export async function usage(client) {
  return (await client.post("sss_GetDocGenUsage", {})).body ?? {};
}

/** Add a DocGen Licence row unless one with the same key exists. Returns "created" | "exists". */
export async function addLicence(client, key) {
  const clean = String(key).replace(/\s+/g, "");
  if (!/^SSSDG1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(clean)) throw new Error("That does not look like a DocGen licence key (SSSDG1.<payload>.<signature>).");
  // sss_key is long text, which $filter cannot compare reliably; the table holds a handful of rows.
  const rows = (await client.get("sss_docgenlicenses?$select=sss_key&$top=200")).body?.value ?? [];
  if (rows.some((r) => String(r.sss_key ?? "").replace(/\s+/g, "") === clean)) return "exists";
  await client.post("sss_docgenlicenses", { sss_name: `DocGen licence — installed ${new Date().toISOString().slice(0, 10)}`, sss_key: clean });
  return "created";
}

// ---------------------------------------------------------------------------- CLI

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected argument '${a}'.`);
    const name = a.slice(2);
    if (["manifest", "zip", "version", "app-id", "role", "key"].includes(name)) {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`--${name} needs a value.`);
      if (name === "role") (opts.roles ??= []).push(v);
      else opts[name] = v;
    } else throw new Error(`Unknown option '${a}'.`);
  }
  const need = { preflight: ["manifest"], import: ["zip", "version"], "app-user": ["app-id", "roles"], license: ["key"] };
  if (!cmd || !["preflight", "import", "wait-key", "env-vars", "app-user", "notes", "usage", "license"].includes(cmd)) {
    throw new Error("Usage: install-dataverse.mjs preflight|import|wait-key|env-vars|app-user|notes|usage|license [options]");
  }
  for (const k of need[cmd] ?? []) if (!opts[k]) throw new Error(`${cmd} needs --${k === "roles" ? "role" : k}.`);
  if (opts["app-id"] && !/^[0-9a-f-]{36}$/i.test(opts["app-id"])) throw new Error("--app-id must be a GUID.");
  return { cmd, opts };
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  const client = createClient(getConfig());
  switch (cmd) {
    case "preflight": {
      const manifest = JSON.parse(fs.readFileSync(path.resolve(repoRoot, opts.manifest), "utf8"));
      const { problems, warnings } = await preflight(client, manifest);
      for (const w of warnings) console.log(`  warning: ${w}`);
      for (const p of problems) console.error(`  problem: ${p}`);
      if (problems.length) process.exit(1);
      console.log("  Dataverse preflight passed.");
      break;
    }
    case "import": {
      const zip = fs.readFileSync(path.resolve(repoRoot, opts.zip));
      await importSolution(client, { zipBase64: zip.toString("base64"), version: opts.version });
      break;
    }
    case "wait-key":
      await waitForKey(client);
      console.log(`  The alternate key on ${TEMPLATE_KEY_COLUMN} is Active.`);
      break;
    case "env-vars":
      await setEnvironmentVariables(client, parseAssignments(fs.readFileSync(0, "utf8")));
      break;
    case "app-user":
      await ensureAppUser(client, { appId: opts["app-id"], roles: opts.roles });
      break;
    case "notes":
      await enableNotes(client, await templateTargetTables(client));
      break;
    case "usage": {
      const u = await usage(client);
      console.log(`ORGANIZATION_ID=${u.OrganizationId ?? ""}`);
      console.log(`LICENCE_STATUS=${u.Status ?? ""}`);
      break;
    }
    case "license": {
      console.log(`  licence row: ${await addLicence(client, opts.key)}`);
      const u = await usage(client);
      console.log(`  Status=${u.Status ?? "(none)"}  OrganizationId=${u.OrganizationId ?? ""}`);
      if (u.Status !== "ok") {
        console.error(`  Licence Status is '${u.Status}', not 'ok'. Check the key was issued for OrganizationId ${u.OrganizationId} and that the container has Licensing__PublicKey (LICENSING_PUBLIC_KEY).`);
        process.exit(1);
      }
      break;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`install-dataverse ${process.argv[2] ?? ""} failed: ${err.message}`);
    process.exit(1);
  });
}
