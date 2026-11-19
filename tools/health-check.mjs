// tools/health-check.mjs — end-to-end smoke test for a DocGen install.
//
// Exercises the whole path: sss_GenerateDocument custom API -> plugin -> Azure
// rendering API -> PDF back. If env-var values, the app user/role, or the API
// URL are misconfigured, this fails with the underlying error. Green/red only.
//
// Usage:
//   npm run health -- --env dev [--code <template-code>] [--entity-id <guid>]
//
//   --code       template to render (default: the first sss_documenttemplate found)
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv(args.env);
  const config = getConfig();
  // With no --code / --entity-id this renders the FIRST template and FIRST record of whatever org
  // it is pointed at, so say which org that is before touching it.
  announceTarget("health-check", config, args.env);
  const client = createClient(config);

  // 1. Pick the template.
  let code = args.code;
  let target;
  if (code) {
    const t = await client.get(
      `sss_documenttemplates(sss_code=${odataLiteral(code)})?$select=sss_code,sss_targetentity`,
    );
    target = t.body.sss_targetentity;
  } else {
    const t = await client.get(
      `sss_documenttemplates?$select=sss_code,sss_targetentity&$top=1`,
    );
    if (!t.body.value?.length) throw new Error("No sss_documenttemplate rows found — seed templates first.");
    code = t.body.value[0].sss_code;
    target = t.body.value[0].sss_targetentity;
  }
  if (!target) throw new Error(`Template '${code}' has no sss_targetentity set.`);
  console.log(`  template: ${code}  (target: ${target})`);

  // 2. Pick a record.
  let entityId = args.entityId;
  if (!entityId) {
    const meta = await getEntityMeta(client, target);
    const rows = await client.get(`${meta.entitySet}?$select=${meta.primaryId}&$top=1`);
    if (!rows.body.value?.length) {
      throw new Error(`No rows in '${target}' to render against. Pass --entity-id, or add a record.`);
    }
    entityId = rows.body.value[0][meta.primaryId];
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
