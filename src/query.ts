/**
 * CSV query engine for CellarTracker data.
 */

import fs from "node:fs";
import path from "node:path";
import { parse } from "csv-parse/sync";
import { TABLES } from "./exporter.js";

export type Row = Record<string, string>;

/**
 * Parse CSV text into an array of row objects.
 * Uses csv-parse for robust handling of quoted fields, BOM, and edge cases.
 */
export function parseCsv(text: string): Row[] {
  if (!text.trim()) return [];
  let headers: string[] = [];
  const rows: Row[] = parse(text, {
    columns: (row: string[]) => { headers = row; return row; },
    skip_empty_lines: true,
    relax_column_count: true,
    relax_quotes: true,
    bom: true,
  });

  // Fill missing fields with "" to match prior behavior
  for (const row of rows) {
    for (const h of headers) {
      if (!(h in row)) row[h] = "";
    }
  }
  return rows;
}

/**
 * Load a CSV file into an array of row objects. Slash-formatted dates
 * (CellarTracker writes them in the account's own display order, M/D/YYYY or
 * D/M/YYYY) are rewritten to YYYY-MM-DD here, once per table, so every tool
 * downstream sees one unambiguous format. See `resolveDateOrder()`.
 */
export function loadTable(csvPath: string): Row[] {
  return loadDatedTable(csvPath).rows;
}

/**
 * `loadTable()` plus a note for the reader when the date order had to be
 * assumed and the table holds a date that reads differently the other way
 * round. Tools that show or filter by date use this one, so a guess is never
 * passed off as fact.
 */
export function loadDatedTable(csvPath: string): { rows: Row[]; dateNote: string | null } {
  const rows = parseCsv(fs.readFileSync(csvPath, "utf-8"));
  const { order, assumed } = resolveDateOrder(rows, csvPath);
  const dateNote = assumed && hasAmbiguousDate(rows) ? assumedOrderNote(order) : null;
  normalizeSlashDates(rows, order);
  return { rows, dateNote };
}

function assumedOrderNote(order: DateOrder): string {
  const [used, other] = order === "MDY" ? ["month-first", "day-first"] : ["day-first", "month-first"];
  return (
    `Note: this export doesn't settle whether its dates are month-first or day-first. They were read as ` +
    `${used}. If your CellarTracker account shows dates ${other}, the day and month here may be ` +
    `swapped, and date filters, sorting and totals may be off.`
  );
}

// --- Date order (M/D/YYYY vs D/M/YYYY) --------------------------------------

/** Which number comes first in a slash date: month (US) or day (UK/EU). */
export type DateOrder = "MDY" | "DMY";

const SLASH_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

/**
 * The export columns CellarTracker fills with dates. Only these are read as
 * evidence of the date order, and only these are rewritten: a bin label or a
 * note that happens to look like a date is the user's own text.
 */
const DATE_COLUMNS = [
  "PurchaseDate", "DeliveryDate", "Consumed", "ConsumptionDate", "TastingDate",
  "EventDate", "EventEndDate", "BeginConsume", "EndConsume", "BeginDrink", "EndDrink",
];

interface DateEvidence {
  order: DateOrder | null;
  conflicting: boolean;
}

/** Both readings of a slash date, each null when that reading is not a real date. */
function readSlashDate(value: string | undefined): Record<DateOrder, string | null> | null {
  const m = SLASH_DATE.exec((value ?? "").trim());
  if (!m) return null;
  const [, a, b, y] = m;
  return { MDY: isoIfValid(y, a, b), DMY: isoIfValid(y, b, a) };
}

/** True when some date is real in both orders and means a different day in each. */
function hasAmbiguousDate(rows: Row[]): boolean {
  return rows.some((row) =>
    DATE_COLUMNS.some((col) => {
      const d = readSlashDate(row[col]);
      return d !== null && d.MDY !== null && d.DMY !== null && d.MDY !== d.DMY;
    })
  );
}

/** The mixed-order warning prints once per process, not on every load. */
let warnedMixedOrder = false;

/**
 * Infer a table's date order from its slash-formatted values. CellarTracker
 * exports dates in the account's display setting, the same for every column
 * and table. A single value can't tell 10/12/2026 apart, but a date that is
 * real in only one order (31/3/2026, 3/31/2026) is evidence for that order.
 * Dates impossible in both (13/13/2026) count for neither. If the evidence
 * conflicts, the majority wins, so one stray value can't outvote the rest.
 * Returns null when nothing decides it, or on a tie.
 */
export function detectDateOrder(rows: Row[]): DateOrder | null {
  return dateEvidence(rows).order;
}

/** `detectDateOrder()`'s answer, plus whether some values pointed the other way. */
function dateEvidence(rows: Row[]): DateEvidence {
  let dayFirst = 0;
  let monthFirst = 0;
  for (const row of rows) {
    for (const col of DATE_COLUMNS) {
      const d = readSlashDate(row[col]);
      if (!d) continue;
      if (d.DMY && !d.MDY) dayFirst++;
      if (d.MDY && !d.DMY) monthFirst++;
    }
  }
  const conflicting = dayFirst > 0 && monthFirst > 0;
  if (conflicting && !warnedMixedOrder) {
    warnedMixedOrder = true;
    console.error(
      "Warning: a table mixes day-first and month-first dates; the more common order is " +
        "used for dates that could be either, or the other cached tables on a tie."
    );
  }
  if (dayFirst === monthFirst) return { order: null, conflicting };
  return { order: dayFirst > monthFirst ? "DMY" : "MDY", conflicting };
}

/**
 * Tables whose dates are dates the user entered (purchases, deliveries,
 * consumption, tastings), so they follow the account setting for certain.
 * Tried first. Other tables, Availability's drinking windows among them,
 * come after: nothing yet confirms those follow the setting too.
 */
const SIBLING_PRIORITY = ["Purchase", "Consumed", "Notes", "Bottles", "Pending"];
/** Known tables only: a shared CT_CACHE_DIR may hold unrelated files. */
const SIBLING_TABLES = [
  ...SIBLING_PRIORITY,
  ...Object.keys(TABLES).filter((t) => !SIBLING_PRIORITY.includes(t)),
];

/** Detected order per sibling cache file, keyed on path + mtime. */
const siblingOrderCache = new Map<string, DateEvidence>();

/**
 * Decide the date order for one table. Its own values come first. A small
 * table (one pending order dated 10/12/2026) often can't decide on its own,
 * so the other known `<Table>_latest.csv` files in the same cache directory, which
 * come from the same account and therefore the same setting, decide next.
 * With no evidence anywhere, M/D/YYYY: CellarTracker's default, and what
 * this server has always assumed. `assumed` is true for that default, for
 * an order won only by majority, and for one taken from a table not in
 * SIBLING_PRIORITY.
 */
export function resolveDateOrder(
  rows: Row[],
  csvPath?: string
): { order: DateOrder; assumed: boolean } {
  const own = dateEvidence(rows);
  if (own.order) return { order: own.order, assumed: own.conflicting };
  if (csvPath) {
    const dir = path.dirname(csvPath);
    const self = path.basename(csvPath);
    for (const table of SIBLING_TABLES) {
      const name = `${table}_latest.csv`;
      if (name === self) continue;
      const p = path.join(dir, name);
      let key: string;
      try {
        key = `${p}:${fs.statSync(p).mtimeMs}`;
      } catch {
        continue;
      }
      if (!siblingOrderCache.has(key)) {
        let detected: DateEvidence = { order: null, conflicting: false };
        try {
          detected = dateEvidence(parseCsv(fs.readFileSync(p, "utf-8")));
        } catch {
          // An unreadable sibling is no evidence; it must not fail this table.
        }
        siblingOrderCache.set(key, detected);
      }
      const found = siblingOrderCache.get(key);
      if (found?.order) {
        const assumed = found.conflicting || !SIBLING_PRIORITY.includes(table);
        return { order: found.order, assumed };
      }
    }
  }
  return { order: "MDY", assumed: true };
}

/**
 * Rewrite the slash-formatted dates in the date columns of `rows` to YYYY-MM-DD using `order`,
 * in place. A date that is real only in the other order (31/3/2026 in a
 * month-first table) has just one reading, so it gets that one. Dates that are
 * impossible in both are left as they are, so `toIsoDate()` warns about them
 * and treats them as unknown rather than inventing a date.
 */
export function normalizeSlashDates(rows: Row[], order: DateOrder): void {
  for (const row of rows) {
    for (const col of DATE_COLUMNS) {
      const d = readSlashDate(row[col]);
      const iso = d && (d[order] ?? d.MDY ?? d.DMY);
      if (iso) row[col] = iso;
    }
  }
}

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return m !== null && isoIfValid(m[1], m[2], m[3]) !== null;
}

/** YYYY-MM-DD for a real calendar date, else null. */
function isoIfValid(y: string, m: string, d: string): string | null {
  const year = parseInt(y, 10);
  const month = parseInt(m, 10);
  const day = parseInt(d, 10);
  if (month < 1 || month > 12 || day < 1) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return null;
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/**
 * Standalone letterforms with no NFD combining-mark decomposition, so the
 * NFD + `\p{M}`-strip pass can't fold them. Keyed on the lowercase form
 * (the substitution runs after `.toLowerCase()`, which collapses uppercase
 * variants like Œ/Ø/ẞ onto these keys). Covers European wine-producer
 * naming — German ß (24× in real data: "Großes Gewächs", "Faß"), French/
 * Nordic ligatures. Extend as real misses surface (Greek script, other
 * Latin letterforms like ł/đ/þ are not currently present in the data).
 */
const LETTERFORM_FOLDS: Record<string, string> = {
  "ß": "ss",
  "æ": "ae",
  "œ": "oe",
  "ø": "o",
};

/**
 * Fold a string for diacritic-insensitive comparison: NFD-normalize, strip
 * combining marks, lowercase, then fold non-decomposable letterforms. Wine
 * data is saturated with diacritics (Côte, Rhône, Grüner, Großes) that US
 * keyboards don't produce, so plain-ASCII queries need to match accented
 * data and vice versa.
 */
export function foldDiacritics(s: string): string {
  let out = s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  for (const [from, to] of Object.entries(LETTERFORM_FOLDS)) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  return out;
}

/**
 * Diacritic-insensitive substring match on column values.
 * Example: search(rows, { Color: "red", Region: "burg" })
 */
export function search(rows: Row[], filters: Record<string, string | undefined>): Row[] {
  const activeFilters = (Object.entries(filters).filter(
    ([, v]) => v !== undefined && v !== ""
  ) as [string, string][]).map(([col, term]) => [col, foldDiacritics(term)] as [string, string]);
  if (activeFilters.length === 0) return rows;

  return rows.filter((row) =>
    activeFilters.every(([col, term]) =>
      foldDiacritics(row[col] ?? "").includes(term)
    )
  );
}

/** Count bottles grouped by a column value, sorted descending. */
export function aggregate(rows: Row[], groupBy: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = (row[groupBy] ?? "").trim() || "(unknown)";
    const qty = parseInt(row.Quantity ?? row.QtyOH ?? "0", 10) || 0;
    counts[key] = (counts[key] ?? 0) + qty;
  }
  return Object.fromEntries(
    Object.entries(counts).sort((a, b) => b[1] - a[1])
  );
}

/**
 * Join primary and secondary rows via a shared key field.
 * Builds a lookup from secondary, merges fields into copies of primary rows.
 */
export function crossReference(
  primary: Row[],
  secondary: Row[],
  key = "iWine"
): Row[] {
  const lookup: Record<string, Row> = {};
  for (const row of secondary) {
    const k = row[key] ?? "";
    if (k) lookup[k] = row;
  }

  return primary.map((row) => {
    const combined = { ...row };
    const k = row[key] ?? "";
    if (k && lookup[k]) {
      for (const [col, val] of Object.entries(lookup[k])) {
        if (!combined[col]) combined[col] = val;
      }
    }
    return combined;
  });
}

/** Distinct unparseable date values already warned about this process (dedup). */
const warnedDateFormats = new Set<string>();

/**
 * Normalize a date string to YYYY-MM-DD for reliable comparison and sorting.
 * Handles YYYY-MM-DD (user input, and table values once `loadTable()` has
 * normalized them) and a bare M/D/YYYY. Slash dates from an export should go
 * through `loadTable()`, which works out whether the account writes them
 * day-first; on its own a single string like 10/12/2026 can't be told apart.
 * Impossible dates (month 13, 31 February) are rejected rather than passed on.
 * Returns "" for unparseable values so they sort to the end. Logs a single
 * stderr warning per distinct unparseable value per process (silent for
 * empty input, which is an expected/frequent case, not a data problem).
 */
export function toIsoDate(value: string | undefined): string {
  if (!value?.trim()) return "";
  const v = value.trim();

  const isoMatch = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const slashMatch = v.match(SLASH_DATE);
  const iso = isoMatch
    ? isoIfValid(isoMatch[1], isoMatch[2], isoMatch[3])
    : slashMatch
      ? isoIfValid(slashMatch[3], slashMatch[1], slashMatch[2])
      : null;
  if (iso) return iso;

  if (!warnedDateFormats.has(v)) {
    warnedDateFormats.add(v);
    console.error(`Warning: could not parse date value "${v}" — treating as unknown (sorts last).`);
  }
  return "";
}

/**
 * Render a row's vintage for display. CellarTracker uses "1001" as its NV
 * (non-vintage) sentinel — rendering it raw would show "1001" instead of "NV".
 */
export function vintageLabel(row: Row): string {
  const v = (row.Vintage ?? "").trim();
  return !v || v === "1001" ? "NV" : v;
}

function safeFloat(value: string | undefined, fallback = -1): number {
  if (!value?.trim()) return fallback;
  const n = parseFloat(value.trim());
  return isNaN(n) ? fallback : n;
}

function safeInt(value: string | undefined, fallback = 0): number {
  if (!value?.trim()) return fallback;
  const n = Math.floor(parseFloat(value.trim()));
  return isNaN(n) ? fallback : n;
}

/**
 * Extract the 4-digit year from a consume/drink window value. Accepts a bare
 * year ("2028"), a slash date in either order ("12/31/2028" or "31/12/2028",
 * the Availability table format) and YYYY-MM-DD. Returns null for empty or unparseable input.
 */
export function windowYear(value: string | undefined): number | null {
  const v = value?.trim();
  if (!v) return null;
  if (/^\d{4}$/.test(v)) return parseInt(v, 10);
  // The year of a slash date is the same in either day/month order.
  const slash = SLASH_DATE.exec(v);
  if (slash) return parseInt(slash[3], 10);
  const iso = toIsoDate(v);
  return iso ? parseInt(iso.slice(0, 4), 10) : null;
}

export interface MaturityStatus {
  label: string;
  windowBegin: number | null;
  windowEnd: number | null;
  windowSource: string;
  drinkabilityIndex: number | null;
  /** "B-E" with "?" for a missing bound, or "unknown" when neither is listed. */
  window: string;
}

/**
 * Describe where a wine sits relative to its listed consume window.
 *
 * The label comes only from the window years (BeginConsume/EndConsume, falling
 * back to BeginDrink/EndDrink) and the current year. The `Available` column
 * never affects it.
 *
 * What `Available` is: CellarTracker's "Drinkability Index"
 * (https://support.cellartracker.com/article/28-ready-to-drink-report), NOT a
 * maturity fraction.
 *   % Window Used = days into window / total days in window
 *   Should Have Consumed = % Window Used * (on hand + pending + consumed)
 *   Index = Should Have Consumed - bottles actually consumed
 * Units are bottles, so it scales with bottle count. Negative means drinking
 * faster than pace, or the window has not opened yet. Positive up to the
 * bottles remaining is roughly how many bottles will be left at window close.
 * Positive above the bottles remaining means the window ended with bottles
 * left (CT adds a +100 penalty that grows over time). The export's seven curve
 * columns (Linear, Bell, Early, Late, Fast, TwinPeak, Simple) are the same
 * index on different curves; `Available` equals the curve CT assigns by wine
 * type (Late Bell: red Bordeaux/N. Rhone/Rioja; Twin Peak: red S. Rhone, white
 * N. Rhone, white German; Fast Aging: rose/Beaujolais/Moscato d'Asti; Standard
 * Bell: other reds; Early Bell: other dry whites).
 * It must never be read as a maturity fraction or used to assert a wine is
 * past peak.
 */
export function maturityStatus(row: Row, currentYear: number): MaturityStatus {
  const windowBegin = windowYear(row.BeginConsume || row.BeginDrink);
  const windowEnd = windowYear(row.EndConsume || row.EndDrink);
  const windowSource = (row.Source ?? "").trim();
  const idx = row.Available?.trim() ? parseFloat(row.Available) : NaN;
  const drinkabilityIndex = isNaN(idx) ? null : idx;

  const span = `${windowBegin ?? "?"}-${windowEnd ?? "?"}`;
  const listed = windowBegin !== null || windowEnd !== null;
  let label: string;
  if (!listed) label = "No listed window";
  else if (windowBegin !== null && currentYear < windowBegin)
    label = `Before listed window (opens ${windowBegin})`;
  else if (windowEnd !== null && currentYear > windowEnd)
    label = `Past listed window (${windowEnd})`;
  else if (windowEnd !== null && currentYear === windowEnd)
    label = `Late in listed window (${span})`;
  else label = `In listed window (${span})`;

  return {
    label,
    windowBegin,
    windowEnd,
    windowSource,
    drinkabilityIndex,
    window: listed ? span : "unknown",
  };
}

/**
 * Cross-reference List + Availability and sort by listed-window urgency.
 *
 * Tiers (window first; the drinkability index only breaks ties):
 *   0. Past listed window (current year > end) - oldest end first
 *   1. Final year of window (current year == end)
 *   2. In window - earliest end first
 *   3. Window not yet open - earliest begin first
 *   4. No window data
 * Within a tier (after the key above), higher drinkability index first;
 * wines without an index sort after those with one.
 */
export function drinkingPriority(
  listRows: Row[],
  availRows: Row[],
  currentYear: number
): Row[] {
  const merged = crossReference(listRows, availRows, "iWine");
  const END_LAST = Number.MAX_SAFE_INTEGER;

  function sortKey(row: Row): [number, number, number] {
    const m = maturityStatus(row, currentYear);
    const { windowBegin: b, windowEnd: e } = m;
    const idx = m.drinkabilityIndex === null ? Infinity : -m.drinkabilityIndex;
    if (b === null && e === null) return [4, 0, 0];
    if (b !== null && currentYear < b) return [3, b, idx];
    if (e !== null && currentYear > e) return [0, e, idx];
    if (e !== null && currentYear === e) return [1, e, idx];
    return [2, e ?? END_LAST, idx];
  }

  // Compute each key once rather than inside the comparator.
  const keyed = merged.map((row) => ({ row, key: sortKey(row) }));
  keyed.sort((a, b) => {
    for (let i = 0; i < 3; i++) {
      if (a.key[i] !== b.key[i]) return a.key[i] < b.key[i] ? -1 : 1;
    }
    return 0;
  });

  return keyed.map((k) => k.row);
}

export interface SpendSummaryResult {
  total_spent: number;
  bottle_count: number;
  avg_price: number;
  by_store: Record<string, { total: number; count: number }>;
  recent: Row[];
}

/**
 * Compute spending summary from purchase rows.
 * Returns: total spent, count, avg price, by_store breakdown, recent 10 purchases.
 */
export function spendSummary(
  purchaseRows: Row[],
  dateFrom?: string,
  dateTo?: string
): SpendSummaryResult {
  let filtered = purchaseRows;
  if (dateFrom) {
    filtered = filtered.filter((r) => toIsoDate(r.PurchaseDate) >= dateFrom);
  }
  if (dateTo) {
    // An unknown date ("") sorts before every bound, so exclude it explicitly.
    filtered = filtered.filter((r) => {
      const d = toIsoDate(r.PurchaseDate);
      return d !== "" && d <= dateTo;
    });
  }

  let total = 0;
  let count = 0;
  let pricedCount = 0;
  const byStore: Record<string, { total: number; count: number }> = {};

  for (const row of filtered) {
    const price = safeFloat(row.Price, 0);
    const qty = safeInt(row.Quantity, 1);
    const lineTotal = price > 0 ? price * qty : 0;
    total += lineTotal;
    count += qty;
    if (price > 0) pricedCount += qty;
    const store = (row.StoreName ?? "").trim() || "(unknown)";
    if (!byStore[store]) byStore[store] = { total: 0, count: 0 };
    byStore[store].total += lineTotal;
    byStore[store].count += qty;
  }

  // Free bottles count as bottles, but would drag down the price paid.
  const avgPrice = pricedCount > 0 ? total / pricedCount : 0;

  // Recent purchases (last 10 by date)
  const sorted = [...filtered].sort(
    (a, b) => toIsoDate(b.PurchaseDate).localeCompare(toIsoDate(a.PurchaseDate))
  );

  // Round store totals
  const sortedStores = Object.entries(byStore)
    .sort((a, b) => b[1].total - a[1].total)
    .map(([store, info]) => [store, { total: Math.round(info.total * 100) / 100, count: info.count }] as const);

  return {
    total_spent: Math.round(total * 100) / 100,
    bottle_count: count,
    avg_price: Math.round(avgPrice * 100) / 100,
    by_store: Object.fromEntries(sortedStores),
    recent: sorted.slice(0, 10),
  };
}

export interface DeliverySummaryResult {
  date_from: string;
  date_to: string;
  line_count: number;
  bottle_count: number;
  deliveries: Row[];
}

/**
 * Summarize wines actually delivered (received) within a date window,
 * keyed on DeliveryDate. Only rows flagged Delivered are counted; pending
 * placeholder rows (Delivered=false, where DeliveryDate mirrors the order
 * date) are excluded. Sorted newest delivery first. Bounds are inclusive.
 */
export function deliverySummary(
  purchaseRows: Row[],
  dateFrom: string,
  dateTo: string
): DeliverySummaryResult {
  const deliveries = purchaseRows
    .filter((r) => String(r.Delivered).toLowerCase() === "true")
    .filter((r) => {
      const d = toIsoDate(r.DeliveryDate);
      return d !== "" && d >= dateFrom && d <= dateTo;
    })
    .sort((a, b) =>
      toIsoDate(b.DeliveryDate).localeCompare(toIsoDate(a.DeliveryDate))
    );

  const bottleCount = deliveries.reduce(
    (sum, r) => sum + safeInt(r.Quantity, 0),
    0
  );

  return {
    date_from: dateFrom,
    date_to: dateTo,
    line_count: deliveries.length,
    bottle_count: bottleCount,
    deliveries,
  };
}

/**
 * Most recent Delivered=true DeliveryDate across all purchase rows, ignoring
 * any date window. Used to hint the user when a windowed recent-deliveries
 * query comes back empty. Returns "" when there are no delivered rows.
 */
export function mostRecentDeliveryDate(purchaseRows: Row[]): string {
  let latest = "";
  for (const row of purchaseRows) {
    if (String(row.Delivered).toLowerCase() !== "true") continue;
    const d = toIsoDate(row.DeliveryDate);
    if (d && d > latest) latest = d;
  }
  return latest;
}

export interface PendingOrdersResult {
  line_count: number;
  bottle_count: number;
  orders: Row[];
}

/** Which bottles to include by cellar state (Bottles table's BottleState field). */
export type BottleStateFilter = "cellar" | "consumed" | "all";

/**
 * True when a Bottles row is still in the cellar. CellarTracker's BottleState
 * is "1" for in-cellar and "0" for consumed; centralized here so the filter,
 * sort, and render logic can't drift on the encoding.
 */
export function isInCellar(row: Row): boolean {
  return row.BottleState === "1";
}

/** Filters accepted by bottleDetails — all optional substring matches. */
export interface BottleFilters {
  wine?: string;
  location?: string;
  bin?: string;
  size?: string;
  barcode?: string;
}

/**
 * Filter and order rows from the Bottles table (individual bottle records,
 * spanning both in-cellar and consumed bottles). Substring filters reuse the
 * shared diacritic-insensitive search(); `size` maps to the BottleSize column.
 *
 * `state` selects by CellarTracker's BottleState field ("1" = in cellar,
 * "0" = consumed): "cellar"/"consumed" match those exact values, "all"
 * (default) applies no state filter. A row whose BottleState is neither "0"
 * nor "1" (blank/garbled) is excluded from the "cellar" and "consumed" views
 * but still surfaces under "all", so bad data is never silently dropped from
 * an unfiltered query.
 *
 * Sort: in-cellar bottles first (most actionable), then by Location, then by
 * Bin — so results cluster the way you'd physically walk the cellar. Capping
 * is the caller's job (matches search()/pendingOrders precedent).
 */
export function bottleDetails(
  rows: Row[],
  filters: BottleFilters,
  state: BottleStateFilter = "all"
): Row[] {
  const searchFilters: Record<string, string | undefined> = {
    Wine: filters.wine,
    Location: filters.location,
    Bin: filters.bin,
    BottleSize: filters.size,
    Barcode: filters.barcode,
  };

  let results = search(rows, searchFilters);

  if (state === "cellar") {
    results = results.filter(isInCellar);
  } else if (state === "consumed") {
    results = results.filter((r) => r.BottleState === "0");
  }

  // Sort cellar-first (in-cellar before consumed/other), then Location, then
  // Bin. Bin uses a numeric-aware compare so row-slot codes sort naturally
  // ("1-2" before "1-10"), matching the physical-walk order the docs promise.
  return [...results].sort((a, b) => {
    const aCellar = isInCellar(a) ? 0 : 1;
    const bCellar = isInCellar(b) ? 0 : 1;
    if (aCellar !== bCellar) return aCellar - bCellar;
    const locCmp = (a.Location ?? "").localeCompare(b.Location ?? "");
    if (locCmp !== 0) return locCmp;
    return (a.Bin ?? "").localeCompare(b.Bin ?? "", undefined, { numeric: true });
  });
}

/**
 * Summarize in-transit orders from the Pending table — wines ordered but
 * not yet received. Pending is expected to hold only undelivered rows, but
 * defensively excludes any row already marked Delivered=true (mirrors
 * deliverySummary's case-insensitive flag check). Sorted oldest order
 * first, so the longest-waiting orders surface first.
 */
export function pendingOrders(pendingRows: Row[]): PendingOrdersResult {
  // toIsoDate() returns "" for missing/unparseable dates, sentineled here to
  // sort last — an ascending sort would otherwise put unknown-date rows
  // first, the opposite of every other date sort in this file.
  const sortDate = (r: Row) => toIsoDate(r.PurchaseDate) || "9999-99-99";
  const orders = pendingRows
    .filter((r) => String(r.Delivered).toLowerCase() !== "true")
    .sort((a, b) => sortDate(a).localeCompare(sortDate(b)));

  const bottleCount = orders.reduce((sum, r) => sum + safeInt(r.Quantity, 0), 0);

  return {
    line_count: orders.length,
    bottle_count: bottleCount,
    orders,
  };
}
