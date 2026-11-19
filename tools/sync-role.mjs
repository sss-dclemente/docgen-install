// tools/sync-role.mjs — create or update a security role from a per-model manifest.
//
// The solution package deliberately ships NO security role: the shipped role would be bound to
// whichever data model it was exported from (a role naming a table the target environment does
// not have fails the import, and privilege-name casing varies per environment). Instead, each
// supported model has a manifest in roles/ and the role is created/synced in the TARGET
// environment, with every id resolved from that environment's own metadata.
//
// THERE ARE TWO MACHINE ROLES (below), and an install needs both. Two HUMAN roles, roles/docgen-user.json
// ('SSS DocGen User') and roles/docgen-template-admin.json ('SSS DocGen Template Admin'), are applied
// the same way and assigned to people, never to an application user; see docs/security-and-compliance.md 4.3c. The role name comes from the manifest's "role"
// field, so which role a command syncs is decided entirely by which file you point it at:
//
//   RENDER — "SSS DocGen API". Assign to the runtime identity: the application user the container
//   app authenticates as, which is also the identity the plugin's token resolves to. Read-only over
//   the DocGen configuration tables.
//
//     node tools/sync-role.mjs --manifest roles/unit4-psa.json        --env prd [--dry-run]
//     node tools/sync-role.mjs --manifest roles/practice-pro-365.json --env dev --create
//
//   SEED — "SSS DocGen Seed". Create/Write/Delete on sss_documenttemplate and sss_templatedataset
//   and nothing else. Assign to a SEPARATE app registration used only by tools/seed.mjs. One file
//   for both models: every privilege in it is model-independent.
//
//     node tools/sync-role.mjs --manifest roles/docgen-seed.json --env dev --create
//
// Both are needed per environment, and they are deliberately not one role: until this split, the
// documented install gave the rendering credential write access to the FetchXML it then executed.
// An environment upgrading from the single-role install must create the Seed role, give the seeder
// its own app user, and re-sync the render role — which REMOVES the template CRUD it used to carry
// (see the ReplacePrivilegesRole note below). Do those in that order, or seeding breaks in between.
//
// Manifest format:
//   {
//     "role": "SSS DocGen API",                // the role name created/synced in the target env
//     "privileges": ["prvReadAccount", ...],   // exact, environment-stable names
//     "tables": { "ts_invoice": ["Read", "AppendTo"], ... }
//       // per-table access types, resolved live from EntityDefinitions(...)?$expand=Privileges —
//       // the ONLY safe way to get privilege names whose casing follows the table schema name
//   }
//   Any other key is ignored, so a manifest may carry free-form notes alongside these.
//
// Flags:
//   --create   create the role (root business unit) when it does not exist
//   --add      extra privilege name(s) on top of the manifest (repeatable)
//   --dry-run  print keep/add/remove and exit without writing
//   --yes      required when the run would REMOVE privileges from an existing role (the whole set is
//              replaced) AND --env is not a known non-production label (dev, tst, test, local,
//              sandbox). Adding privileges, or creating the role, never needs it. --dry-run never does.
//
// Applies with ONE ReplacePrivilegesRole call. Depths: privileges already on the role keep their
// depth; new grants get the deepest the privilege supports (Global for an application user).

import fs from "node:fs";
import path from "node:path";
import {
  loadEnv, getConfig, createClient, odataLiteral, repoRoot, announceTarget, isNonProductionEnv,
} from "./dataverse.mjs";

function parseArgs(argv) {
  const args = { env: undefined, manifest: undefined, add: [], create: false, dryRun: false, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--env") args.env = argv[++i];
    else if (a.startsWith("--env=")) args.env = a.slice("--env=".length);
    else if (a === "--manifest") args.manifest = path.resolve(repoRoot, argv[++i]);
    else if (a === "--add") args.add.push(argv[++i]);
    else if (a === "--create") args.create = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--yes") args.yes = true;
    else if (a === "--") continue;
    else {
      console.error(`Unknown argument '${a}'.`);
      process.exit(1);
    }
  }
  if (!args.manifest) {
    console.error("Usage: node tools/sync-role.mjs --manifest roles/<model>.json --env <name> [--create] [--dry-run] [--yes]");
    process.exit(1);
  }
  return args;
}

/** Deepest depth a privilege supports — Global for an app user whenever allowed. */
function bestDepth(p) {
  if (p.canbeglobal) return "Global";
  if (p.canbedeep) return "Deep";
  if (p.canbelocal) return "Local";
  if (p.canbebasic) return "Basic";
  return "Global";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv(args.env);
  const config = getConfig();
  announceTarget("sync-role", config, args.env);
  const client = createClient(config);

  const manifest = JSON.parse(fs.readFileSync(args.manifest, "utf8"));
  const roleName = manifest.role;
  if (!roleName) throw new Error("Manifest is missing 'role'.");

  // ---- resolve the desired privilege set from THIS environment ---------------
  const resolved = new Map(); // name -> { privilegeid, depthCaps }
  const missing = [];

  for (const name of [...(manifest.privileges ?? []), ...args.add]) {
    const res = await client.get(
      `privileges?$select=privilegeid,name,canbeglobal,canbedeep,canbelocal,canbebasic` +
        `&$filter=name eq ${odataLiteral(name)}`,
    );
    const p = res.body?.value?.[0];
    if (!p) missing.push(name);
    else resolved.set(p.name, p);
  }

  for (const [table, accesses] of Object.entries(manifest.tables ?? {})) {
    const res = await client.get(
      `EntityDefinitions(LogicalName=${odataLiteral(table)})?$select=LogicalName&$expand=Privileges`,
      { okStatuses: [404] },
    );
    if (res.status === 404) {
      missing.push(`${table} (table not found)`);
      continue;
    }
    for (const access of accesses) {
      const p = (res.body.Privileges ?? []).find(
        (x) => String(x.PrivilegeType).toLowerCase() === access.toLowerCase(),
      );
      if (!p) {
        missing.push(`${table}:${access}`);
        continue;
      }
      resolved.set(p.Name, {
        privilegeid: p.PrivilegeId,
        canbeglobal: p.CanBeGlobal,
        canbedeep: p.CanBeDeep,
        canbelocal: p.CanBeLocal,
        canbebasic: p.CanBeBasic,
      });
    }
  }

  if (missing.length) {
    throw new Error(
      `Cannot resolve in this environment: ${missing.join(", ")}. ` +
        `Wrong model manifest for this environment, or the table/privilege does not exist.`,
    );
  }

  // ---- find or create the role ----------------------------------------------
  const roleRes = await client.get(
    `roles?$filter=name eq ${odataLiteral(roleName)} and _parentroleid_value eq null&$select=roleid,name`,
  );
  let role = roleRes.body?.value?.[0];
  if (!role) {
    if (!args.create) {
      throw new Error(`Role '${roleName}' not found. Pass --create to create it (root business unit).`);
    }
    const bu = await client.get(
      `businessunits?$filter=_parentbusinessunitid_value eq null&$select=businessunitid`,
    );
    const buId = bu.body?.value?.[0]?.businessunitid;
    if (!buId) throw new Error("Root business unit not found.");
    if (args.dryRun) {
      console.log(`[dry-run] would CREATE role '${roleName}' in root business unit`);
      role = null;
    } else {
      const created = await client.post(
        "roles",
        { name: roleName, "businessunitid@odata.bind": `/businessunits(${buId})` },
        { headers: { Prefer: "return=representation" } },
      );
      role = { roleid: created.body.roleid, name: roleName };
      console.log(`created role '${roleName}' (${role.roleid})`);
    }
  }

  const live = role
    ? (await client.get(`RetrieveRolePrivilegesRole(RoleId=${role.roleid})`)).body.RolePrivileges
    : [];
  const liveById = new Map(live.map((p) => [p.PrivilegeId.toLowerCase(), p]));

  const desired = [...resolved.values()].map((p) => ({
    PrivilegeId: p.privilegeid,
    Depth: liveById.get(p.privilegeid.toLowerCase())?.Depth ?? bestDepth(p),
  }));
  const desiredIds = new Set(desired.map((d) => d.PrivilegeId.toLowerCase()));
  const removed = live.filter((p) => !desiredIds.has(p.PrivilegeId.toLowerCase()));
  const added = desired.filter((d) => !liveById.has(d.PrivilegeId.toLowerCase()));

  console.log(`role '${roleName}': live ${live.length} -> desired ${desired.length}`);
  console.log(`  add ${added.length}, remove ${removed.length}`);
  for (const p of removed) console.log(`    - ${p.PrivilegeName}`);

  if (args.dryRun) {
    if (removed.length && !isNonProductionEnv(args.env) && !args.yes) {
      console.log(`\nnote: a real run against '${args.env ?? "(no --env)"}' would be refused without --yes (it removes ${removed.length} privilege(s) listed above).`);
    }
    console.log("\n[dry-run] no changes written.");
    return;
  }
  if (role && added.length === 0 && removed.length === 0) {
    console.log("\nNo changes — live role already matches.");
    return;
  }

  // ReplacePrivilegesRole REPLACES: whatever is on the role and not in the manifest is gone. Outside
  // a known non-production environment that needs an explicit --yes. Nothing has been written yet
  // at this point (a role created above is empty, so it never removes anything).
  if (removed.length && !args.yes && !isNonProductionEnv(args.env)) {
    console.error(
      `refusing to replace the privileges of role '${roleName}' in '${args.env ?? "(no --env)"}' without --yes. ` +
        `This would REMOVE ${removed.length} privilege(s) currently on the role:\n` +
        removed.map((p) => `  - ${p.PrivilegeName}`).join("\n") +
        `\nNothing has been written. Re-run with --yes to apply, or --dry-run to review.`,
    );
    process.exit(1);
  }

  await client.post(`roles(${role.roleid})/Microsoft.Dynamics.CRM.ReplacePrivilegesRole`, {
    Privileges: desired,
  });

  const after = (await client.get(`RetrieveRolePrivilegesRole(RoleId=${role.roleid})`)).body
    .RolePrivileges;
  console.log(`\nApplied. Role now holds ${after.length} privileges.`);
  const lost = desired.filter(
    (d) => !after.some((p) => p.PrivilegeId.toLowerCase() === d.PrivilegeId.toLowerCase()),
  );
  if (lost.length) throw new Error(`${lost.length} desired privilege(s) did not stick — investigate.`);
}

main().catch((err) => {
  console.error(`sync-role failed: ${err.message}`);
  process.exit(1);
});
