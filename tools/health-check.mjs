// tools/health-check.mjs — end-to-end smoke test for a DocGen install.
//
// Exercises the whole path: sss_GenerateDocument custom API -> plugin -> Azure
// rendering API -> PDF back. If env-var values, the app user/role, or the API
// URL are misconfigured, this fails with the underlying error. Green/red only.
//
// Usage:
//   npm run health -- --env dev [--code <template-code>] [--entity-id <guid>]
//
//   --code       template to render (default: the first active one whose target table has a record)
//   --entity-id  record to render against (default: top-1 row of the template's target table)
//   --env        loads .env.<name> (see tools/dataverse.mjs); else plain env vars
//
// Exit code 0 = healthy, 1 = failed. Callable from setup scripts.

import { loadEnv, getConfig, createClient, odataLiteral, announceTarget } from "./dataverse.mjs";

function parseArgs(argv) {
  const args = { env: undefined, code: undefined, entityId: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--env") args.env = argv[++i];
    else if (a.startsWith("--env=")) args.env = a.slice(6);
    else if (a === "--code") args.code = argv[++i];
    else if (a === "--entity-id") args.entityId = argv[++i];
    else if (a === "--") continue;
  }
  return args;
}

// Resolve a table's entity-set + primary-id attribute (needed to grab a sample row).
async function getEntityMeta(client, logicalName) {
  const res = await client.get(
    `EntityDefinitions(LogicalName=${odataLiteral(logicalName)})` +
      `?$select=EntitySetName,PrimaryIdAttribute`,
  );
  return { entitySet: res.body.EntitySetName, primaryId: res.body.PrimaryIdAttribute };
}

// Id of any one row of the table, or undefined when it is empty or not in this environment.
async function firstRecord(client, table) {
  try {
    const meta = await getEntityMeta(client, table);
    const rows = await client.get(`${meta.entitySet}?$select=${meta.primaryId}&$top=1`);
    return rows.body.value?.[0]?.[meta.primaryId];
  } catch (err) {
    if (err.status === 404) return undefined;
    throw err;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv(args.env);
  const config = getConfig();
  // With no --code / --entity-id this renders the first template that has a record in whatever org
  // it is pointed at, so say which org that is before touching it.
  announceTarget("health-check", config, args.env);
  const client = createClient(config);

  // 1. Pick the template: the named one, else each active template until one has a record to render.
  const candidates = args.code
    ? [(await client.get(`sss_documenttemplates(sss_code=${odataLiteral(args.code)})?$select=sss_code,sss_targetentity`)).body]
    : (await client.get("sss_documenttemplates?$select=sss_code,sss_targetentity&$filter=statecode eq 0&$orderby=sss_code")).body.value ?? [];
  if (!candidates.length) throw new Error("No active sss_documenttemplate rows found — seed templates first.");

  // 2. Pick a record.
  let code, entityId;
  const empty = [];
  for (const { sss_code, sss_targetentity: target } of candidates) {
    if (!target) {
      if (args.code) throw new Error(`Template '${sss_code}' has no sss_targetentity set.`);
      continue;
    }
    entityId = args.entityId ?? (await firstRecord(client, target));
    if (entityId) {
      code = sss_code;
      console.log(`  template: ${code}  (target: ${target})`);
      break;
    }
    empty.push(target);
  }
  if (!entityId) {
    throw new Error(`No rows in '${[...new Set(empty)].join("', '")}' to render against. Pass --entity-id, or add a record.`);
  }
  console.log(`  record:   ${entityId}`);

  // 3. Invoke the custom API and verify a real PDF comes back.
  const started = Date.now();
  const res = await client.post("sss_GenerateDocument", { Code: code, EntityId: entityId });
  const ms = Date.now() - started;
  const b64 = res.body?.FileBase64 ?? "";
  // A base64 PDF starts with "JVBER" ("%PDF" encoded).
  if (!b64.startsWith("JVBER")) {
    throw new Error(`API returned no PDF (FileBase64 did not start with %PDF). FileName='${res.body?.FileName ?? ""}'.`);
  }
  const kb = Math.round((b64.length * 0.75) / 1024);
  console.log(`  pdf:      ${res.body.FileName}  (~${kb} KB, ${ms} ms)`);
  console.log("PASS — DocGen is healthy.");
}

main().catch((err) => {
  console.error(`FAIL — ${err.message}`);
  process.exit(1);
});
