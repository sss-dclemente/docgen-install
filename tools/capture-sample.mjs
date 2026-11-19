// tools/capture-sample.mjs — capture a template's real data tree into sample.json.
//
// Usage:
//   npm run capture-sample <code> -- --entity-id <guid> --env dev [--out sample.json]
//
//   <code>             template code or path (e.g. invoice-summary, or
//                      practice-pro-365/invoice-summary)
//   --entity-id        the target record to run the template's datasets against
//   --env              which .env.<name> to load (see "Synthetic data only" below)
//   --out <file>       output file relative to the template folder (default: sample.json)
//   --allow-real-data  acknowledge the environment holds real client data and that you are
//                      responsible for scrubbing the output before committing
//
// Calls the sss_GenerateDocument custom API with Output="data", which runs the real pipeline
// (FetchXML -> TreeBuilder -> Enricher) and returns the enriched tree as JSON without rendering
// a document. The capture is therefore exactly the shape a template sees at generation time,
// enrichment included (totals, aging buckets, billName, clientNumber, paymentTermsText, ...),
// and is directly loadable by `npm run preview`.
//
// This replaces a version that queried Dataverse directly and reimplemented the flatten and
// tree-building logic in JavaScript. That port had to stay bit-identical to the C# with nothing
// enforcing it, and could not produce enrichment fields at all — so authors were told to hand-add
// them, which is why most templates never got usable sample data.
//
// Synthetic data only
// -------------------
// The captured tree contains whatever the datasets select — client names, addresses, invoice
// amounts — and sample.json is committed to git. Capture only from an environment whose data is
// synthetic. This tool refuses to run against a production environment and warns for anything not
// known to be synthetic; --allow-real-data overrides both.

import fs from "node:fs";
import path from "node:path";
import { loadEnv, getConfig, createClient } from "./dataverse.mjs";
import { resolveTemplateDir, templateCode } from "./templates.mjs";

const GUID_RE = /^\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$/;

/** Environments whose data is synthetic, and so safe to capture into a committed file. */
const SYNTHETIC_ENVS = new Set(["dev"]);
/** Environments holding real client data; capture is refused outright. */
const REAL_DATA_ENVS = new Set(["prd", "prod", "production"]);

function parseArgs(argv) {
  const args = {
    positionals: [], entityId: undefined, env: undefined, out: "sample.json", allowRealData: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--entity-id") args.entityId = argv[++i];
    else if (a.startsWith("--entity-id=")) args.entityId = a.slice("--entity-id=".length);
    else if (a === "--env") args.env = argv[++i];
    else if (a.startsWith("--env=")) args.env = a.slice("--env=".length);
    else if (a === "--out") args.out = argv[++i];
    else if (a.startsWith("--out=")) args.out = a.slice("--out=".length);
    else if (a === "--allow-real-data") args.allowRealData = true;
    else if (a === "--") continue;
    else args.positionals.push(a);
  }
  return args;
}

/**
 * Enforce the synthetic-data-only rule. Throws for a known production environment; warns for
 * anything not known to be synthetic. --allow-real-data downgrades both to a warning.
 * @param {string|undefined} env
 * @param {boolean} allowRealData
 */
export function checkEnvironment(env, allowRealData) {
  const name = (env ?? "").toLowerCase();
  if (allowRealData) {
    console.warn(
      "WARNING: --allow-real-data given. The captured sample may contain real client data; " +
        "scrub it before committing.",
    );
    return;
  }
  if (REAL_DATA_ENVS.has(name)) {
    throw new Error(
      `refusing to capture from '${env}': sample.json is committed to git and this environment ` +
        "holds real client data. Capture from a synthetic-data environment (--env dev), or pass " +
        "--allow-real-data if you accept responsibility for scrubbing the output.",
    );
  }
  if (!SYNTHETIC_ENVS.has(name)) {
    console.warn(
      `WARNING: '${env ?? "(no --env)"}' is not a known synthetic-data environment. The output is ` +
        "committed to git, so only capture where the data is synthetic.",
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const code = args.positionals[0];
  if (!code || !args.entityId) {
    console.error(
      "Usage: npm run capture-sample <code> -- --entity-id <guid> --env dev [--out sample.json]",
    );
    process.exit(1);
  }
  if (!GUID_RE.test(args.entityId)) {
    console.error(`--entity-id is not a valid GUID: ${args.entityId}`);
    process.exit(1);
  }
  const entityId = args.entityId.replace(/[{}]/g, "").toLowerCase();

  checkEnvironment(args.env, args.allowRealData);
  loadEnv(args.env);

  const dir = resolveTemplateDir(code);
  const resolvedCode = templateCode(dir);
  const client = createClient(getConfig());

  process.stderr.write(`capturing '${resolvedCode}' for ${entityId}... `);
  const res = await client.post("sss_GenerateDocument", {
    Code: resolvedCode,
    EntityId: entityId,
    Output: "data",
  });

  const content = res.body?.Content;
  if (typeof content !== "string") {
    throw new Error(
      "sss_GenerateDocument returned no Content. Check that the API is deployed with Output " +
        "support and that the custom API carries the Output request parameter and the Content " +
        "response property.",
    );
  }

  let tree;
  try {
    tree = JSON.parse(content);
  } catch (err) {
    throw new Error(`Content was not valid JSON: ${err.message}`);
  }
  process.stderr.write("ok\n");

  // Re-stringify locally so the file matches the 2-space + trailing-newline format of the
  // committed samples regardless of how the API indents, keeping diffs clean.
  const outPath = path.join(dir, args.out);
  fs.writeFileSync(outPath, JSON.stringify(tree, null, 2) + "\n");
  console.log(outPath);
  console.log(`Preview it with: npm run preview ${resolvedCode}`);
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith("capture-sample.mjs")) {
  main().catch((err) => {
    console.error(`capture-sample failed: ${err.message}`);
    process.exit(1);
  });
}
