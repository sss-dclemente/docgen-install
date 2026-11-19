// tools/seed-remittance.mjs — seed sss_remittance rows from a LOCAL, per-deployment file.
//
// Remittance details (bank account, ABA, check address, payment URL) are CLIENT data, not
// product configuration — they must never live in this repository or in the solution package.
// This tool reads them from a local JSON file (gitignored by default) and upserts them.
//
// Usage:
//   node tools/seed-remittance.mjs --env <name> [--file remittance.json] [--dry-run]
//
// File format (see remittance.sample.json):
//   [
//     { "name": "default",            // sss_name; row WITHOUT accountNumber = org-wide default
//       "onlineUrl": "...", "checkPayee": "...",
//       "checkAddress": ["line 1", "line 2"],   // array of lines (stored newline-joined)
//       "bankName": "...", "bankAddress": "...", "aba": "...", "acct": "...", "phone": "...",
//       "accountNumber": "A-0042" }   // optional: account.accountnumber for a per-account row
//   ]
//
// Idempotent: rows are matched by account (or "no account" for the default); unchanged rows
// are skipped, changed fields PATCHed, missing rows POSTed. Nothing is deleted.

import fs from "node:fs";
import path from "node:path";
import { loadEnv, getConfig, createClient, odataLiteral, repoRoot, announceTarget } from "./dataverse.mjs";

function parseArgs(argv) {
  const args = { env: undefined, file: path.join(repoRoot, "remittance.json"), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--env") args.env = argv[++i];
    else if (a.startsWith("--env=")) args.env = a.slice("--env=".length);
    else if (a === "--file") args.file = path.resolve(argv[++i]);
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--") continue;
    else {
      console.error(`Unknown argument '${a}'.`);
      process.exit(1);
    }
  }
  return args;
}

const FIELDS = {
  onlineUrl: "sss_onlineurl",
  checkPayee: "sss_checkpayee",
  checkAddress: "sss_checkaddress", // array in the file, newline-joined in Dataverse
  bankName: "sss_bankname",
  bankAddress: "sss_bankaddress",
  aba: "sss_aba",
  acct: "sss_acct",
  phone: "sss_phone",
};

const norm = (v) => (v === undefined || v === null || v === "" ? null : v);

function desiredAttributes(row) {
  const out = { sss_name: row.name ?? "default" };
  for (const [key, attr] of Object.entries(FIELDS)) {
    const value = row[key];
    out[attr] = norm(Array.isArray(value) ? value.join("\n") : value);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv(args.env);

  if (!fs.existsSync(args.file)) {
    console.error(
      `Remittance file not found: ${args.file}\n` +
        `Copy remittance.sample.json, fill in the client's real values, and keep it out of git.`,
    );
    process.exit(1);
  }
  const rows = JSON.parse(fs.readFileSync(args.file, "utf8"));
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("File must be a non-empty array.");

  const config = getConfig();
  announceTarget("seed-remittance", config, args.env);
  const client = createClient(config);
  let writes = 0;

  for (const row of rows) {
    const desired = desiredAttributes(row);
    let accountBind = null;
    let filter;
    if (row.accountNumber) {
      const acc = await client.get(
        `accounts?$filter=accountnumber eq ${odataLiteral(row.accountNumber)}&$select=accountid`,
      );
      const account = acc.body?.value?.[0];
      if (!account) throw new Error(`No account with accountnumber '${row.accountNumber}'.`);
      accountBind = `/accounts(${account.accountid})`;
      filter = `_sss_accountid_value eq ${account.accountid}`;
    } else {
      filter = `_sss_accountid_value eq null`;
    }

    const existingRes = await client.get(
      `sss_remittances?$filter=${filter} and statecode eq 0&$select=sss_remittanceid,${Object.values(FIELDS).join(",")},sss_name&$top=1`,
    );
    const existing = existingRes.body?.value?.[0];
    const label = row.accountNumber ? `account ${row.accountNumber}` : "org default";

    if (!existing) {
      writes++;
      if (args.dryRun) {
        console.log(`would CREATE sss_remittance (${label})`);
        continue;
      }
      await client.post("sss_remittances", {
        ...desired,
        ...(accountBind ? { "sss_accountid@odata.bind": accountBind } : {}),
      });
      console.log(`created sss_remittance (${label})`);
      continue;
    }

    const patch = {};
    for (const [key, value] of Object.entries(desired)) {
      if (norm(existing[key]) !== value) patch[key] = value;
    }
    if (Object.keys(patch).length === 0) {
      console.log(`unchanged (${label})`);
      continue;
    }
    writes++;
    if (args.dryRun) {
      console.log(`would UPDATE (${label}) [${Object.keys(patch).join(", ")}]`);
      continue;
    }
    await client.patch(`sss_remittances(${existing.sss_remittanceid})`, patch);
    console.log(`updated (${label}) [${Object.keys(patch).join(", ")}]`);
  }

  console.log(writes === 0 ? "Done — no changes." : `Done — ${writes} ${args.dryRun ? "planned" : "applied"} write(s).`);
}

main().catch((err) => {
  console.error(`seed-remittance failed: ${err.message}`);
  process.exit(1);
});
