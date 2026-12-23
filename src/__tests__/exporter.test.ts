import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuthError,
  SubscriptionError,
  TABLES,
  dropRefreshes,
  exportTable,
  fetchTable,
  REFUSED,
  loadTables,
  parseCharset,
  refreshAll,
} from "../exporter.js";
import { loadDatedTable, loadTable } from "../query.js";

// No test may reach the real CellarTracker. A suite that needs replies stubs fetch,
// and vi.unstubAllGlobals() puts this back.
globalThis.fetch = async () => {
  throw new Error("Unstubbed fetch in a test");
};

describe("parseCharset", () => {
  it("returns windows-1252 when content-type is null", () => {
    expect(parseCharset(null)).toBe("windows-1252");
  });

  it("returns windows-1252 when content-type has no charset", () => {
    expect(parseCharset("text/csv")).toBe("windows-1252");
  });

  it("extracts utf-8 charset", () => {
    expect(parseCharset("text/csv; charset=utf-8")).toBe("utf-8");
  });

  it("extracts charset case-insensitively", () => {
    expect(parseCharset("text/csv; Charset=UTF-8")).toBe("UTF-8");
  });

  it("extracts windows-1252 charset explicitly", () => {
    expect(parseCharset("text/csv; charset=windows-1252")).toBe("windows-1252");
  });

  it("handles charset with extra parameters after it", () => {
    expect(parseCharset("text/csv; charset=utf-8; boundary=something")).toBe("utf-8");
  });

  it("returns windows-1252 for empty string", () => {
    expect(parseCharset("")).toBe("windows-1252");
  });

  it("returns unrecognized charset as-is (caller handles fallback)", () => {
    expect(parseCharset("text/csv; charset=x-bogus")).toBe("x-bogus");
  });
});

describe("TextDecoder fallback", () => {
  it("falls back to windows-1252 for unrecognized encoding", () => {
    // Simulates the fallback logic in fetchTable: if TextDecoder rejects
    // the encoding, we fall back to windows-1252
    const encoding = parseCharset("text/csv; charset=x-bogus");
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder(encoding);
    } catch {
      decoder = new TextDecoder("windows-1252");
    }
    expect(decoder.encoding).toBe("windows-1252");
  });

  it("accepts valid encoding from parseCharset", () => {
    const encoding = parseCharset("text/csv; charset=utf-8");
    const decoder = new TextDecoder(encoding);
    expect(decoder.encoding).toBe("utf-8");
  });
});

const TABLE_NAMES = Object.keys(TABLES);

/** Create a fresh temp cache dir; caller removes it. */
function makeCacheDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ct-cache-"));
}

/** Write a `_latest.csv` for every table with the given mtime (default: now). */
function seedFreshCache(cacheDir: string, mtimeMs = Date.now()): void {
  const seconds = mtimeMs / 1000;
  for (const name of TABLE_NAMES) {
    const p = path.join(cacheDir, `${name}_latest.csv`);
    fs.writeFileSync(p, "iWine,Wine\n123,Test\n", "utf-8");
    fs.utimesSync(p, seconds, seconds);
  }
}

/** Backdate one table's `_latest.csv` to `hoursAgo` old (simulates a stale table). */
function makeStale(cacheDir: string, table: string, hoursAgo = 30): void {
  const seconds = (Date.now() - hoursAgo * 3600 * 1000) / 1000;
  fs.utimesSync(path.join(cacheDir, `${table}_latest.csv`), seconds, seconds);
}

/** Mock global.fetch to return valid CSV; returns the spy for call counting. */
function stubFetchSuccess(): ReturnType<typeof vi.fn> {
  const mock = vi.fn(
    async () =>
      new Response("iWine,Wine\n123,Test\n", {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      })
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

/**
 * Register a fresh temp cache dir per test and always tear it down: unstub any
 * globals (e.g. a stubbed fetch) and remove the dir. Returns a getter for the
 * current dir. Single place to change the cleanup strategy for every suite below,
 * so a stubbed fetch can't leak into a later suite.
 */
function useTempCacheDir(): () => string {
  let cacheDir = "";
  beforeEach(() => {
    cacheDir = makeCacheDir();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  return () => cacheDir;
}

const LIST_PARAMS = TABLES.List.params;
const NOT_LOGGED_IN = "You are currently not logged into CellarTracker.";

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
function csvResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/csv; charset=utf-8" },
  });
}

describe("fetchTable error classification (issue #45)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("throws AuthError when the HTML contains the not-logged-in marker", async () => {
    const mock = vi.fn(async () =>
      htmlResponse(`<html><body>${NOT_LOGGED_IN}</body></html>`)
    );
    vi.stubGlobal("fetch", mock);

    await expect(
      fetchTable("u", "p", LIST_PARAMS, { baseDelayMs: 0 })
    ).rejects.toBeInstanceOf(AuthError);
    expect(mock).toHaveBeenCalledTimes(1); // never retried
  });

  it("throws a service error (not AuthError) for HTML without the marker", async () => {
    const mock = vi.fn(async () =>
      htmlResponse("<html><body>Down for scheduled maintenance.</body></html>")
    );
    vi.stubGlobal("fetch", mock);

    const err = await fetchTable("u", "p", LIST_PARAMS, { baseDelayMs: 0 }).catch((e) => e);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(err.name).toBe("ServiceError"); // distinct typed error, not auth
    expect(mock).toHaveBeenCalledTimes(1); // not retried
  });

  it("parses a CSV body normally", async () => {
    const mock = vi.fn(async () => csvResponse("iWine,Wine\r\n123,Test\r\n"));
    vi.stubGlobal("fetch", mock);

    const text = await fetchTable("u", "p", LIST_PARAMS, { baseDelayMs: 0 });
    expect(text).toBe("iWine,Wine\n123,Test\n"); // CRLF normalized
    expect(mock).toHaveBeenCalledTimes(1);
  });
});

describe("fetchTable retry with backoff (issue #47)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("retries a 5xx and succeeds on the second attempt", async () => {
    const mock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(csvResponse("iWine,Wine\n1,X\n"));
    vi.stubGlobal("fetch", mock);

    const text = await fetchTable("u", "p", LIST_PARAMS, { baseDelayMs: 0 });
    expect(text).toContain("iWine");
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("retries transient network errors then succeeds", async () => {
    const mock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(csvResponse("iWine,Wine\n1,X\n"));
    vi.stubGlobal("fetch", mock);

    const text = await fetchTable("u", "p", LIST_PARAMS, { baseDelayMs: 0 });
    expect(text).toContain("iWine");
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry an AuthError (exactly one attempt)", async () => {
    const mock = vi.fn(async () =>
      htmlResponse(`<html>${NOT_LOGGED_IN}</html>`)
    );
    vi.stubGlobal("fetch", mock);

    await expect(
      fetchTable("u", "p", LIST_PARAMS, { baseDelayMs: 0 })
    ).rejects.toBeInstanceOf(AuthError);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("does NOT retry a 4xx (exactly one attempt, not an AuthError)", async () => {
    const mock = vi.fn(async () => new Response("bad request", { status: 400 }));
    vi.stubGlobal("fetch", mock);

    const err = await fetchTable("u", "p", LIST_PARAMS, { baseDelayMs: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("fails after 3 attempts on persistent failure, with credentials absent from the message", async () => {
    const mock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", mock);

    const err = await fetchTable("myuser", "SECRET_PW", LIST_PARAMS, { baseDelayMs: 0 }).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect(mock).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    expect(err.message).not.toContain("SECRET_PW");
    expect(err.message).not.toContain("myuser");
  });
});

describe("fetchTable overall deadline (issue #112)", () => {
  // Node's AbortSignal.timeout runs on internal timers that vitest's fake timers
  // don't control. Swap it for an AbortController driven by the (faked) global
  // setTimeout, aborting with the same DOMException("TimeoutError") reason, so
  // the real 50s budget can be exercised in simulated time.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter factor exactly 1.0
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(
        () =>
          controller.abort(
            new DOMException("The operation was aborted due to timeout", "TimeoutError")
          ),
        ms
      );
      return controller.signal;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  type Step = { after: number; respond?: () => Response; reject?: () => unknown };

  /**
   * Stub fetch with one scripted step per call: settle `after` ms after the call
   * (a response or a rejection), or hang until the request's signal aborts when
   * the step has neither. Calls past the script hang too.
   */
  function scriptedFetch(steps: Step[]): ReturnType<typeof vi.fn> {
    let call = 0;
    const mock = vi.fn((_url: string, init: RequestInit) => {
      const step = steps[call++] ?? { after: Infinity };
      return new Promise<Response>((resolve, reject) => {
        const signal = init.signal!;
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (step.respond || step.reject) {
          timer = setTimeout(() => {
            if (step.respond) resolve(step.respond());
            else reject(step.reject!());
          }, step.after);
        }
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason);
        });
      });
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  /** Run fetchTable to completion in simulated time; returns result/error and elapsed ms. */
  async function run(user = "u", password = "p") {
    const start = Date.now();
    // Elapsed is taken when fetchTable settles, not after the clock is drained.
    const settled = fetchTable(user, password, TABLES.Consumed.params).then(
      (text) => ({ text, err: undefined as Error | undefined, elapsed: Date.now() - start }),
      (err: Error) => ({ text: undefined as string | undefined, err, elapsed: Date.now() - start })
    );
    await vi.advanceTimersByTimeAsync(120_000);
    return settled;
  }

  it("lets a slow first response (30s, past the old 25s cap) succeed on attempt 1", async () => {
    const mock = scriptedFetch([
      { after: 30_000, respond: () => csvResponse("iWine,Wine\n1,X\n") },
    ]);

    const { text, err } = await run();
    expect(err).toBeUndefined();
    expect(text).toContain("iWine");
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("gives a retry only the time remaining, and stops at the deadline", async () => {
    // Fast 503, ~1s backoff, then a hang: attempt 2 must be cut off at the
    // 50s deadline, with no third attempt (the old schedule made 3 attempts).
    const mock = scriptedFetch([
      { after: 100, respond: () => new Response("", { status: 503 }) },
    ]);

    const { err, elapsed } = await run();
    expect(err).toBeInstanceOf(Error);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(elapsed).toBe(50_000); // the retry ran exactly to the deadline
  });

  it("still retries with the remaining budget after a late network error", async () => {
    // Fails at 40s: 10s left, minus ~1s backoff, is still a useful retry.
    const mock = scriptedFetch([
      { after: 40_000, reject: () => new TypeError("fetch failed") },
    ]);

    const { err, elapsed } = await run();
    expect(err).toBeInstanceOf(Error);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(elapsed).toBe(50_000); // the retry ran exactly to the deadline
  });

  it("does not start a retry (or sleep) when too little time is left", async () => {
    // Fails at 47s: 3s left, not enough for a useful attempt.
    const mock = scriptedFetch([
      { after: 47_000, reject: () => new TypeError("fetch failed") },
    ]);

    const { err, elapsed } = await run();
    expect(err).toBeInstanceOf(Error);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(elapsed).toBe(47_000); // failed immediately, no backoff sleep
  });

  it("still retries fast 5xx failures and succeeds (503, 503, 200)", async () => {
    const mock = scriptedFetch([
      { after: 100, respond: () => new Response("", { status: 503 }) },
      { after: 100, respond: () => new Response("", { status: 503 }) },
      { after: 100, respond: () => csvResponse("iWine,Wine\n1,X\n") },
    ]);

    const { text, err } = await run();
    expect(err).toBeUndefined();
    expect(text).toContain("iWine");
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it("reports a timeout as 'TimeoutError after 50s', never DOMException or the URL", async () => {
    scriptedFetch([]); // every attempt hangs until aborted

    const { err, elapsed } = await run("myuser", "SECRET_PW");
    expect(elapsed).toBe(50_000);
    expect(err!.message).toContain("TimeoutError after 50s");
    expect(err!.message).toContain("'Consumed'");
    expect(err!.message).not.toContain("DOMException");
    expect(err!.message).not.toContain("xlquery");
    expect(err!.message).not.toContain("http");
    expect(err!.message).not.toContain("myuser");
    expect(err!.message).not.toContain("SECRET_PW");
  });
});

// CellarTracker answers HTTP 200 with this one-line page (served as text/plain)
// when the account's subscription doesn't cover an export table.
const SUBSCRIPTION_PAGE = "<html><body>This requires a CellarTracker Subscription.</body></html>";

/** Fetch stub: the subscription page for the given tables, valid CSV for the rest. */
function stubFetchSubscriptionGated(gated: string[]): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (url: string) => {
    const table = new URL(url).searchParams.get("Table") ?? "";
    const body = gated.includes(table) ? SUBSCRIPTION_PAGE : "iWine,Wine\n123,Test\n";
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/plain; Charset=ISO-8859-1" },
    });
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("subscription-only export tables", () => {
  const dir = useTempCacheDir();

  it("fetchTable throws SubscriptionError for the subscription page, without retrying or leaking credentials", async () => {
    const mock = stubFetchSubscriptionGated(["Availability"]);

    const err = await fetchTable("myuser", "SECRET_PW", TABLES.Availability.params, {
      baseDelayMs: 0,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SubscriptionError);
    expect(err).not.toBeInstanceOf(AuthError);
    expect(err.message).toContain("'Availability'");
    expect(err.message).toContain("subscription");
    expect(err.message).not.toContain("unexpected page");
    expect(err.message).not.toContain("myuser");
    expect(err.message).not.toContain("SECRET_PW");
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("only Availability is marked subscription-only", () => {
    expect(Object.keys(TABLES).filter((t) => TABLES[t].subscription)).toEqual(["Availability"]);
  });

  it("removes the old Availability_latest.csv on refusal but keeps its timestamped copies", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "Availability");
    const archived = path.join(dir(), "Availability_20260101_120000.csv");
    fs.writeFileSync(archived, "iWine,Wine\n1,Old\n", "utf-8");
    stubFetchSubscriptionGated(["Availability"]);

    const { paths, staleNote } = await loadTables("u", "p", dir(), ["List", "Availability"]);

    expect(paths).toEqual({ List: path.join(dir(), "List_latest.csv"), Availability: REFUSED });
    expect(staleNote).toBeNull();
    expect(fs.existsSync(path.join(dir(), "Availability_latest.csv"))).toBe(false);
    expect(fs.existsSync(archived)).toBe(true);
  });

  it("remembers the refusal for a day, then asks again and picks up a new subscription", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "Availability");
    stubFetchSubscriptionGated(["Availability"]);
    await loadTables("u", "p", dir(), ["List", "Availability"]);

    const mock = stubFetchSuccess();
    const again = await loadTables("u", "p", dir(), ["List", "Availability"]);
    expect(mock).not.toHaveBeenCalled();
    expect(again.paths.Availability).toBe(REFUSED);

    const twoDaysAgo = Date.now() / 1000 - 48 * 3600;
    fs.utimesSync(path.join(dir(), "Availability_refused"), twoDaysAgo, twoDaysAgo);
    const later = await loadTables("u", "p", dir(), ["List", "Availability"]);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(later.paths.Availability).toBe(path.join(dir(), "Availability_latest.csv"));
    expect(fs.existsSync(path.join(dir(), "Availability_refused"))).toBe(false);
  });

  it("still fails when a required table returns the subscription page", async () => {
    stubFetchSubscriptionGated(["List"]);
    await expect(loadTables("u", "p", dir(), ["List"])).rejects.toBeInstanceOf(SubscriptionError);
  });
});

/** A CellarTracker stand-in: each table answers after its own delay, or fails, or is refused. */
interface FakeTable {
  afterMs?: number;
  respond?: () => Response;
}

/**
 * Simulated time for the suites below. Node's AbortSignal.timeout runs on timers
 * that vitest can't fake, so it is rebuilt on the faked setTimeout.
 */
function useSimulatedTime(): void {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
  });
  afterEach(async () => {
    await vi.runAllTimersAsync(); // let background exports finish before the cache dir goes
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
}

const FRESH_CSV = "iWine,Wine\n456,Fresh\n";
const SAVED_CSV = "iWine,Wine\n123,Test\n"; // what seedFreshCache writes

function stubTables(tables: Record<string, FakeTable> = {}) {
  const mock = vi.fn(
    (url: string | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const { afterMs = 0, respond } = tables[tableOf(url)] ?? {};
        const timer = setTimeout(() => resolve(respond ? respond() : csvResponse(FRESH_CSV)), afterMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      })
  );
  vi.stubGlobal("fetch", mock);
  return { mock, requests: (table: string) => mock.mock.calls.filter(([url]) => tableOf(url) === table).length };
}

function tableOf(url: string | URL): string {
  return new URL(String(url)).searchParams.get("Table") ?? "";
}

const down = () => new Response("down", { status: 503 });
const rejected = () => new Response("no", { status: 400 }); // fails at once, with no retry
const read = (p: string) => fs.readFileSync(p, "utf-8");

/** Load tables as a tool call would. Resolves to the outcome and how long the call took in simulated ms. */
async function load(cacheDir: string, tables: string[], optional: string[] = [], useSaved = true) {
  const start = Date.now();
  let settled = false;
  const outcome = loadTables("someone", "hunter2", cacheDir, tables, optional, useSaved).then(
    (r) => ({ ...r, error: undefined as Error | undefined, ms: Date.now() - start }),
    (error: Error) => ({ paths: {} as Record<string, string>, staleNote: null, error, ms: Date.now() - start })
  );
  void outcome.then(() => (settled = true));
  while (!settled) await vi.advanceTimersByTimeAsync(100);
  return outcome;
}

describe("loadTables: which tables are refreshed (issues #43, #117)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();

  it("answers from the cache without a request when every table is fresh", async () => {
    seedFreshCache(dir());
    const { mock } = stubTables();
    const r = await load(dir(), ["List", "Notes"]);
    expect(mock).not.toHaveBeenCalled();
    expect(Object.keys(r.paths)).toEqual(["List", "Notes"]);
    expect(r.staleNote).toBeNull();
  });

  it("refreshes only the table that is out of date", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "Consumed");
    const { mock, requests } = stubTables();
    const r = await load(dir(), ["Consumed"]);
    expect(read(r.paths.Consumed)).toBe(FRESH_CSV);
    expect(r.staleNote).toBeNull();
    expect(requests("Consumed")).toBe(1);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("downloads every table on first run, because date order is settled across tables", async () => {
    const { mock } = stubTables();
    await load(dir(), ["Pending"]);
    expect(new Set(mock.mock.calls.map(([url]) => tableOf(url)))).toEqual(new Set(TABLE_NAMES));
  });

  it("downloads again when an older version saved a blank export", async () => {
    seedFreshCache(dir());
    fs.writeFileSync(path.join(dir(), "List_latest.csv"), "");
    stubTables();
    expect(read((await load(dir(), ["List"])).paths.List)).toBe(FRESH_CSV);
  });
});

describe("loadTables: calls in parallel share one download (issue #44)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();

  it("downloads each table once for parallel calls", async () => {
    const { mock } = stubTables({ List: { afterMs: 2_000 } });
    const [a, b] = await Promise.all([load(dir(), ["List"]), load(dir(), ["List", "Notes"])]);
    expect(a.error ?? b.error).toBeUndefined();
    expect(mock).toHaveBeenCalledTimes(TABLE_NAMES.length);
  });

  it("joins a download that an earlier call left running", async () => {
    const { requests } = stubTables({ Consumed: { afterMs: 30_000 } });
    await load(dir(), ["List"]);
    const r = await load(dir(), ["Consumed"]);
    expect(read(r.paths.Consumed)).toBe(FRESH_CSV);
    expect(requests("Consumed")).toBe(1);
  });

  it("fails every waiting call, then lets the next one try again", async () => {
    const { requests } = stubTables({ List: { respond: rejected } });
    const [a, b] = await Promise.all([load(dir(), ["List"]), load(dir(), ["List"])]);
    expect(a.error?.message).toMatch(/'List'.*HTTP 400/);
    expect(b.error?.message).toBe(a.error?.message);
    expect(requests("List")).toBe(1);

    stubTables();
    expect((await load(dir(), ["List"])).error).toBeUndefined();
  });

  it("keeps two accounts' downloads and failures apart", async () => {
    const other = makeCacheDir();
    try {
      seedFreshCache(dir());
      seedFreshCache(other);
      makeStale(dir(), "List");
      makeStale(other, "List");
      stubTables({ List: { respond: rejected } });
      expect((await load(dir(), ["List"])).staleNote).toContain("HTTP 400");

      const { requests } = stubTables();
      const r = await load(other, ["List"]);
      expect(requests("List")).toBe(1); // not held back by the first account's failure
      expect(r.paths.List).toBe(path.join(other, "List_latest.csv"));
      expect(r.staleNote).toBeNull();
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("loadTables: slow exports don't hold up tool calls (issue #117)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();

  it("first run: waits for the tables the tool reads, not for a slow one it doesn't", async () => {
    stubTables({ List: { afterMs: 2_500 }, Consumed: { afterMs: 24_000 } });
    const r = await load(dir(), ["List"], ["Availability"]);
    expect(read(r.paths.List)).toBe(FRESH_CSV);
    expect(r.ms).toBeLessThan(6_000);
  });

  it("first run: gives the other tables a moment, since they can settle this one's date order", async () => {
    stubTables({
      Pending: { afterMs: 1_000, respond: () => csvResponse("Wine,PurchaseDate\nA,10/12/2026\n") },
      Purchase: { afterMs: 3_000, respond: () => csvResponse("Wine,PurchaseDate\nB,31/3/2026\n") },
    });
    const r = await load(dir(), ["Pending"]);
    const { rows, dateNote } = loadDatedTable(r.paths.Pending);
    expect(rows[0].PurchaseDate).toBe("2026-12-10"); // day-first, as Purchase shows
    expect(dateNote).toBeNull();
  });

  it("first run: an unrelated table that fails doesn't fail the call", async () => {
    stubTables({ Consumed: { respond: down } });
    expect((await load(dir(), ["List"])).error).toBeUndefined();
  });

  it("first run: a table slower than any client allows arrives on a later call", async () => {
    const { requests } = stubTables({ Consumed: { afterMs: 70_000 } });
    const first = await load(dir(), ["Consumed"]);
    expect(first.error?.message).toMatch(/still preparing the 'Consumed' export.*try again/);
    expect(first.ms).toBeLessThan(55_000); // clients give up at about 60s

    await vi.advanceTimersByTimeAsync(20_000);
    const second = await load(dir(), ["Consumed"]);
    expect(read(second.paths.Consumed)).toBe(FRESH_CSV);
    expect(second.ms).toBeLessThan(1_000);
    expect(requests("Consumed")).toBe(1);
  });

  it("out-of-date data: uses the refresh when it finishes quickly", async () => {
    seedFreshCache(dir(), Date.now() - 30 * 3600_000);
    stubTables({ List: { afterMs: 2_500 } });
    const r = await load(dir(), ["List"]);
    expect(read(r.paths.List)).toBe(FRESH_CSV);
    expect(r.staleNote).toBeNull();
  });

  it("out-of-date data: answers from the saved copy, with a note, when the refresh is slow", async () => {
    seedFreshCache(dir(), Date.now() - 30 * 3600_000);
    stubTables({ Consumed: { afterMs: 24_000 } });
    const first = await load(dir(), ["Consumed"]);
    expect(first.ms).toBeLessThan(6_000);
    expect(read(first.paths.Consumed)).toBe(SAVED_CSV);
    expect(first.staleNote).toMatch(/30 hours old \(Consumed\).*refresh is running/);

    await vi.advanceTimersByTimeAsync(20_000);
    const second = await load(dir(), ["Consumed"]);
    expect(read(second.paths.Consumed)).toBe(FRESH_CSV);
    expect(second.staleNote).toBeNull();
  });

  it("out-of-date data: names only the tables this call read", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "Consumed", 40);
    stubTables({ Consumed: { afterMs: 24_000 } });
    expect((await load(dir(), ["List"])).staleNote).toBeNull();
    expect((await load(dir(), ["Consumed"])).staleNote).toContain("40 hours old (Consumed)");
  });
});

describe("loadTables: a saved copy over 2 days old (issue #117)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();
  beforeEach(() => {
    seedFreshCache(dir());
    makeStale(dir(), "Consumed", 72);
  });

  it("waits for a slow refresh, or short sessions would never update the table", async () => {
    stubTables({ Consumed: { afterMs: 24_000 } });
    const r = await load(dir(), ["Consumed"]);
    expect(read(r.paths.Consumed)).toBe(FRESH_CSV);
    expect(r.staleNote).toBeNull();
  });

  it("is still used, with a note, when the refresh takes longer than a client allows", async () => {
    stubTables({ Consumed: { afterMs: 70_000 } });
    const r = await load(dir(), ["Consumed"]);
    expect(read(r.paths.Consumed)).toBe(SAVED_CSV);
    expect(r.staleNote).toContain("3 days old (Consumed)");
    expect(r.ms).toBeLessThan(55_000);
  });
});

describe("loadTables: a second call during the first download (issue #117)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();

  it("still gives tables never downloaded a moment to settle the date order", async () => {
    stubTables({
      Pending: { afterMs: 1_000, respond: () => csvResponse("Wine,PurchaseDate\nA,10/12/2026\n") },
      Purchase: { afterMs: 8_000, respond: () => csvResponse("Wine,PurchaseDate\nB,31/3/2026\n") },
    });
    await load(dir(), ["List"]);
    const r = await load(dir(), ["Pending"]); // saved by now, but Purchase isn't
    expect(loadDatedTable(r.paths.Pending).rows[0].PurchaseDate).toBe("2026-12-10");
  });
});

describe("loadTables: optional tables (issue #117)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();

  it("waits for one never saved, or short sessions would never have it", async () => {
    seedFreshCache(dir());
    fs.rmSync(path.join(dir(), "Availability_latest.csv"));
    stubTables({ Availability: { afterMs: 12_000 } });
    const r = await load(dir(), ["List"], ["Availability"]);
    expect(read(r.paths.Availability)).toBe(FRESH_CSV);
  });

  it.each([
    ["can't be downloaded", { respond: down }],
    ["takes longer than a client allows", { afterMs: 70_000 }],
  ])("answers without one that %s", async (_label, availability) => {
    seedFreshCache(dir());
    fs.rmSync(path.join(dir(), "Availability_latest.csv"));
    stubTables({ Availability: availability });
    const r = await load(dir(), ["List"], ["Availability"]);
    expect(r.error).toBeUndefined();
    expect(r.ms).toBeLessThan(55_000);
    expect(read(r.paths.List)).toBe(SAVED_CSV);
    expect(r.paths).not.toHaveProperty("Availability"); // absent, which is not the same as refused
  });
});

describe("loadTables: a refresh that fails (issue #117)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();

  it("says so when a forced refresh is still running, or failed, even if the saved copy is recent", async () => {
    seedFreshCache(dir(), Date.now() - 2 * 3600_000);
    stubTables({ Consumed: { afterMs: 70_000, respond: rejected } });
    const refreshing = refreshAll("someone", "hunter2", dir());
    await vi.advanceTimersByTimeAsync(50_000);
    expect((await refreshing).find((o) => o.table === "Consumed")?.status).toBe("running");

    expect((await load(dir(), ["Consumed"])).staleNote).toMatch(/2 hours old \(Consumed\).*refresh is running/);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await load(dir(), ["Consumed"])).staleNote).toMatch(/2 hours old \(Consumed\).*HTTP 400/);
    expect((await load(dir(), ["List"])).staleNote).toBeNull();
  });

  it("doesn't join a download that is still using the old password", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "List");
    stubTables({ List: { afterMs: 20_000, respond: () => htmlResponse(`<html>${NOT_LOGGED_IN}</html>`) } });
    await load(dir(), ["List"]);
    dropRefreshes(); // what saving new credentials does

    stubTables();
    const r = await load(dir(), ["List"]);
    expect(read(r.paths.List)).toBe(FRESH_CSV);
    await vi.advanceTimersByTimeAsync(30_000); // the old download now fails
    expect((await load(dir(), ["List"])).staleNote).toBeNull();
  });

  it("sends no retry with a login that has been cleared or replaced", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "List");
    const { requests } = stubTables({ List: { afterMs: 10_000, respond: down } });
    await load(dir(), ["List"]);
    dropRefreshes();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requests("List")).toBe(1);
  });

  it("doesn't let a download from before a login change overwrite a newer one", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "Consumed");
    stubTables({ Consumed: { afterMs: 40_000, respond: () => csvResponse("iWine,Wine\n1,Earlier\n") } });
    await load(dir(), ["Consumed"]);
    dropRefreshes();
    stubTables();
    await load(dir(), ["Consumed"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read(path.join(dir(), "Consumed_latest.csv"))).toBe(FRESH_CSV);
  });

  it("retries a request on a dead connection soon enough for a later call to get the data", async () => {
    let requests = 0;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const isDead = ++requests <= TABLE_NAMES.length; // every first request hangs
      if (!isDead) return Promise.resolve(csvResponse(FRESH_CSV));
      return new Promise((_resolve, reject) =>
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason))
      );
    });
    expect((await load(dir(), ["List"])).error?.message).toContain("still preparing");
    const second = await load(dir(), ["List"]);
    expect(read(second.paths.List)).toBe(FRESH_CSV);
  });

  it("answers from the saved copy and says why, without credentials in the note", async () => {
    seedFreshCache(dir(), Date.now() - 30 * 3600_000);
    stubTables({ List: { respond: () => htmlResponse(`<html>${NOT_LOGGED_IN}</html>`) } });
    const r = await load(dir(), ["List"]);
    expect(read(r.paths.List)).toBe(SAVED_CSV);
    expect(r.staleNote).toMatch(/last refresh failed: CellarTracker authentication failed/);
    expect(r.staleNote).not.toMatch(/hunter2|someone|https?:/);
  });

  it("waits 5 minutes before trying again, so an outage doesn't cause a burst of logins", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "List");
    const { requests } = stubTables({ List: { respond: rejected } });
    for (let i = 0; i < 3; i++) await load(dir(), ["List"]);
    expect(requests("List")).toBe(1);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await load(dir(), ["List"]);
    expect(requests("List")).toBe(2);
  });

  it("tries again at once when there is no saved copy, or after new credentials are saved", async () => {
    const { requests } = stubTables({ List: { respond: rejected } });
    await load(dir(), ["List"]);
    await load(dir(), ["List"]);
    expect(requests("List")).toBe(2);

    seedFreshCache(dir());
    makeStale(dir(), "List");
    await load(dir(), ["List"]);
    expect(requests("List")).toBe(2); // held back
    dropRefreshes();
    await load(dir(), ["List"]);
    expect(requests("List")).toBe(3);
  });

  it("does not write data back after the cache is cleared", async () => {
    const { requests } = stubTables({ Consumed: { afterMs: 24_000 } });
    await load(dir(), ["List"]);
    for (const f of fs.readdirSync(dir())) fs.rmSync(path.join(dir(), f));
    dropRefreshes();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fs.readdirSync(dir())).toEqual([]);

    // The next call starts its own download instead of joining the dropped one.
    expect((await load(dir(), ["Consumed"])).error).toBeUndefined();
    expect(requests("Consumed")).toBe(2);
  });
});

describe("loadTables: with saved data turned off (CT_USE_SAVED_DATA)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();
  beforeEach(() => seedFreshCache(dir(), Date.now() - 30 * 3600_000));

  it("waits for the refresh instead of answering from the saved copy", async () => {
    stubTables({ Consumed: { afterMs: 24_000 } });
    const r = await load(dir(), ["Consumed"], [], false);
    expect(read(r.paths.Consumed)).toBe(FRESH_CSV);
    expect(r.staleNote).toBeNull();
    expect(r.ms).toBeGreaterThan(23_000);
  });

  it("still doesn't wait for tables the tool doesn't read", async () => {
    stubTables({ List: { afterMs: 2_500 }, Consumed: { afterMs: 24_000 } });
    expect((await load(dir(), ["List"], [], false)).ms).toBeLessThan(3_000);
  });

  it.each([
    ["too slow", { afterMs: 70_000 }, /still preparing the 'Consumed' export/],
    ["failing", { respond: rejected }, /HTTP 400/],
  ])("returns an error that names the setting when the refresh is %s", async (_label, consumed, reason) => {
    stubTables({ Consumed: consumed });
    const r = await load(dir(), ["Consumed"], [], false);
    expect(r.error?.message).toMatch(reason);
    expect(r.error?.message).toContain("CT_USE_SAVED_DATA is off");
    expect(r.ms).toBeLessThan(55_000);
  });

  it("answers from the cache as usual while it is under 24 hours old", async () => {
    seedFreshCache(dir());
    const { mock } = stubTables();
    expect(read((await load(dir(), ["Consumed"], [], false)).paths.Consumed)).toBe(SAVED_CSV);
    expect(mock).not.toHaveBeenCalled();
  });
});

describe("refreshAll (refresh-data)", () => {
  const dir = useTempCacheDir();
  useSimulatedTime();

  it("starts nothing new if the cache is cleared while it waits for an earlier download", async () => {
    seedFreshCache(dir());
    makeStale(dir(), "Consumed");
    const { requests } = stubTables({ Consumed: { afterMs: 24_000 } });
    await load(dir(), ["Consumed"]);
    const refreshing = refreshAll("someone", "hunter2", dir());
    await vi.advanceTimersByTimeAsync(1_000);

    for (const f of fs.readdirSync(dir())) fs.rmSync(path.join(dir(), f));
    dropRefreshes();
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await refreshing).find((o) => o.table === "Consumed")?.status).toBe("failed");
    expect(requests("Consumed")).toBe(1);
    expect(fs.readdirSync(dir())).toEqual([]);
  });

  async function refresh() {
    const start = Date.now();
    let ms = -1;
    const outcomes = refreshAll("someone", "hunter2", dir()).finally(() => (ms = Date.now() - start));
    while (ms < 0) await vi.advanceTimersByTimeAsync(100);
    return { ms, byTable: Object.fromEntries((await outcomes).map((o) => [o.table, o])) };
  }

  it("downloads every table even when the cache is fresh", async () => {
    seedFreshCache(dir());
    const { mock } = stubTables();
    const { byTable } = await refresh();
    expect(mock).toHaveBeenCalledTimes(TABLE_NAMES.length);
    expect(Object.values(byTable).every((o) => o.status === "refreshed")).toBe(true);
  });

  it("reports each table on its own: refreshed, still running, failed or refused", async () => {
    seedFreshCache(dir());
    stubTables({
      Consumed: { afterMs: 70_000 },
      Notes: { respond: () => csvResponse("") },
      Availability: { respond: () => htmlResponse(SUBSCRIPTION_PAGE) },
    });
    const { ms, byTable } = await refresh();
    expect(ms).toBeLessThan(55_000);
    expect(byTable.List.status).toBe("refreshed");
    expect(byTable.Consumed.status).toBe("running");
    expect(byTable.Availability.status).toBe("refused");
    expect(byTable.Notes).toMatchObject({ status: "failed" });
    expect(read(path.join(dir(), "Notes_latest.csv"))).toBe(SAVED_CSV);
  });

  it("downloads again rather than settling for one that began before it was asked", async () => {
    // A bottle added on the website just now would be missing from the earlier download.
    seedFreshCache(dir());
    makeStale(dir(), "List");
    const { requests } = stubTables({ List: { afterMs: 10_000 } });
    await load(dir(), ["List"]);
    const both = await Promise.all([refresh(), refresh()]);
    expect(both.every((r) => r.byTable.List.status === "refreshed")).toBe(true);
    expect(requests("List")).toBe(2); // the earlier one, then one shared by both refreshes
  });
});

describe("blank export replies (issue #184)", () => {
  const dir = useTempCacheDir();

  /** Answer every table with a one-row CSV, except those listed in `bodies`. */
  function stubBodies(bodies: Record<string, string>): ReturnType<typeof vi.fn> {
    const mock = vi.fn(async (url: string | URL) => {
      const table = new URL(String(url)).searchParams.get("Table") ?? "";
      return new Response(bodies[table] ?? "iWine,Wine\n456,New\n", {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      });
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  it.each([
    ["no body", ""],
    ["only whitespace", " \r\n\r\n"],
  ])("rejects a reply with %s, names the table, and leaks no credentials", async (_label, body) => {
    const mock = stubBodies({ List: body });
    const error = await fetchTable("someone", "hunter2", TABLES.List.params, { baseDelayMs: 0 }).catch(
      (e: Error) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/'List'.*empty reply/);
    expect((error as Error).message).not.toMatch(/hunter2|someone|https?:/);
    expect(mock).toHaveBeenCalledTimes(3); // a blank reply is retried like any other glitch
  });

  it("recovers when only the first reply is blank", async () => {
    const mock = vi
      .fn()
      .mockImplementationOnce(async () => new Response("", { status: 200 }))
      .mockImplementation(async () => new Response("iWine,Wine\n1,Test\n", { status: 200 }));
    vi.stubGlobal("fetch", mock);
    await expect(fetchTable("u", "p", TABLES.List.params, { baseDelayMs: 0 })).resolves.toContain("1,Test");
  });

  it("keeps the good export already on disk", async () => {
    seedFreshCache(dir());
    const latest = path.join(dir(), "List_latest.csv");
    const before = fs.readFileSync(latest, "utf-8");
    stubBodies({ List: "" });
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      queueMicrotask(fn); // skip the retry backoff
      return 0;
    }) as never);
    try {
      await expect(exportTable("u", "p", "List", dir())).rejects.toThrow(/empty reply/);
    } finally {
      vi.restoreAllMocks();
    }
    expect(fs.readFileSync(latest, "utf-8")).toBe(before);
  });

  it("accepts a table that really has no rows, which arrives as a header row", async () => {
    seedFreshCache(dir());
    // CellarTracker sends the header with no trailing newline.
    stubBodies({ Pending: "iWine,PurchaseDate,Wine" });
    const latest = await exportTable("u", "p", "Pending", dir());
    expect(latest).toBe(path.join(dir(), "Pending_latest.csv"));
    expect(fs.readFileSync(latest!, "utf-8")).toBe("iWine,PurchaseDate,Wine");
    expect(loadTable(latest!)).toEqual([]);
  });
});
