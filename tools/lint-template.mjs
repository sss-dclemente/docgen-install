// tools/lint-template.mjs — check a template's bindings against its sample data.
//
// Usage:
//   npm run lint-template <code>                 # one template
//   npm run lint-template -- --all               # every template in the catalog
//   npm run lint-template -- --all --max-unchecked 30   # tolerate a known coverage gap
//   npm run lint-template <code> -- --data sample-credit.json
//   npm run lint-template <code> -- --json       # machine-readable output
//   npm run lint-template -- --all --fail-on-format-warnings   # promote COR-05 warnings to failures
//
// Coverage is part of the result, not a footnote. The binding check needs a sample.json, only 1
// of 31 templates has one, and `--all` used to end with "0 error(s) across 31 template(s)" and
// exit 0 — a blocking CI step reporting success for a check it had run 31 times but answered
// once. So `--all` now counts UNCHECKED templates and fails on them: the honest default is that
// an unverified template is not a passing template. Because sample data can only come from a live
// org (capture-sample), the gap is real and cannot be closed in CI, so --max-unchecked <N> buys
// the transitional period — but it must be written down at the call site, where a reviewer sees
// how much is unverified, instead of being hidden inside this tool.
//
// Why an AST walk rather than Handlebars' ThrowOnUnresolvedBindingExpression: the C# option
// throws on the FIRST unresolved binding, so it can never report a full picture, and it cannot
// distinguish an output position from a block condition. The templates lean on that distinction
// heavily — 26 {{#if}}, 1 {{#unless}} and 14 {{#each}} guard values that are legitimately absent
// (StatementEnricher sets creditBalanceMessage to null by design; `@formatted` keys exist only
// when Dataverse returned a formatted value). A lint that flagged those would cry wolf and get
// switched off, so classification is the whole point:
//
//   error    a path in an OUTPUT position ({{x}}, or a helper argument) that does not exist
//   ok       a path used only as a block condition ({{#if x}}) — absence is the question, not a bug
//   unknown  a path inside {{#each}} over an empty/unresolvable collection — unverifiable here
//
// Path resolution reuses tools/preview.mjs, which documents behavioural parity with the C#
// HandlebarsRenderer (including the OrdinalIgnoreCase fallback), so lint and preview agree.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Handlebars from "handlebars";
import { resolveTemplateDir, templateCode, discoverTemplateDirs } from "./templates.mjs";
import { normalizeNumericSegments, resolveCulture } from "./preview.mjs";
import { collectOutputNames } from "./fetchxml.mjs";
import { validateParameters } from "./template-parameters.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Helpers registered by the C# renderer (HandlebarsRenderer.RegisterHelpers) plus Handlebars builtins. */
const HELPERS = new Set([
  "currency", "number", "formatDate", "sum", "max", "pct", "qr", "epcQr", "rfReference", "markdown", "groupBy", "dataUri",
  "eq", "ne", "gt", "gte", "lt",
  "if", "unless", "each", "with", "lookup", "log", "else",
]);

/** Block helpers that change the inner context, and how. */
const SCOPE_BLOCKS = new Set(["each", "with", "groupBy"]);

/**
 * Walk a dotted path reporting whether every segment was PRESENT, which is different from
 * whether the value is null: `creditBalanceMessage: null` exists and is legitimate, while a
 * misspelled `invoicenumbr` does not exist and is a bug. Mirrors ResolvePath's case-insensitive
 * fallback for the OrdinalIgnoreCase dictionaries the C# pipeline produces.
 * @returns {{exists: boolean, value: unknown}}
 */
function probePath(root, parts) {
  let current = root;
  for (const segment of parts) {
    if (current === null || current === undefined) return { exists: false, value: undefined };
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return { exists: false, value: undefined };
      const i = Number(segment);
      if (i >= current.length) return { exists: false, value: undefined };
      current = current[i];
      continue;
    }
    if (typeof current !== "object") return { exists: false, value: undefined };
    if (Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
      continue;
    }
    const found = Object.keys(current).find((k) => k.toLowerCase() === segment.toLowerCase());
    if (found === undefined) return { exists: false, value: undefined };
    current = current[found];
  }
  return { exists: true, value: current };
}

/** A lexical scope: the data at this nesting level, or unknown when it could not be determined. */
function scope(data, known = true) {
  return { data, known };
}

/**
 * Structural check of dataset iteration against the manifest. Needs NO sample data, which matters
 * because only 1 of 16 templates has any — so this is the only check that covers the rest today.
 *
 * Three real bugs this catches, all currently silent:
 *  - iterating a CHILD dataset at root scope. `openinvoices` is declared `parentDataset:
 *    ts_invoice`, so it lives on each invoice row; four draft statement templates do
 *    `{{#each openinvoices}}` at root with no enclosing `{{#each ts_invoice}}` at all, so it is
 *    always empty.
 *  - iterating a dataset name that the manifest does not declare. `invoice-detailed` iterates
 *    `ts_invoiceitemsummary` while its manifest declares `ts_invoiceitem`.
 *  - a path with more `../` than there are enclosing blocks. Eleven practice-pro templates print
 *    their firm's name as `{{../remit.checkPayee}}` at ROOT scope, where there is no parent frame:
 *    every one of them has been rendering a blank wordmark. The binding pass has always detected
 *    this, and never ran on those templates because none of them has a sample.json — so the check
 *    lives here, where it belongs, because scope depth is structure and needs no data at all.
 *  - the inverse: a ROOT-anchored path used inside the block that already scoped to it. Six
 *    practice-pro templates write `{{ts_invoice.0.ts_accountid.name}}` inside
 *    `{{#with ts_invoice.0}}`, which looks for a field called `ts_invoice` on an invoice row and
 *    finds nothing, so the entire Bill To block prints empty.
 *
 * Only `{{#each}}`/`{{#with}}` subjects are checked, and only against names that are dataset names
 * somewhere in the catalog (`vocabulary`). That keeps false positives near zero: a field which
 * merely happens to share a name with a dataset is never in an iteration subject position.
 *
 * @param {string} source template.html
 * @param {{datasets?: Array<{name: string, parentDataset: string|null}>}} manifest
 * @param {Set<string>} vocabulary every dataset name declared by any template
 */
export function lintStructure(source, manifest, vocabulary) {
  const findings = [];
  const datasets = manifest.datasets ?? [];
  const declared = new Map(datasets.map((d) => [d.name, d.parentDataset ?? null]));

  let ast;
  try {
    ast = Handlebars.parse(normalizeNumericSegments(source));
  } catch (err) {
    // Reported here, not deferred to the binding pass: that pass only runs when the template has
    // a sample.json, so on every template without one a syntax error used to be swallowed and the
    // template reported "0 errors" while failing at render. Handlebars parses inside HTML
    // comments too, so an explanatory comment mentioning {{#if}} is a real syntax error.
    // lintDir drops this finding when the binding pass runs, so it is never double-reported.
    return { findings: [{ path: "(parse)", kind: "error", position: "syntax", line: 0, message: err.message }] };
  }

  /** A path that walks further up than there are enclosing scopes can only ever render empty. */
  const checkDepth = (node, depth) => {
    if (node?.type !== "PathExpression" || (node.depth ?? 0) <= depth) return;
    findings.push({
      path: node.original, kind: "error", position: "depth",
      line: node.loc?.start?.line ?? 0,
      message: `'${node.original}' goes ${node.depth} level(s) up from a scope ${depth} block(s) `
        + "deep; there is no frame above the root, so this always renders empty",
    });
  };

  /**
   * A path that re-states the collection it is already inside. `{{#with ts_invoice.0}}` makes the
   * context an invoice ROW, so `{{ts_invoice.0.ts_accountid.name}}` within it asks that row for a
   * field called `ts_invoice` — always absent, always blank, never an error.
   *
   * `{{#groupBy}}` is excluded, and must be: its body runs against a synthesised `{ key, items }`,
   * so `{{items}}` inside `{{#groupBy items …}}` is the inner group and entirely correct. Reading
   * the AST alone, that reads identical to the bug — `psa-invoice-groupped` nests exactly that way
   * — which is why the exclusion is by helper and not by name.
   */
  const checkShadowed = (node, subjects) => {
    if (node?.type !== "PathExpression" || (node.depth ?? 0) !== 0) return;
    const head = node.parts?.[0];
    if (!head || !subjects.includes(head)) return;
    findings.push({
      path: node.original, kind: "error", position: "shadowed",
      line: node.loc?.start?.line ?? 0,
      message: `'${node.original}' starts from '${head}', but the enclosing block already scoped `
        + `to it; inside, '${head}' would have to be a field of the row and is not — drop the prefix`,
    });
  };

  /** Both path checks, applied wherever a PathExpression appears. */
  const checkPath = (node, depth, subjects) => {
    checkDepth(node, depth);
    checkShadowed(node, subjects);
  };

  /** Every path an expression touches: its own, its parameters and its hash values. */
  const checkExpression = (node, depth, subjects) => {
    if (!node) return;
    if (node.type === "PathExpression") return checkPath(node, depth, subjects);
    // node.path is the helper name for a helper call and the value itself for a plain mustache,
    // so it goes through the same pair of checks rather than only the depth one.
    if (node.path) checkPath(node.path, depth, subjects);
    for (const param of node.params ?? []) checkExpression(param, depth, subjects);
    for (const pair of node.hash?.pairs ?? []) checkExpression(pair.value, depth, subjects);
  };

  const visit = (program, depth, subjects = []) => {
    for (const stmt of program.body ?? []) {
      if (stmt.type === "MustacheStatement") {
        checkExpression(stmt, depth, subjects);
        continue;
      }
      if (stmt.type !== "BlockStatement") continue;
      const helper = stmt.path?.parts?.[0];
      const subject = stmt.params?.[0];

      // The subject and any other arguments are evaluated in the scope AROUND the block, so they
      // are checked against this depth and these subjects, not the ones the body runs at.
      checkExpression(stmt, depth, subjects);

      if (SCOPE_BLOCKS.has(helper) && subject?.type === "PathExpression") {
        // The dataset being iterated is the last non-numeric segment of the subject path.
        const segments = subject.parts.filter((p) => !/^\d+$/.test(p));
        const name = segments[segments.length - 1];
        const line = subject.loc?.start?.line ?? 0;

        if (name && vocabulary.has(name) && !declared.has(name)) {
          findings.push({
            path: subject.original, kind: "error", position: "dataset", line,
            message: `no dataset named '${name}' in this manifest (declared: ${[...declared.keys()].join(", ")})`,
          });
        } else if (name && declared.get(name) && segments.length === 1 && depth === 0) {
          // A child dataset iterated at root: it only ever exists on its parent's rows.
          findings.push({
            path: subject.original, kind: "error", position: "dataset", line,
            message: `'${name}' is a child of '${declared.get(name)}'; iterate it inside {{#each ${declared.get(name)}}}`,
          });
        }
      }

      // groupBy body runs against { key, items }, which shares no names with its subject, so it
      // contributes nothing to shadow.
      const inner = helper === "each" || helper === "with"
        ? [...subjects, subject?.parts?.[0]].filter(Boolean)
        : subjects;
      if (stmt.program) visit(stmt.program, SCOPE_BLOCKS.has(helper) ? depth + 1 : depth, inner);
      if (stmt.inverse) visit(stmt.inverse, depth, subjects);
    }
  };

  visit(ast, 0);
  return { findings };
}

/**
 * Lint one template source against one data object.
 * @returns {{findings: Array<{path: string, kind: string, position: string, line: number}>}}
 */
export function lintTemplate(source, data) {
  const findings = [];
  let ast;
  try {
    // Templates are written for Handlebars.Net, which allows bare numeric segments
    // ({{ts_invoice.0.ts_name}}); handlebars-js will not parse those at all.
    ast = Handlebars.parse(normalizeNumericSegments(source));
  } catch (err) {
    return { findings: [{ path: "(parse)", kind: "error", position: "syntax", line: 0, message: err.message }] };
  }

  const record = (node, kind, position) => {
    findings.push({
      path: node.original,
      kind,
      position,
      line: node.loc?.start?.line ?? 0,
    });
  };

  /**
   * Check one PathExpression. `position` is "output" (must exist) or "condition" (may be absent).
   * Returns the probe so callers can derive an inner scope.
   */
  const check = (node, scopes, position, blockParams) => {
    // @first / @index / @key and friends are runtime data variables, not template data.
    if (node.data) return { exists: true, value: undefined };
    // `this` / `.` refers to the current context, which exists by construction.
    if (node.parts.length === 0) return { exists: true, value: scopes[scopes.length - 1].data };
    // {{#each x as |item|}} — a block param shadows the data.
    if (blockParams.has(node.parts[0])) return { exists: true, value: undefined };

    const index = scopes.length - 1 - (node.depth ?? 0);
    if (index < 0) {
      record(node, "error", "depth"); // more ../ than there are enclosing blocks
      return { exists: false, value: undefined };
    }
    const target = scopes[index];
    const probe = probePath(target.data, node.parts);

    if (!probe.exists) {
      // Inside an unverifiable scope we cannot tell a typo from absent sample data.
      if (!target.known) record(node, "unknown", position);
      else if (position === "output") record(node, "error", position);
      else record(node, "ok", position);
    }
    return probe;
  };

  const isHelperCall = (node) =>
    node.path?.type === "PathExpression" &&
    node.path.depth === 0 &&
    node.path.parts.length === 1 &&
    HELPERS.has(node.path.parts[0]);

  /** Check the data-path arguments of a helper call; they are output values. */
  const checkParams = (node, scopes, blockParams) => {
    for (const param of node.params ?? []) {
      if (param.type === "PathExpression") check(param, scopes, "output", blockParams);
      else if (param.type === "SubExpression") visitExpression(param, scopes, blockParams);
    }
    for (const pair of node.hash?.pairs ?? []) {
      if (pair.value?.type === "PathExpression") check(pair.value, scopes, "output", blockParams);
    }
  };

  const visitExpression = (node, scopes, blockParams) => {
    if (isHelperCall(node)) checkParams(node, scopes, blockParams);
    else if (node.path?.type === "PathExpression") check(node.path, scopes, "output", blockParams);
  };

  const visitProgram = (program, scopes, blockParams) => {
    const params = new Set([...blockParams, ...(program.blockParams ?? [])]);
    for (const stmt of program.body ?? []) visitStatement(stmt, scopes, params);
  };

  const visitStatement = (stmt, scopes, blockParams) => {
    switch (stmt.type) {
      case "ContentStatement":
      case "CommentStatement":
        return;

      case "MustacheStatement":
      case "PartialStatement":
        visitExpression(stmt, scopes, blockParams);
        return;

      case "BlockStatement": {
        const helper = stmt.path?.parts?.[0];
        const subject = stmt.params?.[0];

        // The block's subject is a CONDITION, not an output: {{#if x}} asks whether x is there.
        let probe = { exists: false, value: undefined };
        if (subject?.type === "PathExpression") {
          probe = check(subject, scopes, "condition", blockParams);
        } else if (subject?.type === "SubExpression") {
          visitExpression(subject, scopes, blockParams);
        }
        // Any further params are ordinary arguments (e.g. groupBy's dotted-path string).
        for (const extra of (stmt.params ?? []).slice(1)) {
          if (extra.type === "PathExpression") check(extra, scopes, "output", blockParams);
        }

        let inner = scopes;
        if (SCOPE_BLOCKS.has(helper)) {
          inner = [...scopes, innerScope(helper, probe)];
        }
        if (stmt.program) visitProgram(stmt.program, inner, blockParams);
        // The {{else}} branch runs with the OUTER context, not the iterated one.
        if (stmt.inverse) visitProgram(stmt.inverse, scopes, blockParams);
        return;
      }

      default:
        return;
    }
  };

  /**
   * The context inside a scope-changing block. Lint {{#each}} against the FIRST element as a
   * representative row; an empty or unresolvable collection yields an unknown scope so its body
   * is reported as "unknown" rather than falsely as "error".
   */
  const innerScope = (helper, probe) => {
    if (!probe.exists) return scope({}, false);
    const value = probe.value;
    if (helper === "with") return scope(value ?? {}, value !== null && value !== undefined);
    if (helper === "groupBy") {
      const items = Array.isArray(value) ? value : [];
      return scope({ key: null, items }, items.length > 0);
    }
    // each
    if (Array.isArray(value)) {
      return value.length > 0 ? scope(value[0], true) : scope({}, false);
    }
    if (value && typeof value === "object") return scope(value, true);
    return scope({}, false);
  };

  visitProgram(ast, [scope(data, true)], new Set());
  return { findings };
}


// ---------------------------------------------------------------------------
// Formatted-value bindings (COR-05)
// ---------------------------------------------------------------------------

/**
 * Names the C# enrichers can write into the tree: every identifier-shaped string literal in
 * src/SssDocGen.Api/Services/*Enricher.cs. This is deliberately a superset (it also picks up
 * lookup keys and messages that merely look like identifiers) — the check below only ever
 * REPORTS a name that is absent from this set, so over-collecting can only hide a typo, never
 * invent one. `Provides` only lists top-level keys (`totals`); the leaves a template binds
 * (`totals.amountDue`, `aging.over30`) are set in the Enrich body, hence the literal scan.
 * @returns {Set<string>} lower-cased
 */
export function enricherNames(servicesDir = path.join(repoRoot, "src", "SssDocGen.Api", "Services")) {
  const names = new Set();
  if (!fs.existsSync(servicesDir)) return names;
  for (const f of fs.readdirSync(servicesDir).filter((n) => n.endsWith("Enricher.cs"))) {
    const text = fs.readFileSync(path.join(servicesDir, f), "utf8");
    for (const m of text.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)) names.add(m[1].toLowerCase());
  }
  return names;
}

/** Output names selected by a template's datasets/*.xml. @returns {{names: Set<string>, wildcard: boolean}} */
export function datasetOutputNames(dir) {
  const names = new Set();
  let wildcard = false;
  const dsDir = path.join(dir, "datasets");
  if (!fs.existsSync(dsDir)) return { names, wildcard };
  for (const f of fs.readdirSync(dsDir).filter((n) => n.endsWith(".xml"))) {
    const out = collectOutputNames(fs.readFileSync(path.join(dsDir, f), "utf8"), path.join(dir, "datasets", f));
    for (const n of out.names) names.add(n);
    wildcard ||= out.wildcard;
  }
  return { names, wildcard };
}

/**
 * Names the renderer itself supplies, so no dataset or enricher declares them: `{{#groupBy}}` runs
 * its body against a synthesised `{ key, items }` (psa-invoice-groupped prints `{{currency key}}`),
 * and `length` is the list/string member.
 */
const RUNTIME_NAMES = new Set(["key", "items", "length"]);

/** Helpers whose FIRST argument is a data path whose value is formatted. */
const FORMAT_HELPERS = new Set(["currency", "number", "formatDate"]);
/** Helpers whose SECOND argument is a string literal path into each item of the first. */
const LIST_PATH_HELPERS = new Set(["sum", "max"]);

/**
 * `{{currency x}}` prints $0.00 for an absent or unparsable x, `{{number x}}` and `{{formatDate x}}`
 * print nothing, and `{{sum list "p"}}` skips items without p — so a mistyped path is silent.
 * It cannot be fixed at render time (Dataverse omits null columns, so "absent" and "null" look
 * identical there and a null money column must keep printing $0.00). This catches it statically
 * instead, without sample data.
 *
 * Reports a path only when its LAST segment is neither (a) an attribute/alias leaf selected by any
 * of the template's datasets nor (b) a name an enricher writes. Known blind spots, all of which
 * produce MISSED typos rather than false alarms:
 *  - scope is ignored: `{{currency amountDue}}` passes if ANY dataset selects `amountdue`, even
 *    when it is not on the row in scope, and `../` / `this` / `{{#each}}` nesting is not tracked;
 *  - only the last segment is compared, so `totals.amountDue` and `aging.amountDue` are equal;
 *  - the enricher set is the union of ALL enrichers, not the one that applies to the template;
 *  - a dataset with `<all-attributes/>` disables the check for that template;
 *  - subexpression arguments (`{{currency (sum items "x")}}`) are not followed, and only literal
 *    string paths are checked for sum/max (the list argument itself is not).
 * It also cannot tell that the right-named column is the wrong one.
 *
 * @param {string} source template.html
 * @param {{names: Set<string>, wildcard: boolean}} dataset from datasetOutputNames
 * @param {Set<string>} enrichers from enricherNames
 * @returns {Array<{path: string, helper: string, line: number, message: string}>}
 */
export function lintFormatBindings(source, dataset, enrichers) {
  if (dataset.wildcard) return [];
  let ast;
  try {
    ast = Handlebars.parse(normalizeNumericSegments(source));
  } catch {
    return []; // the structural pass already reports the syntax error
  }
  const findings = [];
  const check = (helper, raw, parts, line) => {
    const leaf = [...parts].reverse().find((p) => !/^\d+$/.test(p));
    if (!leaf) return; // `this`, a bare index
    const key = leaf.split("@")[0].toLowerCase();
    if (dataset.names.has(key) || enrichers.has(key) || RUNTIME_NAMES.has(key)) return;
    findings.push({
      path: raw, helper, line,
      message: `'${raw}' (as {{${helper}}} input) ends in '${leaf}', which no dataset in datasets/*.xml `
        + "selects and no enricher writes; a missing value prints silently",
    });
  };
  const call = (node) => {
    const helper = node.path?.original;
    const first = node.params?.[0];
    if (FORMAT_HELPERS.has(helper) && first?.type === "PathExpression" && !first.data) {
      check(helper, first.original, first.parts, first.loc?.start?.line ?? 0);
    } else if (LIST_PATH_HELPERS.has(helper) && node.params?.[1]?.type === "StringLiteral") {
      const lit = node.params[1];
      check(helper, lit.value, lit.value.split("."), lit.loc?.start?.line ?? 0);
    }
  };
  const expr = (node) => {
    if (!node) return;
    if (node.type === "MustacheStatement" || node.type === "BlockStatement" || node.type === "SubExpression") {
      call(node);
      for (const p of node.params ?? []) expr(p);
      for (const pair of node.hash?.pairs ?? []) expr(pair.value);
    }
  };
  const visit = (program) => {
    for (const stmt of program.body ?? []) {
      expr(stmt);
      if (stmt.type === "BlockStatement") {
        if (stmt.program) visit(stmt.program);
        if (stmt.inverse) visit(stmt.inverse);
      }
    }
  };
  visit(ast);
  return findings;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { positionals: [], data: "sample.json", all: false, json: false, maxUnchecked: 0, failOnFormat: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") args.data = argv[++i];
    else if (a.startsWith("--data=")) args.data = a.slice("--data=".length);
    else if (a === "--max-unchecked") args.maxUnchecked = Number(argv[++i]);
    else if (a.startsWith("--max-unchecked=")) args.maxUnchecked = Number(a.slice("--max-unchecked=".length));
    else if (a === "--all") args.all = true;
    else if (a === "--json") args.json = true;
    else if (a === "--fail-on-format-warnings") args.failOnFormat = true;
    else if (a === "--") continue;
    else args.positionals.push(a);
  }
  return args;
}

/**
 * How much of the catalog the binding check actually answered. A report with `bindingsSkipped`
 * had no sample data (or no template.html), so nothing about its bindings was verified — counting
 * those separately from errors is the difference between "nothing is wrong" and "we did not look".
 * @param {Array<{bindingsSkipped?: string}>} reports
 * @returns {{total: number, checked: number, unchecked: number}}
 */
export function coverage(reports) {
  const unchecked = reports.filter((r) => r.bindingsSkipped).length;
  return { total: reports.length, checked: reports.length - unchecked, unchecked };
}

/** Every dataset name declared by any template — the vocabulary for the structural check. */
function datasetVocabulary(dirs) {
  const names = new Set();
  for (const dir of dirs) {
    const manifestPath = path.join(dir, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      for (const d of JSON.parse(fs.readFileSync(manifestPath, "utf8")).datasets ?? []) names.add(d.name);
    } catch { /* a malformed manifest is seed.mjs's problem to report */ }
  }
  return names;
}

/**
 * The template culture (manifest.json `culture`, seeded to sss_culture), checked statically:
 *  - an unknown or neutral name is an ERROR — at render time it only warns and falls back to the
 *    en-US layout, so a typo would ship an EU client a US-formatted document;
 *  - in a culture-bearing template, `{{currency x}}` without a symbol argument is an ERROR. Without a
 *    symbol the helper prints the culture's own (€ for pt-PT), which is right only while every
 *    record is in that currency; the record's transactioncurrency symbol must be passed, as the
 *    historical branch has always required to avoid a hard-coded "$".
 *  - a `culture="..."` override on a call is checked the same way.
 * Templates without a culture get no findings, so the existing catalog is untouched.
 * @returns {Array<{path: string, kind: string, position: string, line: number, message: string}>}
 */
/**
 * True when a .NET date format writes the month before the day number — "MMMM d, yyyy", "M/d/yyyy",
 * "MMM dd" — outside quoted literals. Year-first formats ("yyyy-MM-dd") are not month-first in the
 * sense that matters here: they are ISO order, correct in every culture. Single-character standard
 * formats ("d", "D") are the culture's own pattern and never count. Weekday names (ddd/dddd) are
 * not the day number.
 */
export function isMonthBeforeDay(format) {
  if (typeof format !== "string" || format.length <= 1) return false;
  const bare = format.replace(/'[^']*'|"[^"]*"|\\./g, " ");
  const tokens = [...bare.matchAll(/([yMd])\1*/g)].map((m) => ({ ch: m[1], len: m[0].length, at: m.index }));
  const firstYear = tokens.find((t) => t.ch === "y");
  const firstMonth = tokens.find((t) => t.ch === "M");
  const firstDay = tokens.find((t) => t.ch === "d" && t.len <= 2);
  if (!firstMonth || !firstDay) return false;
  if (firstYear && firstYear.at < firstMonth.at) return false;
  return firstMonth.at < firstDay.at;
}

/** Whether the culture itself writes the month first (en-US does; pt-PT, de-DE, en-GB do not). */
function cultureIsMonthFirst(culture) {
  const parts = new Intl.DateTimeFormat(culture, { day: "numeric", month: "numeric", year: "numeric" })
    .formatToParts(new Date(2026, 10, 17)).map((p) => p.type);
  return parts.indexOf("month") < parts.indexOf("day");
}

export function lintCulture(source, manifest) {
  const findings = [];
  const culture = manifest?.culture;
  const hasCulture = culture !== undefined && culture !== null && String(culture).trim() !== "";
  if (hasCulture && !resolveCulture(culture)) {
    findings.push({
      path: "manifest.culture", kind: "error", position: "culture", line: 0,
      message: `'${culture}' is not a specific culture this runtime knows (use e.g. pt-PT, de-DE, en-GB)`,
    });
  }
  let ast;
  try { ast = Handlebars.parse(normalizeNumericSegments(source)); } catch { return findings; }
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if ((node.type === "MustacheStatement" || node.type === "SubExpression" || node.type === "BlockStatement") && node.path?.original) {
      const helper = node.path.original;
      const line = node.loc?.start?.line ?? 0;
      const override = node.hash?.pairs?.find((p) => p.key === "culture")?.value;
      if (override?.type === "StringLiteral" && override.value.trim() !== "" && !resolveCulture(override.value)) {
        findings.push({ path: `${helper} culture="${override.value}"`, kind: "error", position: "culture", line,
          message: `culture override '${override.value}' is not a specific culture this runtime knows` });
      }
      const cultured = hasCulture || (override && override.type !== "StringLiteral") || (override?.type === "StringLiteral" && override.value.trim() !== "");
      // An explicit format keeps its token ORDER under a culture: "MMMM d, yyyy" in a pt-PT template
      // prints "novembro 17, 2026" — every word Portuguese, the order American. Nothing fails, and
      // the document reads wrong. Flagged only where the effective culture is day-first.
      const format = node.params?.[1];
      const effective = override?.type === "StringLiteral" && override.value.trim() !== "" ? resolveCulture(override.value)
        : override ? null : hasCulture ? resolveCulture(culture) : null;
      if (helper === "formatDate" && effective && format?.type === "StringLiteral"
          && isMonthBeforeDay(format.value) && !cultureIsMonthFirst(effective)) {
        findings.push({ path: `formatDate ${node.params?.[0]?.original ?? ""} "${format.value}"`, kind: "error", position: "culture", line,
          message: `"${format.value}" puts the month before the day, but ${effective} writes the day first — the words follow the culture, the order does not. Use {{formatDate x}} (the culture's short date) or a day-first pattern such as "d MMMM yyyy"` });
      }
      if (helper === "currency" && cultured && (node.params?.length ?? 0) < 2) {
        findings.push({ path: `currency ${node.params?.[0]?.original ?? ""}`.trim(), kind: "error", position: "culture", line,
          message: "a culture-formatted {{currency}} must pass the record's currency symbol (e.g. txcurrency.symbol); without it the culture's own symbol is printed whatever the record's currency" });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "loc" && value && typeof value === "object") visit(value);
    }
  };
  visit(ast);
  return findings;
}

/**
 * Lint one template folder. The structural check always runs; the binding check needs sample data,
 * so it is reported as skipped when there is none rather than silently passing.
 */
function lintDir(dir, dataFile, vocabulary, enrichers) {
  const code = templateCode(dir);
  const templatePath = path.join(dir, "template.html");
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(templatePath)) return { code, structure: [], bindingsSkipped: "no template.html" };

  const source = fs.readFileSync(templatePath, "utf8");
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    : {};
  const structure = [...lintStructure(source, manifest, vocabulary).findings, ...lintCulture(source, manifest)];
  // Runtime prompts (manifest `parameters`) are structure too: a token the Generate button cannot
  // fill fails every click, and needs no sample data to see.
  const fetchXmls = (manifest.datasets ?? [])
    .map((d) => path.join(dir, d.fetchXmlFile ?? ""))
    .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile())
    .map((f) => fs.readFileSync(f, "utf8"));
  for (const message of validateParameters(manifest, fetchXmls)) {
    structure.push({ path: "manifest.parameters", kind: "error", position: "parameters", line: 0, message });
  }
  // Warnings, not errors: scope-blind by design (see lintFormatBindings), so it is advisory until
  // someone opts in with --fail-on-format-warnings.
  const outputs = datasetOutputNames(dir);
  // A declared prompt reaches the template as {{parameters.<name>}} (DocumentGenerator.ExposeParameters).
  for (const p of Array.isArray(manifest.parameters) ? manifest.parameters : []) {
    if (typeof p?.name === "string") outputs.names.add(p.name.toLowerCase());
  }
  const formats = lintFormatBindings(source, outputs, enrichers);

  const dataPath = path.join(dir, dataFile);
  if (!fs.existsSync(dataPath)) {
    return { code, structure, formats, bindingsSkipped: `no ${dataFile} — run capture-sample` };
  }
  const findings = lintTemplate(source, JSON.parse(fs.readFileSync(dataPath, "utf8"))).findings;
  // Both passes parse, and both check scope depth, so both see a syntax error and both see an
  // over-deep '../'. Keep the binding pass's copies and drop the structural ones rather than
  // reporting the same fault twice.
  return {
    code,
    structure: structure.filter((f) => f.position !== "syntax" && f.position !== "depth"),
    formats,
    findings,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const code = args.positionals[0];
  if (!code && !args.all) {
    console.error("Usage: npm run lint-template <code> [-- --data sample.json] [--json]");
    console.error("       npm run lint-template -- --all [--max-unchecked <n>]");
    process.exit(1);
  }
  if (!Number.isInteger(args.maxUnchecked) || args.maxUnchecked < 0) {
    console.error("--max-unchecked expects a non-negative whole number.");
    process.exit(1);
  }

  let dirs;
  try {
    dirs = args.all ? discoverTemplateDirs() : [resolveTemplateDir(code)];
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const vocabulary = datasetVocabulary(discoverTemplateDirs());
  const enrichers = enricherNames();
  const reports = dirs.map((d) => lintDir(d, args.data, vocabulary, enrichers));

  // Only --all is a gate over the catalog; a single-template run is an authoring aid, and its one
  // UNCHECKED line is already the whole story a reader needs.
  const { total, checked, unchecked } = coverage(reports);
  const coverageFailed = args.all && unchecked > args.maxUnchecked;
  const gateNote = coverageFailed
    ? `FAIL: ${unchecked} of ${total} template(s) have no sample data, so their bindings were never `
      + `checked (--max-unchecked ${args.maxUnchecked}).\n`
      + `      Capture data: npm run capture-sample <code> -- --entity-id <guid> --env dev\n`
      + `      Or record the gap where CI can see it: --max-unchecked ${unchecked}`
    : null;

  if (args.json) {
    console.log(JSON.stringify(reports, null, 2));
    if (gateNote) console.error(`\n${gateNote}`);
  } else {
    let totalErrors = 0;
    for (const r of reports) {
      const bindingErrors = (r.findings ?? []).filter((f) => f.kind === "error");
      const unknown = (r.findings ?? []).filter((f) => f.kind === "unknown");
      const conditions = (r.findings ?? []).filter((f) => f.kind === "ok");
      const errors = [...r.structure, ...bindingErrors];
      totalErrors += errors.length;

      const detail = r.bindingsSkipped
        ? `bindings not checked (${r.bindingsSkipped})`
        : `${unknown.length} unverifiable, ${conditions.length} absent-but-conditional`;
      // "ok" is reserved for a template whose bindings were actually checked; anything else is
      // UNCHECKED, so the status column alone tells a reader which lines mean nothing.
      const status = errors.length ? "FAIL" : r.bindingsSkipped ? "UNCHECKED" : "ok";
      console.log(`- ${r.code}: ${status} — ${errors.length} error(s), ${detail}`);

      for (const f of r.structure) {
        // Dataset findings are always an iteration subject, so showing the block reads best.
        // A depth finding can be any expression, and wrapping it in a {{#each}} it never had
        // would send the reader looking for a block that is not there.
        const shown = f.position === "dataset" ? `{{#each ${f.path}}}` : f.path;
        console.log(`    ERROR   line ${f.line}: ${shown} — ${f.message}`);
      }
      for (const f of r.formats ?? []) console.log(`    WARN    line ${f.line}: ${f.message}`);
      for (const f of bindingErrors) console.log(`    ERROR   line ${f.line}: {{${f.path}}} does not exist`);
      for (const f of unknown) console.log(`    unknown line ${f.line}: {{${f.path}}} (empty collection in sample)`);
    }
    if (total > 1) {
      // Coverage first: the error count means nothing until you know how many templates it covers.
      console.log(`\nBindings checked for ${checked} of ${total} template(s); ${unchecked} UNCHECKED (no sample data).`);
      console.log(`${totalErrors} error(s) — structure checked on all ${total}, bindings on ${checked}.`);
    }
    const formatWarnings = reports.reduce((n, r) => n + (r.formats?.length ?? 0), 0);
    if (total > 1 || formatWarnings) {
      console.log(`${formatWarnings} formatted-binding warning(s) (currency/number/formatDate/sum/max paths no dataset or enricher provides)`
        + `${args.failOnFormat ? "; failing on them" : "; non-failing"}.`);
    }
    if (gateNote) console.log(`\n${gateNote}`);
    else if (args.all && unchecked < args.maxUnchecked) {
      console.log(`\nnote: --max-unchecked ${args.maxUnchecked} is ${args.maxUnchecked - unchecked} above the real gap; lower it to ${unchecked} to keep the ratchet tight.`);
    }
  }

  const failed = reports.some(
    (r) => r.structure.length > 0 || r.findings?.some((f) => f.kind === "error")
      || (args.failOnFormat && (r.formats?.length ?? 0) > 0),
  );
  process.exit(failed || coverageFailed ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith("lint-template.mjs")) {
  main();
}
