// tools/preview.mjs — render a template locally against its sample data.
//
// Usage:
//   npm run preview <code> [-- --data sample-credit.json] [--open]
//
//   <code>            template code or path (e.g. account-statement-openchecks, or
//                     practice-pro-365/account-statement-openchecks)
//   --data <file>     data file relative to templates/<code>/ (default: sample.json)
//   --open            best-effort open of the rendered HTML via xdg-open
//   --culture <name>  render under this culture instead of manifest.json "culture" (e.g. de-DE);
//                     --culture none renders with no culture (the historical en-US layout)
//
// Loads templates/<code>/template.html, compiles it with Handlebars, and registers helpers
// with behavioral parity to the C# renderer (src/SssDocGen.Api/Services/HandlebarsRenderer.cs):
//   {{currency x}}                  en-US C2; negatives in parentheses; null/unparsable => $0.00
//   {{currency x symbol}}           same layout with a caller-supplied symbol (non-USD records)
//   {{number x [dp]}}               thousands separators; default up to 2 dp trimmed; unparsable => ""
//   {{formatDate x "MMMM d, yyyy"}} .NET-style format tokens; default "M/d/yyyy"; bad => ""
//     All three take the template culture (manifest.json "culture", e.g. "pt-PT") and a per-call
//     culture="de-DE" override; with neither they are the en-US layout above, unchanged.
//   {{rfReference number [group=true]}} ISO 11649 RF creditor reference from a document number
//   {{epcQr name iban amount currency [bic=] [reference=] [text=]}}
//                                   EPC069-12 SEPA credit-transfer QR; "" + warning on invalid input
//   {{sum array "prop.path"}}       decimal sum over a dotted path; missing/null => 0 per item
//   {{max array "prop.path"}}       largest value under a dotted path; none => 0
//   {{pct value max}}               value as a percentage of max, "0".."100" (string, 2 dp)
//   {{qr text}}                     an SVG QR code as a data: URI; "" when there is nothing to encode
//   {{markdown text}}              CommonMark-ish → HTML; empty/null → ""; SafeString so {{ }} and {{{ }}} both emit tags. Preview is a small subset (not Markdig); both sides emit real HTML for **bold** / a list — do not byte-diff.
//   {{#groupBy array "prop.path"}}  iterates groups with context { key, items }
//   eq / ne / gt / gte / lt         numeric when both sides parse as decimal, else ordinal string
//
// Output is written to tools/.preview/<code>.html (gitignored).

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Handlebars from "handlebars";
import qrcode from "qrcode-generator";
import { resolveTemplateDir, templateCode } from "./templates.mjs";

// qrcode-generator's default byte conversion keeps only the low 8 bits of each UTF-16 unit, so a
// non-ASCII payload ("João Simões, Lda" on a payment code) encoded different bytes from the C# side,
// which encodes UTF-8. One conversion for the whole module, matching HandlebarsRenderer.
qrcode.stringToBytes = (s) => Array.from(Buffer.from(s, "utf8"));

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function tryToDecimal(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return null;
    const cleaned = s.replace(/,/g, "");
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(cleaned)) return null;
    return Number(cleaned);
  }
  return null;
}

export function tryToDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string" || value.length === 0) return null;
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), Number((m[7] ?? "0").slice(0, 3).padEnd(3, "0")));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function resolvePath(root, pathExpr) {
  let current = root;
  for (const raw of String(pathExpr).split(".")) {
    if (current === null || current === undefined) return null;
    const segment = raw.length > 1 && raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return null;
      const index = Number(segment);
      if (index >= current.length) return null;
      current = current[index];
    } else if (typeof current === "object") {
      if (Object.prototype.hasOwnProperty.call(current, segment)) {
        current = current[segment];
      } else {
        const found = Object.keys(current).find((k) => k.toLowerCase() === segment.toLowerCase());
        if (found === undefined) return null;
        current = current[found];
      }
    } else {
      return null;
    }
  }
  return current === undefined ? null : current;
}

const MONTHS_LONG = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const MONTHS_SHORT = MONTHS_LONG.map((m) => m.slice(0, 3));
const DAYS_LONG = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
const DAYS_SHORT = DAYS_LONG.map((d) => d.slice(0, 3));
const STANDARD_FORMATS = { d: "M/d/yyyy", D: "dddd, MMMM d, yyyy", t: "h:mm tt", T: "h:mm:ss tt", g: "M/d/yyyy h:mm tt", G: "M/d/yyyy h:mm:ss tt", M: "MMMM d", m: "MMMM d", Y: "MMMM yyyy", y: "MMMM yyyy", s: "yyyy-MM-ddTHH:mm:ss" };
function pad(n, width) { return String(n).padStart(width, "0"); }
function formatToken(ch, count, d, names) {
  switch (ch) {
    case "y": { const year = d.getFullYear(); if (count >= 3) return pad(year, count); const two = year % 100; return count === 2 ? pad(two, 2) : String(two); }
    case "M": { if (count >= 4) return (names.genitive ? names.monthsLongGenitive : names.monthsLong)[d.getMonth()]; if (count === 3) return names.monthsShort[d.getMonth()]; return pad(d.getMonth() + 1, count === 2 ? 2 : 1); }
    case "d": { if (count >= 4) return names.daysLong[d.getDay()]; if (count === 3) return names.daysShort[d.getDay()]; return pad(d.getDate(), count === 2 ? 2 : 1); }
    case "H": return pad(d.getHours(), count >= 2 ? 2 : 1);
    case "h": { const h = d.getHours() % 12 || 12; return pad(h, count >= 2 ? 2 : 1); }
    case "m": return pad(d.getMinutes(), count >= 2 ? 2 : 1);
    case "s": return pad(d.getSeconds(), count >= 2 ? 2 : 1);
    case "f": return pad(d.getMilliseconds(), 3).padEnd(count, "0").slice(0, count);
    case "t": { const tt = d.getHours() < 12 ? "AM" : "PM"; return count >= 2 ? tt : tt[0]; }
    default: return ch.repeat(count);
  }
}
const EN_US_NAMES = { monthsLong: MONTHS_LONG, monthsLongGenitive: MONTHS_LONG, monthsShort: MONTHS_SHORT, daysLong: DAYS_LONG, daysShort: DAYS_SHORT };
export function formatDotNetDate(d, format, culture = null) {
  let fmt = format;
  let names = EN_US_NAMES;
  if (culture) {
    if (fmt === "d") fmt = SHORT_DATE_PATTERNS[culture] ?? null;
    if (fmt === null) return new Intl.DateTimeFormat(culture, { day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
    names = { ...cultureNames(culture), genitive: /(^|[^d])d{1,2}([^d]|$)/.test(fmt.replace(/'[^']*'/g, "")) };
  } else if (fmt.length === 1) fmt = STANDARD_FORMATS[fmt] ?? fmt;
  let out = "";
  let i = 0;
  while (i < fmt.length) {
    const c = fmt[i];
    if (c === "\\") { out += fmt[i + 1] ?? ""; i += 2; continue; }
    if (c === "'" || c === '"') { let j = i + 1; while (j < fmt.length && fmt[j] !== c) j++; out += fmt.slice(i + 1, j); i = j + 1; continue; }
    let count = 1;
    while (fmt[i + count] === c) count++;
    out += formatToken(c, count, d, names);
    i += count;
  }
  return out;
}
// ---- template culture -------------------------------------------------------------------------
// Parity with HandlebarsRenderer's culture branch is measured, not assumed: both sides read CLDR
// (ICU in .NET, V8's ICU here), and the two places they disagreed are corrected below — .NET puts a
// plain space between amount and symbol where Intl uses U+00A0, and .NET always groups thousands
// where CLDR pt-PT would leave "1234" ungrouped (minimumGroupingDigits). tools/preview.test.mjs
// pins both sides to the same strings.

/** Same acceptance rule as TemplateCulture.TryResolve: a specific culture (language-REGION) this
 * runtime has data for. "pt", "pt_PT" and "xx-YY" are refused. */
export function resolveCulture(name) {
  if (name === null || name === undefined) return null;
  const trimmed = String(name).trim();
  if (trimmed === "") return null;
  if (!/^[A-Za-z]{2,3}(-[A-Za-z]{4})?-([A-Za-z]{2}|\d{3})$/.test(trimmed)) return null;
  try { return Intl.NumberFormat.supportedLocalesOf([trimmed]).length === 1 ? trimmed : null; }
  catch { return null; }
}

/** .NET ShortDatePattern ("d"), measured from ICU on the API image for the SEPA-area cultures.
 * The default {{formatDate}} format under a culture; anything not listed falls back to an Intl
 * numeric date, which is close but not guaranteed identical. */
export const SHORT_DATE_PATTERNS = {
  "pt-PT": "dd/MM/yyyy", "de-DE": "dd.MM.yyyy", "de-AT": "dd.MM.yyyy", "de-CH": "dd.MM.yyyy", "de-LU": "dd.MM.yyyy",
  "fr-FR": "dd/MM/yyyy", "fr-BE": "d/MM/yyyy", "fr-LU": "dd/MM/yyyy", "fr-CH": "dd.MM.yyyy", "es-ES": "d/M/yyyy",
  "it-IT": "dd/MM/yyyy", "nl-NL": "dd-MM-yyyy", "nl-BE": "d/MM/yyyy", "en-GB": "dd/MM/yyyy", "en-IE": "dd/MM/yyyy",
  "en-MT": "dd/MM/yyyy", "el-GR": "d/M/yyyy", "el-CY": "d/M/yyyy", "fi-FI": "d.M.yyyy", "sv-SE": "yyyy-MM-dd",
  "sv-FI": "yyyy-MM-dd", "da-DK": "dd.MM.yyyy", "nb-NO": "dd.MM.yyyy", "pl-PL": "d.MM.yyyy", "cs-CZ": "dd.MM.yyyy",
  "sk-SK": "d. M. yyyy", "sl-SI": "d. M. yyyy", "hr-HR": "dd. MM. yyyy.", "hu-HU": "yyyy. MM. dd.", "ro-RO": "dd.MM.yyyy",
  "bg-BG": "d.MM.yyyy 'г'.", "et-EE": "dd.MM.yyyy", "lv-LV": "dd.MM.yyyy", "lt-LT": "yyyy-MM-dd", "is-IS": "d.M.yyyy",
  "mt-MT": "dd/MM/yyyy", "ga-IE": "dd/MM/yyyy", "ca-ES": "d/M/yyyy", "eu-ES": "yyyy/M/d", "gl-ES": "dd/MM/yyyy",
};
const NBSP = "\u00A0";
/** Same table as TemplateCulture.GroupSeparatorOverrides: owner decision (2026-11-17) that pt-PT
 * groups thousands with a dot ("1.234,56 €"), not CLDR's no-break space. */
export const GROUP_SEPARATOR_OVERRIDES = { "pt-PT": "." };
const groupPart = (culture, p) => (p.type === "group" && GROUP_SEPARATOR_OVERRIDES[culture] ? GROUP_SEPARATOR_OVERRIDES[culture] : p.value);

export function formatCultureCurrency(n, culture, symbol) {
  const parts = new Intl.NumberFormat(culture, {
    style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: "always",
  }).formatToParts(n);
  const fallbackSymbol = parts.find((p) => p.type === "currency")?.value ?? "";
  const own = cultureCurrencySymbol(culture) ?? fallbackSymbol;
  const sym = symbol === null || symbol === undefined || String(symbol).trim() === "" ? own : String(symbol).trim();
  return parts.map((p) => (p.type === "currency" ? sym : p.type === "literal" ? p.value.replaceAll(NBSP, " ") : groupPart(culture, p))).join("");
}
/** The culture's own currency symbol (the region's currency), as .NET's NumberFormat.CurrencySymbol. */
function cultureCurrencySymbol(culture) {
  const region = culture.split("-").pop().toUpperCase();
  const code = REGION_CURRENCY[region];
  if (!code) return null;
  return new Intl.NumberFormat(culture, { style: "currency", currency: code }).formatToParts(0).find((p) => p.type === "currency")?.value ?? null;
}
const REGION_CURRENCY = {
  AT: "EUR", BE: "EUR", CY: "EUR", DE: "EUR", EE: "EUR", ES: "EUR", FI: "EUR", FR: "EUR", GR: "EUR", HR: "EUR",
  IE: "EUR", IT: "EUR", LT: "EUR", LU: "EUR", LV: "EUR", MT: "EUR", NL: "EUR", PT: "EUR", SI: "EUR", SK: "EUR",
  GB: "GBP", CH: "CHF", SE: "SEK", DK: "DKK", NO: "NOK", PL: "PLN", CZ: "CZK", HU: "HUF", RO: "RON", BG: "BGN",
  IS: "ISK", US: "USD",
};
export function formatCultureNumber(n, culture, dp) {
  const opts = dp !== null
    ? { minimumFractionDigits: Math.trunc(dp), maximumFractionDigits: Math.trunc(dp), useGrouping: "always" }
    : { minimumFractionDigits: 0, maximumFractionDigits: 2, useGrouping: "always" };
  return new Intl.NumberFormat(culture, opts).formatToParts(n).map((p) => groupPart(culture, p)).join("");
}
function cultureNames(culture) {
  const month = (i, opts) => new Intl.DateTimeFormat(culture, opts).formatToParts(new Date(2026, i, 15)).find((p) => p.type === "month").value;
  const day = (i, style) => new Intl.DateTimeFormat(culture, { weekday: style }).format(new Date(2026, 1, 1 + i)); // 1 Feb 2026 is a Sunday
  return {
    monthsLong: Array.from({ length: 12 }, (_, i) => month(i, { month: "long" })),
    // .NET switches to the genitive month when the format also has a day number (Polish
    // "17 listopada" vs "listopad 2026"); Intl gives the genitive when day and month are formatted together.
    monthsLongGenitive: Array.from({ length: 12 }, (_, i) => month(i, { day: "numeric", month: "long" })),
    monthsShort: Array.from({ length: 12 }, (_, i) => month(i, { month: "short" })),
    daysLong: Array.from({ length: 7 }, (_, i) => day(i, "long")),
    daysShort: Array.from({ length: 7 }, (_, i) => day(i, "short")),
  };
}

// ---- EPC069-12 SEPA credit-transfer payload ---------------------------------------------------
// Port of src/SssDocGen.Api/Services/EpcPaymentQr.cs — same rules, same refusals, same messages.
// A payment code that pays the wrong account or amount is worse than none, so every input is
// validated and the result is either a correct payload or an error.
const SEPA_IBAN_LENGTHS = {
  AD: 24, AL: 28, AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24, FI: 18, FR: 27,
  GB: 22, GI: 23, GR: 27, HR: 21, HU: 28, IE: 22, IS: 26, IT: 27, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24,
  ME: 22, MK: 19, MT: 31, NL: 18, NO: 15, PL: 28, PT: 25, RO: 24, SE: 24, SI: 19, SK: 24, SM: 27, VA: 22,
};
function mod97(s) {
  let r = 0;
  for (const c of s) {
    const v = /[0-9]/.test(c) ? c.charCodeAt(0) - 48 : c.charCodeAt(0) - 55;
    r = v >= 10 ? (r * 100 + v) % 97 : (r * 10 + v) % 97;
  }
  return r;
}
const removeSpaces = (s) => s.replace(/\s/g, "");
const hasControl = (s) => /[\u0000-\u001f\u007f-\u009f]/.test(s);
const maskIban = (iban) => (iban.length <= 6 ? iban : `${iban.slice(0, 2)}…${iban.slice(-4)}`);
export function validateIban(iban) {
  if (iban.length < 15 || iban.length > 34 || !/^[A-Za-z0-9]+$/.test(iban)) return `the IBAN ${maskIban(iban)} is not 15..34 letters and digits`;
  const country = iban.slice(0, 2);
  if (!/^[A-Z]{2}[0-9]{2}/.test(iban)) return `the IBAN ${maskIban(iban)} does not start with a country code and two check digits`;
  const expected = SEPA_IBAN_LENGTHS[country];
  if (!expected) return `the IBAN ${maskIban(iban)} is from ${country}, which is outside the SEPA scheme`;
  if (iban.length !== expected) return `the IBAN ${maskIban(iban)} has ${iban.length} characters; a ${country} IBAN has ${expected}`;
  if (mod97(iban.slice(4) + iban.slice(0, 4)) !== 1) return `the IBAN ${maskIban(iban)} fails its check digits (mistyped?)`;
  return null;
}
/** Amount as exact cents, or null when it has more than 2 decimals. JS numbers are binary, so the
 * check is on the decimal STRING the data carries, not on a float multiplied by 100. */
function exactCents(amount) {
  const text = typeof amount === "number" ? String(amount) : null;
  if (text === null || !/^-?\d+(\.\d+)?$/.test(text)) return null;
  const [whole, frac = ""] = text.replace("-", "").split(".");
  if (frac.replace(/0+$/, "").length > 2) return null;
  return (text.startsWith("-") ? -1 : 1) * (Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2)));
}
/** Port of EpcPaymentQr.TryCreditorReference: ISO 11649 "RF" + check digits + the document
 * number's letters and digits. Refused (error) when empty or over 21 characters — never truncated. */
export function rfReference(documentNumber) {
  const base = String(documentNumber ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (base === "") return { reference: null, error: "the document number has no letters or digits to build an RF reference from" };
  if (base.length > 21) return { reference: null, error: `'${base}' is ${base.length} characters; an RF reference carries at most 21` };
  const check = 98 - mod97(base + "RF00");
  return { reference: `RF${String(check).padStart(2, "0")}${base}`, error: null };
}
export const groupedReference = (reference) => reference.match(/.{1,4}/g).join(" ");

export function epcPayload({ name, iban, amount, currency, bic = null, reference = null, text = null }) {
  const fail = (error) => ({ payload: null, error });
  const cleanName = (name ?? "").trim();
  if (cleanName === "") return fail("the beneficiary name is empty");
  if (hasControl(cleanName)) return fail("the beneficiary name contains a line break or control character");
  if ([...cleanName].length > 70) return fail("the beneficiary name is longer than 70 characters");
  const cleanIban = iban === null || iban === undefined || String(iban).trim() === "" ? "" : removeSpaces(String(iban)).toUpperCase();
  if (cleanIban === "") return fail("the IBAN is empty");
  const ibanError = validateIban(cleanIban);
  if (ibanError) return fail(ibanError);
  const cleanCurrency = (currency ?? "").trim();
  if (cleanCurrency.toUpperCase() !== "EUR") {
    return fail(cleanCurrency === ""
      ? "the record's currency is unknown (a SEPA payment code is EUR-only)"
      : `the record's currency is ${cleanCurrency}, and a SEPA payment code is EUR-only`);
  }
  if (amount === null || amount === undefined) return fail("the amount is missing or not a number");
  const cents = exactCents(amount);
  if (cents !== null && (cents < 1 || cents > 99999999999)) return fail(`the amount ${amount} is outside 0.01..999999999.99`);
  if (cents === null) {
    if (amount < 0.01 || amount > 999999999.99) return fail(`the amount ${amount} is outside 0.01..999999999.99`);
    return fail(`the amount ${amount} has more than 2 decimal places`);
  }
  let cleanBic = "";
  if (bic !== null && bic !== undefined && String(bic).trim() !== "") {
    cleanBic = removeSpaces(String(bic)).toUpperCase();
    if (!/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(cleanBic)) return fail(`the BIC '${cleanBic}' is not 8 or 11 characters of the form AAAABBCC[DDD]`);
  }
  const cleanReference = reference === null || reference === undefined || String(reference).trim() === "" ? "" : removeSpaces(String(reference)).toUpperCase();
  const cleanText = (text ?? "").trim();
  if (cleanReference !== "" && cleanText !== "") return fail("both a structured reference and remittance text were given; the format carries one or the other");
  if (cleanReference !== "" && !(/^RF[0-9]{2}[A-Z0-9]{1,21}$/.test(cleanReference) && mod97(cleanReference.slice(4) + cleanReference.slice(0, 4)) === 1)) {
    return fail(`the reference '${cleanReference}' is not a valid ISO 11649 creditor reference (RF + check digits); pass free text as text= instead`);
  }
  if (hasControl(cleanText)) return fail("the remittance text contains a line break or control character");
  if ([...cleanText].length > 140) return fail("the remittance text is longer than 140 characters");
  const amountText = `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
  const elements = ["BCD", "002", "1", "SCT", cleanBic, cleanName, cleanIban, `EUR${amountText}`, "", cleanReference, cleanText];
  while (elements[elements.length - 1] === "") elements.pop();
  const payload = elements.join("\n");
  if (Buffer.byteLength(payload, "utf8") > 331) return fail("the payload is longer than the 331 bytes the format allows");
  return { payload, error: null };
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
function asString(value) { if (value === null || value === undefined) return ""; return String(value); }
function compare(left, right) {
  const l = tryToDecimal(left); const r = tryToDecimal(right);
  if (l !== null && r !== null) return l < r ? -1 : l > r ? 1 : 0;
  const ls = asString(left); const rs = asString(right);
  return ls < rs ? -1 : ls > rs ? 1 : 0;
}

/**
 * CommonMark-ish → HTML for invoice notes. Empty rather than a thrown helper, because a blank
 * description is a normal state and the document must still generate.
 *
 * FIRST escapeHtml (& < > ") so raw HTML in the source cannot become tags — the JS equivalent of
 * Markdig DisableHtml. Then a small subset: headings (# / ## / ###, ####+ → h3), fenced code,
 * inline code, **bold** / __bold__, *italic* / _italic_ (italic after bold so ** is not eaten),
 * [text](url) only for http(s)/mailto, ul/ol, paragraphs / <br>.
 *
 * Parity with HandlebarsRenderer.ToMarkdownHtml is functional, not literal. This side is a small
 * JS subset covering what invoice notes actually use; the C# side is Markdig CommonMark. Both
 * emit real HTML for **bold** and a list; do not byte-diff the two strings. Same bargain as {{qr}}.
 * A lockfile update for one helper (no `marked`) is worse than a local impl.
 */
export function toMarkdownHtml(text) {
  if (text === null || text === undefined) return "";
  const raw = String(text);
  if (raw.trim() === "") return "";
  return renderMarkdownSubset(escapeHtml(raw));
}
function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function applyInlineMarkdown(s) {
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__(.+?)__/g, "<strong>$1</strong>");
  s = s.replace(/\*(.+?)\*/g, "<em>$1</em>");
  s = s.replace(/_(.+?)_/g, "<em>$1</em>");
  s = s.replace(/\[([^\]]+)\]\(((?:[^()]|\([^()]*\))*)\)/g, (_, label, url) => {
    const u = String(url).trim();
    if (/^(https?:\/\/|mailto:)/i.test(u)) return `<a href="${u}">${label}</a>`;
    return label;
  });
  return s;
}
function renderMarkdownSubset(src) {
  const fences = [];
  src = src.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => {
    const i = fences.length;
    fences.push(`<pre><code>${code.replace(/\n$/, "")}</code></pre>`);
    return `\n\0FENCE${i}\0\n`;
  });
  const lines = src.split("\n");
  const out = [];
  const para = [];
  let i = 0;
  const flushPara = () => {
    if (para.length === 0) return;
    out.push(`<p>${para.map(applyInlineMarkdown).join("<br>")}</p>`);
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\0FENCE(\d+)\0$/);
    if (fence) { flushPara(); out.push(fences[Number(fence[1])]); i++; continue; }
    const heading = line.match(/^(#{1,})\s+(.*)$/);
    if (heading) { flushPara(); const level = Math.min(heading[1].length, 3); out.push(`<h${level}>${applyInlineMarkdown(heading[2])}</h${level}>`); i++; continue; }
    if (/^[-*] /.test(line)) {
      flushPara();
      const items = [];
      while (i < lines.length && /^[-*] /.test(lines[i])) { items.push(`<li>${applyInlineMarkdown(lines[i].slice(2))}</li>`); i++; }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    if (/^\d+\. /.test(line)) {
      flushPara();
      const items = [];
      while (i < lines.length && /^\d+\. /.test(lines[i])) { items.push(`<li>${applyInlineMarkdown(lines[i].replace(/^\d+\. /, ""))}</li>`); i++; }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    if (line.trim() === "") { flushPara(); i++; continue; }
    para.push(line);
    i++;
  }
  flushPara();
  return out.join("");
}

export function registerHelpers(hb, { culture = null, warn = () => {} } = {}) {
  const reported = new Set();
  const warnOnce = (message) => { if (!reported.has(message)) { reported.add(message); warn(message); } };
  const unknownCulture = (name, what) => warnOnce(`Unknown ${what} '${String(name).trim()}': amounts, numbers and dates on this document use the default en-US layout instead. Use a specific culture name such as pt-PT, de-DE or en-GB.`);
  const templateCulture = resolveCulture(culture);
  if (culture !== null && culture !== undefined && String(culture).trim() !== "" && !templateCulture) unknownCulture(culture, "template culture");
  /** A culture="..." hash argument, else the template culture, else null (the en-US branch). */
  const callCulture = (options) => {
    const raw = options?.hash?.culture;
    if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      const overridden = resolveCulture(raw);
      if (overridden) return overridden;
      unknownCulture(raw, "culture override");
    }
    return templateCulture;
  };
  hb.registerHelper("currency", function (...args) {
    const options = args[args.length - 1];
    const value = args.length > 1 ? args[0] : null;
    const symbol = args.length > 2 ? args[1] : null;
    const d = tryToDecimal(value);
    const cc = callCulture(options);
    if (cc) return formatCultureCurrency(d === null ? 0 : d, cc, symbol);
    const format = (n) => {
      const text = usd.format(n);
      return symbol === null || symbol === undefined || String(symbol).trim() === "" ? text : text.replace("$", String(symbol).trim());
    };
    if (d === null) return format(0);
    return d < 0 ? `(${format(-d)})` : format(d);
  });
  const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/svg+xml", "image/bmp"]);
  const isBase64 = (s) => s.length > 0 && /^[A-Za-z0-9+/=\r\n]+$/.test(s);
  hb.registerHelper("dataUri", function (...args) {
    const value = args.length > 1 ? args[0] : null;
    const mimeType = args.length > 2 ? args[1] : null;
    if (typeof value !== "string" || value.trim() === "") return "";
    const trimmed = value.trim();
    if (/^data:/i.test(trimmed)) {
      const comma = trimmed.indexOf(",");
      if (comma < 0) return "";
      const header = trimmed.slice("data:".length, comma);
      const declared = header.split(";")[0];
      if (!ALLOWED_IMAGE_TYPES.has(declared.toLowerCase())) return "";
      if (!/base64/i.test(header)) return "";
      return isBase64(trimmed.slice(comma + 1)) ? trimmed : "";
    }
    if (!isBase64(trimmed)) return "";
    const type = (typeof mimeType === "string" && mimeType.trim() !== "" ? mimeType.trim() : "image/png");
    return ALLOWED_IMAGE_TYPES.has(type.toLowerCase()) ? `data:${type};base64,${trimmed}` : "";
  });
  hb.registerHelper("number", function (...args) {
    const options = args.pop();
    const d = tryToDecimal(args[0]);
    if (d === null) return "";
    const dp = args.length > 1 ? tryToDecimal(args[1]) : null;
    const cc = callCulture(options);
    if (cc) return formatCultureNumber(d, cc, dp);
    const opts = dp !== null ? { minimumFractionDigits: Math.trunc(dp), maximumFractionDigits: Math.trunc(dp) } : { minimumFractionDigits: 0, maximumFractionDigits: 2 };
    return new Intl.NumberFormat("en-US", opts).format(d);
  });
  hb.registerHelper("formatDate", function (...args) {
    const options = args.pop();
    const value = args[0];
    const cc = callCulture(options);
    const format = typeof args[1] === "string" && args[1].length > 0 ? args[1] : cc ? "d" : "M/d/yyyy";
    const d = tryToDate(value);
    return d ? formatDotNetDate(d, format, cc) : "";
  });
  hb.registerHelper("rfReference", function (...args) {
    const options = args.pop();
    const { reference, error } = rfReference(args[0]);
    if (!reference) { warnOnce(`RF reference omitted: ${error}.`); return ""; }
    const group = options?.hash?.group;
    return group === true || String(group).toLowerCase() === "true" ? groupedReference(reference) : reference;
  });
  hb.registerHelper("epcQr", function (...args) {
    const options = args.pop();
    const hash = options?.hash ?? {};
    const text = (v) => (v === null || v === undefined ? null : String(v));
    const result = epcPayload({
      name: text(args[0]), iban: text(args[1]), amount: tryToDecimal(args[2]), currency: text(args[3]),
      bic: text(hash.bic), reference: text(hash.reference), text: text(hash.text),
    });
    if (result.error) { warnOnce(`Payment QR (EPC/SEPA) omitted: ${result.error}. The document renders without it.`); return ""; }
    const uri = qrDataUri(result.payload, { maxVersion: 13 });
    if (!uri) { warnOnce("Payment QR (EPC/SEPA) omitted: the payload does not fit a version-13 QR code."); return ""; }
    return new Handlebars.SafeString(uri);
  });
  hb.registerHelper("sum", function (...args) {
    args.pop();
    const items = args[0];
    if (!Array.isArray(items)) return 0;
    const pathExpr = typeof args[1] === "string" ? args[1] : "";
    let total = 0;
    for (const item of items) {
      const value = pathExpr.length === 0 ? item : resolvePath(item, pathExpr);
      const d = tryToDecimal(value);
      if (d !== null) total += d;
    }
    return total;
  });
  hb.registerHelper("max", function (...args) {
    args.pop();
    const items = args[0];
    if (!Array.isArray(items)) return 0;
    const pathExpr = typeof args[1] === "string" ? args[1] : "";
    let largest = null;
    for (const item of items) {
      const value = pathExpr.length === 0 ? item : resolvePath(item, pathExpr);
      const d = tryToDecimal(value);
      if (d !== null && (largest === null || d > largest)) largest = d;
    }
    return largest === null ? 0 : largest;
  });
  hb.registerHelper("pct", function (...args) {
    args.pop();
    const value = tryToDecimal(args[0]);
    const max = tryToDecimal(args[1]);
    if (max === null || max <= 0 || value === null || value <= 0) return "0";
    if (value >= max) return "100";
    return String(Math.round((value / max) * 10000) / 100);
  });
  const QR_ECC = "M";
  const QR_BORDER_MODULES = 4;
  hb.registerHelper("qr", function (...args) {
    args.pop();
    const text = args[0] === null || args[0] === undefined ? "" : String(args[0]);
    if (text.trim() === "") return "";
    const uri = qrDataUri(text);
    // SafeString: the API side (HandlebarsRenderer.cs) uses WriteSafeString for this helper too
    // — the output never echoes the input text back, only QR-matrix coordinates, so it is safe
    // by construction and skipping escaping keeps preview/API parity (unlike {{dataUri}} above,
    // which stays a plain, escaped string on both sides on purpose).
    return uri ? new Handlebars.SafeString(uri) : "";
  });
  /** QR as an SVG data: URI, or "" when it cannot be encoded (or exceeds maxVersion). */
  function qrDataUri(text, { maxVersion = 40 } = {}) {
    let qr;
    // qrcode-generator does not raise the ECC level on its own, so "M" here is M exactly — which
    // is what EPC069-12 requires and what the C# side pins for {{epcQr}}. UTF-8 bytes, as there.
    try { qr = qrcode(0, QR_ECC); qr.addData(text, "Byte"); qr.make(); }
    catch { return ""; }
    if (qr.getModuleCount() > 17 + 4 * maxVersion) return "";
    const size = qr.getModuleCount();
    const side = size + QR_BORDER_MODULES * 2;
    const parts = [];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (qr.isDark(y, x)) parts.push(`M${x + QR_BORDER_MODULES},${y + QR_BORDER_MODULES}h1v1h-1z`);
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges"><rect width="${side}" height="${side}" fill="#fff"/><path d="${parts.join(" ")}" fill="#000"/></svg>`;
    return "data:image/svg+xml;base64," + Buffer.from(svg, "utf8").toString("base64");
  }
  hb.registerHelper("markdown", function (...args) {
    const options = args[args.length - 1];
    let text;
    if (options && typeof options.fn === "function") text = options.fn(this);
    else text = args.length > 1 ? args[0] : null;
    return new Handlebars.SafeString(toMarkdownHtml(text));
  });
  hb.registerHelper("groupBy", function (items, pathExpr, options) {
    if (!options || typeof options.fn !== "function" || !Array.isArray(items) || typeof pathExpr !== "string") {
      const opts = arguments[arguments.length - 1];
      return typeof opts?.inverse === "function" ? opts.inverse(this) : "";
    }
    const order = [];
    const groups = new Map();
    for (const item of items) {
      let key = resolvePath(item, pathExpr);
      if (key === undefined) key = null;
      const keyStr = key === null ? "" : String(key);
      if (!groups.has(keyStr)) { groups.set(keyStr, { key, items: [] }); order.push(keyStr); }
      groups.get(keyStr).items.push(item);
    }
    if (order.length === 0) return options.inverse(this);
    let out = "";
    for (const keyStr of order) {
      const group = groups.get(keyStr);
      out += options.fn({ key: group.key, items: group.items });
    }
    return out;
  });
  hb.registerHelper("eq", (...a) => compare(a[0], a.length > 2 ? a[1] : undefined) === 0);
  hb.registerHelper("ne", (...a) => compare(a[0], a.length > 2 ? a[1] : undefined) !== 0);
  hb.registerHelper("gt", (...a) => compare(a[0], a.length > 2 ? a[1] : undefined) > 0);
  hb.registerHelper("gte", (...a) => compare(a[0], a.length > 2 ? a[1] : undefined) >= 0);
  hb.registerHelper("lt", (...a) => compare(a[0], a.length > 2 ? a[1] : undefined) < 0);
}

export function normalizeNumericSegments(source) {
  return source.replace(/\{\{[\s\S]*?\}\}/g, (m) => m.replace(/\.(\d+)(?=[.\s})\]/])/g, ".[$1]"));
}
export function render(source, data, { culture = null, warn = () => {} } = {}) {
  const hb = Handlebars.create();
  registerHelpers(hb, { culture, warn });
  let template;
  try { template = hb.compile(normalizeNumericSegments(source), { noEscape: false }); }
  catch (err) {
    const excerpt = source.length <= 500 ? source : source.slice(0, 500) + "...";
    throw new Error(`Failed to compile Handlebars template: ${err.message} Template: ${excerpt}`);
  }
  return template(data);
}
function parseArgs(argv) {
  const args = { positionals: [], data: "sample.json", open: false, culture: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") args.data = argv[++i];
    else if (a.startsWith("--data=")) args.data = a.slice("--data=".length);
    else if (a === "--open") args.open = true;
    else if (a === "--culture") args.culture = argv[++i] ?? "";
    else if (a.startsWith("--culture=")) args.culture = a.slice("--culture=".length);
    else if (a === "--") continue;
    else args.positionals.push(a);
  }
  return args;
}
/**
 * The culture a preview renders under: --culture when given ("none" = no culture), else the
 * manifest's. An unknown --culture is an error rather than the renderer's warn-and-fall-back: the
 * flag is someone asking to SEE that culture, and an en-US render under its name would mislead.
 * @returns {{culture: string|null, error: string|null}}
 */
export function chooseCulture(flag, manifestCulture) {
  if (flag === undefined) return { culture: manifestCulture ?? null, error: null };
  const value = String(flag).trim();
  if (value === "" ) return { culture: null, error: "--culture needs a value (e.g. de-DE, or none)" };
  if (value.toLowerCase() === "none") return { culture: null, error: null };
  return resolveCulture(value)
    ? { culture: value, error: null }
    : { culture: null, error: `--culture '${value}' is not a specific culture this runtime knows (e.g. pt-PT, de-DE, en-GB)` };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const code = args.positionals[0];
  if (!code) { console.error("Usage: npm run preview <code> [-- --data sample-credit.json] [--open]"); process.exit(1); }
  let templateDir;
  try { templateDir = resolveTemplateDir(code); } catch (err) { console.error(err.message); process.exit(1); }
  const templatePath = path.join(templateDir, "template.html");
  if (!fs.existsSync(templatePath)) { console.error(`Template not found: ${templatePath} (template.html pending migration?)`); process.exit(1); }
  const dataPath = path.isAbsolute(args.data) ? args.data : path.join(templateDir, args.data);
  if (!fs.existsSync(dataPath)) { console.error(`Data file not found: ${dataPath}`); process.exit(1); }
  const source = fs.readFileSync(templatePath, "utf8");
  const data = JSON.parse(fs.readFileSync(dataPath, "utf8"));
  const manifestPath = path.join(templateDir, "manifest.json");
  const manifestCulture = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")).culture ?? null : null;
  const { culture, error: cultureError } = chooseCulture(args.culture, manifestCulture);
  if (cultureError) { console.error(cultureError); process.exit(1); }
  const html = render(source, data, { culture, warn: (m) => console.error(`warning: ${m}`) });
  const outDir = path.join(repoRoot, "tools", ".preview");
  fs.mkdirSync(outDir, { recursive: true });
  // A culture override gets its own file, so comparing two cultures side by side does not overwrite.
  const suffix = args.culture !== undefined ? `.${culture ?? "none"}` : "";
  const outPath = path.join(outDir, `${templateCode(templateDir)}${suffix}.html`);
  fs.writeFileSync(outPath, html);
  console.log(outPath);
  if (args.open) { try { spawn("xdg-open", [outPath], { detached: true, stdio: "ignore" }).on("error", () => {}); } catch { /* best-effort */ } }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { main(); }
