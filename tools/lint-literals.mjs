// tools/lint-literals.mjs — fail on customer-identifying literals in templates/.
//
// This exists because of a specific, near-miss failure. The reference statement template shipped
// a real firm's wire instruction hard-coded into the WIRE / ACH cell —
//
//     <div class="remit-line">Citizens Business Bank<br>…<br>ABA: 122234149<br>Acct: 0104002395</div>
//
// — while the CHECK cell beside it was correctly bound to {{../remit.checkPayee}}, and the
// sss_remittance loader already supplied bankName/bankAddress/aba/acct/phone. Two of three cells
// were migrated. docs/install.md seeds that template into every tenant, so every client's
// customers would have been told to wire funds to a third party.
//
// The rule that prevents it: a template is a SHAPE, and every customer-specific value in it comes
// from configuration. Anything that looks like a real bank detail, phone number or embedded brand
// asset is therefore a bug wherever it appears in templates/, regardless of whose it is.
//
// Two different bars, because the files have different jobs:
//   template.html   shipped to every tenant. NO literals at all — bind it or drop it.
//   *.json          sample data for preview/lint. Literals are the point, but they must be
//                   visibly fake, so a real value pasted in during debugging fails here.
//
// Usage: node tools/lint-literals.mjs [--root <dir>] [--json]

import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./dataverse.mjs";

const rootArg = process.argv.indexOf("--root");
const root =
  rootArg !== -1 ? path.resolve(process.argv[rootArg + 1]) : path.join(repoRoot, "templates");
const asJson = process.argv.includes("--json");

/** Obviously-fake values. Anything a reader would recognise as a placeholder at a glance. */
const PLACEHOLDER =
  /^(?:[\s\-().+]*0[\s\-().+0]*|x+|n\/a|tbd|placeholder|)$/i;
/** IBANs published as examples by their own issuers (Banco de Portugal, Deutsche Bundesbank).
 * A payment-QR sample needs an IBAN that passes its check digits, which no all-zero placeholder
 * does; these are recognisably the textbook examples rather than anyone's account. */
const EXAMPLE_IBANS = new Set(["PT50000201231234567890154", "DE89370400440532013000"]);
const isPlaceholder = (value) => {
  const s = String(value);
  if (EXAMPLE_IBANS.has(s.replace(/\s/g, "").toUpperCase())) return true;
  if (PLACEHOLDER.test(s)) return true;
  if (/\bexample\b|\btest\b|\bsample\b|\bacme\b/i.test(s)) return true;
  // "P.O. Box 00000" / "Example City, ST 00000": prose around all-zero digits is the house
  // placeholder style, and demanding the whole string be zeros would reject it.
  const digits = s.replace(/\D/g, "");
  return digits.length > 0 && /^0+$/.test(digits);
};

// Findings are (pattern, message) pairs. Each carries its own extractor so the message can quote
// the offending literal — a linter that says "line 441 is wrong" without saying what costs more
// time than it saves.
const HTML_RULES = [
  {
    name: "embedded-image",
    re: /data:image\/[a-z0-9+.-]+;base64,[A-Za-z0-9+/=]{40,}/gi,
    message: (m) =>
      `embedded ${m.slice(0, m.indexOf(";"))} asset (${m.length} chars) — a logo committed here ships to every tenant. Bind it or move it to a per-client overlay.`,
  },
  {
    name: "routing-number",
    re: /\b(?:ABA|routing(?:\s+number)?)\b\s*[:#]?\s*(\d[\d\s-]{7,})/gi,
    message: (m, g) => `hard-coded routing/ABA number "${g.trim()}" — bind {{remit.aba}}.`,
    capture: 1,
  },
  {
    name: "account-number",
    re: /\b(?:acct|account\s*(?:no|number|#))\b\s*[:#.]?\s*(\d[\d\s-]{4,})/gi,
    message: (m, g) => `hard-coded account number "${g.trim()}" — bind {{remit.acct}}.`,
    capture: 1,
  },
  {
    name: "phone-number",
    re: /(\(\d{3}\)\s*\d{3}[-.\s]\d{4}|\b\d{3}[-.]\d{3}[-.]\d{4}\b)/g,
    message: (m) => `hard-coded phone number "${m}" — bind {{remit.phone}}.`,
  },
  {
    name: "long-digit-run",
    // Only digits and '.' guard the edges, so a run is not split mid-decimal. Deliberately NOT
    // '>' and '<': a text node begins right after '>', which is precisely where a pasted account
    // number would sit, and excluding it blinded the rule to <div>122234149</div>.
    re: /(?<![\d.])(\d{9,})(?![\d.])/g,
    message: (m) =>
      `bare ${m.length}-digit literal "${m}" — if this is an account, routing or tax id, bind it.`,
    // Dynamics OptionSet codes are nine digits (msdyn_transactiontypecode = 192350000) and the
    // templates document their dataset filters in comments. Those are not customer data and are
    // never rendered, so this rule alone ignores comments; every other rule still reads them,
    // because a logo or a wire instruction parked in a comment is still shipped.
    skipComments: true,
  },
];

/** Remittance keys in sample data whose values must be visibly fake. */
const SAMPLE_KEYS = new Set([
  "aba", "acct", "account", "routing", "phone", "bankname", "bankaddress",
  "checkpayee", "checkaddress", "onlineurl",
]);

const findings = [];

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

function lintHtml(rel, text) {
  // Strip mustaches first: "ABA: {{../remit.aba}}" is the FIXED form, and a rule that fired on it
  // would punish the correct code. Replaced with a space rather than removed so offsets stay sane
  // enough for a line number.
  const masked = text.replace(/\{\{[^}]*\}\}/g, (m) => " ".repeat(m.length));
  const noComments = masked.replace(/<!--[\s\S]*?-->/g, (m) => " ".repeat(m.length));
  for (const rule of HTML_RULES) {
    const subject = rule.skipComments ? noComments : masked;
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(subject)) !== null) {
      const literal = rule.capture ? m[rule.capture] : m[0];
      if (isPlaceholder(literal.replace(/\D/g, "") === "" ? literal : literal.replace(/\D/g, "")))
        continue;
      findings.push({
        file: rel,
        line: lineOf(subject, m.index),
        rule: rule.name,
        message: rule.message(m[0], m[rule.capture ?? 0]),
      });
    }
  }
}

function lintSample(rel, text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return; // not our job; lint-template reports malformed sample data
  }
  const visit = (node, trail) => {
    if (Array.isArray(node)) return node.forEach((v, i) => visit(v, [...trail, i]));
    if (node && typeof node === "object")
      return Object.entries(node).forEach(([k, v]) => visit(v, [...trail, k]));
    const key = String(trail[trail.length - 1] ?? "").toLowerCase();
    const parentKey = String(trail[trail.length - 2] ?? "").toLowerCase();
    // checkAddress is an array of lines, so the leaf key is an index — fall back to its parent.
    const effective = SAMPLE_KEYS.has(key) ? key : SAMPLE_KEYS.has(parentKey) ? parentKey : null;
    if (!effective || node === null || node === "") return;
    if (isPlaceholder(node)) return;
    findings.push({
      file: rel,
      line: lineOf(text, Math.max(0, text.indexOf(String(node)))),
      rule: "real-sample-value",
      message:
        `sample value ${trail.join(".")} = ${JSON.stringify(node)} is not visibly fake. ` +
        `Sample data ships in the repo — use the placeholders from remittance.sample.json.`,
    });
  };
  visit(data, []);
}

if (!fs.existsSync(root)) {
  console.error(`No such directory: ${root}`);
  process.exit(2);
}

let scanned = 0;
for (const file of walk(root)) {
  const rel = path.relative(repoRoot, file);
  if (/\.html?$/i.test(file)) {
    lintHtml(rel, fs.readFileSync(file, "utf8"));
    scanned++;
  } else if (/\.json$/i.test(file)) {
    lintSample(rel, fs.readFileSync(file, "utf8"));
    scanned++;
  }
}

if (asJson) {
  console.log(JSON.stringify({ scanned, findings }, null, 2));
} else if (findings.length) {
  console.error(`\nLITERAL LINT FAILED — ${findings.length} finding(s) in ${scanned} file(s):\n`);
  for (const f of findings) console.error(`  ${f.file}:${f.line}  [${f.rule}]\n    ${f.message}`);
  console.error(
    "\nTemplates are shapes: every customer-specific value comes from sss_remittance or a" +
      " per-client overlay, never from the file that ships to every tenant.",
  );
}
if (findings.length) process.exit(1);
if (!asJson) console.log(`Literal lint passed — ${scanned} file(s), no customer-identifying literals.`);
