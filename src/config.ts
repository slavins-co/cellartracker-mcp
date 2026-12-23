/**
 * Credential and path management for CellarTracker MCP.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TABLES, dropRefreshes } from "./exporter.js";

/** Detect unresolved MCP client template strings like "${CT_USERNAME}". */
export function looksLikeTemplate(value: string): boolean {
  return /^\$\{.+\}$/.test(value);
}

/** Parse key=value pairs from a .env file. Skips comments and blank lines. */
export function loadEnvFile(filePath: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return env;

  const text = fs.readFileSync(filePath, "utf-8");
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.includes("=")) continue;

    const eqIdx = line.indexOf("=");
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();

    // Strip surrounding quotes if present
    if (
      value.length >= 2 &&
      value[0] === value[value.length - 1] &&
      (value[0] === '"' || value[0] === "'")
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
    env[key] = value;
  }
  return env;
}

/** Return the config directory path: ~/.config/cellartracker-mcp/ */
export function getConfigDir(): string {
  return path.join(os.homedir(), ".config", "cellartracker-mcp");
}

/**
 * Load CellarTracker username and password.
 *
 * Resolution order:
 *   1. CT_USERNAME / CT_PASSWORD environment variables
 *   2. .env file in current working directory
 *   3. ~/.config/cellartracker-mcp/.env
 *   4. Throw with clear error message
 */
export function getCredentials(): { username: string; password: string } {
  // Check env vars first
  const envUser = process.env.CT_USERNAME;
  const envPass = process.env.CT_PASSWORD;
  const envIsTemplate =
    (envUser && looksLikeTemplate(envUser)) || (envPass && looksLikeTemplate(envPass));

  if (envUser && envPass && !envIsTemplate) {
    return { username: envUser, password: envPass };
  }

  // Try .env files in order
  const cwdEnvPath = path.join(process.cwd(), ".env");
  const configEnvPath = path.join(getConfigDir(), ".env");
  const envPaths = [cwdEnvPath, configEnvPath];
  const fileStatus: string[] = [];

  for (const envPath of envPaths) {
    const env = loadEnvFile(envPath);
    const username = env.CT_USERNAME;
    const password = env.CT_PASSWORD;
    if (username && password) {
      // Warn if file is group/world-readable (Unix only)
      if (process.platform !== "win32") {
        try {
          const mode = fs.statSync(envPath).mode;
          if (mode & 0o044) {
            console.error(
              `Warning: Credential file ${envPath} is readable by other users. ` +
                `Run: chmod 600 ${envPath}`
            );
          }
        } catch {
          // Ignore stat errors
        }
      }
      return { username, password };
    }

    // Track why this file didn't work (for error message)
    const label = envPath === configEnvPath ? "~/.config/cellartracker-mcp/.env" : envPath;
    if (!fs.existsSync(envPath)) {
      fileStatus.push(`  - ${label}: not found`);
    } else {
      fileStatus.push(`  - ${label}: found, missing CT_USERNAME/CT_PASSWORD`);
    }
  }

  // Build diagnostic error message
  let envStatus: string;
  if (!envUser && !envPass) {
    envStatus = "not set";
  } else if (envIsTemplate) {
    envStatus = "skipped (unresolved template)";
  } else {
    envStatus = "incomplete (need both CT_USERNAME and CT_PASSWORD)";
  }

  throw new Error(
    "CellarTracker credentials not found.\n\n" +
      "Checked:\n" +
      `  - CT_USERNAME/CT_PASSWORD env vars: ${envStatus}\n` +
      fileStatus.join("\n") + "\n\n" +
      "Run the setup-credentials tool to save your login."
  );
}

/**
 * Whether tools may answer from saved data over 24 hours old while a refresh is
 * slow or failing. On unless CT_USE_SAVED_DATA turns it off. Anything else,
 * including a template the client left unresolved, leaves it on.
 */
export function useSavedData(): boolean {
  return !/^(false|off|no|0)$/i.test((process.env.CT_USE_SAVED_DATA ?? "").trim());
}

/** Result of clearing user data. */
export interface ClearResult {
  credentials: "deleted" | "not_found" | "failed";
  cacheFilesRemoved: number;
  /** Files that couldn't be deleted. */
  notDeleted: string[];
  /** Cache directories that couldn't be read, so may still hold exports. */
  notReadable: string[];
}

/** True when an fs error means there was nothing there, not that access failed. */
function isNotFound(e: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
}

/**
 * Delete stored credentials and/or cached CSV exports.
 * Safe to call when files don't exist. Anything found but not deleted is
 * reported, so nobody believes their login is gone while it is still on disk.
 */
export function clearUserData(opts: { credentials: boolean; cache: boolean }): ClearResult {
  const result: ClearResult = { credentials: "not_found", cacheFilesRemoved: 0, notDeleted: [], notReadable: [] };
  // A refresh still running would go on using the login, and write wine data back.
  dropRefreshes();

  if (opts.credentials) {
    const envPath = path.join(getConfigDir(), ".env");
    try {
      fs.unlinkSync(envPath);
      result.credentials = "deleted";
    } catch (e) {
      if (!isNotFound(e)) {
        result.credentials = "failed";
        result.notDeleted.push(envPath);
      }
    }
  }

  if (opts.cache) {
    const root = getCacheRoot();
    // Only remove known table CSVs matching exporter.ts's exact naming
    // convention (`<Table>_YYYYMMDD_HHMMSS.csv`, `<Table>_latest.csv` or `<Table>_refused`) —
    // a shared CT_CACHE_DIR may hold unrelated same-prefix files that must survive.
    const tablePatterns = Object.keys(TABLES).map(
      (t) => new RegExp(`^${t}_((\\d{8}_\\d{6}|latest)\\.csv|refused)$`)
    );
    const isTableCsv = (f: string): boolean => tablePatterns.some((re) => re.test(f));
    // Every account's directory, plus the root itself, where versions before
    // per-account directories kept their exports. The directories stay: an
    // export in progress still has to write into one.
    const listDir = (dir: string): string[] => {
      try {
        return fs.readdirSync(dir);
      } catch (e) {
        if (!isNotFound(e)) result.notReadable.push(dir);
        return [];
      }
    };
    const rootFiles = listDir(root);
    const accountDirs = rootFiles.filter((f) => ACCOUNT_DIR.test(f)).map((d) => path.join(root, d));
    const found = [
      ...rootFiles.filter(isTableCsv).map((f) => path.join(root, f)),
      ...accountDirs.flatMap((dir) => listDir(dir).filter(isTableCsv).map((f) => path.join(dir, f))),
    ];
    for (const file of found) {
      try {
        fs.unlinkSync(file);
        result.cacheFilesRemoved++;
      } catch (e) {
        if (!isNotFound(e)) result.notDeleted.push(file);
      }
    }
  }

  return result;
}

/** Root of the CSV cache: CT_CACHE_DIR, or ~/.cache/cellartracker-mcp/exports/. */
function getCacheRoot(): string {
  return process.env.CT_CACHE_DIR || path.join(os.homedir(), ".cache", "cellartracker-mcp", "exports");
}

const ACCOUNT_DIR = /^account-[0-9a-f]{16}$/;

/**
 * Return one account's directory inside the cache root, creating it if needed.
 *
 * Accounts never share files, so switching account, or running two installs
 * signed in to different accounts, can't serve one account's wines as the
 * other's (issue #175). The name is a hash, to keep the username off disk.
 */
export function getCacheDir(username: string): string {
  const root = getCacheRoot();
  const id = createHash("sha256").update(username).digest("hex").slice(0, 16);
  const cacheDir = path.join(root, `account-${id}`);
  for (const dir of [root, cacheDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      fs.chmodSync(dir, 0o700);
    }
  }
  return cacheDir;
}
