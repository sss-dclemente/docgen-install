// tools/dataverse.mjs — shared Dataverse Web API helper for the SSS DocGen dev tools.
//
// Authentication: Entra ID client-credentials flow.
// Required environment variables (typically loaded from .env.<env> via dotenv — see loadEnv):
//   DATAVERSE_URL   e.g. https://org12345.crm.dynamics.com  (no trailing slash needed)
//   TENANT_ID       Entra tenant GUID
//   CLIENT_ID       app registration client id
//   CLIENT_SECRET   app registration client secret
// Token scope is `${DATAVERSE_URL}/.default`. Web API version: v9.2.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Load `.env.<envName>` from the repo root via dotenv (existing process env vars win).
 * Falls back silently to plain process env vars when the file does not exist.
 * @param {string|undefined} envName e.g. "dev" | "tst" | "prd"
 */
export function loadEnv(envName) {
  if (!envName) return;
  const file = path.join(repoRoot, `.env.${envName}`);
  if (fs.existsSync(file)) {
    dotenv.config({ path: file });
  } else {
    console.warn(`[dataverse] ${file} not found; falling back to process environment variables.`);
  }
}

/** Read and validate the required connection env vars. Throws with a clear message.
 * Two auth modes:
 *   - client credentials: DATAVERSE_URL + TENANT_ID + CLIENT_ID + CLIENT_SECRET
 *   - pre-acquired token: DATAVERSE_URL + DATAVERSE_TOKEN (e.g. from
 *     `az account get-access-token --resource $DATAVERSE_URL`) — interactive/admin use,
 *     avoids handling the app secret at all. Tokens expire (~1 h); rerun az to refresh. */
export function getConfig() {
  const cfg = {
    url: (process.env.DATAVERSE_URL ?? "").replace(/\/+$/, ""),
    tenantId: process.env.TENANT_ID ?? "",
    clientId: process.env.CLIENT_ID ?? "",
    clientSecret: process.env.CLIENT_SECRET ?? "",
    accessToken: process.env.DATAVERSE_TOKEN ?? "",
  };
  const missing = cfg.accessToken
    ? [!cfg.url && "DATAVERSE_URL"].filter(Boolean)
    : [
        !cfg.url && "DATAVERSE_URL",
        !cfg.tenantId && "TENANT_ID",
        !cfg.clientId && "CLIENT_ID",
        !cfg.clientSecret && "CLIENT_SECRET",
      ].filter(Boolean);
  if (missing.length) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}. ` +
        `Provide them via .env.<env> (with --env dev|tst|prd) or plain environment variables.`,
    );
  }
  return cfg;
}

/** Extract a readable message from an OData error payload (or fall back to raw text). */
export function formatODataError(status, bodyText) {
  let detail = bodyText ?? "";
  try {
    const parsed = JSON.parse(bodyText);
    const err = parsed.error ?? parsed;
    const code = err.code ? ` (code ${err.code})` : "";
    detail = `${err.message ?? bodyText}${code}`;
  } catch {
    // not JSON — keep raw text
  }
  if (detail.length > 1000) detail = detail.slice(0, 1000) + "...";
  return `Dataverse Web API error HTTP ${status}: ${detail}`;
}

/**
 * Create a thin Web API client. Acquires and caches a bearer token (refreshes 60 s before expiry).
 * @param {{url:string,tenantId:string,clientId:string,clientSecret:string}} cfg
 */
export function createClient(cfg) {
  const apiBase = `${cfg.url}/api/data/v9.2/`;
  let token = null; // { value, expiresAt }

  async function getToken() {
    if (cfg.accessToken) return cfg.accessToken; // pre-acquired (DATAVERSE_TOKEN)
    if (token && Date.now() < token.expiresAt) return token.value;
    const tokenUrl = `https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/token`;
    let res;
    try {
      res = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          scope: `${cfg.url}/.default`,
        }),
      });
    } catch (err) {
      throw new Error(`Failed to reach token endpoint ${tokenUrl}: ${err.message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        const parsed = JSON.parse(text);
        msg = parsed.error_description ?? parsed.error ?? text;
      } catch {
        /* keep raw */
      }
      throw new Error(`Token request failed (HTTP ${res.status}): ${msg}`);
    }
    const json = JSON.parse(text);
    token = {
      value: json.access_token,
      expiresAt: Date.now() + (Number(json.expires_in ?? 3600) - 60) * 1000,
    };
    return token.value;
  }

  /**
   * Perform a Web API request. `pathAndQuery` is relative to /api/data/v9.2/.
   * Returns { status, headers, body } where body is parsed JSON (or null for 204).
   * Throws on non-2xx unless the status is listed in `okStatuses`.
   */
  async function request(method, pathAndQuery, { body, headers = {}, okStatuses = [] } = {}) {
    const bearer = await getToken();
    const res = await fetch(apiBase + pathAndQuery, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json",
        "OData-MaxVersion": "4.0",
        "OData-Version": "4.0",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok && !okStatuses.includes(res.status)) {
      throw Object.assign(new Error(formatODataError(res.status, text)), { status: res.status });
    }
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, headers: res.headers, body: parsed };
  }

  /**
   * Send `requests` as ONE OData `$batch` change set: Dataverse applies them in order in a single
   * transaction, so they all succeed or none is applied. `$<contentId>` in a later request's body
   * (e.g. an `@odata.bind`) refers to the record an earlier request in the same set created.
   * @param {{method:string, path:string, body?:object, headers?:Record<string,string>,
   *          contentId:string, label?:string}[]} requests  path is relative to /api/data/v9.2/
   * @returns {Promise<{status:number, contentId:string|null, headers:Record<string,string>, body:any}[]>}
   * Throws (with `.status` of the failing request) if the set was rejected or any part failed.
   */
  async function batch(requests) {
    if (requests.length === 0) return [];
    if (requests.length > 1000) throw new Error(`$batch holds at most 1000 requests, got ${requests.length}.`);
    const bearer = await getToken();
    const id = randomUUID();
    const batchB = `batch_${id}`;
    const setB = `changeset_${id}`;
    const parts = requests.map((r) => {
      const lines = [
        `--${setB}`,
        "Content-Type: application/http",
        "Content-Transfer-Encoding: binary",
        `Content-ID: ${r.contentId}`,
        "",
        `${r.method} ${apiBase}${r.path} HTTP/1.1`,
        ...(r.body !== undefined ? ["Content-Type: application/json;type=entry"] : []),
        ...Object.entries(r.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
        "",
        ...(r.body !== undefined ? [JSON.stringify(r.body)] : []),
      ];
      return lines.join("\r\n");
    });
    const payload = [
      `--${batchB}`,
      `Content-Type: multipart/mixed;boundary=${setB}`,
      "",
      parts.join("\r\n"),
      `--${setB}--`,
      `--${batchB}--`,
      "",
    ].join("\r\n");
    const res = await fetch(`${apiBase}$batch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json",
        "OData-MaxVersion": "4.0",
        "OData-Version": "4.0",
        "Content-Type": `multipart/mixed;boundary=${batchB}`,
      },
      body: payload,
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(formatODataError(res.status, text)), { status: res.status });
    const results = parseBatchResponse(text);
    const failed = results.find((p) => p.status >= 400);
    if (failed) {
      const req = requests.find((r) => r.contentId === failed.contentId);
      const where = req ? ` Failed request: ${req.label ?? `${req.method} ${req.path}`}.` : "";
      throw Object.assign(
        new Error(
          formatODataError(failed.status, typeof failed.body === "string" ? failed.body : JSON.stringify(failed.body)) +
            ` The change set was rolled back; none of its ${requests.length} request(s) was applied.${where}`,
        ),
        { status: failed.status, failedContentId: failed.contentId },
      );
    }
    if (results.length !== requests.length) {
      throw new Error(
        `$batch returned ${results.length} response part(s) for ${requests.length} request(s); ` +
          `cannot tell what was applied. Check the org before re-running.`,
      );
    }
    return results;
  }

  return {
    apiBase,
    getToken,
    request,
    batch,
    get: (p, opts) => request("GET", p, opts),
    post: (p, body, opts) => request("POST", p, { ...opts, body }),
    patch: (p, body, opts) => request("PATCH", p, { ...opts, body }),
    delete: (p, opts) => request("DELETE", p, opts),
  };
}

/** Parse a multipart/mixed `$batch` response (including a nested change-set response) into one
 *  entry per HTTP response part. Exported for tests. */
export function parseBatchResponse(text) {
  const segments = text.split(/\r?\n?--[A-Za-z0-9_'()+,./:=?-]+(?:--)?[ \t]*(?=\r?\n|$)/);
  const out = [];
  for (const seg of segments) {
    const m = seg.match(/^HTTP\/1\.1 (\d{3})[^\r\n]*\r?\n/m);
    if (!m) continue;
    const before = seg.slice(0, m.index);
    const rest = seg.slice(m.index + m[0].length);
    const split = rest.search(/\r?\n\r?\n/);
    const headBlock = split === -1 ? rest : rest.slice(0, split);
    const bodyText = split === -1 ? "" : rest.slice(split).trim();
    const headers = {};
    for (const line of headBlock.split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const cid = before.match(/^Content-ID:\s*(\S+)/im)?.[1] ?? headers["content-id"] ?? null;
    let body = null;
    if (bodyText) {
      try {
        body = JSON.parse(bodyText);
      } catch {
        body = bodyText;
      }
    }
    out.push({ status: Number(m[1]), contentId: cid, headers, body });
  }
  return out;
}

/**
 * An OData string literal that is safe to drop into a URL: wrapped in single quotes, quotes doubled
 * (`O'Brien` -> `'O''Brien'`) AND percent-encoded, so `&`, `#`, `+`, `%`, `/` or a space in the value
 * cannot end the query-string parameter, start a fragment or change the path. Use it for alternate
 * keys and `$filter` operands built from anything that is not a compile-time constant:
 *   `accounts?$filter=accountnumber eq ${odataLiteral(n)}`
 *   `sss_documenttemplates(sss_code=${odataLiteral(code)})`
 * Do not wrap the result in `encodeURIComponent` again.
 * @param {unknown} value
 */
export function odataLiteral(value) {
  // encodeURIComponent leaves ' alone (a legal sub-delimiter in paths and queries), so the delimiters
  // and the doubled quotes survive and everything else in the value is escaped.
  return `'${encodeURIComponent(odataQuote(value))}'`;
}

/** Escape a single-quoted OData key literal value. */
export function odataQuote(value) {
  return String(value).replace(/'/g, "''");
}

/**
 * Environment labels a tool may treat as not production. An allowlist, deliberately: the previous
 * guard matched /pr(o)?d/ on the label, so a production org called "live", or a run with no --env
 * at all, was not recognised as production. Anything not named here is treated as if it were.
 * @param {string | undefined} envName
 */
export const isNonProductionEnv = (envName) =>
  /^(dev|tst|test|local|sandbox)([-_.][a-z0-9-_.]*)?$/i.test(String(envName ?? ""));

/**
 * Say which organisation is about to be written to, before the first write. These tools take their
 * target from .env.<env> or from ambient variables, and until now none of them said which org that
 * resolved to — the one fact that tells an operator they are pointed at the wrong one.
 * @param {string} tool
 * @param {{ url: string }} cfg
 * @param {string | undefined} envName
 */
export function announceTarget(tool, cfg, envName) {
  console.log(
    `${tool}: target is ${cfg.url} ` +
      (envName ? `(--env ${envName})` : "(no --env; using variables already in the environment)"),
  );
}
