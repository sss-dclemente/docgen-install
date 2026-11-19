// tools/preflight.mjs — schema preflight for template datasets (scoping doc P5).
//
// The failure this removes: a template whose FetchXML names msdyn_workorder seeds happily into an
// org without Field Service, and fails at RENDER — in front of whoever pressed the button, with a
// Dataverse error naming an attribute nobody recognises. One metadata read per distinct table at
// seed time turns that into a message at the terminal, before anything is written.
//
// It checks columns too, not just tables. The per-table metadata read returns every attribute in
// the same call, so validating each referenced column is the same number of round trips and catches
// the far more common fault: a column logical name that was verified against docs but never against
// an org.

import { collectSchemaRefs } from "./fetchxml.mjs";
import { odataLiteral } from "./dataverse.mjs";

/**
 * Reads a table's logical name and its attribute logical names.
 * Returns null when the table does not exist in this org (404), which is the Field Service case.
 */
async function readTableMetadata(client, table) {
  const res = await client.get(
    `EntityDefinitions(LogicalName=${odataLiteral(table)})` +
      "?$select=LogicalName&$expand=Attributes($select=LogicalName)",
    { okStatuses: [404] },
  );
  if (res.status === 404) return null;
  return new Set((res.body?.Attributes ?? []).map((a) => a.LogicalName));
}

/**
 * Preflights a set of templates against the target org's metadata.
 *
 * @param {object} client Dataverse client (see dataverse.mjs)
 * @param {Array<{code: string, datasets: Array<{name: string, fetchXml: string}>}>} folders
 * @param {(msg: string) => void} log
 * @returns {Promise<Map<string, string[]>>} template code -> problems (absent when a template is clean)
 */
export async function preflight(client, folders, log = console.log) {
  // Per-table metadata is fetched once per run and shared across templates: the four Sales
  // templates alone reference `account` five times over.
  const cache = new Map();
  const problems = new Map();

  for (const folder of folders) {
    const found = [];

    for (const dataset of folder.datasets) {
      let refs;
      try {
        refs = collectSchemaRefs(dataset.fetchXml, `${folder.code}/${dataset.name}`);
      } catch (err) {
        found.push(`dataset '${dataset.name}': ${err.message}`);
        continue;
      }

      for (const [table, columns] of refs) {
        if (!cache.has(table)) cache.set(table, await readTableMetadata(client, table));
        const attributes = cache.get(table);

        if (attributes === null) {
          found.push(
            `dataset '${dataset.name}': table '${table}' does not exist in this environment ` +
              "(the solution that provides it is probably not installed)",
          );
          continue;
        }

        for (const column of columns) {
          if (!attributes.has(column)) {
            found.push(`dataset '${dataset.name}': '${table}' has no column '${column}'`);
          }
        }
      }
    }

    if (found.length) problems.set(folder.code, found);
  }

  const tables = [...cache.keys()].length;
  const missing = [...cache.values()].filter((v) => v === null).length;
  log(
    `preflight: checked ${tables} table(s) across ${folders.length} template(s)` +
      (missing ? `; ${missing} not present in this environment` : ""),
  );

  return problems;
}
