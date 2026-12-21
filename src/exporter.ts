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

/** Tables every refresh must deliver; subscription tables are best-effort. */
const REQUIRED_TABLES = Object.keys(TABLES).filter((t) => !isSubscriptionTable(t));

/** Internal marker for transient failures (network/timeout or HTTP 5xx) that are safe to retry. */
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
 * - RetryableError: network/timeout failure, body-read failure, or HTTP 5xx.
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
 * failures. Retries network errors and HTTP 5xx (2 retries, jittered exponential
 * backoff ~1s then ~3s); never retries AuthError, SubscriptionError,
 * ServiceError, or 4xx. All
 * attempts share one FETCH_DEADLINE_MS budget; a retry starts only if at least
 * MIN_ATTEMPT_MS would remain after its backoff. Decodes using the charset from
 * the Content-Type header, falling back to windows-1252.
 *
 * `opts.baseDelayMs` (default 1000) sets the backoff base; tests pass 0.
 */
export async function fetchTable(
  user: string,
  password: string,
  extraParams: Record<string, string>,
  opts: { baseDelayMs?: number } = {}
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
  const deadline = start + FETCH_DEADLINE_MS;

  for (let attempt = 1; ; attempt++) {
    try {
      // Attempt 1 gets the full budget; retries only ever start with at least
      // MIN_ATTEMPT_MS left, so the timeout is always positive. Floored because
      // AbortSignal.timeout rejects non-integer delays.
      return await fetchTableOnce(url, table, Math.floor(deadline - performance.now()));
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
        continue;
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

/** Name of an account's directory inside the cache root (see getCacheDir in config.ts). */
export const ACCOUNT_DIR = /^account-[0-9a-f]{16}$/;

/**
 * The table a cached file holds, or null if it isn't one of ours. Matches only
 * the exact names saveCsv() writes: `<Table>_YYYYMMDD_HHMMSS.csv` or
 * `<Table>_latest.csv`. Nothing else may be deleted: a shared CT_CACHE_DIR may
 * hold unrelated files, some with the same prefix.
 */
export function tableOfCsv(fileName: string): string | null {
  const m = /^([A-Za-z]+)_(?:\d{8}_\d{6}|latest)\.csv$/.exec(fileName);
  return m !== null && Object.hasOwn(TABLES, m[1]) ? m[1] : null;
}

/** A shared export newer than this means an older install is still using the cache root. */
const SHARED_EXPORT_IDLE_MS = 48 * 3600 * 1000;

/**
 * Delete the exports that versions before per-account directories left in the
 * cache root. Nothing in this version reads them, and they hold the user's cellar.
 *
 * Only tables in `exported` go: copies of one this account can't export any
 * more (Availability, once a subscription lapses) can't be downloaded again.
 * And nothing goes while the root is still being written to, since an older
 * install would lose files in the middle of its own export.
 */
function removeOldSharedExports(accountDir: string, exported: Record<string, string>): void {
  // Only an account directory has the cache root as its parent.
  if (!ACCOUNT_DIR.test(path.basename(accountDir))) return;
  const root = path.dirname(accountDir);
  let files: string[];
  try {
    files = fs.readdirSync(root).filter((f) => tableOfCsv(f) !== null);
    const inUse = files.some(
      (f) => Date.now() - fs.statSync(path.join(root, f)).mtimeMs < SHARED_EXPORT_IDLE_MS
    );
    if (inUse) return;
  } catch {
    return;
  }
  for (const f of files) {
    if (!Object.hasOwn(exported, tableOfCsv(f)!)) continue;
    try {
      fs.unlinkSync(path.join(root, f));
    } catch {
      // Not worth failing the export; the next one tries again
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

/** Export a single table from CellarTracker and save to cache. */
export async function exportTable(
  username: string,
  password: string,
  tableName: string,
  cacheDir: string
): Promise<string> {
  if (!(tableName in TABLES)) {
    throw new Error(
      `Unknown table '${tableName}'. Valid: ${Object.keys(TABLES).join(", ")}`
    );
  }

  const csvText = await fetchTable(username, password, TABLES[tableName].params);
  const latestPath = saveCsv(csvText, tableName, cacheDir);
  cleanupOld(tableName, cacheDir);
  return latestPath;
}

/**
 * Export all tables from CellarTracker in parallel. Returns table name → latest
 * path. A subscription table the account can't export is left out of the result
 * and its stale `_latest.csv` is removed, so tools never present old scores and
 * windows as current; its timestamped copies are kept. Any other failure,
 * including a required table refused for lack of a subscription, rejects.
 */
export async function exportAll(
  username: string,
  password: string,
  cacheDir: string
): Promise<Record<string, string>> {
  const tableNames = Object.keys(TABLES);
  const paths = await Promise.all(
    tableNames.map(async (name): Promise<string | null> => {
      try {
        return await exportTable(username, password, name, cacheDir);
      } catch (e) {
        if (e instanceof SubscriptionError && isSubscriptionTable(name)) {
          fs.rmSync(path.join(cacheDir, `${name}_latest.csv`), { force: true });
          return null;
        }
        throw e;
      }
    })
  );
  const results: Record<string, string> = {};
  for (let i = 0; i < tableNames.length; i++) {
    const p = paths[i];
    if (p !== null) results[tableNames[i]] = p;
  }
  removeOldSharedExports(cacheDir, results);
  return results;
}

/** Subscription tables missing from an export result (skipped for lack of a subscription). */
export function skippedTables(paths: Record<string, string>): string[] {
  return Object.keys(TABLES).filter((t) => isSubscriptionTable(t) && !(t in paths));
}

/**
 * Check the age of the OLDEST required table's _latest.csv in the cache
 * directory. Returns ms, or null if none exists. Subscription tables are not
 * counted, so a skipped one can't keep the cache permanently "stale".
 *
 * Uses the oldest (not newest) mtime so a partial-failure refresh self-heals: if
 * exportAll writes 7 fresh files before an 8th table's fetch rejects, the stale
 * 8th file keeps the reported age high and the next ensureFresh re-exports,
 * instead of the just-written siblings masking it as "fresh" (issue #43).
 */
export function getCacheAge(cacheDir: string): number | null {
  let files: string[];
  try {
    files = fs
      .readdirSync(cacheDir)
      .filter((f) => REQUIRED_TABLES.some((t) => f === `${t}_latest.csv`));
  } catch {
    return null;
  }
  if (files.length === 0) return null;

  let oldest = Infinity;
  for (const f of files) {
    const mtime = fs.statSync(path.join(cacheDir, f)).mtimeMs;
    if (mtime < oldest) oldest = mtime;
  }
  return Date.now() - oldest;
}

/**
 * In-flight refresh promises keyed by cache dir. MCP clients routinely fire tool
 * calls in parallel; without this, N concurrent handlers each trigger their own
 * exportAll (up to 8×N credentialed GETs). Concurrent callers for the same cache
 * dir await one shared refresh; the slot clears on settle so the next call after
 * success or failure starts fresh. Keyed by cacheDir to honor per-instance
 * CT_CACHE_DIR overrides (issue #44).
 */
const inFlightRefreshes = new Map<string, Promise<Record<string, string>>>();

/** exportAll with concurrent-refresh dedup per cache dir. */
function dedupedExportAll(
  username: string,
  password: string,
  cacheDir: string
): Promise<Record<string, string>> {
  const existing = inFlightRefreshes.get(cacheDir);
  if (existing) return existing;

  const refresh = exportAll(username, password, cacheDir).finally(() => {
    inFlightRefreshes.delete(cacheDir);
  });
  inFlightRefreshes.set(cacheDir, refresh);
  return refresh;
}

/** Export all tables only if cache is older than maxAgeHours. */
export async function ensureFresh(
  username: string,
  password: string,
  cacheDir: string,
  maxAgeHours = 24
): Promise<Record<string, string>> {
  const ageMs = getCacheAge(cacheDir);
  if (ageMs === null || ageMs > maxAgeHours * 3600 * 1000) {
    return dedupedExportAll(username, password, cacheDir);
  }

  // Cache is fresh — return existing latest paths
  const results: Record<string, string> = {};
  for (const tableName of Object.keys(TABLES)) {
    const latest = path.join(cacheDir, `${tableName}_latest.csv`);
    if (fs.existsSync(latest)) {
      results[tableName] = latest;
    }
  }
  // If any required table is missing, re-export everything. A missing
  // subscription table waits for the next scheduled refresh.
  if (REQUIRED_TABLES.some((t) => !(t in results))) {
    return dedupedExportAll(username, password, cacheDir);
  }
  return results;
}
