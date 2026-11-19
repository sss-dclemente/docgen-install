// tools/templates.mjs — locating template folders on disk.
//
// Templates live at templates/<group>/<code>/ (e.g. templates/practice-pro-365/invoice-summary,
// templates/unit4-psa/psa-invoice), so a naive path.join(repoRoot, "templates", code) never
// resolves a bare code. Shared by seed.mjs, capture-sample.mjs and preview.mjs so all three
// accept either a bare code or an explicit group/code path.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Defined locally rather than imported from dataverse.mjs: this is a pure filesystem helper and
// should not drag the Dataverse client (and dotenv) into preview.mjs's import graph.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Recursively find every template folder (a dir containing manifest.json) under templates/,
 * so product groups like templates/practice-pro-365/<code>/ work.
 * @returns {string[]} absolute paths, sorted
 */
export function discoverTemplateDirs() {
  const root = path.join(repoRoot, "templates");
  const found = [];
  const walk = (dir) => {
    if (fs.existsSync(path.join(dir, "manifest.json"))) {
      found.push(dir);
      return; // a template folder is a leaf; don't descend into its datasets/
    }
    for (const e of fs.readdirSync(dir, { withFileTypes: true }))
      if (e.isDirectory()) walk(path.join(dir, e.name));
  };
  walk(root);
  return found.sort();
}

/**
 * Resolve a positional arg to a template dir. Accepted forms, in order:
 *   1. an absolute or repo-relative path (templates/<group>/<code>)
 *   2. a path relative to templates/ (<group>/<code>) — the form the docs use
 *   3. a bare code, matched against each manifest's code / folder name
 * @param {string} codeOrPath
 * @returns {string} absolute path to the template folder
 */
export function resolveTemplateDir(codeOrPath) {
  const candidates = path.isAbsolute(codeOrPath)
    ? [codeOrPath]
    : [path.join(repoRoot, codeOrPath), path.join(repoRoot, "templates", codeOrPath)];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "manifest.json"))) return candidate;
  }
  const match = discoverTemplateDirs().find((d) => {
    if (path.basename(d) === codeOrPath) return true;
    try { return JSON.parse(fs.readFileSync(path.join(d, "manifest.json"), "utf8")).code === codeOrPath; }
    catch { return false; }
  });
  if (!match) throw new Error(`Template '${codeOrPath}' not found under templates/.`);
  return match;
}

/**
 * The template code for a folder: the manifest's code, falling back to the folder name.
 * @param {string} dir
 * @returns {string}
 */
export function templateCode(dir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return manifest.code ?? path.basename(dir);
  } catch {
    return path.basename(dir);
  }
}
