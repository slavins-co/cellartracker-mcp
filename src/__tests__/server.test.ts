import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { clearUserData, getCacheDir, getConfigDir } from "../config.js";
import { AuthError } from "../exporter.js";
import { createServer, communityScore, formatScores, wineUrl, scoresRecord, toWineRow, clampOffset, clampLimit, paginationFooter } from "../server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// No test may reach the real CellarTracker. A suite that needs replies stubs fetch,
// and vi.unstubAllGlobals() puts this back.
globalThis.fetch = async () => {
  throw new Error("Unstubbed fetch in a test");
};

/** The cache directory of the account every fixture uses, inside the given CT_CACHE_DIR. */
function accountDir(root: string): string {
  const prev = process.env.CT_CACHE_DIR;
  process.env.CT_CACHE_DIR = root;
  try {
    return getCacheDir("test-user");
  } finally {
    if (prev === undefined) delete process.env.CT_CACHE_DIR;
    else process.env.CT_CACHE_DIR = prev;
  }
}

describe("communityScore", () => {
  it("treats blank and every zero spelling as missing", () => {
    for (const v of [undefined, "", "  ", "0", "0.0", "0.00", " 0.0 "]) expect(communityScore(v)).toBeUndefined();
  });
  it("keeps real scores as written", () => {
    expect(communityScore("90")).toBe("90");
    expect(communityScore(" 89.5 ")).toBe("89.5");
  });
});

describe("scoresRecord", () => {
  it("returns a numeric record rounded to 1 decimal", () => {
    expect(scoresRecord({ CT: "91.9254658385093", WA: "92.0833333333333" }, ["CT", "WA"])).toEqual({
      CT: 91.9,
      WA: 92.1,
    });
  });

  it("drops the literal and near-zero score sentinels", () => {
    expect(scoresRecord({ CT: "0", WA: "0.0", WS: "0.04", AG: "95.5" }, ["CT", "WA", "WS", "AG"])).toEqual({
      AG: 95.5,
    });
  });

  it("returns undefined when no numeric scores are present", () => {
    expect(scoresRecord({ CT: "0" }, ["CT"])).toBeUndefined();
    expect(scoresRecord({}, ["CT"])).toBeUndefined();
  });
});

describe("toWineRow", () => {
  it("maps required fields, numeric quantity/price, and a deep-link url", () => {
    const row = {
      iWine: "4724491",
      Wine: "Château Test",
      Vintage: "2018",
      Quantity: "3",
      Price: "45.50",
      Color: "Red",
      Region: "Bordeaux",
    };
    const out = toWineRow(row);
    expect(out.iWine).toBe("4724491");
    expect(out.wine).toBe("Château Test");
    expect(out.vintage).toBe("2018");
    expect(out.quantity).toBe(3);
    expect(out.price).toBe(45.5);
    expect(out.color).toBe("Red");
    expect(out.region).toBe("Bordeaux");
    expect(out.url).toBe("https://www.cellartracker.com/wine.asp?iWine=4724491");
  });

  it("normalizes the NV vintage sentinel and omits absent optionals", () => {
    const out = toWineRow({ iWine: "9", Wine: "NV Champagne", Vintage: "1001" });
    expect(out.vintage).toBe("NV");
    expect(out.quantity).toBeUndefined();
    expect(out.price).toBeUndefined();
    expect(out.location).toBeUndefined();
    expect("color" in out).toBe(false);
  });
});

describe("clampOffset", () => {
  it("passes through a positive integer", () => {
    expect(clampOffset(5)).toBe(5);
  });

  it("floors a non-integer offset", () => {
    expect(clampOffset(5.7)).toBe(5);
  });

  it("defaults undefined, zero, and negative values to 0", () => {
    expect(clampOffset(undefined)).toBe(0);
    expect(clampOffset(0)).toBe(0);
    expect(clampOffset(-3)).toBe(0);
  });
});

describe("clampLimit", () => {
  it("passes through a positive integer", () => {
    expect(clampLimit(5, 25)).toBe(5);
  });

  it("floors a non-integer limit", () => {
    expect(clampLimit(5.7, 25)).toBe(5);
  });

  it("falls back to the default for undefined, zero, and negative values", () => {
    expect(clampLimit(undefined, 25)).toBe(25);
    expect(clampLimit(0, 25)).toBe(25);
    expect(clampLimit(-3, 25)).toBe(25);
  });
});

describe("paginationFooter", () => {
  it("returns undefined when the page reaches the end of the result set", () => {
    expect(paginationFooter(0, 3, 3)).toBeUndefined();
    expect(paginationFooter(1, 2, 3)).toBeUndefined();
  });

  it("returns undefined for an empty page, even mid-set (no garbled backwards range)", () => {
    // Guards the case a caller reaches with an out-of-range offset (shownCount 0,
    // offset < total) — without this, the arithmetic would emit a backwards range
    // like "(Showing 2-1 of 5...)".
    expect(paginationFooter(1, 0, 5)).toBeUndefined();
  });

  it("formats a 1-indexed range and the next offset when more results remain", () => {
    expect(paginationFooter(0, 1, 3)).toBe("(Showing 1-1 of 3. Pass offset=1 for the next page.)");
    expect(paginationFooter(1, 1, 3)).toBe("(Showing 2-2 of 3. Pass offset=2 for the next page.)");
  });
});

describe("server version", () => {
  it("reads version from package.json, not a hardcoded string", () => {
    const serverSrc = fs.readFileSync(
      path.resolve(__dirname, "../server.ts"),
      "utf-8"
    );
    // The server should not contain a hardcoded version string like version: "0.2.6"
    // Instead it should read from package.json
    const hardcodedVersion = /version:\s*"[\d.]+"/;
    expect(serverSrc).not.toMatch(hardcodedVersion);
  });

  it("includes the server version in refresh-data output", () => {
    const serverSrc = fs.readFileSync(
      path.resolve(__dirname, "../server.ts"),
      "utf-8"
    );
    const refreshDataBlock = serverSrc.slice(
      serverSrc.indexOf('"refresh-data"'),
      serverSrc.indexOf('"setup-credentials"')
    );
    // Must dynamically interpolate the version constant, not a hardcoded string
    expect(refreshDataBlock).toMatch(/Server: cellartracker-mcp v\$\{version\}/);
  });
});

describe("formatScores", () => {
  it("rounds long decimal scores to 1 decimal place", () => {
    const row = { CT: "91.9254658385093", WA: "92.0833333333333" };
    expect(formatScores(row, ["CT", "WA"])).toBe("CT:91.9, WA:92.1");
  });

  it("does not add a trailing .0 to whole-number scores", () => {
    const row = { CT: "92" };
    expect(formatScores(row, ["CT"])).toBe("CT:92");
  });

  it("still excludes literal zero-sentinel scores", () => {
    const row = { CT: "0", WA: "0.0", WS: "95.5" };
    expect(formatScores(row, ["CT", "WA", "WS"])).toBe("WS:95.5");
  });

  it("excludes a near-zero value that rounds down to the zero sentinel", () => {
    const row = { CT: "0.04" };
    expect(formatScores(row, ["CT"])).toBe("no scores");
  });

  it("returns 'no scores' when nothing is present", () => {
    expect(formatScores({}, ["CT"])).toBe("no scores");
  });
});

describe("wineUrl", () => {
  it("builds a wine.asp URL from a numeric iWine id", () => {
    expect(wineUrl("4724491")).toBe("https://www.cellartracker.com/wine.asp?iWine=4724491");
  });

  it("returns undefined for a missing iWine", () => {
    expect(wineUrl(undefined)).toBeUndefined();
  });

  it("returns undefined for an empty or whitespace-only iWine", () => {
    expect(wineUrl("")).toBeUndefined();
    expect(wineUrl("   ")).toBeUndefined();
  });
});

describe("fmtWine deep link", () => {
  it("calls wineUrl and gates the Link line on its result", () => {
    const serverSrc = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf-8");
    const block = serverSrc.slice(
      serverSrc.indexOf("function fmtWine"),
      serverSrc.indexOf("const require = createRequire")
    );
    expect(block).toMatch(/wineUrl\(row\.iWine\)/);
    expect(block).toMatch(/if \(link\) lines\.push\(`\s*Link: \$\{link\}`\)/);
  });
});

describe("drinking-recommendations deep link", () => {
  it("calls wineUrl and gates the Link line on its result", () => {
    const serverSrc = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf-8");
    const block = serverSrc.slice(
      serverSrc.indexOf('"drinking-recommendations"'),
      serverSrc.indexOf('"cellar-stats"')
    );
    expect(block).toMatch(/wineUrl\(row\.iWine\)/);
    expect(block).toMatch(/if \(link\) lines\.push\(`\s*Link: \$\{link\}`\)/);
  });
});

type ListedTools = Awaited<ReturnType<Client["listTools"]>>["tools"];

/** List all tools over an in-memory client. Env credentials are cleared for the call so
 * setup-credentials/clear-user-data are deterministically registered, regardless of the
 * ambient shell environment running the suite. */
async function listToolsWithoutEnvCredentials(): Promise<ListedTools> {
  const originalEnv = { CT_USERNAME: process.env.CT_USERNAME, CT_PASSWORD: process.env.CT_PASSWORD };
  delete process.env.CT_USERNAME;
  delete process.env.CT_PASSWORD;
  try {
    const server = createServer();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const { tools } = await client.listTools();
    await Promise.all([client.close(), server.close()]);
    return tools;
  } finally {
    if (originalEnv.CT_USERNAME !== undefined) process.env.CT_USERNAME = originalEnv.CT_USERNAME;
    else delete process.env.CT_USERNAME;
    if (originalEnv.CT_PASSWORD !== undefined) process.env.CT_PASSWORD = originalEnv.CT_PASSWORD;
    else delete process.env.CT_PASSWORD;
  }
}

describe("tool annotations", () => {
  let tools: ListedTools;

  beforeAll(async () => {
    tools = await listToolsWithoutEnvCredentials();
  });

  it("marks all data-query tools read-only and open-world with a title", () => {
    const dataTools = [
      "search-cellar",
      "drinking-recommendations",
      "cellar-stats",
      "purchase-history",
      "get-wishlist",
      "consumption-history",
      "tasting-notes",
      "recent-deliveries",
      "incoming-orders",
      "bottle-details",
      "refresh-data",
    ];
    for (const name of dataTools) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} should be registered`).toBeDefined();
      expect(tool!.annotations?.readOnlyHint).toBe(true);
      expect(tool!.annotations?.openWorldHint).toBe(true);
      expect(tool!.annotations?.title).toBeTruthy();
    }
  });

  it("marks setup-credentials as a write, network-calling tool", () => {
    const tool = tools.find((t) => t.name === "setup-credentials");
    expect(tool).toBeDefined();
    expect(tool!.annotations?.readOnlyHint).toBe(false);
    expect(tool!.annotations?.openWorldHint).toBe(true);
    expect(tool!.annotations?.title).toBeTruthy();
  });

  it("marks clear-user-data as destructive, non-read-only, and local-only", () => {
    const tool = tools.find((t) => t.name === "clear-user-data");
    expect(tool).toBeDefined();
    expect(tool!.annotations?.readOnlyHint).toBe(false);
    expect(tool!.annotations?.destructiveHint).toBe(true);
    // Explicit false matters: the spec default for openWorldHint is true,
    // but this tool never touches the network
    expect(tool!.annotations?.openWorldHint).toBe(false);
    expect(tool!.annotations?.title).toBeTruthy();
  });
});

describe("tool schema dialect (JSON Schema 2020-12)", () => {
  const DIALECT = "https://json-schema.org/draft/2020-12/schema";
  let tools: ListedTools;

  beforeAll(async () => {
    // All 13 tools, incl. setup-credentials/clear-user-data
    tools = await listToolsWithoutEnvCredentials();
  });

  it("declares 2020-12 on every input and output schema, and each compiles with Ajv 2020", () => {
    expect(tools).toHaveLength(13);
    const ajv = new Ajv2020({ strict: false });
    for (const tool of tools) {
      expect(tool.inputSchema.$schema, `${tool.name} inputSchema`).toBe(DIALECT);
      expect(tool.outputSchema, `${tool.name} should have an outputSchema`).toBeDefined();
      expect(tool.outputSchema!.$schema, `${tool.name} outputSchema`).toBe(DIALECT);
      expect(() => ajv.compile(tool.inputSchema), `${tool.name} inputSchema compiles`).not.toThrow();
      expect(() => ajv.compile(tool.outputSchema!), `${tool.name} outputSchema compiles`).not.toThrow();
    }
  });
});

describe("diacritic-insensitive filters in server.ts", () => {
  const serverSrc = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf-8");

  it("search-cellar's region filter uses foldDiacritics, not raw toLowerCase", () => {
    const block = serverSrc.slice(
      serverSrc.indexOf("// Region searches across all geographic fields"),
      serverSrc.indexOf("// Apply vintage range filter")
    );
    expect(block).toMatch(/foldDiacritics/);
    expect(block).not.toMatch(/\.toLowerCase\(\)/);
  });

  it("get-wishlist's query filter uses foldDiacritics, not raw toLowerCase", () => {
    const block = serverSrc.slice(
      serverSrc.indexOf('"get-wishlist"'),
      serverSrc.indexOf('"consumption-history"')
    );
    expect(block).toMatch(/foldDiacritics/);
    expect(block).not.toMatch(/\.toLowerCase\(\)/);
  });
});

describe("recent-deliveries empty-window hint", () => {
  it("surfaces mostRecentDeliveryDate when the window has no deliveries", () => {
    const serverSrc = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf-8");
    const block = serverSrc.slice(
      serverSrc.indexOf('"recent-deliveries"'),
      serverSrc.indexOf('"get-wishlist"')
    );
    expect(block).toMatch(/mostRecentDeliveryDate/);
  });
});

describe("bottle-details tool", () => {
  const serverSrc = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf-8");
  const block = serverSrc.slice(
    serverSrc.indexOf('"bottle-details"'),
    serverSrc.indexOf('"get-wishlist"')
  );

  it("reads the Bottles table, not List/Inventory", () => {
    expect(block).toMatch(/load(Dated)?Table\(paths\.Bottles\)/);
  });

  it("delegates filtering/sorting to the bottleDetails query helper", () => {
    expect(block).toMatch(/bottleDetails\(/);
  });

  it("exposes a barcode filter param (for photo-read lookups)", () => {
    expect(block).toMatch(/barcode:/);
  });

  it("points a location/bin miss at cellar-stats to discover real values", () => {
    // The differentiator vs a bare 'not found': CT Location/Bin are opaque
    // account labels, so on a location/bin miss we must name the discovery path.
    expect(block).toMatch(/cellar-stats/);
  });

  it("gates the cellar-stats pointer on a secondary location/bin-only check", () => {
    // The pointer must only fire when the location/bin value itself matched
    // nothing — not on any empty result that merely happens to include a
    // location/bin filter (else a wine/size/barcode/state miss is misdiagnosed
    // as a bad location label). Verified by a re-query on {location, bin} alone.
    expect(block).toMatch(/bottleDetails\(\s*bottleRows,\s*\{\s*location,\s*bin\s*\},\s*"all"\s*\)/);
  });
});

describe("cellar-stats group_by=bin", () => {
  const serverSrc = fs.readFileSync(path.resolve(__dirname, "../server.ts"), "utf-8");
  const block = serverSrc.slice(
    serverSrc.indexOf('"cellar-stats"'),
    serverSrc.indexOf('"purchase-history"')
  );

  it("maps the bin option to the Bin column in columnMap", () => {
    // bottle-details points a location/bin miss at cellar-stats(group_by=bin),
    // so bin must be an accepted breakdown dimension or that pointer is a dead end.
    expect(block).toMatch(/bin:\s*"Bin"/);
  });

  it("lists bin among the valid group_by options in the tool description", () => {
    expect(block).toMatch(/Valid group_by options:[^"]*bin/);
  });
});

// --- Structured output (Slice A): fixture-cache InMemory callTool harness ---
//
// Point CT_CACHE_DIR at a temp dir seeded with fresh-mtime <Table>_latest.csv
// fixtures + dummy env creds, so getFreshPaths()→ensureFresh() sees a fresh
// cache and never touches the network. Each tool call asserts that the SDK
// accepted structuredContent (a resolved callTool means server-side output
// validation passed — mcp.js throws otherwise) and that it agrees with the
// text output on counts/key values.

const CSV_ESC = (v: string): string => `"${String(v).replace(/"/g, '""')}"`;
function csv(headers: string[], rows: Record<string, string>[]): string {
  const lines = [headers.map(CSV_ESC).join(",")];
  for (const r of rows) lines.push(headers.map((h) => CSV_ESC(r[h] ?? "")).join(","));
  return lines.join("\n") + "\n";
}

/** Minimal fixtures — only the columns the tools read. */
const FIXTURES: Record<string, string> = {
  List: csv(
    ["iWine", "Wine", "Vintage", "Quantity", "Location", "Bin", "Price", "Valuation", "Color", "Country", "Region", "Varietal", "Category", "BeginConsume", "EndConsume", "CT", "WA"],
    [
      { iWine: "101", Wine: "Château Alpha", Vintage: "2018", Quantity: "3", Location: "Cellar A", Bin: "1-2", Price: "50", Color: "Red", Country: "France", Region: "Bordeaux", Varietal: "Cabernet", Category: "1", CT: "92" },
      { iWine: "102", Wine: "Domaine Beta", Vintage: "2020", Quantity: "6", Location: "Fridge", Price: "30", Color: "White", Country: "France", Region: "Burgundy", Varietal: "Chardonnay", Category: "1", CT: "90" },
      { iWine: "103", Wine: "Barolo Gamma", Vintage: "2016", Quantity: "2", Location: "Cellar A", Bin: "1-10", Price: "80", Color: "Red", Country: "Italy", Region: "Piedmont", Varietal: "Nebbiolo", Category: "1", CT: "95" },
      { iWine: "201", Wine: "Regression Chardonnay", Vintage: "2019", Quantity: "2", Color: "White", BeginConsume: "2023", EndConsume: "2028" },
      { iWine: "202", Wine: "Regression Sauvignon Blanc", Vintage: "2024", Quantity: "2", Color: "White", BeginConsume: "2025", EndConsume: "2027" },
    ]
  ),
  Availability: csv(
    ["iWine", "BeginConsume", "EndConsume", "Source", "Inventory", "Consumed", "Pending", "Available", "Early", "Linear", "CT", "WA", "WS", "JR", "AG"],
    [
      { iWine: "101", Available: "1.2", EndConsume: "2024", CT: "92" },
      { iWine: "102", Available: "0.8", EndConsume: "2030", CT: "90" },
      { iWine: "103", Available: "0.5", EndConsume: "2035", CT: "95" },
      { iWine: "201", BeginConsume: "1/1/2023", EndConsume: "12/31/2028", Source: "Personal", Inventory: "2", Consumed: "1", Pending: "0", Available: "1.46944751381215", Early: "1.46944751381215", Linear: "0.882701962574167" },
      { iWine: "202", BeginConsume: "1/1/2025", EndConsume: "12/31/2027", Source: "Personal", Inventory: "2", Consumed: "0", Pending: "0", Available: "1.588", Early: "1.588", Linear: "1.17733089579525" },
    ]
  ),
  Purchase: csv(
    ["iWine", "PurchaseDate", "DeliveryDate", "StoreName", "Price", "Quantity", "Delivered", "Wine", "Vintage"],
    [
      { iWine: "101", PurchaseDate: "6/1/2026", DeliveryDate: "6/15/2026", StoreName: "K&L", Price: "50", Quantity: "3", Delivered: "true", Wine: "Château Alpha", Vintage: "2018" },
      { iWine: "102", PurchaseDate: "5/1/2026", DeliveryDate: "5/1/2026", StoreName: "Wine.com", Price: "30", Quantity: "6", Delivered: "false", Wine: "Domaine Beta", Vintage: "2020" },
    ]
  ),
  Consumed: csv(
    ["iWine", "Consumed", "Wine", "Vintage", "Color", "ShortType", "ConsumptionNote", "Value", "Location"],
    [
      { iWine: "101", Consumed: "3/1/2026", Wine: "Château Alpha", Vintage: "2018", Color: "Red", ShortType: "Drank", ConsumptionNote: "With steak", Value: "55", Location: "Cellar A" },
      { iWine: "103", Consumed: "2/1/2026", Wine: "Barolo Gamma", Vintage: "2016", Color: "Red" },
    ]
  ),
  Notes: csv(
    ["iWine", "TastingDate", "Wine", "Vintage", "Color", "Rating", "TastingNotes", "CScore", "EventTitle"],
    [
      { iWine: "101", TastingDate: "3/2/2026", Wine: "Château Alpha", Vintage: "2018", Color: "Red", Rating: "92", TastingNotes: "Lovely", CScore: "90", EventTitle: "Dinner" },
      { iWine: "102", TastingDate: "1/15/2026", Wine: "Domaine Beta", Vintage: "2020", Rating: "88", CScore: "0.0" },
    ]
  ),
  Tag: csv(
    ["ListName", "Wine", "Vintage", "WinesNotes", "MaxPrice", "Region", "Varietal", "Country"],
    [
      { ListName: "*Wishlist", Wine: "Screaming Eagle", Vintage: "2019", WinesNotes: "Splurge", MaxPrice: "400", Region: "Napa", Varietal: "Cabernet", Country: "USA" },
      { ListName: "*Wishlist", Wine: "Krug", Vintage: "1001" },
      { ListName: "Cellar Defense", Wine: "Not A Wishlist Wine", Vintage: "2015" },
    ]
  ),
  Bottles: csv(
    ["BottleState", "Barcode", "iWine", "Vintage", "Wine", "Quantity", "BottleSize", "Location", "Bin", "ConsumptionDate", "ShortType"],
    [
      { BottleState: "1", Barcode: "ABC123", iWine: "101", Vintage: "2018", Wine: "Château Alpha", Quantity: "1", BottleSize: "750ml", Location: "Cellar A", Bin: "1-2" },
      { BottleState: "1", Barcode: "ABC124", iWine: "103", Vintage: "2016", Wine: "Barolo Gamma", Quantity: "1", BottleSize: "750ml", Location: "Cellar A", Bin: "1-10" },
      { BottleState: "0", Barcode: "ABC125", iWine: "102", Vintage: "2020", Wine: "Domaine Beta", BottleSize: "750ml", ConsumptionDate: "3/1/2026", ShortType: "Drank" },
    ]
  ),
  Pending: csv(
    ["iWine", "PurchaseDate", "StoreName", "Price", "Quantity", "Delivered", "Wine", "Vintage"],
    [
      { iWine: "104", PurchaseDate: "7/1/2026", StoreName: "Futures", Price: "120", Quantity: "3", Delivered: "false", Wine: "Pending Alpha", Vintage: "2022" },
      { iWine: "105", PurchaseDate: "6/20/2026", StoreName: "Futures", Price: "60", Quantity: "1", Delivered: "false", Wine: "Pending Beta", Vintage: "2021" },
    ]
  ),
};

/** Read a callTool result's text content. */
function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text?: string }[];
  return content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

/** Read a readResource result's single content entry. */
function resourceContentOf(
  result: Awaited<ReturnType<Client["readResource"]>>
): { uri: string; mimeType?: string; text?: string } {
  const [content] = result.contents as { uri: string; mimeType?: string; text?: string }[];
  return content;
}

describe("structured output — data tools (fixture cache)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tmpDir: string;
  let client: Client;
  let server: ReturnType<typeof createServer>;

  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });

  beforeAll(async () => {
    for (const k of ["CT_CACHE_DIR", "CT_USERNAME", "CT_PASSWORD"]) savedEnv[k] = process.env[k];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-fixture-"));
    for (const [table, body] of Object.entries(FIXTURES)) {
      fs.writeFileSync(path.join(accountDir(tmpDir), `${table}_latest.csv`), body, "utf-8");
    }
    process.env.CT_CACHE_DIR = tmpDir;
    // Set creds so ensureFresh has them (never used — cache is fresh) and so the
    // conditional setup/clear tools aren't registered here.
    process.env.CT_USERNAME = "test-user";
    process.env.CT_PASSWORD = "test-pass";

    server = createServer();
    client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
  });

  afterAll(async () => {
    // Restore env + remove the temp dir even if close() rejects, so test creds
    // or the deleted-creds state can't leak into a later describe block.
    try {
      await Promise.all([client.close(), server.close()]);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("search-cellar returns structured wines agreeing with the text count", async () => {
    const r = await call("search-cellar", {});
    const sc = r.structuredContent as { total: number; offset: number; count: number; wines: { iWine: string; url?: string }[] };
    expect(sc.total).toBe(5);
    expect(sc.offset).toBe(0);
    expect(sc.count).toBe(5);
    expect(sc.wines).toHaveLength(5);
    expect(sc.wines[0].url).toMatch(/wine\.asp\?iWine=/);
    expect(textOf(r)).toContain("Found 5 wine(s)");
  });

  it("search-cellar empty result still returns valid zero-filled structured output", async () => {
    const r = await call("search-cellar", { query: "NoSuchWineXYZ" });
    const sc = r.structuredContent as { total: number; count: number; wines: unknown[] };
    expect(sc.total).toBe(0);
    expect(sc.count).toBe(0);
    expect(sc.wines).toHaveLength(0);
    expect(textOf(r)).toContain("No wines found");
  });

  it("search-cellar offset skips the requested number of results", async () => {
    const r = await call("search-cellar", { offset: 1 });
    const sc = r.structuredContent as { total: number; offset: number; count: number; wines: { iWine: string }[] };
    expect(sc.total).toBe(5);
    expect(sc.offset).toBe(1);
    expect(sc.count).toBe(4);
    expect(sc.wines).toHaveLength(4);
  });

  it("search-cellar offset beyond the total returns a non-misleading message, not the zero-match one", async () => {
    const r = await call("search-cellar", { offset: 10 });
    const sc = r.structuredContent as { total: number; offset: number; count: number; wines: unknown[] };
    expect(sc.total).toBe(5);
    expect(sc.offset).toBe(10);
    expect(sc.count).toBe(0);
    expect(sc.wines).toHaveLength(0);
    const text = textOf(r);
    expect(text).toContain("offset 10");
    expect(text).not.toContain("No wines found matching your search criteria.");
  });

  it("drinking-recommendations sorts the wine past its listed window first, without PAST PEAK wording", async () => {
    const r = await call("drinking-recommendations", {});
    const sc = r.structuredContent as {
      recommendations: { iWine: string; status: string; window: string }[];
    };
    expect(sc.recommendations.length).toBe(5);
    // Fixture iWine 101 has EndConsume 2024, so it is past its listed window
    // (tier 0) and sorts first. Its Available 1.2 must not drive the label.
    expect(sc.recommendations[0].iWine).toBe("101");
    expect(sc.recommendations[0].status).toBe("Past listed window (2024)");
    expect(sc.recommendations[0].status).not.toMatch(/PAST PEAK|drink now/i);
    expect(sc.recommendations[0].window).toBeTruthy();
  });

  describe("drinking-recommendations drinkability index (fixed clock 2026-10-07)", () => {
    type Rec = {
      iWine: string;
      status: string;
      window: string;
      drinkabilityIndex: number | null;
      windowBegin: number | null;
      windowEnd: number | null;
      windowSource: string;
    };
    let r: Awaited<ReturnType<Client["callTool"]>>;

    beforeAll(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-07T12:00:00Z"));
      try {
        r = await call("drinking-recommendations", {});
      } finally {
        vi.useRealTimers();
      }
    });

    const recs = () => (r.structuredContent as { recommendations: Rec[] }).recommendations;

    it("labels a high-index wine by its listed window, not the index", () => {
      const w = recs().find((x) => x.iWine === "201")!;
      expect(w.status).toBe("In listed window (2023-2028)");
      expect(w.status).not.toMatch(/PAST PEAK|drink now/i);
      expect(w.drinkabilityIndex).toBeCloseTo(1.4694, 4);
      expect(w.windowBegin).toBe(2023);
      expect(w.windowEnd).toBe(2028);
      expect(w.windowSource).toBe("Personal");
      expect(w.window).toBe("2023-2028");
    });

    it("reports index 1.588 for a 2025-2027 window as in window", () => {
      const w = recs().find((x) => x.iWine === "202")!;
      expect(w.status).toBe("In listed window (2025-2027)");
      expect(w.status).not.toMatch(/PAST PEAK|drink now/i);
      expect(w.drinkabilityIndex).toBeCloseTo(1.588, 3);
      expect(w.window).toBe("2025-2027");
    });

    it("renders the window with source and a pacing line, and never PAST PEAK wording", () => {
      const text = textOf(r);
      expect(text).toContain("Window: 2023-2028 (Personal)");
      expect(text).toContain("Pacing: CT drinkability index +1.47");
      expect(text).toContain("Status: In listed window (2023-2028)");
      expect(text).not.toMatch(/PAST PEAK|drink now/i);
    });

    it("structuredContent validates against the declared outputSchema (SDK would have thrown otherwise)", async () => {
      const tools = (await client.listTools()).tools;
      const tool = tools.find((t) => t.name === "drinking-recommendations")!;
      const validate = new Ajv2020({ strict: false }).compile(tool.outputSchema as object);
      expect(validate(r.structuredContent)).toBe(true);
    });
  });

  it("drinking-recommendations does not call a past-window index 'bottles behind'", async () => {
    // Past the window, CT adds a +100 penalty to the index, so "bottles behind
    // pace" would misread it. Fixture iWine 101's window ended in 2024.
    const text = textOf(await call("drinking-recommendations", {}));
    const block101 = text.split(/\n\d+\. /).find((b) => b.includes("Past listed window (2024)"))!;
    expect(block101).toContain("Pacing: CT drinkability index +1.20 (past the listed window; CT adds a growing penalty here)");
    expect(block101).not.toContain("bottles behind");
  });

  it("drinking-recommendations renders a 4-digit year for an Availability-only M/D/YYYY window", async () => {
    // iWine 201 has List-side BeginConsume/EndConsume; build an isolated cache
    // where only the Availability row carries the window.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-availonly-"));
    const prev = process.env.CT_CACHE_DIR;
    try {
      for (const [table, body] of Object.entries(FIXTURES)) {
        fs.writeFileSync(path.join(accountDir(dir), `${table}_latest.csv`), body, "utf-8");
      }
      fs.writeFileSync(
        path.join(accountDir(dir), "List_latest.csv"),
        csv(["iWine", "Wine", "Vintage", "Quantity", "Color"], [
          { iWine: "301", Wine: "Availability Only Red", Vintage: "2015", Quantity: "1", Color: "Red" },
        ]),
        "utf-8"
      );
      fs.writeFileSync(
        path.join(accountDir(dir), "Availability_latest.csv"),
        csv(["iWine", "BeginConsume", "EndConsume", "Source", "Available"], [
          { iWine: "301", BeginConsume: "1/1/2024", EndConsume: "12/31/2031", Source: "CellarTracker", Available: "-0.92" },
        ]),
        "utf-8"
      );
      process.env.CT_CACHE_DIR = dir;
      // Freeze the clock inside the 2024-2031 window so the Pacing wording is stable.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-07T12:00:00Z"));
      const res = await call("drinking-recommendations", {});
      const text = textOf(res);
      expect(text).toContain("Window: 2024-2031 (CellarTracker)");
      expect(text).not.toMatch(/Window: \d{1,2}-/);
      expect(text).toContain("Pacing: CT drinkability index -0.92 (ahead of CT's pace, or window not yet open)");
      const sc = res.structuredContent as { recommendations: { window: string; windowEnd: number | null }[] };
      expect(sc.recommendations[0].window).toBe("2024-2031");
      expect(sc.recommendations[0].windowEnd).toBe(2031);
    } finally {
      vi.useRealTimers();
      if (prev === undefined) delete process.env.CT_CACHE_DIR;
      else process.env.CT_CACHE_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("search-cellar and drinking-recommendations work without the Availability table", async () => {
    // Accounts without a CellarTracker subscription can't export Availability,
    // so the cache holds every other table and the tools fall back to List data.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-noavail-"));
    const prev = process.env.CT_CACHE_DIR;
    try {
      for (const [table, body] of Object.entries(FIXTURES)) {
        if (table === "Availability") continue;
        fs.writeFileSync(path.join(accountDir(dir), `${table}_latest.csv`), body, "utf-8");
      }
      fs.writeFileSync(path.join(accountDir(dir), "Availability_refused"), "");
      process.env.CT_CACHE_DIR = dir;

      const rec = await call("drinking-recommendations", {});
      expect(rec.isError).toBeFalsy();
      const recText = textOf(rec);
      expect(recText).toContain("Regression Chardonnay");
      expect(recText).toContain("active CellarTracker subscription");
      expect(recText).not.toContain("Pacing:"); // drinkability index comes only from Availability

      const found = await call("search-cellar", { query: "Barolo" });
      expect(found.isError).toBeFalsy();
      expect(textOf(found)).toContain("Barolo Gamma");
      expect(textOf(found)).toContain("active CellarTracker subscription");
    } finally {
      if (prev === undefined) delete process.env.CT_CACHE_DIR;
      else process.env.CT_CACHE_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("search-cellar adds no subscription note when Availability is cached", async () => {
    const text = textOf(await call("search-cellar", { query: "Barolo" }));
    expect(text).toContain("Barolo Gamma");
    expect(text).not.toContain("active CellarTracker subscription");
  });

  it("cellar-stats totals agree with the text headline", async () => {
    const r = await call("cellar-stats", {});
    const sc = r.structuredContent as { totalBottles: number; uniqueWines: number };
    expect(sc.totalBottles).toBe(15);
    expect(sc.uniqueWines).toBe(5);
    expect(textOf(r)).toContain("Total bottles:  15");
  });

  it("cellar-stats group_by=color carries a structured breakdown", async () => {
    const r = await call("cellar-stats", { group_by: "color" });
    const sc = r.structuredContent as { breakdown?: { dimension: string; rows: { key: string; bottles: number }[] } };
    expect(sc.breakdown?.dimension).toBe("color");
    const totalInBreakdown = sc.breakdown!.rows.reduce((s, row) => s + row.bottles, 0);
    expect(totalInBreakdown).toBe(15);
  });

  it("cellar-stats invalid group_by is flagged isError with the friendly text", async () => {
    const r = await call("cellar-stats", { group_by: "nonsense" });
    // isError lets a structured-output client see the rejection instead of a
    // success-shaped stats payload with the breakdown silently missing.
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Invalid group_by 'nonsense'");
  });

  it("purchase-history spend totals agree with the text", async () => {
    const r = await call("purchase-history", {});
    const sc = r.structuredContent as { totalSpent: number; bottleCount: number; byStore: unknown[] };
    expect(sc.totalSpent).toBe(330);
    expect(sc.bottleCount).toBe(9);
    expect(sc.byStore).toHaveLength(2);
  });

  it("recent-deliveries returns only delivered rows in the window", async () => {
    const r = await call("recent-deliveries", { date_from: "2026-01-01", date_to: "2026-12-31" });
    const sc = r.structuredContent as { total: number; rows: { store?: string }[] };
    expect(sc.total).toBe(1);
    expect(sc.rows[0].store).toBe("K&L");
  });

  it("incoming-orders returns pending rows", async () => {
    const r = await call("incoming-orders", {});
    const sc = r.structuredContent as { total: number; rows: unknown[] };
    expect(sc.total).toBe(2);
    expect(sc.rows).toHaveLength(2);
  });

  it("bottle-details state=all vs cellar agree with the text counts", async () => {
    const all = await call("bottle-details", { state: "all" });
    const scAll = all.structuredContent as { total: number; count: number; offset: number };
    expect(scAll.total).toBe(3);
    expect(scAll.count).toBe(3);
    expect(scAll.offset).toBe(0);

    const cellar = await call("bottle-details", { state: "cellar" });
    const scCellar = cellar.structuredContent as { total: number };
    expect(scCellar.total).toBe(2);
  });

  it("bottle-details paginates with max_results + offset and shows a next-page footer mid-set", async () => {
    const page1 = await call("bottle-details", { state: "all", max_results: 1, offset: 0 });
    const sc1 = page1.structuredContent as { total: number; offset: number; count: number };
    expect(sc1.total).toBe(3);
    expect(sc1.offset).toBe(0);
    expect(sc1.count).toBe(1);
    expect(textOf(page1)).toContain("(Showing 1-1 of 3. Pass offset=1 for the next page.)");

    const page2 = await call("bottle-details", { state: "all", max_results: 1, offset: 1 });
    expect(textOf(page2)).toContain("(Showing 2-2 of 3. Pass offset=2 for the next page.)");

    const page3 = await call("bottle-details", { state: "all", max_results: 1, offset: 2 });
    const sc3 = page3.structuredContent as { total: number; offset: number; count: number };
    expect(sc3.count).toBe(1);
    // Last page — nothing more to show, so no "next page" footer.
    expect(textOf(page3)).not.toMatch(/Pass offset=/);
  });

  it("bottle-details offset beyond the total returns a non-misleading message", async () => {
    const r = await call("bottle-details", { state: "all", offset: 10 });
    const sc = r.structuredContent as { total: number; offset: number; count: number; bottles: unknown[] };
    expect(sc.total).toBe(3);
    expect(sc.offset).toBe(10);
    expect(sc.count).toBe(0);
    const text = textOf(r);
    expect(text).toContain("offset 10");
    expect(text).not.toContain("No bottles found matching your criteria.");
  });

  it("bottle-details max_results=0 falls back to the default instead of returning an empty page", async () => {
    const r = await call("bottle-details", { state: "all", max_results: 0 });
    const sc = r.structuredContent as { total: number; count: number };
    expect(sc.total).toBe(3);
    expect(sc.count).toBe(3);
    expect(textOf(r)).not.toContain("Try a smaller offset");
  });

  it("get-wishlist counts only *Wishlist rows", async () => {
    const r = await call("get-wishlist", {});
    const sc = r.structuredContent as { count: number; wines: { wine: string; vintage: string }[] };
    expect(sc.count).toBe(2);
    // NV sentinel normalized in structured output
    expect(sc.wines.some((w) => w.vintage === "NV")).toBe(true);
  });

  it("consumption-history returns structured rows agreeing with the count", async () => {
    const r = await call("consumption-history", {});
    const sc = r.structuredContent as { total: number; count: number; rows: unknown[] };
    expect(sc.total).toBe(2);
    expect(sc.count).toBe(2);
    expect(sc.rows).toHaveLength(2);
  });

  it("consumption-history paginates with max_results + offset", async () => {
    const page1 = await call("consumption-history", { max_results: 1, offset: 0 });
    const sc1 = page1.structuredContent as { total: number; offset: number; count: number };
    expect(sc1.total).toBe(2);
    expect(sc1.offset).toBe(0);
    expect(sc1.count).toBe(1);
    expect(textOf(page1)).toContain("(Showing 1-1 of 2. Pass offset=1 for the next page.)");

    const page2 = await call("consumption-history", { max_results: 1, offset: 1 });
    const sc2 = page2.structuredContent as { total: number; offset: number; count: number };
    expect(sc2.offset).toBe(1);
    expect(sc2.count).toBe(1);
    expect(textOf(page2)).not.toMatch(/Pass offset=/);
  });

  it("consumption-history leaves unknown dates out of a date_to-only query", async () => {
    const file = path.join(accountDir(tmpDir), "Consumed_latest.csv");
    try {
      fs.writeFileSync(file, "iWine,Consumed,Wine\n1,3/31/2019,Old\n2,,Undated\n3,2/30/2026,Impossible\n");
      const r = await call("consumption-history", { date_to: "2020-12-31" });
      expect((r.structuredContent as { total: number }).total).toBe(1);
    } finally {
      fs.writeFileSync(file, FIXTURES.Consumed);
    }
  });

  it("says when the date order was assumed, in text and structured output", async () => {
    const saved = fs.mkdtempSync(path.join(os.tmpdir(), "ct-assumed-"));
    process.env.CT_CACHE_DIR = saved;
    try {
      const dates: Record<string, string> = {
        Purchase: "PurchaseDate,DeliveryDate,Delivered\n1,10/12/2026,10/12/2026,True",
        Pending: "PurchaseDate\n1,10/12/2026",
        Consumed: "Consumed\n1,5/11/2026",
        Notes: "TastingDate\n1,5/11/2026",
        Bottles: "BottleState,ConsumptionDate\n1,0,5/11/2026",
        Availability: "BeginConsume,EndConsume\n1,5/1/2025,6/1/2035",
      };
      for (const table of Object.keys(FIXTURES)) {
        fs.writeFileSync(path.join(accountDir(saved), `${table}_latest.csv`), `iWine,${dates[table] ?? "Wine\n1,Alpha"}\n`);
      }
      for (const tool of ["search-cellar", "drinking-recommendations", "purchase-history", "recent-deliveries", "incoming-orders", "bottle-details", "consumption-history", "tasting-notes"]) {
        const r = await call(tool, {});
        expect(r.isError, tool).toBeFalsy();
        expect(JSON.stringify(r.content), tool).toContain("read as month-first");
        expect((r.structuredContent as { dateNote?: string }).dateNote, tool).toContain("read as month-first");
      }
      const empty = await call("consumption-history", { date_from: "2026-10-01" });
      expect(JSON.stringify(empty.content)).toContain("read as month-first");
    } finally {
      process.env.CT_CACHE_DIR = tmpDir;
      fs.rmSync(saved, { recursive: true, force: true });
    }
    const settled = await call("consumption-history", {});
    expect((settled.structuredContent as { dateNote?: string }).dateNote).toBeUndefined();
  });

  it("rejects malformed date bounds instead of returning wrong results (#174)", async () => {
    for (const tool of ["purchase-history", "recent-deliveries", "consumption-history"]) {
      for (const field of ["date_from", "date_to"]) {
        for (const bad of ["2026-6-1", "01/06/2026", "June 2026", "2026-02-30", "2026-06-01T00:00:00Z"]) {
          const r = await call(tool, { [field]: bad });
          expect(r.isError, `${tool} ${field}=${bad}`).toBe(true);
          expect(JSON.stringify(r.content)).toContain("YYYY-MM-DD");
        }
        const ok = await call(tool, { [field]: "2024-02-29" });
        expect(ok.isError, `${tool} ${field}`).toBeFalsy();
      }
    }
  });

  it("recent-deliveries counts its default 30 days back from date_to", async () => {
    for (const args of [{ date_to: "2026-06-30" }, { date_from: "", date_to: "2026-06-30" }]) {
      const r = await call("recent-deliveries", args);
      expect(textOf(r)).toContain("Deliveries 2026-05-31 to 2026-06-30");
      expect((r.structuredContent as { total: number }).total).toBe(1);
    }
  });

  it.each([
    // Local date ahead of UTC (still the 19th there), then behind it (already the 20th).
    ["Australia/Sydney", "2026-12-19T21:00:00Z", "Deliveries 2026-11-20 to 2026-12-20"],
    ["America/New_York", "2026-12-20T01:00:00Z", "Deliveries 2026-11-19 to 2026-12-19"],
  ])("recent-deliveries ends its default window on the local date in %s (issue #176)", async (tz, now, header) => {
    const savedTz = process.env.TZ;
    process.env.TZ = tz;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
    const purchases = path.join(accountDir(tmpDir), "Purchase_latest.csv");
    try {
      fs.writeFileSync(
        purchases,
        csv(["iWine", "DeliveryDate", "Quantity", "Delivered", "Wine"], [
          { iWine: "1", DeliveryDate: "12/20/2026", Quantity: "1", Delivered: "true", Wine: "Delivered On The 20th" },
        ])
      );
      const r = await call("recent-deliveries");
      expect(textOf(r)).toContain(header);
      const sc = r.structuredContent as { total: number };
      expect(sc.total).toBe(header.endsWith("2026-12-20") ? 1 : 0);
    } finally {
      vi.useRealTimers();
      fs.writeFileSync(purchases, FIXTURES.Purchase);
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });

  it("treats an empty date bound as not given", async () => {
    for (const tool of ["purchase-history", "recent-deliveries", "consumption-history"]) {
      const none = await call(tool, {});
      const empty = await call(tool, { date_from: "", date_to: "" });
      expect(empty.structuredContent, tool).toEqual(none.structuredContent);
    }
    const open = await call("recent-deliveries", { date_from: "2026-01-01", date_to: "" });
    expect((open.structuredContent as { total: number }).total).toBeGreaterThan(0);
  });

  it("consumption-history offset beyond the total returns a non-misleading message", async () => {
    const r = await call("consumption-history", { offset: 10 });
    const sc = r.structuredContent as { total: number; offset: number; count: number };
    expect(sc.total).toBe(2);
    expect(sc.offset).toBe(10);
    expect(sc.count).toBe(0);
    const text = textOf(r);
    expect(text).toContain("offset 10");
    expect(text).not.toContain("No consumption records found matching your criteria.");
  });

  it("consumption-history max_results=0 falls back to the default instead of returning an empty page", async () => {
    const r = await call("consumption-history", { max_results: 0 });
    const sc = r.structuredContent as { total: number; count: number };
    expect(sc.total).toBe(2);
    expect(sc.count).toBe(2);
    expect(textOf(r)).not.toContain("Try a smaller offset");
  });

  it("tasting-notes returns structured rows agreeing with the count", async () => {
    const r = await call("tasting-notes", {});
    const sc = r.structuredContent as { total: number; count: number };
    expect(sc.total).toBe(2);
    expect(sc.count).toBe(2);
  });

  it("tasting-notes omits a 0.0 community score in text and structured output", async () => {
    const r = await call("tasting-notes", {});
    const text = textOf(r);
    expect(text).toContain("Community: 90");
    expect(text).not.toContain("0.0");
    const rows = (r.structuredContent as { rows: { wine: string; community?: string }[] }).rows;
    const beta = rows.find((x) => x.wine === "Domaine Beta");
    expect(beta).toBeDefined();
    expect(beta!.community).toBeUndefined();
    expect(rows.find((x) => x.wine === "Château Alpha")!.community).toBe("90");
  });

  it("tasting-notes paginates with max_results + offset", async () => {
    const page1 = await call("tasting-notes", { max_results: 1, offset: 0 });
    const sc1 = page1.structuredContent as { total: number; offset: number; count: number };
    expect(sc1.total).toBe(2);
    expect(sc1.offset).toBe(0);
    expect(sc1.count).toBe(1);
    expect(textOf(page1)).toContain("(Showing 1-1 of 2. Pass offset=1 for the next page.)");

    const page2 = await call("tasting-notes", { max_results: 1, offset: 1 });
    expect(textOf(page2)).not.toMatch(/Pass offset=/);
  });

  it("tasting-notes offset beyond the total returns a non-misleading message", async () => {
    const r = await call("tasting-notes", { offset: 10 });
    const sc = r.structuredContent as { total: number; offset: number; count: number };
    expect(sc.total).toBe(2);
    expect(sc.offset).toBe(10);
    expect(sc.count).toBe(0);
    const text = textOf(r);
    expect(text).toContain("offset 10");
    expect(text).not.toContain("No tasting notes found matching your criteria.");
  });

  it("tasting-notes max_results=0 falls back to the default instead of returning an empty page", async () => {
    const r = await call("tasting-notes", { max_results: 0 });
    const sc = r.structuredContent as { total: number; count: number };
    expect(sc.total).toBe(2);
    expect(sc.count).toBe(2);
    expect(textOf(r)).not.toContain("Try a smaller offset");
  });

  it("lists a cellartracker://tables/<Table> resource per table plus the cache-meta resource", async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri).sort();
    const expectedTableUris = Object.keys(FIXTURES).map((t) => `cellartracker://tables/${t}`).sort();
    for (const uri of expectedTableUris) expect(uris).toContain(uri);
    expect(uris).toContain("cellartracker://meta/cache");

    const listResource = resources.find((r) => r.uri === "cellartracker://tables/List");
    expect(listResource?.mimeType).toBe("text/csv");
  });

  it("reads cellartracker://tables/List as the raw cached CSV, byte-identical to the fixture", async () => {
    const content = resourceContentOf(await client.readResource({ uri: "cellartracker://tables/List" }));
    expect(content.mimeType).toBe("text/csv");
    expect(content.text).toBe(FIXTURES.List);
  });

  it("reads cellartracker://tables/Bottles as the raw cached CSV, byte-identical to the fixture", async () => {
    const content = resourceContentOf(await client.readResource({ uri: "cellartracker://tables/Bottles" }));
    expect(content.text).toBe(FIXTURES.Bottles);
  });

  it("reads cellartracker://meta/cache as JSON with per-table freshness + server version, without touching the network", async () => {
    const content = resourceContentOf(await client.readResource({ uri: "cellartracker://meta/cache" }));
    expect(content.mimeType).toBe("application/json");
    const body = JSON.parse(content.text ?? "{}") as {
      serverVersion: string;
      tables: Record<string, { lastModified: string | null }>;
    };
    expect(typeof body.serverVersion).toBe("string");
    expect(Object.keys(body.tables).sort()).toEqual(Object.keys(FIXTURES).sort());
    expect(new Date(body.tables.List.lastModified ?? "").toString()).not.toBe("Invalid Date");
  });
});

describe("MCP resources — error paths", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tmpDir: string;

  beforeAll(() => {
    for (const k of ["CT_CACHE_DIR", "CT_USERNAME", "CT_PASSWORD"]) savedEnv[k] = process.env[k];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-resources-err-"));
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("cellartracker://meta/cache reads with no credentials and an empty cache (all-null freshness), proving it never touches the network", async () => {
    delete process.env.CT_USERNAME;
    delete process.env.CT_PASSWORD;
    process.env.CT_CACHE_DIR = tmpDir;

    const server = createServer();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const content = resourceContentOf(await client.readResource({ uri: "cellartracker://meta/cache" }));
      const body = JSON.parse(content.text ?? "{}") as { tables: Record<string, { lastModified: string | null }> };
      expect(Object.values(body.tables).every((t) => t.lastModified === null)).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("cellartracker://tables/List rejects with a clear, actionable protocol error, not an opaque crash, on an auth failure", async () => {
    // Same sanctioned stubbed-fetch pattern as "refresh-data (stubbed fetch)" below —
    // never touch the real network or a real ~/.config/cellartracker-mcp/.env.
    process.env.CT_USERNAME = "test-user";
    process.env.CT_PASSWORD = "test-pass";
    process.env.CT_CACHE_DIR = tmpDir; // empty — forces ensureFresh to actually fetch
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<html>You are currently not logged into CellarTracker.</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      )
    );

    const server = createServer();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      await expect(client.readResource({ uri: "cellartracker://tables/List" })).rejects.toThrow(
        /authentication failed/i
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
      vi.unstubAllGlobals();
    }
  });
});

describe("structured output — refresh-data (stubbed fetch)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tmpDir: string;

  beforeAll(() => {
    for (const k of ["CT_CACHE_DIR", "CT_USERNAME", "CT_PASSWORD"]) savedEnv[k] = process.env[k];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-refresh-"));
    process.env.CT_CACHE_DIR = tmpDir;
    process.env.CT_USERNAME = "test-user";
    process.env.CT_PASSWORD = "test-pass";
    // exportAll fetches all 8 tables; return a valid (non-HTML) CSV for each.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response('"iWine","Wine"\n"1","Test Wine"\n', {
          status: 200,
          headers: { "content-type": "text/csv; charset=utf-8" },
        })
      )
    );
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns structured table stats for all 8 named tables", async () => {
    const server = createServer();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const r = await client.callTool({ name: "refresh-data", arguments: {} });
      const sc = r.structuredContent as {
        serverVersion: string;
        tables: { name: string; rows: number; description: string }[];
      };
      expect(new Set(sc.tables.map((t) => t.name))).toEqual(
        new Set(["List", "Notes", "Purchase", "Consumed", "Availability", "Tag", "Bottles", "Pending"])
      );
      // Each stubbed fetch returns a 1-row CSV, so every table reports rows: 1.
      expect(sc.tables.every((t) => t.rows === 1)).toBe(true);
      expect(sc.serverVersion).toBeTruthy();
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe("out-of-date data (issue #117)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let root: string;
  let client: Client;
  let server: ReturnType<typeof createServer>;
  /** How the stand-in CellarTracker answers each table. Default: HTTP 400, a failure with no retry. */
  let reply: (table: string) => Response | Promise<Response>;

  beforeEach(async () => {
    for (const k of ["CT_CACHE_DIR", "CT_USERNAME", "CT_PASSWORD", "CT_USE_SAVED_DATA"]) savedEnv[k] = process.env[k];
    delete process.env.CT_USE_SAVED_DATA;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-stale-"));
    process.env.CT_CACHE_DIR = root;
    process.env.CT_USERNAME = "test-user";
    process.env.CT_PASSWORD = "test-pass";
    const threeDaysAgo = Date.now() / 1000 - 72 * 3600;
    for (const [table, body] of Object.entries(FIXTURES)) {
      const file = path.join(accountDir(root), `${table}_latest.csv`);
      fs.writeFileSync(file, body);
      fs.utimesSync(file, threeDaysAgo, threeDaysAgo);
    }
    reply = () => new Response("no", { status: 400 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => reply(new URL(String(url)).searchParams.get("Table") ?? ""))
    );
    server = createServer();
    client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
  });

  afterEach(async () => {
    try {
      await Promise.all([client.close(), server.close()]);
    } finally {
      vi.unstubAllGlobals();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["search-cellar", {}, "List, Availability"],
    ["search-cellar", { query: "no such wine" }, "List, Availability"],
    ["drinking-recommendations", {}, "List, Availability"],
    ["cellar-stats", {}, "List"],
    ["purchase-history", {}, "Purchase"],
    ["recent-deliveries", {}, "Purchase"],
    ["incoming-orders", {}, "Pending"],
    ["bottle-details", {}, "Bottles"],
    ["get-wishlist", {}, "Tag"],
    ["consumption-history", {}, "Consumed"],
    ["tasting-notes", {}, "Notes"],
  ])("%s %o answers from saved data and says how old it is", async (name, args, tables) => {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError).toBeFalsy();
    const { staleNote } = r.structuredContent as { staleNote?: string };
    expect(staleNote).toContain(`3 days old (${tables})`);
    expect(staleNote).toContain("HTTP 400");
    expect(textOf(r)).toContain(staleNote);
  });

  it("returns an error instead when CT_USE_SAVED_DATA is off", async () => {
    process.env.CT_USE_SAVED_DATA = "false";
    const r = await client.callTool({ name: "consumption-history", arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/HTTP 400.*CT_USE_SAVED_DATA is off/);
  });

  it("doesn't blame the subscription when the Availability table just hasn't loaded", async () => {
    fs.rmSync(path.join(accountDir(root), "Availability_latest.csv"));
    const r = await client.callTool({ name: "drinking-recommendations", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain("could not be loaded yet");
    const { availabilityNote } = r.structuredContent as { availabilityNote?: string };
    expect(availabilityNote).toContain("could not be loaded yet");
    expect(textOf(r)).not.toContain("active CellarTracker subscription");
  });

  it("adds no note once the data is current", async () => {
    reply = (table) => new Response(FIXTURES[table], { status: 200 });
    const r = await client.callTool({ name: "search-cellar", arguments: {} });
    expect(r.structuredContent).not.toHaveProperty("staleNote");
    expect(textOf(r)).not.toContain("saved CellarTracker data");
  });

  it("puts the note beside a table read as a resource, leaving the CSV as it is", async () => {
    const { contents } = await client.readResource({ uri: "cellartracker://tables/List" });
    expect(contents).toHaveLength(2);
    expect(contents[0]).toMatchObject({ mimeType: "text/csv", text: FIXTURES.List });
    expect(contents[1]).toMatchObject({ mimeType: "text/plain", text: expect.stringContaining("3 days old (List)") });
  });

  it("reports staleness and the last error in cellartracker://meta/cache", async () => {
    await client.callTool({ name: "cellar-stats", arguments: {} });
    const content = resourceContentOf(await client.readResource({ uri: "cellartracker://meta/cache" }));
    const { tables } = JSON.parse(content.text ?? "{}");
    expect(tables.List).toEqual({
      lastModified: expect.any(String),
      stale: true,
      refreshing: false,
      lastError: expect.stringContaining("HTTP 400"),
    });
  });

  it("refresh-data reports a table that failed and keeps the ones that worked", async () => {
    reply = (table) =>
      table === "Notes" ? new Response("no", { status: 400 }) : new Response(FIXTURES[table], { status: 200 });
    const r = await client.callTool({ name: "refresh-data", arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Data partly refreshed");
    expect(textOf(r)).toMatch(/Notes\s+FAILED {2}\(.*HTTP 400\)/);
    const sc = r.structuredContent as { tables: { name: string }[]; failed: { name: string }[] };
    expect(sc.failed.map((f) => f.name)).toEqual(["Notes"]);
    expect(sc.tables).toHaveLength(7);
  });

  it("refresh-data doesn't claim a refresh time when nothing has arrived", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      reply = () => new Promise(() => {});
      const pending = client.callTool({ name: "refresh-data", arguments: {} });
      await vi.advanceTimersByTimeAsync(51_000);
      const r = await pending;
      expect(textOf(r)).toContain("No data refreshed yet");
      expect(textOf(r)).not.toMatch(/refreshed at/);
      expect(r.structuredContent).not.toHaveProperty("refreshedAt");
      expect((r.structuredContent as { stillDownloading: string[] }).stillDownloading).toHaveLength(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refresh-data gives one message when nothing could be refreshed", async () => {
    reply = () => new Response("", { status: 401 });
    const r = await client.callTool({ name: "refresh-data", arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(new AuthError().message);
  });

  it("clearing the cache drops a refresh in progress, so it can't bring the data back", async () => {
    const release: (() => void)[] = [];
    reply = (table) =>
      table === "List"
        ? new Response(FIXTURES.List, { status: 200 })
        : new Promise((resolve) => release.push(() => resolve(new Response(FIXTURES[table], { status: 200 }))));
    await client.callTool({ name: "cellar-stats", arguments: {} });
    expect(release.length).toBeGreaterThan(0); // other tables are still downloading
    fs.writeFileSync(path.join(accountDir(root), "Availability_refused"), "");

    clearUserData({ credentials: false, cache: true });
    release.forEach((done) => done());
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.readdirSync(accountDir(root))).toEqual([]);
  });
});

describe("switching accounts (issue #175)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let root: string;
  let client: Client;
  let server: ReturnType<typeof createServer>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    for (const k of ["CT_CACHE_DIR", "CT_USERNAME", "CT_PASSWORD"]) savedEnv[k] = process.env[k];
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-accounts-"));
    process.env.CT_CACHE_DIR = root;
    process.env.CT_PASSWORD = "test-pass";
    // An export left in the root by a version without per-account directories.
    for (const table of Object.keys(FIXTURES)) {
      fs.writeFileSync(path.join(root, `${table}_latest.csv`), "iWine,Wine\n1,Wine of nobody\n");
    }
    fetchMock = vi.fn(async (url: string | URL) => {
      const user = new URL(String(url)).searchParams.get("User");
      await new Promise((r) => setTimeout(r, 100)); // long enough for two exports to overlap
      return new Response(`iWine,Wine,Quantity\n1,Wine of ${user},1\n`, {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    server = createServer();
    client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
  });

  afterAll(async () => {
    try {
      await Promise.all([client.close(), server.close()]);
    } finally {
      vi.unstubAllGlobals();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const winesAs = async (username: string) => {
    process.env.CT_USERNAME = username;
    const r = await client.callTool({ name: "search-cellar", arguments: {} });
    return (r.structuredContent as { wines: { wine: string }[] }).wines.map((w) => w.wine);
  };

  it("answers each account from its own export, and keeps both cached", async () => {
    const tables = Object.keys(FIXTURES).length;
    expect(await winesAs("alice")).toEqual(["Wine of alice"]);
    expect(await winesAs("bob")).toEqual(["Wine of bob"]);
    expect(fetchMock).toHaveBeenCalledTimes(tables * 2);
    // Going back costs nothing: alice's export is still fresh.
    expect(await winesAs("alice")).toEqual(["Wine of alice"]);
    expect(fetchMock).toHaveBeenCalledTimes(tables * 2);
  });

  it("keeps two accounts apart when both refresh at once", async () => {
    const asked = (user: string) => fetchMock.mock.calls.some(([url]) => String(url).includes(`User=${user}`));
    const carol = winesAs("carol");
    // The username is read when the call is handled, so switch only once carol's export has started.
    await vi.waitFor(() => expect(asked("carol")).toBe(true));
    const dave = winesAs("dave");
    expect(await carol).toEqual(["Wine of carol"]);
    expect(await dave).toEqual(["Wine of dave"]);
  });

  it("reports cache freshness for the current account only", async () => {
    const freshness = async (username: string) => {
      process.env.CT_USERNAME = username;
      const content = resourceContentOf(await client.readResource({ uri: "cellartracker://meta/cache" }));
      const body = JSON.parse(content.text ?? "{}") as { tables: Record<string, { lastModified: string | null }> };
      return body.tables.List.lastModified;
    };
    await winesAs("alice");
    expect(await freshness("alice")).not.toBeNull();
    expect(await freshness("erin")).toBeNull();
  });

  it("does not write usernames into cache paths", () => {
    const names = fs.readdirSync(root, { recursive: true }).map(String);
    expect(names.some((n) => n.startsWith("account-"))).toBe(true);
    expect(names.filter((n) => /alice|bob|carol|dave|erin/.test(n))).toEqual([]);
  });
});

describe("structured output — local credential tools", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tmpDir: string;
  let client: Client;
  let server: ReturnType<typeof createServer>;

  beforeAll(async () => {
    for (const k of ["CT_CACHE_DIR", "CT_USERNAME", "CT_PASSWORD"]) savedEnv[k] = process.env[k];
    // Unset creds so setup-credentials/clear-user-data ARE registered.
    delete process.env.CT_USERNAME;
    delete process.env.CT_PASSWORD;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-clear-"));
    fs.writeFileSync(path.join(tmpDir, "List_latest.csv"), '"iWine"\n"1"\n', "utf-8");
    process.env.CT_CACHE_DIR = tmpDir;

    server = createServer();
    client = new Client({ name: "test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
  });

  afterAll(async () => {
    // Restore env + remove the temp dir even if close() rejects, so test creds
    // or the deleted-creds state can't leak into a later describe block.
    try {
      await Promise.all([client.close(), server.close()]);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("clear-user-data returns structured cache-removal status (cache only)", async () => {
    const r = await client.callTool({
      name: "clear-user-data",
      arguments: { clear_credentials: false, clear_cache: true },
    });
    const sc = r.structuredContent as { credentials: string; cacheFilesRemoved: number };
    expect(sc.credentials).toBe("not_found");
    expect(sc.cacheFilesRemoved).toBe(1);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "clear-user-data says so when files are left behind (issue #181)",
    async () => {
      const home = path.join(tmpDir, "home");
      vi.spyOn(os, "homedir").mockReturnValue(home);
      const configDir = getConfigDir();
      // Never go near the real login: stop if the home directory isn't the fake one.
      expect(configDir.startsWith(home)).toBe(true);
      const envPath = path.join(configDir, ".env");
      const csvPath = path.join(accountDir(tmpDir), "List_latest.csv");
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(envPath, "CT_USERNAME=placeholder\n");
      fs.writeFileSync(csvPath, "iWine\n1\n");
      fs.chmodSync(configDir, 0o500);
      fs.chmodSync(path.dirname(csvPath), 0o500);
      try {
        const r = await client.callTool({ name: "clear-user-data", arguments: {} });
        expect(r.isError).toBe(true);
        expect(textOf(r)).not.toMatch(/No credentials file found|No cached files found/);
        expect(textOf(r)).toContain("Your saved login may still be on this machine");
        expect(textOf(r)).toContain(envPath);
        expect(textOf(r)).toContain(csvPath);
        expect(r.structuredContent).toMatchObject({ credentials: "failed", notDeleted: [envPath, csvPath] });
      } finally {
        fs.chmodSync(configDir, 0o700);
        fs.chmodSync(path.dirname(csvPath), 0o700);
        vi.restoreAllMocks();
      }
    }
  );

  it("setup-credentials rejects malformed input via structured status", async () => {
    // Control-char and over-length inputs are rejected by pure local validation
    // — the handler returns BEFORE any network call or config-file write, so this
    // never touches the real ~/.config (getConfigDir has no sandbox override).
    // All four setup-credentials statuses share the same {status, envOverrideActive}
    // shape, so validating rejected_input proves the outputSchema wiring for the tool.
    const control = await client.callTool({
      name: "setup-credentials",
      arguments: { username: "bad\nuser", password: "pw" },
    });
    const scControl = control.structuredContent as { status: string; envOverrideActive: boolean };
    expect(scControl.status).toBe("rejected_input");
    expect(typeof scControl.envOverrideActive).toBe("boolean");

    const long = await client.callTool({
      name: "setup-credentials",
      arguments: { username: "u".repeat(300), password: "p" },
    });
    const scLong = long.structuredContent as { status: string };
    expect(scLong.status).toBe("rejected_input");
  });
});
