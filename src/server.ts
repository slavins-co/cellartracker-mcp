/**
 * CellarTracker MCP Server — 13 tools for querying wine cellar data.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import fs from "node:fs";
import { createRequire } from "node:module";

import { clearUserData, getCacheDir, getConfigDir, getCredentials, looksLikeTemplate, useSavedData } from "./config.js";
import {
  AuthError,
  REFUSED,
  SubscriptionError,
  TABLES,
  fetchTable,
  dropRefreshes,
  loadTables,
  refreshAll,
  tableStatus,
} from "./exporter.js";
import {
  type WineRow,
  type PurchaseRow,
  type BottleRow,
  type WishlistRow,
  type ConsumptionRow,
  type TastingRow,
  type DrinkingRecommendation,
  searchCellarShape,
  drinkingRecommendationsShape,
  cellarStatsShape,
  purchaseHistoryShape,
  recentDeliveriesShape,
  incomingOrdersShape,
  bottleDetailsShape,
  getWishlistShape,
  consumptionHistoryShape,
  tastingNotesShape,
  refreshDataShape,
  setupCredentialsShape,
  clearUserDataShape,
} from "./schemas.js";
import {
  type Row,
  aggregate,
  bottleDetails,
  isInCellar,
  crossReference,
  deliverySummary,
  drinkingPriority,
  maturityStatus,
  foldDiacritics,
  isIsoDate,
  loadDatedTable,
  loadTable,
  mostRecentDeliveryDate,
  pendingOrders,
  search,
  spendSummary,
  toIsoDate,
  vintageLabel,
} from "./query.js";

/** Load the signed-in account's copy of the given tables. See `loadTables()`. */
async function getTables(
  required: string[],
  optional: string[] = []
): Promise<{ paths: Record<string, string>; staleNote: string | null }> {
  const { username, password } = getCredentials();
  return loadTables(username, password, getCacheDir(username), required, optional, useSavedData());
}

/**
 * Wrap a data tool's handler: load the tables it reads, pass it their paths, and
 * add a note to whatever it returns when that data may be behind. Name every table
 * the handler reads, as it can't see the others. One it can do without goes in
 * `optional`, and may then have no path.
 */
function withTables<A, R extends { content: { type: "text"; text: string }[]; structuredContent?: object }>(
  required: string[],
  handler: (args: A, paths: Record<string, string>) => R,
  optional: string[] = []
): (args: A) => Promise<R> {
  return async (args) => {
    const { paths, staleNote } = await getTables(required, optional);
    const result = handler(args, paths);
    if (!staleNote) return result;
    return {
      ...result,
      content: [...result.content, { type: "text" as const, text: staleNote }],
      ...(result.structuredContent && { structuredContent: { ...result.structuredContent, staleNote } }),
    };
  };
}

/**
 * An optional date bound. Bounds are compared as text with ISO dates, so any
 * other format would filter wrongly without an error. "" means not given.
 */
function dateBound(description: string) {
  return z
    .string()
    .refine((v) => v === "" || isIsoDate(v), "Must be a real date in YYYY-MM-DD format, e.g. 2026-06-01")
    .optional()
    .describe(description);
}

/** The local calendar date as YYYY-MM-DD. `toISOString()` would give the UTC date. */
function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Append a `loadDatedTable()` note to a tool result, in both the text and the structured output. */
function withDateNote<T extends Record<string, unknown>>(
  dateNote: string | null,
  result: { content: { type: "text"; text: string }[]; structuredContent: T }
): { content: { type: "text"; text: string }[]; structuredContent: T & { dateNote?: string } } {
  if (!dateNote) return result;
  return {
    content: [...result.content, { type: "text", text: dateNote }],
    structuredContent: { ...result.structuredContent, dateNote },
  };
}

/**
 * Load the Availability table if there is one. CellarTracker only exports it to
 * subscribers, and it may not have arrived yet; without it, tools fall back to
 * the List table's own windows and CT score, and say why in `note`.
 */
function loadAvailability(
  paths: Record<string, string>
): { rows: Row[]; note: string | null; dateNote: string | null } {
  if (paths.Availability) return { ...loadDatedTable(paths.Availability), note: null };
  const reason =
    paths.Availability === REFUSED
      ? "CellarTracker exports the Availability table (professional scores and drinkability " +
        "index) only to accounts with an active CellarTracker subscription"
      : "the Availability table (professional scores and drinkability index) could not be loaded yet";
  return {
    rows: [],
    dateNote: null,
    note:
      `Note: ${reason}, so these results use the drinking windows and CT score from your ` +
      "cellar list alone.",
  };
}

const ALL_SCORE_FIELDS = ["CT", "JR", "WA", "WS", "AG", "WE", "JG", "D", "JH", "VM"];
const KEY_SCORE_FIELDS = ["CT", "WA", "WS", "JR", "AG"];

/** Format score fields from a row into "CT:95, WA:93" style string. Rounds to 1 decimal. */
export function formatScores(row: Row, fields: string[] = ALL_SCORE_FIELDS): string {
  const parts: string[] = [];
  for (const field of fields) {
    const raw = (row[field] ?? "").trim();
    if (!raw) continue;
    const num = parseFloat(raw);
    if (isNaN(num)) {
      parts.push(`${field}:${raw}`);
      continue;
    }
    const rounded = Math.round(num * 10) / 10;
    if (rounded === 0) continue;
    parts.push(`${field}:${rounded}`);
  }
  return parts.length > 0 ? parts.join(", ") : "no scores";
}

/** Build a CellarTracker wine detail page URL from an iWine id. Undefined when iWine is missing/blank. */
export function wineUrl(iWine: string | undefined): string | undefined {
  const id = (iWine ?? "").trim();
  return id ? `https://www.cellartracker.com/wine.asp?iWine=${id}` : undefined;
}

/** Clamp a caller-supplied pagination offset to a valid non-negative integer (default 0). */
export function clampOffset(offset: number | undefined): number {
  return offset && offset > 0 ? Math.floor(offset) : 0;
}

/** Clamp a caller-supplied result-page size to a positive integer, falling back to `def`. */
export function clampLimit(maxResults: number | undefined, def: number): number {
  return maxResults && maxResults > 0 ? Math.floor(maxResults) : def;
}

/**
 * Build the "(Showing X-Y of Z. Pass offset=Y for the next page.)" footer for a
 * paginated list, or undefined when the page is empty or reaches the end of
 * the result set (nothing left to page through).
 */
export function paginationFooter(offset: number, shownCount: number, total: number): string | undefined {
  if (shownCount === 0) return undefined;
  const shownTo = offset + shownCount;
  if (shownTo >= total) return undefined;
  return `(Showing ${offset + 1}-${shownTo} of ${total}. Pass offset=${shownTo} for the next page.)`;
}

/** Trimmed non-empty string, else undefined — for omit-when-absent structured fields. */
function str(v: string | undefined): string | undefined {
  const s = (v ?? "").trim();
  return s ? s : undefined;
}

/** Community score text, or undefined when blank or the "no score" sentinel (0, 0.0, 0.00). */
export function communityScore(v: string | undefined): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const n = parseFloat(s);
  return Number.isFinite(n) && n === 0 ? undefined : s;
}

/** parseFloat that yields undefined for blank/non-finite values. */
function numOrUndef(v: string | undefined): number | undefined {
  const s = (v ?? "").trim();
  if (!s) return undefined;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : undefined;
}

/** parseInt that yields undefined for blank/non-finite values. */
function intOrUndef(v: string | undefined): number | undefined {
  const s = (v ?? "").trim();
  if (!s) return undefined;
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Numeric mirror of formatScores: parse each score field, round to 1 decimal,
 * drop the "no score" sentinel (raw 0/0.0 and near-zero values that round to 0)
 * and any non-numeric entry. Returns undefined when nothing survives.
 */
export function scoresRecord(row: Row, fields: string[] = ALL_SCORE_FIELDS): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const field of fields) {
    const raw = (row[field] ?? "").trim();
    if (!raw) continue;
    const num = parseFloat(raw);
    if (isNaN(num)) continue;
    const rounded = Math.round(num * 10) / 10;
    if (rounded === 0) continue;
    out[field] = rounded;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Map a (possibly Availability-joined) List row to the structured WineRow shape.
 * Mirrors fmtWine's field selection; only iWine/wine/vintage are guaranteed,
 * every other field is omitted when the source is blank.
 */
export function toWineRow(row: Row): WineRow {
  const out: WineRow = {
    iWine: (row.iWine ?? "").trim(),
    wine: row.Wine ?? row.WineName ?? "Unknown",
    vintage: vintageLabel(row),
  };
  const quantity = intOrUndef(row.Quantity ?? row.QtyOH);
  if (quantity !== undefined) out.quantity = quantity;
  const location = str(row.Location);
  if (location) out.location = location;
  const bin = str(row.Bin);
  if (bin) out.bin = bin;
  const price = numOrUndef(row.Price);
  if (price !== undefined) out.price = price;
  const valuation = numOrUndef(row.Valuation);
  if (valuation !== undefined) out.valuation = valuation;
  const color = str(row.Color);
  if (color) out.color = color;
  const country = str(row.Country);
  if (country) out.country = country;
  const region = str(row.Region);
  if (region) out.region = region;
  const varietal = str(row.Varietal);
  if (varietal) out.varietal = varietal;
  const beginConsume = str(row.BeginConsume ?? row.BeginDrink);
  if (beginConsume) out.beginConsume = beginConsume;
  const endConsume = str(row.EndConsume ?? row.EndDrink);
  if (endConsume) out.endConsume = endConsume;
  const scores = scoresRecord(row);
  if (scores) out.scores = scores;
  const url = wineUrl(row.iWine);
  if (url) out.url = url;
  return out;
}

/** Map a Purchase/Pending row to the structured PurchaseRow shape. `dateField`
 * selects PurchaseDate vs DeliveryDate; dates are ISO-normalized. */
function toPurchaseRow(row: Row, dateField: string): PurchaseRow {
  const out: PurchaseRow = {
    date: toIsoDate(row[dateField]),
    wine: row.Wine ?? "Unknown",
    vintage: vintageLabel(row),
  };
  const price = numOrUndef(row.Price);
  if (price !== undefined) out.price = price;
  const quantity = intOrUndef(row.Quantity);
  if (quantity !== undefined) out.quantity = quantity;
  const store = str(row.StoreName);
  if (store) out.store = store;
  return out;
}

/** Map a Bottles row to the structured BottleRow shape. */
function toBottleRow(row: Row): BottleRow {
  const out: BottleRow = {
    wine: row.Wine ?? "Unknown",
    vintage: vintageLabel(row),
    state: isInCellar(row) ? "In cellar" : row.BottleState === "0" ? "Consumed" : "Unknown state",
  };
  const barcode = str(row.Barcode);
  if (barcode) out.barcode = barcode;
  const location = str(row.Location);
  if (location) out.location = location;
  const bin = str(row.Bin);
  if (bin) out.bin = bin;
  const size = str(row.BottleSize);
  if (size) out.size = size;
  if (row.BottleState === "0") {
    const consumedDate = toIsoDate(row.ConsumptionDate);
    if (consumedDate) out.consumedDate = consumedDate;
    const consumedType = str(row.ShortType ?? row.ConsumptionType);
    if (consumedType) out.consumedType = consumedType;
  }
  return out;
}

/** Map a Tag (wishlist) row to the structured WishlistRow shape. */
function toWishlistRow(row: Row): WishlistRow {
  const out: WishlistRow = {
    wine: row.Wine ?? row.WineName ?? "Unknown",
    vintage: vintageLabel(row),
  };
  const notes = str(row.WinesNotes ?? row.Notes);
  if (notes) out.notes = notes;
  const maxPrice = str(row.MaxPrice ?? row.Price);
  if (maxPrice) out.maxPrice = maxPrice;
  return out;
}

/** Map a Consumed row to the structured ConsumptionRow shape. */
function toConsumptionRow(row: Row): ConsumptionRow {
  const out: ConsumptionRow = {
    date: toIsoDate(row.Consumed),
    wine: row.Wine ?? "Unknown",
    vintage: vintageLabel(row),
  };
  const type = str(row.ShortType);
  if (type) out.type = type;
  const location = str(row.Location ?? row.Bin);
  if (location) out.location = location;
  const value = str(row.Value ?? row.Price);
  if (value) out.value = value;
  const notes = str(row.ConsumptionNote);
  if (notes) out.notes = notes;
  return out;
}

/** Map a Notes (tasting) row to the structured TastingRow shape. */
function toTastingRow(row: Row): TastingRow {
  const out: TastingRow = {
    date: toIsoDate(row.TastingDate),
    wine: row.Wine ?? "Unknown",
    vintage: vintageLabel(row),
  };
  const rating = str(row.Rating);
  if (rating) out.rating = rating;
  const community = communityScore(row.CScore);
  if (community) out.community = community;
  const event = [row.EventTitle, row.EventLocation].filter(Boolean).join(" — ");
  if (event) out.event = event;
  const notes = str(row.TastingNotes);
  if (notes) out.notes = notes;
  return out;
}

/** Format a single wine row into readable text. */
function fmtWine(row: Row, includeScores = false): string {
  const wine = row.Wine ?? row.WineName ?? "Unknown";
  const vintage = vintageLabel(row);
  const location = row.Location ?? row.Bin ?? "";
  const qty = row.Quantity ?? row.QtyOH ?? "";
  const price = row.Price ?? row.Valuation ?? "";

  const lines = [`  ${vintage} ${wine}`];
  if (location) lines.push(`    Location: ${location}`);
  if (qty) lines.push(`    Qty: ${qty}`);
  if (price) lines.push(`    Price: $${price}`);

  const begin = row.BeginConsume ?? row.BeginDrink ?? "";
  const end = row.EndConsume ?? row.EndDrink ?? "";
  if (begin || end) {
    lines.push(`    Window: ${begin || "?"}-${end || "?"}`);
  }

  if (includeScores) {
    const scores = formatScores(row);
    if (scores !== "no scores") {
      lines.push(`    Scores: ${scores}`);
    }
  }

  const link = wineUrl(row.iWine);
  if (link) lines.push(`    Link: ${link}`);

  return lines.join("\n");
}

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

const CACHE_META_URI = "cellartracker://meta/cache";

const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";

/** Create and configure the MCP server with all 13 tools. */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "cellartracker",
    version,
  });

  // SDK 1.x (through 1.31.0) hardcodes draft-07 `$schema` on every tool's input/output
  // schema, but the MCP spec defaults to JSON Schema 2020-12 and strict clients reject
  // draft-07 (#114). Relabel tools/list output as 2020-12; the emitted schemas are
  // otherwise identical. Must wrap before the first registerTool, which installs the
  // handler. Remove with the SDK v2 migration (v2 emits 2020-12 natively).
  const setRequestHandler = server.server.setRequestHandler.bind(server.server);
  type ListToolsHandler = Parameters<typeof setRequestHandler<typeof ListToolsRequestSchema>>[1];
  server.server.setRequestHandler = ((schema, handler) => {
    if ((schema as unknown) !== ListToolsRequestSchema) return setRequestHandler(schema, handler);
    const listTools = handler as unknown as ListToolsHandler;
    return setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
      const result = (await listTools(request, extra)) as ListToolsResult;
      // Copy rather than mutate: the SDK reuses a module-level constant for tools without an input schema.
      return {
        ...result,
        tools: result.tools.map((tool) => ({
          ...tool,
          inputSchema: { ...tool.inputSchema, $schema: JSON_SCHEMA_2020_12 },
          ...(tool.outputSchema && { outputSchema: { ...tool.outputSchema, $schema: JSON_SCHEMA_2020_12 } }),
        })),
      };
    });
  }) as typeof server.server.setRequestHandler;

  // --- search-cellar ---
  server.registerTool(
    "search-cellar",
    {
      description:
        "Search your wine cellar by name, color, region, varietal, location, or vintage range. " +
        "The region parameter searches across Country, Region, SubRegion, Appellation, and Locale fields. " +
        "Returns matching wines with details, up to 25 per page — pass offset to page through more.",
      inputSchema: {
        query: z.string().optional().describe("Wine name search term"),
        color: z.string().optional().describe("Filter by color (Red, White, Rosé)"),
        region: z.string().optional().describe("Region, country, or appellation"),
        varietal: z.string().optional().describe("Grape varietal"),
        location: z.string().optional().describe("Storage location"),
        vintage_min: z.number().optional().describe("Minimum vintage year"),
        vintage_max: z.number().optional().describe("Maximum vintage year"),
        offset: z.number().optional().describe("Result offset for pagination (default 0)"),
      },
      outputSchema: searchCellarShape,
      annotations: { title: "Search Cellar", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["List"], ({ query, color, region, varietal, location, vintage_min, vintage_max, offset }, paths) => {
      const listRows = loadTable(paths.List);

      const filters: Record<string, string | undefined> = {};
      if (query) filters.Wine = query;
      if (color) filters.Color = color;
      if (varietal) filters.Varietal = varietal;
      if (location) filters.Location = location;

      let results = search(listRows, filters);

      // Region searches across all geographic fields
      if (region) {
        const term = foldDiacritics(region);
        const geoFields = ["Country", "Region", "SubRegion", "Appellation", "Locale"];
        results = results.filter((row) =>
          geoFields.some((f) => foldDiacritics(row[f] ?? "").includes(term))
        );
      }

      // Apply vintage range filter
      if (vintage_min !== undefined || vintage_max !== undefined) {
        results = results.filter((row) => {
          const v = parseInt(row.Vintage ?? "0", 10);
          if (isNaN(v)) return false;
          if (vintage_min !== undefined && v < vintage_min) return false;
          if (vintage_max !== undefined && v > vintage_max) return false;
          return true;
        });
      }

      // Cross-reference with availability for scores and windows (deferred until after filtering)
      const avail = loadAvailability(paths);
      results = crossReference(results, avail.rows, "iWine");

      const total = results.length;
      const off = clampOffset(offset);
      const shown = results.slice(off, off + 25);

      if (shown.length === 0) {
        const text =
          total === 0
            ? "No wines found matching your search criteria."
            : `No wines at offset ${off} (${total} total match your search). Try a smaller offset.`;
        return withDateNote(avail.dateNote, {
          content: [{ type: "text", text }],
          structuredContent: { total, offset: off, count: 0, wines: [] },
        });
      }

      const lines = [`Found ${total} wine(s) in your cellar:\n`];
      for (const row of shown) {
        lines.push(fmtWine(row, true));
        lines.push("");
      }
      const footer = paginationFooter(off, shown.length, total);
      if (footer) lines.push(footer);
      if (avail.note) lines.push("", avail.note);

      return withDateNote(avail.dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          total,
          offset: off,
          count: shown.length,
          wines: shown.map(toWineRow),
          ...(avail.note && { availabilityNote: avail.note }),
        },
      });
    }, ["Availability"])
  );

  // --- drinking-recommendations ---
  server.registerTool(
    "drinking-recommendations",
    {
      description:
        "Get wine drinking recommendations sorted by urgency. " +
        "Orders wines by their listed drinking window: past the window first, then in the final year, " +
        "then the rest of the window (earliest end first), then not yet open. " +
        "Status describes the listed window only; CellarTracker's drinkability index " +
        "(a bottle-count pacing number, not a maturity measure) is reported separately and only breaks ties. " +
        "Optionally filter by color.",
      inputSchema: {
        color: z.string().optional().describe("Filter by color"),
        occasion: z.string().optional().describe("Occasion description"),
        max_results: z.number().optional().describe("Maximum results (default 10)"),
      },
      outputSchema: drinkingRecommendationsShape,
      annotations: { title: "Drinking Recommendations", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["List"], ({ color, occasion, max_results }, paths) => {
      const maxResults = max_results ?? 10;
      let listRows = loadTable(paths.List);
      const avail = loadAvailability(paths);

      if (color) {
        listRows = search(listRows, { Color: color });
      }

      const currentYear = new Date().getFullYear();
      let prioritized = drinkingPriority(listRows, avail.rows, currentYear);
      prioritized = prioritized.slice(0, maxResults);

      if (prioritized.length === 0) {
        return withDateNote(avail.dateNote, {
          content: [{ type: "text", text: "No wines found matching your criteria." }],
          structuredContent: { recommendations: [] },
        });
      }

      let header = "Drinking Recommendations";
      if (occasion) header += ` — ${occasion}`;
      if (color) header += ` (filtered: ${color})`;

      const recommendations: DrinkingRecommendation[] = [];
      const lines = [header, "=".repeat(header.length), ""];
      for (let i = 0; i < prioritized.length; i++) {
        const row = prioritized[i];
        const wine = row.Wine ?? row.WineName ?? "Unknown";
        const vintage = vintageLabel(row);
        const loc = row.Location ?? row.Bin ?? "";
        const m = maturityStatus(row, currentYear);
        const status = m.label;

        const window = m.window;
        const windowText = m.windowSource ? `${window} (${m.windowSource})` : window;
        const idx = m.drinkabilityIndex;

        const scores = formatScores(row, KEY_SCORE_FIELDS);

        const link = wineUrl(row.iWine);

        recommendations.push({
          ...toWineRow(row),
          status,
          window,
          drinkabilityIndex: idx,
          windowBegin: m.windowBegin,
          windowEnd: m.windowEnd,
          windowSource: m.windowSource,
        });

        lines.push(`${i + 1}. ${vintage} ${wine}`);
        if (loc) lines.push(`   Location: ${loc}`);
        lines.push(`   Status: ${status}`);
        lines.push(`   Window: ${windowText}`);
        if (idx !== null) {
          const signed = `${idx >= 0 ? "+" : "-"}${Math.abs(idx).toFixed(2)}`;
          // Past the window CT adds a growing +100 penalty, so "bottles behind" would misread it.
          const meaning =
            m.windowEnd !== null && currentYear > m.windowEnd
              ? "past the listed window; CT adds a growing penalty here"
              : idx >= 0
                ? "bottles behind CT's drinking-pace curve"
                : "ahead of CT's pace, or window not yet open";
          lines.push(`   Pacing: CT drinkability index ${signed} (${meaning})`);
        }
        lines.push(`   Scores: ${scores}`);
        if (link) lines.push(`   Link: ${link}`);
        lines.push("");
      }
      if (avail.note) lines.push(avail.note);

      return withDateNote(avail.dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { recommendations, ...(avail.note && { availabilityNote: avail.note }) },
      });
    }, ["Availability"])
  );

  // --- cellar-stats ---
  server.registerTool(
    "cellar-stats",
    {
      description:
        "Get cellar statistics: total bottles, value, unique wines, and optional breakdowns. " +
        "Valid group_by options: color, country, region, varietal, location, bin, category.",
      inputSchema: {
        group_by: z.string().optional().describe("Breakdown dimension"),
      },
      outputSchema: cellarStatsShape,
      annotations: { title: "Cellar Statistics", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["List"], ({ group_by }, paths) => {
      const listRows = loadTable(paths.List);

      const columnMap: Record<string, string> = {
        color: "Color",
        country: "Country",
        region: "Region",
        varietal: "Varietal",
        location: "Location",
        bin: "Bin",
        category: "Category",
      };

      let totalBottles = 0;
      let totalValue = 0;
      const winesSeen = new Set<string>();

      for (const row of listRows) {
        const qty = parseInt(row.Quantity ?? row.QtyOH ?? "0", 10) || 0;
        totalBottles += qty;
        const price = parseFloat(row.Price ?? row.Valuation ?? "0") || 0;
        totalValue += price * qty;
        const wineId = row.iWine ?? row.Wine ?? "";
        if (wineId) winesSeen.add(wineId);
      }

      const avgPerWine =
        winesSeen.size > 0 ? totalValue / winesSeen.size : 0;

      const stats = {
        totalBottles,
        totalValue: Math.round(totalValue * 100) / 100,
        uniqueWines: winesSeen.size,
        avgPerWine: Math.round(avgPerWine * 100) / 100,
      };
      let breakdown: { dimension: string; rows: { key: string; bottles: number }[] } | undefined;

      const lines = [
        "Cellar Statistics",
        "=".repeat(40),
        `Total bottles:  ${totalBottles.toLocaleString()}`,
        `Total value:    $${totalValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        `Unique wines:   ${winesSeen.size.toLocaleString()}`,
      ];
      if (winesSeen.size > 0) {
        lines.push(
          `Avg per wine:   $${avgPerWine.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        );
      }

      if (group_by) {
        const groupKey = group_by.toLowerCase().trim();
        if (!(groupKey in columnMap)) {
          // Invalid input: flag isError so a structured-output client sees the
          // rejection rather than a success-shaped stats payload with the
          // requested breakdown silently missing. The SDK skips outputSchema
          // validation for isError results, so no structuredContent is needed.
          return {
            content: [
              {
                type: "text",
                text: `Invalid group_by '${group_by}'. Valid options: ${Object.keys(columnMap).join(", ")}`,
              },
            ],
            isError: true,
          };
        }
        const col = columnMap[groupKey];
        const counts = aggregate(listRows, col);
        breakdown = {
          dimension: group_by,
          rows: Object.entries(counts).map(([key, bottles]) => ({ key, bottles })),
        };

        lines.push("");
        lines.push(`Breakdown by ${group_by}:`);
        lines.push("-".repeat(40));
        lines.push(`${"Category".padEnd(30)} ${"Count".padStart(6)}`);
        lines.push("-".repeat(40));
        for (const [category, count] of Object.entries(counts)) {
          lines.push(`${category.padEnd(30)} ${String(count).padStart(6)}`);
        }
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: breakdown ? { ...stats, breakdown } : stats,
      };
    })
  );

  // --- purchase-history ---
  server.registerTool(
    "purchase-history",
    {
      description:
        "Search purchase history with spending summary. " +
        "Filter by wine name, store, or date range (YYYY-MM-DD format). " +
        "Shows total spent, average price, per-store breakdown, and recent purchases.",
      inputSchema: {
        query: z.string().optional().describe("Wine name search"),
        store: z.string().optional().describe("Store name filter"),
        date_from: dateBound("Start date (YYYY-MM-DD)"),
        date_to: dateBound("End date (YYYY-MM-DD)"),
      },
      outputSchema: purchaseHistoryShape,
      annotations: { title: "Purchase History", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["Purchase"], ({ query, store, date_from, date_to }, paths) => {
      const { rows: purchaseRows, dateNote } = loadDatedTable(paths.Purchase);

      const filters: Record<string, string | undefined> = {};
      if (query) filters.Wine = query;
      if (store) filters.StoreName = store;
      const filtered = search(purchaseRows, filters);

      const summary = spendSummary(filtered, date_from, date_to);

      const lines = [
        "Purchase History Summary",
        "=".repeat(40),
        `Total spent:    $${summary.total_spent.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        `Bottles:        ${summary.bottle_count.toLocaleString()}`,
        `Avg price:      $${summary.avg_price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (free bottles excluded)`,
      ];

      if (Object.keys(summary.by_store).length > 0) {
        lines.push("");
        lines.push("By Store:");
        lines.push("-".repeat(40));
        lines.push(`${"Store".padEnd(25)} ${"Total".padStart(8)} ${"Qty".padStart(5)}`);
        lines.push("-".repeat(40));
        for (const [storeName, info] of Object.entries(summary.by_store)) {
          const name = storeName.slice(0, 25);
          lines.push(
            `${name.padEnd(25)} $${info.total.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).padStart(7)} ${String(info.count).padStart(5)}`
          );
        }
      }

      if (summary.recent.length > 0) {
        lines.push("");
        lines.push("Recent Purchases:");
        lines.push("-".repeat(40));
        for (const row of summary.recent) {
          const date = row.PurchaseDate ?? "?";
          const wine = row.Wine ?? "Unknown";
          const price = row.Price ?? "?";
          const qty = row.Quantity ?? "1";
          const sn = row.StoreName ?? "";
          lines.push(`  ${date}  ${wine}`);
          lines.push(`    $${price} x${qty}` + (sn ? ` @ ${sn}` : ""));
        }
      }

      return withDateNote(dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          totalSpent: summary.total_spent,
          bottleCount: summary.bottle_count,
          avgPrice: summary.avg_price,
          byStore: Object.entries(summary.by_store).map(([store, info]) => ({
            store,
            total: info.total,
            count: info.count,
          })),
          recent: summary.recent.map((r) => toPurchaseRow(r, "PurchaseDate")),
        },
      });
    })
  );

  // --- recent-deliveries ---
  server.registerTool(
    "recent-deliveries",
    {
      description:
        "List wines actually delivered (received) in a date range, keyed on " +
        "DeliveryDate. Defaults to the last 30 days. Use this for 'what just " +
        "landed', unlike purchase-history which keys on order date.",
      inputSchema: {
        date_from: dateBound("Start delivery date (YYYY-MM-DD). Defaults to 30 days before date_to."),
        date_to: dateBound("End delivery date (YYYY-MM-DD). Defaults to today."),
        store: z.string().optional().describe("Store name filter"),
      },
      outputSchema: recentDeliveriesShape,
      annotations: { title: "Recent Deliveries", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["Purchase"], ({ date_from, date_to, store }, paths) => {
      const { rows: purchaseRows, dateNote } = loadDatedTable(paths.Purchase);

      // DeliveryDate is a calendar date with no time zone, so "today" is the
      // user's local date. Counting back 30 days is pure date arithmetic: both
      // ends are midnight UTC, which daylight saving can't shift.
      const to = date_to || localDate(new Date());
      const from = date_from || new Date(Date.parse(to) - 30 * 864e5).toISOString().slice(0, 10);

      const scoped = store ? search(purchaseRows, { StoreName: store }) : purchaseRows;
      const summary = deliverySummary(scoped, from, to);

      const lines = [
        `Deliveries ${summary.date_from} to ${summary.date_to}`,
        "=".repeat(40),
        `Lines: ${summary.line_count}   Bottles: ${summary.bottle_count}`,
        "",
      ];

      const mostRecent =
        summary.deliveries.length === 0 ? mostRecentDeliveryDate(scoped) : "";
      if (summary.deliveries.length === 0) {
        lines.push("No deliveries in this window.");
        if (mostRecent) {
          lines.push(`Most recent delivery was ${mostRecent} — pass date_from to widen the range.`);
        }
      } else {
        for (const r of summary.deliveries) {
          const vint = vintageLabel(r);
          lines.push(`  ${toIsoDate(r.DeliveryDate)}  ${vint} ${r.Wine ?? "Unknown"}`);
          lines.push(`    $${r.Price ?? "?"} x${r.Quantity ?? "1"}` + (r.StoreName ? ` @ ${r.StoreName}` : ""));
        }
      }

      return withDateNote(dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          total: summary.line_count,
          rows: summary.deliveries.map((r) => toPurchaseRow(r, "DeliveryDate")),
          ...(mostRecent ? { mostRecentDelivery: mostRecent } : {}),
        },
      });
    })
  );

  // --- incoming-orders ---
  server.registerTool(
    "incoming-orders",
    {
      description:
        "List wines ordered but not yet received, from the Pending table. " +
        "Sorted oldest order first. Use this for 'what's on the way', unlike " +
        "recent-deliveries which shows what has already arrived.",
      inputSchema: {
        store: z.string().optional().describe("Store name filter"),
      },
      outputSchema: incomingOrdersShape,
      annotations: { title: "Incoming Orders", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["Pending"], ({ store }, paths) => {
      const { rows: pendingRows, dateNote } = loadDatedTable(paths.Pending);

      const scoped = store ? search(pendingRows, { StoreName: store }) : pendingRows;
      const summary = pendingOrders(scoped);

      const lines = [
        "Incoming Orders",
        "=".repeat(40),
        `Lines: ${summary.line_count}   Bottles: ${summary.bottle_count}`,
        "",
      ];

      if (summary.orders.length === 0) {
        lines.push("No pending orders.");
      } else {
        for (const r of summary.orders) {
          const vint = vintageLabel(r);
          lines.push(`  ${toIsoDate(r.PurchaseDate)}  ${vint} ${r.Wine ?? "Unknown"}`);
          lines.push(`    $${r.Price ?? "?"} x${r.Quantity ?? "1"}` + (r.StoreName ? ` @ ${r.StoreName}` : ""));
        }
      }

      return withDateNote(dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          total: summary.line_count,
          rows: summary.orders.map((r) => toPurchaseRow(r, "PurchaseDate")),
        },
      });
    })
  );

  // --- bottle-details ---
  server.registerTool(
    "bottle-details",
    {
      description:
        "Look up individual bottles from the Bottles table — the per-bottle view " +
        "spanning both in-cellar and consumed bottles, with barcode, exact " +
        "location/bin, and size. Filter by wine name, location, bin, size, or " +
        "barcode; set state to 'cellar' (default 'all' includes consumed). " +
        "If the user attaches a photo of a bottle or its barcode, read the " +
        "barcode digits from the image and pass them as the barcode filter. " +
        "Location and Bin are account-specific labels, not physical descriptions " +
        "— if a location/bin filter finds nothing, use cellar-stats with " +
        "group_by=location or group_by=bin to see the actual values in use. " +
        "Returns up to max_results per page (default 25) — pass offset to page through more.",
      inputSchema: {
        query: z.string().optional().describe("Wine name search term"),
        location: z.string().optional().describe("Storage location (e.g. 'Wine Fridge')"),
        bin: z.string().optional().describe("Specific bin/position (e.g. 'Drawer 2', '1-3')"),
        size: z.string().optional().describe("Bottle format (e.g. '750ml', '1500ml')"),
        barcode: z.string().optional().describe("Bottle barcode — e.g. read from a photo"),
        state: z
          .enum(["cellar", "consumed", "all"])
          .optional()
          .describe("Which bottles: 'cellar', 'consumed', or 'all' (default)"),
        max_results: z.number().optional().describe("Maximum results (default 25)"),
        offset: z.number().optional().describe("Result offset for pagination (default 0)"),
      },
      outputSchema: bottleDetailsShape,
      annotations: { title: "Bottle Details", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["Bottles"], ({ query, location, bin, size, barcode, state, max_results, offset }, paths) => {
      const maxResults = clampLimit(max_results, 25);
      const off = clampOffset(offset);
      const { rows: bottleRows, dateNote } = loadDatedTable(paths.Bottles);

      const matches = bottleDetails(
        bottleRows,
        { wine: query, location, bin, size, barcode },
        state ?? "all"
      );

      if (matches.length === 0) {
        const emptyResult = { total: 0, offset: off, count: 0, bottles: [] };
        // A location/bin miss deserves a different message: CT Location/Bin are
        // opaque account labels, so name the discovery path. But only when the
        // location/bin value itself matched nothing — if it matches rows on its
        // own and another filter (wine/size/barcode/state) caused the miss,
        // pointing at cellar-stats would misdiagnose a valid label.
        const locationBinMissed =
          (location || bin) &&
          bottleDetails(bottleRows, { location, bin }, "all").length === 0;
        if (locationBinMissed) {
          return withDateNote(dateNote, {
            content: [
              {
                type: "text",
                text:
                  "No bottles found for that location/bin. CellarTracker's Location and Bin " +
                  "values are account-specific labels, not physical descriptions — call " +
                  "cellar-stats with group_by=location or group_by=bin to see what's actually " +
                  "in use, then retry with the exact value.",
              },
            ],
            structuredContent: emptyResult,
          });
        }
        return withDateNote(dateNote, {
          content: [{ type: "text", text: "No bottles found matching your criteria." }],
          structuredContent: emptyResult,
        });
      }

      const total = matches.length;
      const shown = matches.slice(off, off + maxResults);

      if (shown.length === 0) {
        return withDateNote(dateNote, {
          content: [
            {
              type: "text",
              text: `No bottles at offset ${off} (${total} total match your criteria). Try a smaller offset.`,
            },
          ],
          structuredContent: { total, offset: off, count: 0, bottles: [] },
        });
      }

      const stateLabel = (row: Row): string =>
        isInCellar(row) ? "In cellar" : row.BottleState === "0" ? "Consumed" : "Unknown state";

      const lines = [`Found ${total} bottle(s):\n`];
      for (const row of shown) {
        const vintage = vintageLabel(row);
        const wine = row.Wine ?? "Unknown";
        lines.push(`  ${vintage} ${wine}`);
        lines.push(`    State: ${stateLabel(row)}`);
        if ((row.Barcode ?? "").trim()) lines.push(`    Barcode: ${row.Barcode}`);
        const loc = [row.Location, row.Bin].map((v) => (v ?? "").trim()).filter(Boolean).join(" — ");
        if (loc) lines.push(`    Location: ${loc}`);
        if ((row.BottleSize ?? "").trim()) lines.push(`    Size: ${row.BottleSize}`);
        if (row.BottleState === "0") {
          const consumed = toIsoDate(row.ConsumptionDate);
          const cType = (row.ShortType ?? row.ConsumptionType ?? "").trim();
          if (consumed || cType) {
            lines.push(`    Consumed: ${[consumed, cType].filter(Boolean).join(" — ")}`);
          }
        }
        lines.push("");
      }
      const footer = paginationFooter(off, shown.length, total);
      if (footer) lines.push(footer);

      return withDateNote(dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { total, offset: off, count: shown.length, bottles: shown.map(toBottleRow) },
      });
    })
  );

  // --- get-wishlist ---
  server.registerTool(
    "get-wishlist",
    {
      description:
        "View your CellarTracker wishlist wines. Optionally search by wine name, region, or varietal.",
      inputSchema: {
        query: z.string().optional().describe("Search term"),
      },
      outputSchema: getWishlistShape,
      annotations: { title: "View Wishlist", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["Tag"], ({ query }, paths) => {
      const tagRows = loadTable(paths.Tag);

      let wishlist = tagRows.filter((r) => (r.ListName ?? "") === "*Wishlist");

      if (query) {
        const term = foldDiacritics(query);
        wishlist = wishlist.filter((row) => {
          const searchable = foldDiacritics(
            [row.Wine, row.WineName, row.Region, row.Varietal, row.Country]
              .filter(Boolean)
              .join(" ")
          );
          return searchable.includes(term);
        });
      }

      if (wishlist.length === 0) {
        const suffix = query ? ` matching '${query}'.` : ".";
        return {
          content: [{ type: "text", text: `No wishlist wines found${suffix}` }],
          structuredContent: { count: 0, wines: [] },
        };
      }

      const lines = [`Wishlist — ${wishlist.length} wine(s):`, ""];
      for (const row of wishlist) {
        const wine = row.Wine ?? row.WineName ?? "Unknown";
        const vintage = vintageLabel(row);
        const notes = (row.WinesNotes ?? row.Notes ?? "").trim();
        const maxPrice = (row.MaxPrice ?? row.Price ?? "").trim();

        lines.push(`  ${vintage} ${wine}`);
        if (notes) lines.push(`    Notes: ${notes}`);
        if (maxPrice) lines.push(`    Max price: $${maxPrice}`);
        lines.push("");
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { count: wishlist.length, wines: wishlist.map(toWishlistRow) },
      };
    })
  );

  // --- consumption-history ---
  server.registerTool(
    "consumption-history",
    {
      description:
        "Search your consumption history — wines you've opened and drunk. " +
        "Filter by wine name, color, or date range. " +
        "Returns most recent consumptions first with tasting context, up to " +
        "max_results per page (default 25) — pass offset to page through more.",
      inputSchema: {
        query: z.string().optional().describe("Wine name search term"),
        color: z.string().optional().describe("Filter by color (Red, White, Rosé)"),
        date_from: dateBound("Start date (YYYY-MM-DD)"),
        date_to: dateBound("End date (YYYY-MM-DD)"),
        max_results: z.number().optional().describe("Maximum results (default 25)"),
        offset: z.number().optional().describe("Result offset for pagination (default 0)"),
      },
      outputSchema: consumptionHistoryShape,
      annotations: { title: "Consumption History", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["Consumed"], ({ query, color, date_from, date_to, max_results, offset }, paths) => {
      const maxResults = clampLimit(max_results, 25);
      const off = clampOffset(offset);
      const { rows: consumedRows, dateNote } = loadDatedTable(paths.Consumed);

      const filters: Record<string, string | undefined> = {};
      if (query) filters.Wine = query;
      if (color) filters.Color = color;
      let results = search(consumedRows, filters);

      // Date range filter on Consumed column (ISO after loadTable normalizes it)
      if (date_from) {
        results = results.filter((r) => toIsoDate(r.Consumed) >= date_from);
      }
      if (date_to) {
        // An unknown date ("") sorts before every bound, so exclude it explicitly.
        results = results.filter((r) => {
          const d = toIsoDate(r.Consumed);
          return d !== "" && d <= date_to;
        });
      }

      // Sort by consumption date descending
      results.sort((a, b) => toIsoDate(b.Consumed).localeCompare(toIsoDate(a.Consumed)));

      const total = results.length;
      const shown = results.slice(off, off + maxResults);

      if (shown.length === 0) {
        const text =
          total === 0
            ? "No consumption records found matching your criteria."
            : `No consumption records at offset ${off} (${total} total match your criteria). Try a smaller offset.`;
        return withDateNote(dateNote, {
          content: [{ type: "text", text }],
          structuredContent: { total, offset: off, count: 0, rows: [] },
        });
      }

      const lines = [`Found ${total} consumption record(s):\n`];
      for (const row of shown) {
        const vintage = vintageLabel(row);
        const wine = row.Wine ?? "Unknown";
        const date = row.Consumed ?? "?";
        const shortType = (row.ShortType ?? "").trim();
        const notes = (row.ConsumptionNote ?? "").trim();
        const value = row.Value ?? row.Price ?? "";
        const loc = row.Location ?? row.Bin ?? "";

        lines.push(`  ${date}  ${vintage} ${wine}`);
        if (shortType) lines.push(`    Type: ${shortType}`);
        if (loc) lines.push(`    Location: ${loc}`);
        if (value) lines.push(`    Value: $${value}`);
        if (notes) lines.push(`    Notes: ${notes}`);
        lines.push("");
      }
      const footer = paginationFooter(off, shown.length, total);
      if (footer) lines.push(footer);

      return withDateNote(dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { total, offset: off, count: shown.length, rows: shown.map(toConsumptionRow) },
      });
    })
  );

  // --- tasting-notes ---
  server.registerTool(
    "tasting-notes",
    {
      description:
        "Search your tasting notes and reviews. " +
        "Filter by wine name, color, or minimum rating. " +
        "Returns notes with ratings, scores, and tasting details, up to " +
        "max_results per page (default 25) — pass offset to page through more.",
      inputSchema: {
        query: z.string().optional().describe("Wine name search term"),
        color: z.string().optional().describe("Filter by color (Red, White, Rosé)"),
        min_rating: z.number().optional().describe("Minimum rating filter"),
        max_results: z.number().optional().describe("Maximum results (default 25)"),
        offset: z.number().optional().describe("Result offset for pagination (default 0)"),
      },
      outputSchema: tastingNotesShape,
      annotations: { title: "Tasting Notes", readOnlyHint: true, openWorldHint: true },
    },
    withTables(["Notes"], ({ query, color, min_rating, max_results, offset }, paths) => {
      const maxResults = clampLimit(max_results, 25);
      const off = clampOffset(offset);
      const { rows: notesRows, dateNote } = loadDatedTable(paths.Notes);

      const filters: Record<string, string | undefined> = {};
      if (query) filters.Wine = query;
      if (color) filters.Color = color;
      let results = search(notesRows, filters);

      // Rating filter
      if (min_rating !== undefined) {
        results = results.filter((r) => {
          const rating = parseFloat(r.Rating ?? "0");
          return !isNaN(rating) && rating >= min_rating;
        });
      }

      // Sort by tasting date descending (ISO after loadTable normalizes it)
      results.sort((a, b) => toIsoDate(b.TastingDate).localeCompare(toIsoDate(a.TastingDate)));

      const total = results.length;
      const shown = results.slice(off, off + maxResults);

      if (shown.length === 0) {
        const text =
          total === 0
            ? "No tasting notes found matching your criteria."
            : `No tasting notes at offset ${off} (${total} total match your criteria). Try a smaller offset.`;
        return withDateNote(dateNote, {
          content: [{ type: "text", text }],
          structuredContent: { total, offset: off, count: 0, rows: [] },
        });
      }

      const lines = [`Found ${total} tasting note(s):\n`];
      for (const row of shown) {
        const vintage = vintageLabel(row);
        const wine = row.Wine ?? "Unknown";
        const date = row.TastingDate ?? "?";
        const rating = (row.Rating ?? "").trim();
        const notes = (row.TastingNotes ?? "").trim();
        const cScore = communityScore(row.CScore);
        const event = [row.EventTitle, row.EventLocation].filter(Boolean).join(" — ");

        lines.push(`  ${date}  ${vintage} ${wine}`);
        if (rating) lines.push(`    Rating: ${rating}`);
        if (cScore) lines.push(`    Community: ${cScore}`);
        if (event) lines.push(`    Event: ${event}`);
        if (notes) lines.push(`    Notes: ${notes}`);
        lines.push("");
      }
      const footer = paginationFooter(off, shown.length, total);
      if (footer) lines.push(footer);

      return withDateNote(dateNote, {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { total, offset: off, count: shown.length, rows: shown.map(toTastingRow) },
      });
    })
  );

  // --- refresh-data ---
  server.registerTool(
    "refresh-data",
    {
      description:
        "Force refresh all CellarTracker data from the server. " +
        "Downloads fresh CSV exports for all 8 tables regardless of cache age. " +
        "On a large account some tables can still be downloading when this returns; they finish in the background.",
      inputSchema: {},
      outputSchema: refreshDataShape,
      annotations: { title: "Refresh Cellar Data", readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const { username, password } = getCredentials();
      const cacheDir = getCacheDir(username);
      const outcomes = await refreshAll(username, password, cacheDir);
      const failures = outcomes.filter((o) => o.status === "failed");
      // Nothing worked: one cause (a rejected login, an outage), so one message.
      if (failures.length === outcomes.length) throw failures[0].error;

      const now = new Date();
      const timestamp = `${localDate(now)} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;

      const tables: { name: string; rows: number; description: string }[] = [];
      const tableLines = outcomes.map((o) => {
        const name = `  ${o.table.padEnd(15)}`;
        switch (o.status) {
          case "refreshed": {
            const rows = loadTable(o.path).length;
            const desc = TABLES[o.table].desc;
            tables.push({ name: o.table, rows, description: desc });
            return `${name} ${String(rows).padStart(6)} rows  (${desc})`;
          }
          case "refused":
            return `${name}  skipped  (needs an active CellarTracker subscription)`;
          case "running":
            return `${name}  still downloading`;
          case "failed":
            return `${name}  FAILED  (${o.error.message})`;
        }
      });
      const stillDownloading = outcomes.filter((o) => o.status === "running").map((o) => o.table);

      const lines = [
        tables.length === 0
          ? "No data refreshed yet"
          : stillDownloading.length + failures.length === 0
            ? `Data refreshed at ${timestamp}`
            : `Data partly refreshed at ${timestamp}`,
        "",
        ...tableLines,
      ];
      if (stillDownloading.length > 0) {
        lines.push(
          "",
          "The tables still downloading will finish in the background. Until then, tools use the last saved copy."
        );
      }
      if (failures.length > 0) {
        lines.push("", "The failed tables were not updated. Tools use the last saved copy, if there is one.");
      }
      lines.push("", `Server: cellartracker-mcp v${version}`);

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          ...(tables.length > 0 && { refreshedAt: timestamp }),
          serverVersion: version,
          tables,
          ...(stillDownloading.length > 0 && { stillDownloading }),
          ...(failures.length > 0 && {
            failed: failures.map((f) => ({ name: f.table, error: f.error.message })),
          }),
        },
        ...(failures.length > 0 && { isError: true }),
      };
    }
  );

  // --- setup-credentials ---
  // Only register when credentials aren't already provided via env vars.
  // Desktop Extension users get credentials injected automatically via manifest user_config.
  const hasEnvCredentials =
    process.env.CT_USERNAME && process.env.CT_PASSWORD &&
    !looksLikeTemplate(process.env.CT_USERNAME) &&
    !looksLikeTemplate(process.env.CT_PASSWORD);

  if (!hasEnvCredentials) {
    server.registerTool(
      "setup-credentials",
      {
        description:
          "Set up or update your CellarTracker login credentials. " +
          "Validates credentials against CellarTracker before saving. " +
          "Use this if you just installed the plugin or need to change your login.",
        inputSchema: {
          username: z.string().describe("Your CellarTracker username"),
          password: z.string().describe("Your CellarTracker password"),
        },
        outputSchema: setupCredentialsShape,
        annotations: { title: "Set Up Credentials", readOnlyHint: false, openWorldHint: true },
      },
      async ({ username, password }) => {
        const envOverrideActive = Boolean(process.env.CT_USERNAME && process.env.CT_PASSWORD);
        // Validate locally before sending anything to CellarTracker
        if (/[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Credentials must not contain newline or null characters.",
              },
            ],
            structuredContent: { status: "rejected_input" as const, envOverrideActive },
          };
        }

        if (username.length > 256 || password.length > 256) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Credentials must be 256 characters or fewer.",
              },
            ],
            structuredContent: { status: "rejected_input" as const, envOverrideActive },
          };
        }

        // Validate credentials by fetching a small table
        try {
          await fetchTable(username, password, TABLES.List.params);
        } catch (e) {
          if (e instanceof AuthError) {
            return {
              content: [
                {
                  type: "text" as const,
                  text:
                    "Invalid credentials — CellarTracker rejected that username/password combination. " +
                    "Please double-check your cellartracker.com login and try again.",
                },
              ],
              structuredContent: { status: "invalid" as const, envOverrideActive },
            };
          }
          return {
            content: [
              {
                type: "text" as const,
                text:
                  "Could not reach CellarTracker to verify your credentials. " +
                  "Check your network connection and try again.",
              },
            ],
            structuredContent: { status: "unreachable" as const, envOverrideActive },
          };
        }

        // Write config file
        const configDir = getConfigDir();
        fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") {
          fs.chmodSync(configDir, 0o700);
        }

        // Escape backslashes then double quotes for quoted .env values
        const safeUser = username.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const safePass = password.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const envPath = `${configDir}/.env`;
        fs.writeFileSync(envPath, `CT_USERNAME="${safeUser}"\nCT_PASSWORD="${safePass}"\n`, "utf-8");
        if (process.platform !== "win32") {
          fs.chmodSync(envPath, 0o600);
        }
        dropRefreshes();

        // Warn if env vars are set (they take priority over the config file)
        const envWarning =
          process.env.CT_USERNAME && process.env.CT_PASSWORD
            ? "\n\nNote: CT_USERNAME/CT_PASSWORD environment variables are also set and take priority over this config file."
            : "";

        return {
          content: [
            {
              type: "text" as const,
              text:
                `Credentials saved and verified! Your CellarTracker account is now connected.\n\n` +
                `You can start using tools like search-cellar, drinking-recommendations, and cellar-stats right away.${envWarning}`,
            },
          ],
          structuredContent: { status: "saved" as const, envOverrideActive },
        };
      }
    );

    // --- clear-user-data ---
    server.registerTool(
      "clear-user-data",
      {
        description:
          "Remove stored CellarTracker credentials and cached wine data from this machine. " +
          "Use this to fully disconnect your account or free up disk space.",
        inputSchema: {
          clear_credentials: z.boolean().optional().describe("Delete saved credentials (default true)"),
          clear_cache: z.boolean().optional().describe("Delete cached CSV exports (default true)"),
        },
        outputSchema: clearUserDataShape,
        // openWorldHint: false — spec default is true, but this tool is local-only
        annotations: { title: "Clear User Data", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async ({ clear_credentials, clear_cache }) => {
        const result = clearUserData({
          credentials: clear_credentials ?? true,
          cache: clear_cache ?? true,
        });

        const parts: string[] = [];
        if (!(clear_credentials ?? true)) {
          parts.push("Credentials file skipped.");
        } else if (result.credentials === "deleted") {
          parts.push("Credentials file deleted.");
        } else if (result.credentials === "not_found") {
          parts.push("No credentials file found.");
        } else {
          parts.push("Could not delete the credentials file. Your saved login may still be on this machine.");
        }

        const { notDeleted, notReadable } = result;
        const failed = notDeleted.length > 0 || notReadable.length > 0;
        if (!(clear_cache ?? true)) {
          parts.push("Cache skipped.");
        } else if (result.cacheFilesRemoved > 0) {
          parts.push(`Removed ${result.cacheFilesRemoved} cached file${result.cacheFilesRemoved === 1 ? "" : "s"}.`);
        } else if (notDeleted.length + notReadable.length === (result.credentials === "failed" ? 1 : 0)) {
          parts.push("No cached files found.");
        }
        if (notDeleted.length > 0) {
          parts.push("", "Could not delete these files. Delete them by hand:", ...notDeleted.map((p) => `  ${p}`));
        }
        if (notReadable.length > 0) {
          // Name the files to look for: a shared CT_CACHE_DIR can hold other things.
          parts.push(
            "",
            "Could not look inside these folders. Check them for exports with names like List_latest.csv:",
            ...notReadable.map((p) => `  ${p}`)
          );
        }

        return {
          content: [{ type: "text" as const, text: parts.join("\n") }],
          structuredContent: {
            credentials: result.credentials,
            cacheFilesRemoved: result.cacheFilesRemoved,
            notDeleted,
            notReadable,
          },
          ...(failed ? { isError: true } : {}),
        };
      }
    );
  }

  // --- MCP resources: cached table CSVs + cache freshness metadata ---
  for (const [tableName, meta] of Object.entries(TABLES)) {
    server.registerResource(
      `table-${tableName}`,
      `cellartracker://tables/${tableName}`,
      {
        title: `${tableName} table (CSV)`,
        description: `${meta.desc} — raw cached CSV export, refreshed via the same cache as the query tools.`,
        mimeType: "text/csv",
      },
      async (uri) => {
        const { paths, staleNote } = await getTables([tableName]);
        if (paths[tableName] === REFUSED) throw new SubscriptionError(tableName);
        const csvText = fs.readFileSync(paths[tableName], "utf-8");
        return {
          contents: [
            { uri: uri.href, mimeType: "text/csv", text: csvText },
            ...(staleNote ? [{ uri: CACHE_META_URI, mimeType: "text/plain", text: staleNote }] : []),
          ],
        };
      }
    );
  }

  server.registerResource(
    "cache-meta",
    CACHE_META_URI,
    {
      title: "Cache metadata",
      description: "Per-table freshness for the cached CellarTracker export: when it was saved, whether it is out of date, " +
        "whether a refresh is running, and why the last refresh failed. Also the server version.",
      mimeType: "application/json",
    },
    // A local stat of the cache dir, not getTables() — this lets a caller check
    // freshness before deciding whether reading a table resource is worth the cost of
    // the network refresh that read would trigger, rather than paying that cost just
    // to find out. No credentials required either, since nothing here touches the network.
    async (uri) => {
      // Freshness is per account, so with no credentials there is nothing cached to report.
      let cacheDir: string | null = null;
      try {
        cacheDir = getCacheDir(getCredentials().username);
      } catch {
        // No credentials yet
      }
      const tables = Object.fromEntries(
        Object.keys(TABLES).map((table) => [
          table,
          cacheDir
            ? tableStatus(cacheDir, table)
            : { lastModified: null, stale: true, refreshing: false, lastError: null },
        ])
      );
      const body = JSON.stringify({ serverVersion: version, tables }, null, 2);
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: body }],
      };
    }
  );

  return server;
}
