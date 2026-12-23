import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuthError,
  SubscriptionError,
  TABLES,
  ensureFresh,
  exportAll,
  exportTable,
  fetchTable,
  getCacheAge,
  parseCharset,
  skippedTables,
} from "../exporter.js";
import { loadTable } from "../query.js";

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
function makeStale(cacheDir: string, table: string, hoursAgo = 48): void {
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

describe("getCacheAge (issue #43 — oldest, not newest)", () => {
  const dir = useTempCacheDir();

  it("reports the age of the OLDEST _latest.csv, not the newest", () => {
    // Simulate a partial-failure refresh: 7 tables rewritten just now,
    // 1 table left stale at 48h old.
    seedFreshCache(dir(), Date.now());
    makeStale(dir(), TABLE_NAMES[0]);

    const ageMs = getCacheAge(dir());
    // Newest-based (old bug) would return ~0; oldest-based returns ~48h.
    expect(ageMs).not.toBeNull();
    expect(ageMs!).toBeGreaterThan(24 * 3600 * 1000);
  });

  it("returns a small age when every _latest.csv is fresh", () => {
    seedFreshCache(dir(), Date.now());
    const ageMs = getCacheAge(dir());
    expect(ageMs).not.toBeNull();
    expect(ageMs!).toBeLessThan(60 * 1000);
  });

  it("returns null for an empty cache dir", () => {
    expect(getCacheAge(dir())).toBeNull();
  });
});

describe("ensureFresh cache freshness (issue #43)", () => {
  const dir = useTempCacheDir();

  it("does NOT re-export when all 8 _latest.csv are fresh", async () => {
    seedFreshCache(dir(), Date.now());
    const mock = stubFetchSuccess();

    const paths = await ensureFresh("user", "pass", dir());

    expect(mock).not.toHaveBeenCalled();
    expect(Object.keys(paths).length).toBe(TABLE_NAMES.length);
  });

  it("re-exports when one _latest.csv is stale (partial-failure self-heal)", async () => {
    seedFreshCache(dir(), Date.now());
    makeStale(dir(), TABLE_NAMES[0]);
    const mock = stubFetchSuccess();

    await ensureFresh("user", "pass", dir());

    expect(mock).toHaveBeenCalledTimes(TABLE_NAMES.length);
  });
});

describe("ensureFresh in-flight dedup (issue #44)", () => {
  const dir = useTempCacheDir();

  it("collapses concurrent refreshes into exactly one set of fetches", async () => {
    const mock = stubFetchSuccess(); // empty cache → both callers want a refresh

    await Promise.all([
      ensureFresh("user", "pass", dir()),
      ensureFresh("user", "pass", dir()),
    ]);

    // Without dedup this would be 2 × 8 = 16.
    expect(mock).toHaveBeenCalledTimes(TABLE_NAMES.length);
  });

  it("rejects all waiters on failure, then a later call starts a fresh refresh", async () => {
    // Use a non-retryable failure (HTTP 400) so each table fails on its first
    // attempt — this isolates dedup behavior from fetchTable's retry (issue #47),
    // keeping the count at one attempt per table and the test fast.
    const mock = vi.fn(async () => new Response("bad request", { status: 400 }));
    vi.stubGlobal("fetch", mock);

    const p1 = ensureFresh("user", "pass", dir());
    const p2 = ensureFresh("user", "pass", dir());
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();

    // A single shared refresh was attempted (8 fetches), not two.
    expect(mock).toHaveBeenCalledTimes(TABLE_NAMES.length);

    // Slot cleared on failure — the next call must start a brand-new refresh.
    mock.mockClear();
    const success = stubFetchSuccess();
    await ensureFresh("user", "pass", dir());
    expect(success).toHaveBeenCalledTimes(TABLE_NAMES.length);
  });

  it("scopes the in-flight promise per cacheDir", async () => {
    const dirA = dir();
    const dirB = makeCacheDir();
    try {
      const mock = stubFetchSuccess();
      await Promise.all([
        ensureFresh("user", "pass", dirA),
        ensureFresh("user", "pass", dirB),
      ]);
      // Two distinct cache dirs → two independent refreshes → 2 × 8.
      expect(mock).toHaveBeenCalledTimes(TABLE_NAMES.length * 2);
    } finally {
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});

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

  it("exportAll skips a gated Availability table and still returns the other tables", async () => {
    stubFetchSubscriptionGated(["Availability"]);

    const paths = await exportAll("u", "p", dir());

    expect(Object.keys(paths).sort()).toEqual(TABLE_NAMES.filter((t) => t !== "Availability").sort());
    expect(skippedTables(paths)).toEqual(["Availability"]);
  });

  it("removes a stale Availability_latest.csv but keeps its timestamped copies", async () => {
    seedFreshCache(dir(), Date.now());
    makeStale(dir(), "Availability");
    const archived = path.join(dir(), "Availability_20260101_120000.csv");
    fs.writeFileSync(archived, "iWine,Wine\n1,Old\n", "utf-8");
    stubFetchSubscriptionGated(["Availability"]);

    await exportAll("u", "p", dir());

    expect(fs.existsSync(path.join(dir(), "Availability_latest.csv"))).toBe(false);
    expect(fs.existsSync(archived)).toBe(true);
  });

  it("ensureFresh does not re-export every call once Availability is skipped", async () => {
    stubFetchSubscriptionGated(["Availability"]);
    await ensureFresh("u", "p", dir()); // first refresh skips Availability

    const mock = stubFetchSuccess();
    const paths = await ensureFresh("u", "p", dir());

    expect(mock).not.toHaveBeenCalled();
    expect(paths.Availability).toBeUndefined();
    expect(paths.List).toBeDefined();
  });

  it("getCacheAge ignores a stale Availability_latest.csv", () => {
    seedFreshCache(dir(), Date.now());
    makeStale(dir(), "Availability");
    expect(getCacheAge(dir())!).toBeLessThan(60 * 1000);
  });

  it("still fails the refresh when a required table returns the subscription page", async () => {
    stubFetchSubscriptionGated(["List"]);

    await expect(exportAll("u", "p", dir())).rejects.toBeInstanceOf(SubscriptionError);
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
    expect(fs.readFileSync(latest, "utf-8")).toBe("iWine,PurchaseDate,Wine");
    expect(loadTable(latest)).toEqual([]);
  });
});
