import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { getCacheDir } from "../config.js";

// The shipped entry point, spawned the way a client spawns it. The in-memory tests in
// server.test.ts can only speak the legacy protocol, so both eras are proven here.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const entry = path.join(root, "dist/index.js");

const MODERN = "2026-07-28";
const TOOLS = [
  "bottle-details", "cellar-stats", "clear-user-data", "consumption-history",
  "drinking-recommendations", "get-wishlist", "incoming-orders", "purchase-history",
  "recent-deliveries", "refresh-data", "search-cellar", "setup-credentials", "tasting-notes",
];
const DIALECT = "https://json-schema.org/draft/2020-12/schema";

let home: string;

/** Loaded before the server, so a test that needs data it lacks fails instead of calling CellarTracker. */
const OFFLINE = `--import=data:text/javascript,${encodeURIComponent(
  'globalThis.fetch = () => Promise.reject(new Error("network blocked in tests"));'
)}`;

/** A throwaway home, so a developer's saved login and cache are never read. */
function serverEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, CT_CACHE_DIR: home, NODE_OPTIONS: OFFLINE, ...extra,
  };
}

beforeAll(() => {
  execSync("npm run build", { cwd: root, stdio: "pipe" });
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ct-stdio-"));
  const prev = process.env.CT_CACHE_DIR;
  process.env.CT_CACHE_DIR = home;
  try {
    // A fresh copy of every table, so no call needs the network.
    const dir = getCacheDir("test-user");
    for (const table of ["List", "Notes", "Purchase", "Consumed", "Pending", "Bottles", "Tag", "Availability"]) {
      fs.writeFileSync(path.join(dir, `${table}_latest.csv`), "iWine,Wine,Vintage,Quantity\n");
    }
    fs.writeFileSync(path.join(dir, "List_latest.csv"), "iWine,Wine,Vintage,Quantity\n1,Test Wine,2018,3\n");
  } finally {
    if (prev === undefined) delete process.env.CT_CACHE_DIR;
    else process.env.CT_CACHE_DIR = prev;
  }
}, 60_000);

afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe.each([
  { era: "legacy", version: "2025-11-25", mode: "legacy" as const },
  // Pinned: the client never falls back to `initialize`, so connecting proves the era.
  { era: "modern", version: MODERN, mode: { pin: MODERN } },
])("SDK client over stdio, $era era", ({ era, version, mode }) => {
  let client: Client;

  async function connect(env: Record<string, string>): Promise<void> {
    client = new Client({ name: "test-client", version: "0.0.0" }, { versionNegotiation: { mode } });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" }));
  }

  afterEach(() => client.close());

  it("negotiates the era and lists all 13 tools with 2020-12 schemas", async () => {
    await connect(serverEnv());
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    expect(client.getServerVersion()?.name).toBe("cellartracker");

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    for (const tool of tools) {
      expect(tool.inputSchema.$schema, `${tool.name} inputSchema`).toBe(DIALECT);
      expect(tool.outputSchema?.$schema, `${tool.name} outputSchema`).toBe(DIALECT);
    }
  });

  it("answers a tool call and a resource read", async () => {
    await connect(serverEnv({ CT_USERNAME: "test-user", CT_PASSWORD: "test-pass" }));

    const result = await client.callTool({ name: "search-cellar", arguments: { query: "test" } });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Found 1 wine(s)") });
    expect(result.structuredContent).toMatchObject({ total: 1, wines: [{ wine: "Test Wine", vintage: "2018" }] });

    const { contents } = await client.readResource({ uri: "cellartracker://tables/List" });
    expect(contents[0]).toMatchObject({ mimeType: "text/csv", text: expect.stringContaining("Test Wine") });
  });
});

describe("raw messages over stdio", () => {
  /** Send one line per request, collect one response each, then close stdin and wait for exit. */
  async function exchange(requests: { method: string; params: object }[], preamble = "") {
    const child = spawn(process.execPath, [entry], { env: serverEnv(), stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    try {
      child.stdin.write(preamble);
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const responses = [];
      for (const [i, request] of requests.entries()) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...request }) + "\n");
        // Parsing every line proves stdout carries nothing but the protocol.
        responses.push(JSON.parse((await lines.next()).value));
      }
      child.stdin.end();
      return { responses, exitCode: await exited, stderr };
    } finally {
      child.kill();
    }
  }

  const initialize = {
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
  };
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };

  it("serves initialize, then exits cleanly when stdin closes", async () => {
    const { responses, exitCode, stderr } = await exchange([
      initialize,
      { method: "tools/list", params: {} },
    ]);
    expect(responses[0].result.protocolVersion).toBe("2025-11-25");
    expect(responses[1].result.tools).toHaveLength(TOOLS.length);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("cellartracker-mcp: server running on stdio\n");
  });

  it("serves server/discover, then tools/list with the per-request envelope", async () => {
    const { responses, exitCode } = await exchange([
      { method: "server/discover", params: { _meta } },
      { method: "tools/list", params: { _meta } },
    ]);
    expect(responses[0].result.supportedVersions).toContain(MODERN);
    expect(responses[1].result.tools).toHaveLength(TOOLS.length);
    expect(exitCode).toBe(0);
  });

  it("serves a stateless request with no discovery first", async () => {
    const { responses } = await exchange([{ method: "tools/list", params: { _meta } }]);
    // Only the 2026-07-28 revision sends resultType, so a legacy answer fails here.
    expect(responses[0].result.resultType).toBe("complete");
    expect(responses[0].result.tools).toHaveLength(TOOLS.length);
  });

  it("still serves a client that probes with server/discover and falls back to initialize", async () => {
    const { responses } = await exchange([
      { method: "server/discover", params: { _meta } },
      initialize,
      { method: "tools/list", params: {} },
    ]);
    expect(responses[1].result.protocolVersion).toBe("2025-11-25");
    expect(responses[2].result.tools).toHaveLength(TOOLS.length);
  });

  it("reports a malformed message on stderr without repeating its contents", async () => {
    const malformed = { jsonrpc: "1.0", id: 9, method: "tools/call", params: { arguments: { password: "do-not-log" } } };
    const { responses, stderr } = await exchange([initialize], JSON.stringify(malformed) + "\n");
    expect(responses[0].result.protocolVersion).toBe("2025-11-25");
    expect(stderr).toContain("cellartracker-mcp: error:");
    expect(stderr).not.toContain("do-not-log");
  });
});
