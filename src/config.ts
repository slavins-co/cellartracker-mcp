/**
 * Credential and path management for CellarTracker MCP.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ACCOUNT_MARKER, TABLES } from "./exporter.js";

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

/** Result of clearing user data. */
export interface ClearResult {
  credentials: "deleted" | "not_found";
  cacheFilesRemoved: number;
}

/**
 * Delete stored credentials and/or cached CSV exports.
 * Safe to call when files don't exist — reports what was found.
 */
export function clearUserData(opts: { credentials: boolean; cache: boolean }): ClearResult {
  const result: ClearResult = { credentials: "not_found", cacheFilesRemoved: 0 };

  if (opts.credentials) {
    const envPath = path.join(getConfigDir(), ".env");
    try {
      fs.unlinkSync(envPath);
      result.credentials = "deleted";
    } catch {
      result.credentials = "not_found";
    }
  }

  if (opts.cache) {
    const cacheDir = process.env.CT_CACHE_DIR
      ?? path.join(os.homedir(), ".cache", "cellartracker-mcp", "exports");
    let files: string[];
    try {
      files = fs.readdirSync(cacheDir);
    } catch {
      files = [];
    }
    // Only remove known table CSVs matching exporter.ts's exact naming
    // convention (`<Table>_YYYYMMDD_HHMMSS.csv` or `<Table>_latest.csv`) —
    // a shared CT_CACHE_DIR may hold unrelated same-prefix files that must survive.
    const tablePatterns = Object.keys(TABLES).map(
      (t) => new RegExp(`^${t}_(\\d{8}_\\d{6}|latest)\\.csv$`)
    );
    const isTableCsv = (f: string): boolean => tablePatterns.some((re) => re.test(f));
    for (const f of files) {
      if (!isTableCsv(f)) continue;
      try {
        fs.unlinkSync(path.join(cacheDir, f));
        result.cacheFilesRemoved++;
      } catch {
        // Ignore individual removal errors
      }
    }
    fs.rmSync(path.join(cacheDir, ACCOUNT_MARKER), { force: true });
  }

  return result;
}

/**
 * Return the cache directory for CSV exports.
 *
 * Default: ~/.cache/cellartracker-mcp/exports/
 * Override via CT_CACHE_DIR environment variable.
 */
export function getCacheDir(): string {
  const override = process.env.CT_CACHE_DIR;
  const cacheDir = override
    ? override
    : path.join(os.homedir(), ".cache", "cellartracker-mcp", "exports");

  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(cacheDir, 0o700);
  }
  return cacheDir;
}
