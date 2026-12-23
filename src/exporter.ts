/**
 * CellarTracker CSV export and cache management.
 */

import fs from "node:fs";
import path from "node:path";

const BASE_URL = "https://www.cellartracker.com/xlquery.asp";

const AUTH_MESSAGE =
  "CellarTracker authentication failed. Verify your CT_USERNAME and CT_PASSWORD are correct.";

/** Extract charset from a Content-Type header value, defaulting to windows-1252. */
export function parseCharset(contentType: string | null): string {
  const match = contentType?.match(/charset=([^\s;]+)/i);
  return match?.[1] ?? "windows-1252";
}

/** Typed error for authentication failures — passes through the credential-stripping catch. */
export class AuthError extends Error {
  constructor() {
    super(AUTH_MESSAGE);
    this.name = "AuthError";
  }
}

/**
 * `subscription: true` marks a table CellarTracker only exports to paying
 * subscribers. For a free account it answers HTTP 200 with a one-line HTML
 * page instead of CSV; such a table is skipped rather than failing every
 * refresh, and tools fall back to the data in the other tables.
 */
export const TABLES: Record<
  string,
  { params: Record<string, string>; desc: string; subscription?: boolean }
> = {
  List: { params: { Table: "List", Location: "1" }, desc: "Current cellar inventory" },
  Notes: { params: { Table: "Notes" }, desc: "Tasting notes" },
  Purchase: { params: { Table: "Purchase" }, desc: "Purchase history" },
  Consumed: { params: { Table: "Consumed" }, desc: "Consumed wines" },
  Availability: {
    params: { Table: "Availability" },
    desc: "Drinking windows & pro scores",
    subscription: true,
  },
  Tag: { params: { Table: "Tag" }, desc: "Wishlists & custom lists" },
  Bottles: { params: { Table: "Bottles" }, desc: "Individual bottle records" },
  Pending: { params: { Table: "Pending" }, desc: "Pending/in-transit orders" },
};

/**
 * Exact marker CellarTracker embeds in the HTML it returns (HTTP 200) for a
 * not-logged-in session. Matching this — rather than "body looks like HTML" —
 * keeps maintenance/error pages from being misreported as bad credentials.
 * Same string the reference client (mathroule/cellartracker) keys on.
 */
const NOT_LOGGED_IN_MARKER = "You are currently not logged into CellarTracker.";

const SERVICE_MESSAGE =
  "CellarTracker returned an unexpected page. The service may be down; try again later.";

/** Typed error for a non-auth service problem (maintenance/error page or unexpected body). */
export class ServiceError extends Error {
  constructor() {
    super(SERVICE_MESSAGE);
    this.name = "ServiceError";
  }
}

/**
 * Exact text of the page CellarTracker returns (HTTP 200) when the account's
 * subscription does not cover the requested export table.
 */
const SUBSCRIPTION_MARKER = "This requires a CellarTracker Subscription.";

/** Typed error for an export table the account's CellarTracker subscription does not cover. */
export class SubscriptionError extends Error {
  readonly table: string;
  constructor(table: string) {
    super(
      `CellarTracker only exports the '${table}' table to accounts with an active ` +
        "CellarTracker subscription. Check the account's subscription status on cellartracker.com."
    );
    this.name = "SubscriptionError";
    this.table = table;
  }
}

/** True for tables CellarTracker exports only to subscribers. */
function isSubscriptionTable(tableName: string): boolean {
  return TABLES[tableName]?.subscription === true;
}

/** Internal marker for transient failures (network/timeout, blank body or HTTP 5xx) that are safe to retry. */
class RetryableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RetryableError";
  }
}

/**
 * One overall time budget per table fetch, shared by all attempts (issue #112).
 * Each attempt's timeout is whatever remains, so the first attempt can use the
 * whole budget: large accounts need 20s+ for a single export (e.g. Consumed).
 * 50s stays under the ~60s hard tool-call limit of clients where users can't
 * raise it, so our own error arrives before the client gives up (issue #47).
 */
const FETCH_DEADLINE_MS = 50_000;

/**
 * Time budget for a table export. No tool call waits this long (see
 * CALL_WAIT_MS): the export carries on in the background, so an account whose
 * table needs more than a client's ~60s limit still gets it (issue #117).
 */
const EXPORT_DEADLINE_MS = 180_000;

/**
 * The longest one attempt may take. A request on a dead connection never answers,
 * and later calls join it, so it must end early enough for a retry to fit. The
 * slowest export measured took 24s (#112).
 */
const MAX_ATTEMPT_MS = 90_000;
const MAX_ATTEMPTS = 3; // 1 initial + 2 retries

/**
 * No retry starts (and no backoff sleep happens) unless at least this much of
 * the budget would remain once the backoff ends. Even the smallest table takes
 * a few seconds on a large account (List measured ~2.5s in #112), so a shorter
 * attempt would almost surely time out and only delay the error.
 */
const MIN_ATTEMPT_MS = 5_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wrap a caught throwable as retryable, carrying only its error name (e.g.
 * "TimeoutError" for an AbortSignal.timeout abort, "TypeError" for a network
 * failure), never its message, which can contain the URL. The name is
 * accepted only if it is a plain identifier, so nothing else can slip through.
 */
function toRetryable(e: unknown): RetryableError {
  const name = e instanceof Error ? e.name : "";
  return new RetryableError(/^[A-Za-z]\w{0,39}$/.test(name) ? name : "Error");
}

/** Decode a response body using the Content-Type charset, falling back to windows-1252. */
function decodeBody(buffer: ArrayBuffer, contentType: string | null): string {
  const encoding = parseCharset(contentType);
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(encoding);
  } catch {
    // Fall back to windows-1252 if the server returns an unrecognized charset
    decoder = new TextDecoder("windows-1252");
  }
  return decoder.decode(buffer);
}

/**
 * A single fetch attempt. Classifies the outcome into typed errors:
 * - AuthError: 401/403, or an HTML body carrying the not-logged-in marker.
 * - SubscriptionError: an HTML body carrying the subscription-required marker.
 * - ServiceError: any other HTML body (maintenance/error page) on a 2xx.
 * - RetryableError: network/timeout failure, body-read failure, blank body, or HTTP 5xx.
 * - plain Error("HTTP <status>"): other 4xx (non-retryable, non-auth).
 * Never includes the request URL (which carries the password) in any message.
 */
async function fetchTableOnce(
  url: string,
  table: string,
  timeoutMs: number
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (e) {
    // fetch() itself failed (DNS, connection reset, timeout, redirect error).
    // Transient — retry. Carry only the class name, never the message/URL.
    throw toRetryable(e);
  }

  if (response.status === 401 || response.status === 403) {
    throw new AuthError();
  }
  if (response.status >= 500) {
    throw new RetryableError(`HTTP ${response.status}`);
  }
  if (!response.ok) {
    // Other 4xx — not auth, not retryable. Status only, no credentials.
    throw new Error(`HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type");
  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (e) {
    throw toRetryable(e);
  }
  const text = decodeBody(buffer, contentType);

  // A table with no rows still arrives as its header row, so a blank body is a
  // failed reply. Saving it would replace good data with an empty table (#184).
  if (!text.trim()) {
    throw new RetryableError("empty reply");
  }

  // CellarTracker returns HTML (not CSV) both for a not-logged-in session
  // (HTTP 200) and for maintenance/error pages. Only the marker means auth.
  if (text.trimStart().startsWith("<")) {
    if (text.includes(NOT_LOGGED_IN_MARKER)) {
      throw new AuthError();
    }
    if (text.includes(SUBSCRIPTION_MARKER)) {
      throw new SubscriptionError(table);
    }
    throw new ServiceError();
  }

  return text.replace(/\r\n/g, "\n");
}

/**
 * Fetch a single table from CellarTracker as CSV text, retrying transient
 * failures. Retries network errors, blank replies and HTTP 5xx (2 retries, jittered
 * exponential backoff ~1s then ~3s); never retries AuthError, SubscriptionError,
 * ServiceError, or 4xx. All
 * attempts share one budget; a retry starts only if at least MIN_ATTEMPT_MS
 * would remain after its backoff. Decodes using the charset from the
 * Content-Type header, falling back to windows-1252.
 *
 * `opts.baseDelayMs` (default 1000) sets the backoff base; tests pass 0.
 * `opts.deadlineMs` (default FETCH_DEADLINE_MS) sets the budget. No retry starts
 * once `opts.isDropped` returns true.
 */
export async function fetchTable(
  user: string,
  password: string,
  extraParams: Record<string, string>,
  opts: { baseDelayMs?: number; deadlineMs?: number; isDropped?: () => boolean } = {}
): Promise<string> {
  const params = new URLSearchParams({
    User: user,
    Password: password,
    Format: "csv",
    ...extraParams,
  });
  const url = `${BASE_URL}?${params.toString()}`;
  const table = extraParams.Table ?? "unknown";
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  // Monotonic clock: a wall-clock (Date.now) jump mid-fetch must not stretch
  // or collapse the budget.
  const start = performance.now();
  const deadline = start + (opts.deadlineMs ?? FETCH_DEADLINE_MS);

  for (let attempt = 1; ; attempt++) {
    try {
      // An attempt gets the rest of the budget, up to MAX_ATTEMPT_MS. Retries only
      // ever start with at least MIN_ATTEMPT_MS left, so the timeout is always
      // positive. Floored because AbortSignal.timeout rejects non-integer delays.
      const timeoutMs = Math.min(Math.floor(deadline - performance.now()), MAX_ATTEMPT_MS);
      return await fetchTableOnce(url, table, timeoutMs);
    } catch (e) {
      // Auth/service failures are definitive — surface their clean messages as-is.
      if (e instanceof AuthError || e instanceof SubscriptionError || e instanceof ServiceError) {
        throw e;
      }
      if (!(e instanceof RetryableError)) {
        // Non-retryable (4xx): status only, never the URL or credentials.
        const detail = e instanceof Error ? e.message : "unknown error";
        throw new Error(`Failed to fetch table '${table}' from CellarTracker: ${detail}`);
      }
      // Retry transient failures with jittered exponential backoff, but only if
      // a useful attempt still fits before the deadline after sleeping.
      const delay =
        baseDelayMs * Math.pow(3, attempt - 1) * (0.85 + Math.random() * 0.3);
      if (attempt < MAX_ATTEMPTS && deadline - performance.now() - delay >= MIN_ATTEMPT_MS) {
        await sleep(delay);
        if (!opts.isDropped?.()) continue;
      }
      // Out of attempts or time. The message is a status or error name only,
      // never the URL, so the password in its query string cannot leak.
      const elapsedS = Math.round((performance.now() - start) / 1000);
      const attempts = attempt === 1 ? "1 attempt" : `${attempt} attempts`;
      throw new Error(
        `Failed to fetch table '${table}' from CellarTracker after ${attempts}: ` +
          `${e.message} after ${elapsedS}s`
      );
    }
  }
}

/** Save CSV text with timestamp and update _latest copy. */
function saveCsv(csvText: string, tableName: string, cacheDir: string): string {
  const now = new Date();
  const timestamp =
    now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, "0") +
    String(now.getDate()).padStart(2, "0") +
    "_" +
    String(now.getHours()).padStart(2, "0") +
    String(now.getMinutes()).padStart(2, "0") +
    String(now.getSeconds()).padStart(2, "0");

  const timestamped = path.join(cacheDir, `${tableName}_${timestamp}.csv`);
  const latest = path.join(cacheDir, `${tableName}_latest.csv`);

  fs.writeFileSync(timestamped, csvText, "utf-8");
  fs.chmodSync(timestamped, 0o600);
  // copyFileSync preserves no metadata — explicitly set permissions
  fs.copyFileSync(timestamped, latest);
  fs.chmodSync(latest, 0o600);
  return latest;
}

/** Remove old timestamped CSVs, keeping the most recent `keep` files. */
function cleanupOld(tableName: string, cacheDir: string, keep = 10): void {
  const pattern = `${tableName}_2`; // Matches timestamped files (start with year)
  let files: string[];
  try {
    files = fs
      .readdirSync(cacheDir)
      .filter((f) => f.startsWith(pattern) && f.endsWith(".csv"))
      .sort()
      .reverse();
  } catch {
    return;
  }
  for (const f of files.slice(keep)) {
    try {
      fs.unlinkSync(path.join(cacheDir, f));
    } catch {
      // Ignore removal errors
    }
  }
}

const latestPath = (cacheDir: string, table: string): string =>
  path.join(cacheDir, `${table}_latest.csv`);

/**
 * Marks a subscription table CellarTracker refused to export, dated like an
 * export. It is kept on disk so that a new process doesn't have to ask again.
 */
const refusedPath = (cacheDir: string, table: string): string =>
  path.join(cacheDir, `${table}_refused`);

/**
 * Export a single table from CellarTracker and save it to the cache. Returns its
 * path, or null for a subscription table the account can't export. In that case
 * the old `_latest.csv` is removed, so tools never present old scores and windows
 * as current; its timestamped copies are kept. Any other failure rejects and
 * leaves the cache alone.
 */
export async function exportTable(
  username: string,
  password: string,
  tableName: string,
  cacheDir: string
): Promise<string | null> {
  if (!(tableName in TABLES)) {
    throw new Error(
      `Unknown table '${tableName}'. Valid: ${Object.keys(TABLES).join(", ")}`
    );
  }

  const startedIn = dropCount;
  let csvText: string | null;
  try {
    csvText = await fetchTable(username, password, TABLES[tableName].params, {
      deadlineMs: EXPORT_DEADLINE_MS,
      isDropped: () => startedIn !== dropCount,
    });
  } catch (e) {
    if (!(e instanceof SubscriptionError && isSubscriptionTable(tableName))) throw e;
    csvText = null;
  }
  // No await below this line: the check and the writes happen in one step.
  if (startedIn !== dropCount) throw new DroppedError(tableName);
  if (csvText === null) {
    fs.writeFileSync(refusedPath(cacheDir, tableName), "", { mode: 0o600 });
    fs.rmSync(latestPath(cacheDir, tableName), { force: true });
    return null;
  }
  const saved = saveCsv(csvText, tableName, cacheDir);
  fs.rmSync(refusedPath(cacheDir, tableName), { force: true });
  cleanupOld(tableName, cacheDir);
  return saved;
}

// --- Cache freshness and background refresh (issue #117) ---------------------

/** A table older than this is refreshed the next time any tool is used. */
const MAX_AGE_MS = 24 * 3600 * 1000;

/**
 * The longest a tool call waits for a table it has no saved copy of. Under the
 * ~60s hard limit of clients where users can't raise it.
 */
const CALL_WAIT_MS = 50_000;

/**
 * How long a tool call waits for a refresh when it has a saved copy to fall back
 * on. Most exports finish within it, so most answers are current. With no wait,
 * the first answer after a break would always be old.
 */
const STALE_WAIT_MS = 5_000;

/**
 * A saved copy older than this gets the full CALL_WAIT_MS before it is used. A
 * client that ends its session right after the answer also ends the background
 * refresh, so with only the short wait a slow table would never be updated.
 */
const OVERDUE_MS = 48 * 3600 * 1000;

/** After a failed refresh, how long calls that can do without it leave it alone. */
const RETRY_AFTER_MS = 5 * 60_000;

/**
 * Exports in progress, keyed by table and cache dir, so that parallel tool calls
 * share one download per table and account (issue #44). They never reject: with
 * no caller left to catch it, a rejection would end the process. The error, if
 * any, is the resolved value.
 */
const running = new Map<string, Promise<Error | null>>();

/** Why each table's latest refresh failed. Removed when a refresh succeeds. */
const failures = new Map<string, { error: Error; at: number }>();

/** Counts calls to `dropRefreshes()`, so an export that began before one doesn't save after it. */
let dropCount = 0;

/** A refresh given up because of `dropRefreshes()`. */
class DroppedError extends Error {
  constructor(table: string) {
    super(`The '${table}' download was dropped because the saved login or cached data changed. Try again.`);
    this.name = "DroppedError";
  }
}

const jobKey = (cacheDir: string, table: string): string => path.join(cacheDir, table);

/**
 * Drop refreshes in progress and forget past failures. Called when the login or
 * the cache changes: nothing that began before then may save its data, be joined
 * by a later call, or hold back the next attempt.
 */
export function dropRefreshes(): void {
  dropCount++;
  running.clear();
  failures.clear();
}

/**
 * Export one table, or join the export already in progress. Must stay
 * synchronous up to `running.set()`: an `await` before it would let two callers
 * both miss the map and download twice.
 */
function refreshTable(
  username: string,
  password: string,
  table: string,
  cacheDir: string
): Promise<Error | null> {
  const key = jobKey(cacheDir, table);
  const existing = running.get(key);
  if (existing) return existing;

  const job: Promise<Error | null> = exportTable(username, password, table, cacheDir).then(
    () => null,
    (e: unknown) => (e instanceof Error ? e : new Error(`Could not refresh the '${table}' table.`))
  );
  running.set(key, job);
  void job.then((error) => {
    if (running.get(key) !== job) return; // dropped
    running.delete(key);
    if (error) failures.set(key, { error, at: Date.now() });
    else failures.delete(key);
  });
  return job;
}

/** What the cache knows about a table. `path` is null when CellarTracker refused to export it. */
interface CachedTable {
  path: string | null;
  checkedAt: number;
}

/** The cached state of a table, or null when it was never exported. */
function cachedTable(cacheDir: string, table: string): CachedTable | null {
  const latest = latestPath(cacheDir, table);
  const saved = fs.statSync(latest, { throwIfNoEntry: false });
  // Versions before #184 could save a blank reply. That file holds no data.
  if (saved && saved.size > 0) return { path: latest, checkedAt: saved.mtimeMs };
  if (!isSubscriptionTable(table)) return null;
  const refused = fs.statSync(refusedPath(cacheDir, table), { throwIfNoEntry: false });
  return refused ? { path: null, checkedAt: refused.mtimeMs } : null;
}

const isStale = (cached: CachedTable): boolean => Date.now() - cached.checkedAt > MAX_AGE_MS;

/** Wait for the exports to finish, or for `ms` to pass, whichever comes first. */
async function settledWithin(jobs: Promise<unknown>[], ms: number): Promise<void> {
  if (jobs.length === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.all(jobs), timeout]);
  clearTimeout(timer);
}

/**
 * The path `loadTables()` gives a table CellarTracker refused to export for lack
 * of a subscription. An optional table with no path at all could not be loaded
 * this time.
 */
export const REFUSED = "";

/**
 * Get the tables a tool reads, without tying the call to how long CellarTracker
 * takes to export them.
 *
 * Every out-of-date table is refreshed, but the call waits only for its own: up
 * to STALE_WAIT_MS for one with a saved copy, up to CALL_WAIT_MS for one
 * without, or whose copy is over OVERDUE_MS old. An export that takes longer carries on for the next call. The other
 * tables are refreshed too because `resolveDateOrder()` settles a small table's
 * date order from its siblings. One that was never downloaded gets STALE_WAIT_MS
 * to arrive, whichever tool asks.
 *
 * Returns table name → path (see REFUSED), and a note for the reader when a saved
 * copy may be behind. Throws when a table has no saved copy and could not be
 * exported in time, unless it is in `optional`: then it is left out.
 *
 * With `useSaved` false, an out-of-date copy counts as no copy at all.
 */
export async function loadTables(
  username: string,
  password: string,
  cacheDir: string,
  required: string[],
  optional: string[] = [],
  useSaved = true
): Promise<{ paths: Record<string, string>; staleNote: string | null }> {
  const usableCopy = (table: string): CachedTable | null => {
    const cached = cachedTable(cacheDir, table);
    return cached && (useSaved || !isStale(cached)) ? cached : null;
  };
  const wanted = [...required, ...optional];
  const fullWait: Promise<unknown>[] = [];
  const shortWait: Promise<unknown>[] = [];
  for (const table of Object.keys(TABLES)) {
    const key = jobKey(cacheDir, table);
    const cached = cachedTable(cacheDir, table);
    const mustHave = required.includes(table) && !usableCopy(table);
    const failure = failures.get(key);
    const coolingDown = failure !== undefined && Date.now() - failure.at < RETRY_AFTER_MS;
    if ((!cached || isStale(cached)) && (mustHave || !coolingDown)) {
      void refreshTable(username, password, table, cacheDir);
    }
    // Also set when refresh-data started it, even if the saved copy is recent.
    const job = running.get(key);
    if (!job) continue;
    const overdue = cached !== null && Date.now() - cached.checkedAt > OVERDUE_MS;
    if (mustHave || (wanted.includes(table) && (overdue || !useSaved))) fullWait.push(job);
    else if (!cached || wanted.includes(table)) shortWait.push(job);
  }
  await Promise.all([settledWithin(fullWait, CALL_WAIT_MS), settledWithin(shortWait, STALE_WAIT_MS)]);

  const paths: Record<string, string> = {};
  const behind: { table: string; checkedAt: number }[] = [];
  for (const table of wanted) {
    const key = jobKey(cacheDir, table);
    const cached = usableCopy(table);
    if (!cached) {
      if (optional.includes(table)) continue;
      const unused = cachedTable(cacheDir, table)
        ? " The saved copy is out of date and was not used, because CT_USE_SAVED_DATA is off."
        : "";
      if (running.has(key)) {
        throw new Error(
          `CellarTracker is still preparing the '${table}' export. It is downloading in the ` +
            `background: try again in about a minute.${unused}`
        );
      }
      const error = failures.get(key)?.error ?? new Error(`The '${table}' table is not available. Try again.`);
      throw unused ? new Error(asSentence(error.message) + unused) : error;
    }
    paths[table] = cached.path ?? REFUSED;
    // A failure is removed on success, so one on record is newer than the copy.
    const mayBeBehind = isStale(cached) || running.has(key) || failures.has(key);
    if (cached.path && mayBeBehind) behind.push({ table, checkedAt: cached.checkedAt });
  }
  return { paths, staleNote: staleNote(cacheDir, behind) };
}

const asSentence = (message: string): string => message.replace(/\.?$/, ".");

function describeAge(ms: number): string {
  const hours = Math.floor(ms / 3600_000);
  if (hours < 1) return "less than an hour";
  if (hours < 48) return hours === 1 ? "1 hour" : `${hours} hours`;
  return `${Math.floor(hours / 24)} days`;
}

/** Say how old saved copies are that may be behind, and what is being done about it. */
function staleNote(cacheDir: string, behind: { table: string; checkedAt: number }[]): string | null {
  if (behind.length === 0) return null;
  const age = describeAge(Date.now() - Math.min(...behind.map((t) => t.checkedAt)));
  const names = behind.map((t) => t.table).join(", ");
  const isRunning = behind.some((t) => running.has(jobKey(cacheDir, t.table)));
  const failure = behind.map((t) => failures.get(jobKey(cacheDir, t.table))).find(Boolean);
  const next = isRunning
    ? "A refresh is running in the background: ask again in about a minute for current data."
    : (failure ? `The last refresh failed: ${asSentence(failure.error.message)} ` : "") +
      "Use refresh-data to try again now.";
  return `Note: this uses saved CellarTracker data that is ${age} old (${names}), so recent changes may be missing. ${next}`;
}

/** How a forced refresh went for one table. */
export type RefreshOutcome =
  | { table: string; status: "refreshed"; path: string }
  | { table: string; status: "refused" }
  | { table: string; status: "running" }
  | { table: string; status: "failed"; error: Error };

/**
 * Export every table now, whatever its age. Waits up to CALL_WAIT_MS; exports
 * that take longer carry on and are reported as running. An export already in
 * progress is waited out and then repeated, because it may have begun before the
 * change the user is refreshing for. If the login or cache changes during that
 * wait, nothing new is started: it would use the old login or undo the clear.
 */
export async function refreshAll(
  username: string,
  password: string,
  cacheDir: string
): Promise<RefreshOutcome[]> {
  const startedIn = dropCount;
  const results = new Map<string, Error | null>();
  await settledWithin(
    Object.keys(TABLES).map(async (table) => {
      await running.get(jobKey(cacheDir, table));
      const dropped = startedIn !== dropCount;
      results.set(
        table,
        dropped ? new DroppedError(table) : await refreshTable(username, password, table, cacheDir)
      );
    }),
    CALL_WAIT_MS
  );
  return Object.keys(TABLES).map((table): RefreshOutcome => {
    const error = results.get(table);
    if (error === undefined) return { table, status: "running" };
    if (error) return { table, status: "failed", error };
    const saved = cachedTable(cacheDir, table)?.path;
    return saved ? { table, status: "refreshed", path: saved } : { table, status: "refused" };
  });
}

/** Freshness of one table for the cache metadata resource. Reads the disk only. */
export function tableStatus(
  cacheDir: string,
  table: string
): { lastModified: string | null; stale: boolean; refreshing: boolean; lastError: string | null } {
  const cached = cachedTable(cacheDir, table);
  const key = jobKey(cacheDir, table);
  return {
    lastModified: cached?.path ? new Date(cached.checkedAt).toISOString() : null,
    stale: !cached || isStale(cached),
    refreshing: running.has(key),
    lastError: failures.get(key)?.error.message ?? null,
  };
}
