// tools/template-parameters.mjs — the runtime prompts a template declares (competitor analysis F12).
//
// A template may declare, in manifest.json:
//
//   "parameters": [
//     { "name": "since", "label": "Work orders since", "type": "date", "default": "today-365" }
//   ]
//
// The Generate button (webresources/sss_docgen_generate.js) asks for each one before it calls
// sss_GenerateDocument, and passes the answers in the custom API's `Parameters` input, which the
// engine substitutes into dataset FetchXML as @name@ (DatasetTokens) and exposes to the template as
// {{parameters.name}} at the tree root. A template that declares none behaves exactly as before.
//
// Where it is stored. seed writes the array, as JSON, to sss_documenttemplate.sss_parameters — one
// Memo column added by migrate-schema step 9. No existing column could carry it: sss_htmlbody is
// markup the renderer owns (and the button would have to download a whole template to read one
// prompt), sss_family/sss_deliverytarget are single values the engine branches on, and dataset rows
// belong to one query each. The engine does not read the column at all; only the button does, and it
// treats a missing column (an org not yet migrated) as "no prompts".
//
// This module is the one place the declaration's rules live, so seed (refuses to write a bad one)
// and lint-template (fails CI on one) cannot disagree.

/** Mirrors DatasetTokens.ValidName: letter first, then letters/digits/underscore, 64 max. */
export const PARAMETER_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const PARAMETER_TYPES = ["date", "text", "boolean"];
/** A date default: an ISO date, or today with an optional signed day offset ("today-365"). */
export const DATE_DEFAULT = /^(\d{4}-\d{2}-\d{2}|today([+-]\d{1,4})?)$/;
/** sss_parameters is a 4000-character Memo column (migrate-schema step 9). */
export const MAX_SERIALIZED = 4000;

const TOKEN = /@([A-Za-z][A-Za-z0-9_]{0,63})@/g;

/**
 * Every rule a declaration must satisfy, as human-readable problems; empty when it is valid.
 * @param {object} manifest parsed manifest.json
 * @param {string[]} fetchXmls the template's dataset FetchXML, to cross-check the tokens
 * @returns {string[]}
 */
export function validateParameters(manifest, fetchXmls = []) {
  const problems = [];
  const declared = manifest.parameters;
  const used = new Set();
  for (const xml of fetchXmls) for (const m of xml.matchAll(TOKEN)) used.add(m[1]);
  used.delete("entityId");

  if (declared !== undefined && !Array.isArray(declared)) {
    return ["'parameters' must be an array."];
  }
  const list = declared ?? [];
  const seen = new Set();

  list.forEach((p, i) => {
    const at = `parameters[${i}]`;
    if (!p || typeof p !== "object") { problems.push(`${at} must be an object.`); return; }
    const { name, label, type } = p;
    if (typeof name !== "string" || !PARAMETER_NAME.test(name)) {
      problems.push(`${at}.name '${name}' must start with a letter and use only letters, digits and underscores (64 max).`);
    } else if (name.toLowerCase() === "entityid") {
      problems.push(`${at}.name 'entityId' is reserved; the target record is set by the button.`);
    } else if (seen.has(name.toLowerCase())) {
      problems.push(`${at}.name '${name}' is declared twice.`);
    } else {
      seen.add(name.toLowerCase());
    }
    if (typeof label !== "string" || label.trim() === "") problems.push(`${at}.label is required — it is what the user is asked.`);
    if (!PARAMETER_TYPES.includes(type)) problems.push(`${at}.type '${type}' must be one of ${PARAMETER_TYPES.join(", ")}.`);

    const unknown = Object.keys(p).filter((k) => !["name", "label", "type", "default"].includes(k));
    if (unknown.length) problems.push(`${at} has unknown key(s): ${unknown.join(", ")}.`);

    if ("default" in p) {
      const d = p.default;
      if (type === "date" && !(typeof d === "string" && DATE_DEFAULT.test(d))) {
        problems.push(`${at}.default '${d}' must be YYYY-MM-DD, 'today', or 'today' with a day offset such as 'today-30'.`);
      } else if (type === "boolean" && typeof d !== "boolean") {
        problems.push(`${at}.default must be true or false.`);
      } else if (type === "text" && typeof d !== "string") {
        problems.push(`${at}.default must be a string.`);
      }
    }
  });

  // A token the button cannot fill is a render that fails at Dataverse every time it is clicked.
  // (Power Automate can still pass undeclared tokens; declare them anyway so the button can too.)
  for (const token of used) {
    if (!seen.has(token.toLowerCase())) {
      problems.push(`a dataset uses @${token}@ but no parameter '${token}' is declared, so the Generate button cannot supply it.`);
    }
  }

  const serialized = serializeParameters(manifest);
  if (serialized && serialized.length > MAX_SERIALIZED) {
    problems.push(`the declaration serializes to ${serialized.length} characters; sss_parameters holds ${MAX_SERIALIZED}.`);
  }
  return problems;
}

/**
 * The value seed writes to sss_parameters: compact JSON of the declared array, null for an empty
 * array (clears the column), undefined when the manifest has no `parameters` key at all — seed then
 * does not send the column, so a template without prompts still seeds against an unmigrated org.
 * @returns {string|null|undefined}
 */
export function serializeParameters(manifest) {
  if (!("parameters" in manifest)) return undefined;
  if (!Array.isArray(manifest.parameters) || manifest.parameters.length === 0) return null;
  return JSON.stringify(manifest.parameters.map((p) => {
    const out = { name: p.name, label: p.label, type: p.type };
    if ("default" in p) out.default = p.default;
    return out;
  }));
}
