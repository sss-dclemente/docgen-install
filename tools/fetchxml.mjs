// tools/fetchxml.mjs — minimal FetchXML parsing shared by the dev tools.
//
// The parser was private to convert-legacy.mjs (since removed), which only ever saw generated FetchXML. The
// preflight reads the repo's own datasets, several of which carry explanatory XML comments, so
// comments are skipped here rather than rejected. Everything else is unchanged.
//
// No XML dependency on purpose: FetchXML is a tiny, well-known subset and the repo ships two
// runtime dependencies total.

/**
 * Parses an XML string into a tree. Throws on malformed XML
 * (mismatched tags, stray '<', unterminated tags, multiple roots).
 * Supports elements, attributes, text nodes and comments (sufficient for FetchXML).
 * @param {string} xml
 * @param {string} context label used in error messages
 */
export function parseXml(xml, context) {
  const root = { name: null, attrs: [], children: [] };
  const stack = [root];
  let i = 0;
  const err = (msg) => {
    throw new Error(`${context}: malformed XML at offset ${i}: ${msg}`);
  };
  while (i < xml.length) {
    if (xml[i] === "<") {
      // Comments are skipped, not rejected: the datasets in this repo document their own quirks
      // inline, and a comment carries nothing the callers need.
      if (xml.startsWith("<!--", i)) {
        const close = xml.indexOf("-->", i + 4);
        if (close === -1) err("unterminated comment");
        i = close + 3;
        continue;
      }
      const end = xml.indexOf(">", i);
      if (end === -1) err("unterminated tag");
      const raw = xml.slice(i + 1, end);
      if (raw.startsWith("?")) err("processing instructions not supported");
      if (raw.startsWith("/")) {
        const name = raw.slice(1).trim();
        const open = stack.pop();
        if (!open || open.name === null) err(`unexpected closing tag </${name}>`);
        if (open.name !== name) err(`</${name}> does not match <${open.name}>`);
      } else {
        const selfClosing = raw.endsWith("/");
        const body = selfClosing ? raw.slice(0, -1) : raw;
        const m = body.match(/^\s*([A-Za-z_][\w.:-]*)\s*/);
        if (!m) err(`invalid tag: <${raw}>`);
        const node = { name: m[1], attrs: [], children: [] };
        let rest = body.slice(m[0].length);
        const attrRe = /([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')\s*/g;
        let consumed = 0;
        let am;
        while ((am = attrRe.exec(rest)) !== null) {
          if (am.index !== consumed) break;
          node.attrs.push([am[1], am[3] !== undefined ? am[3] : am[4]]);
          consumed = am.index + am[0].length;
        }
        if (rest.slice(consumed).trim() !== "") err(`invalid attributes in <${body}>`);
        const parent = stack[stack.length - 1];
        if (parent === root && root.children.some((c) => typeof c !== "string"))
          err("multiple root elements");
        parent.children.push(node);
        if (!selfClosing) stack.push(node);
      }
      i = end + 1;
    } else {
      const next = xml.indexOf("<", i);
      const text = xml.slice(i, next === -1 ? xml.length : next);
      if (text.trim() !== "") {
        const parent = stack[stack.length - 1];
        if (parent === root) err("text outside root element");
        parent.children.push(text.trim());
      }
      i = next === -1 ? xml.length : next;
    }
  }
  if (stack.length !== 1) err(`unclosed tag <${stack[stack.length - 1].name}>`);
  const roots = root.children.filter((c) => typeof c !== "string");
  if (roots.length !== 1) err("expected exactly one root element");
  return roots[0];
}

const attr = (node, name) => (node.attrs.find(([k]) => k === name) ?? [])[1];
const elements = (node) => node.children.filter((c) => typeof c !== "string");

/**
 * Collects every table and column a FetchXML document references, scoped correctly.
 *
 * Scoping is the whole point: an <attribute> inside a <link-entity> belongs to the LINKED table,
 * not the root one, so a flat scan would report perfectly good columns as missing on the wrong
 * table. <link-entity from=/to=> straddles both — `from` is on the linked table, `to` on its parent.
 *
 * A <condition> carrying entityname= targets an aliased link and is skipped: resolving the alias
 * would mean tracking every alias in the document for no extra safety, since that link's own
 * columns are already checked where it is declared.
 *
 * @param {string} xml
 * @param {string} context label used in error messages
 * @returns {Map<string, Set<string>>} table logical name -> referenced column logical names
 */
export function collectSchemaRefs(xml, context = "fetchxml") {
  const refs = new Map();
  const add = (table, column) => {
    if (!table) return;
    if (!refs.has(table)) refs.set(table, new Set());
    if (column) refs.get(table).add(column);
  };

  const walk = (node, table, parentTable) => {
    for (const child of elements(node)) {
      switch (child.name) {
        case "attribute":
          add(table, attr(child, "name"));
          break;
        case "order":
          add(table, attr(child, "attribute"));
          break;
        case "condition":
          // entityname= points at an aliased link; that link's columns are checked at its
          // declaration, so skip rather than resolve the alias.
          if (!attr(child, "entityname")) add(table, attr(child, "attribute"));
          break;
        case "link-entity": {
          const linked = attr(child, "name");
          add(linked, attr(child, "from"));
          add(table, attr(child, "to"));
          walk(child, linked, table);
          continue;
        }
        case "all-attributes":
          // Nothing to check per column; the table itself is still registered.
          add(table, null);
          break;
        default:
          break;
      }
      walk(child, table, parentTable);
    }
  };

  const root = parseXml(xml, context);
  if (root.name !== "fetch") throw new Error(`${context}: root element is <${root.name}>, expected <fetch>`);

  const entityNode = elements(root).find((c) => c.name === "entity");
  if (!entityNode) throw new Error(`${context}: <fetch> has no <entity>`);

  const table = attr(entityNode, "name");
  add(table, null);
  walk(entityNode, table, null);

  return refs;
}

/**
 * Names a FetchXML document can put on a result row, as the LAST segment of each output key.
 *
 * The executor keys a row by the attribute's alias when it has one, else by its logical name
 * (link-entity columns arrive as `<linkAlias>.<name>`); TreeBuilder then splits dotted keys into
 * nested objects, so the leaf a template can read is the last dotted segment. `@name` /
 * `@formatted` annotation suffixes are not part of the leaf. Matching is case-insensitive because
 * rows are OrdinalIgnoreCase dictionaries.
 *
 * `<all-attributes/>` returns columns this static view cannot enumerate, so it sets `wildcard` and
 * callers must then treat every name as possibly present.
 *
 * @param {string} xml
 * @param {string} context label used in error messages
 * @returns {{names: Set<string>, wildcard: boolean}} names are lower-cased
 */
export function collectOutputNames(xml, context = "fetchxml") {
  const names = new Set();
  let wildcard = false;
  const leaf = (key) => key.split("@")[0].split(".").pop().toLowerCase();
  const walk = (node) => {
    for (const child of elements(node)) {
      if (child.name === "attribute") {
        const key = attr(child, "alias") ?? attr(child, "name");
        if (key) names.add(leaf(key));
      } else if (child.name === "all-attributes") {
        wildcard = true;
      }
      walk(child);
    }
  };
  const root = parseXml(xml, context);
  if (root.name !== "fetch") throw new Error(`${context}: root element is <${root.name}>, expected <fetch>`);
  walk(root);
  return { names, wildcard };
}
