import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { looksLikeTemplate, loadEnvFile, getCacheDir, getCredentials, clearUserData, useSavedData } from "../config.js";

// ---------------------------------------------------------------------------
// looksLikeTemplate
// ---------------------------------------------------------------------------
describe("looksLikeTemplate", () => {
  it("detects ${VAR} as a template", () => {
    expect(looksLikeTemplate("${CT_USERNAME}")).toBe(true);
    expect(looksLikeTemplate("${FOO}")).toBe(true);
  });

  it("rejects actual values", () => {
    expect(looksLikeTemplate("myusername")).toBe(false);
    expect(looksLikeTemplate("hunter2")).toBe(false);
  });

  it("rejects empty string", () => {
    expect(looksLikeTemplate("")).toBe(false);
  });

  it("rejects partial template patterns", () => {
    expect(looksLikeTemplate("${")).toBe(false);
    expect(looksLikeTemplate("${}")).toBe(false);
    expect(looksLikeTemplate("prefix${VAR}")).toBe(false);
    expect(looksLikeTemplate("${VAR}suffix")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// useSavedData
// ---------------------------------------------------------------------------
describe("useSavedData (CT_USE_SAVED_DATA)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "", "true", "on", "1", "${CT_USE_SAVED_DATA}", "${user_config.ct_use_saved_data}"])(
    "is on for %j",
    (value) => {
      vi.stubEnv("CT_USE_SAVED_DATA", value);
      expect(useSavedData()).toBe(true);
    }
  );

  it.each(["false", "FALSE", " off ", "no", "0"])("is off for %j", (value) => {
    vi.stubEnv("CT_USE_SAVED_DATA", value);
    expect(useSavedData()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadEnvFile
// ---------------------------------------------------------------------------
describe("loadEnvFile", () => {
  const tmpDir = path.join(os.tmpdir(), "ct-mcp-test-" + process.pid);
  const envPath = path.join(tmpDir, ".env");

  beforeEach(() => {
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses basic key=value pairs", () => {
    fs.writeFileSync(envPath, "CT_USERNAME=alice\nCT_PASSWORD=secret123\n");
    const env = loadEnvFile(envPath);
    expect(env.CT_USERNAME).toBe("alice");
    expect(env.CT_PASSWORD).toBe("secret123");
  });

  it("skips comments and blank lines", () => {
    fs.writeFileSync(envPath, "# This is a comment\n\nKEY=value\n  \n# another\n");
    const env = loadEnvFile(envPath);
    expect(env).toEqual({ KEY: "value" });
  });

  it("strips surrounding double quotes", () => {
    fs.writeFileSync(envPath, 'KEY="quoted value"\n');
    const env = loadEnvFile(envPath);
    expect(env.KEY).toBe("quoted value");
  });

  it("strips surrounding single quotes", () => {
    fs.writeFileSync(envPath, "KEY='quoted value'\n");
    const env = loadEnvFile(envPath);
    expect(env.KEY).toBe("quoted value");
  });

  it("returns empty object for missing file", () => {
    const env = loadEnvFile("/nonexistent/path/.env");
    expect(env).toEqual({});
  });

  it("handles values containing equals signs", () => {
    fs.writeFileSync(envPath, "KEY=value=with=equals\n");
    const env = loadEnvFile(envPath);
    expect(env.KEY).toBe("value=with=equals");
  });

  it("skips lines without equals sign", () => {
    fs.writeFileSync(envPath, "NOEQUALS\nKEY=value\n");
    const env = loadEnvFile(envPath);
    expect(env).toEqual({ KEY: "value" });
  });

  it("unescapes backslash-escaped double quotes inside quoted values", () => {
    fs.writeFileSync(envPath, 'KEY="pass\\"word"\n');
    const env = loadEnvFile(envPath);
    expect(env.KEY).toBe('pass"word');
  });

  it("does not unescape backslash-quote in single-quoted values", () => {
    fs.writeFileSync(envPath, "KEY='pass\\\"word'\n");
    const env = loadEnvFile(envPath);
    expect(env.KEY).toBe('pass\\"word');
  });

  it("unescapes escaped backslashes in double-quoted values", () => {
    fs.writeFileSync(envPath, 'KEY="pass\\\\word"\n');
    const env = loadEnvFile(envPath);
    expect(env.KEY).toBe("pass\\word");
  });

  it("round-trips backslash-quote through escape/unescape", () => {
    // Simulates what setup-credentials writes for a password containing \"
    fs.writeFileSync(envPath, 'KEY="pass\\\\\\"word"\n');
    const env = loadEnvFile(envPath);
    expect(env.KEY).toBe('pass\\"word');
  });
});

// ---------------------------------------------------------------------------
// getCredentials
// ---------------------------------------------------------------------------
describe("getCredentials", () => {
  const originalEnv = { ...process.env };
  const tmpDir = path.join(os.tmpdir(), "ct-mcp-creds-" + process.pid);
  const fakeHome = path.join(tmpDir, "fakehome");

  beforeEach(() => {
    // Clean env
    delete process.env.CT_USERNAME;
    delete process.env.CT_PASSWORD;
    fs.mkdirSync(fakeHome, { recursive: true });
    // Mock homedir so tests never touch real ~/.config/cellartracker-mcp
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    // Mock cwd to the temp dir (no .env by default)
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Restore env
    if (originalEnv.CT_USERNAME !== undefined) {
      process.env.CT_USERNAME = originalEnv.CT_USERNAME;
    } else {
      delete process.env.CT_USERNAME;
    }
    if (originalEnv.CT_PASSWORD !== undefined) {
      process.env.CT_PASSWORD = originalEnv.CT_PASSWORD;
    } else {
      delete process.env.CT_PASSWORD;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns env vars when both are set", () => {
    process.env.CT_USERNAME = "envuser";
    process.env.CT_PASSWORD = "envpass";
    const creds = getCredentials();
    expect(creds).toEqual({ username: "envuser", password: "envpass" });
  });

  it("skips env vars that look like unresolved templates", () => {
    process.env.CT_USERNAME = "${CT_USERNAME}";
    process.env.CT_PASSWORD = "${CT_PASSWORD}";

    // Write a config .env in the fake home so it has something to fall back to
    const configDir = path.join(fakeHome, ".config", "cellartracker-mcp");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, ".env"), "CT_USERNAME=fileuser\nCT_PASSWORD=filepass\n");

    const creds = getCredentials();
    expect(creds).toEqual({ username: "fileuser", password: "filepass" });
  });

  it("throws with helpful message when no credentials found", () => {
    // No env vars, no CWD .env, no config-dir .env → should throw
    expect(() => getCredentials()).toThrow("CellarTracker credentials not found");
  });

  it("includes diagnostic detail in error when no credentials found", () => {
    // No env vars set, no .env files
    try {
      getCredentials();
      expect.fail("should have thrown");
    } catch (e: unknown) {
      const msg = (e as Error).message;
      // Should report env var status
      expect(msg).toContain("CT_USERNAME/CT_PASSWORD env vars: not set");
      // Should report CWD path checked
      expect(msg).toContain(tmpDir);
      // Should report config dir path checked
      expect(msg).toContain("~/.config/cellartracker-mcp/.env");
      // Should mention setup-credentials
      expect(msg).toContain("setup-credentials");
    }
  });

  it("reports template strings in diagnostic error", () => {
    process.env.CT_USERNAME = "${CT_USERNAME}";
    process.env.CT_PASSWORD = "${CT_PASSWORD}";
    // No .env files to fall back to
    try {
      getCredentials();
      expect.fail("should have thrown");
    } catch (e: unknown) {
      const msg = (e as Error).message;
      expect(msg).toContain("skipped (unresolved template)");
    }
  });

  it("reports missing keys in diagnostic error when .env exists but lacks credentials", () => {
    // Write a .env file in CWD with wrong keys
    fs.writeFileSync(path.join(tmpDir, ".env"), "SOME_OTHER_KEY=value\n");
    try {
      getCredentials();
      expect.fail("should have thrown");
    } catch (e: unknown) {
      const msg = (e as Error).message;
      expect(msg).toContain("found, missing CT_USERNAME/CT_PASSWORD");
    }
  });

  it("reads from CWD .env file", () => {
    const cwdEnvPath = path.join(tmpDir, ".env");
    fs.writeFileSync(cwdEnvPath, "CT_USERNAME=cwduser\nCT_PASSWORD=cwdpass\n");

    const creds = getCredentials();
    expect(creds).toEqual({ username: "cwduser", password: "cwdpass" });
  });

  it("falls back to config-dir .env when no env vars or CWD .env", () => {
    const configDir = path.join(fakeHome, ".config", "cellartracker-mcp");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, ".env"), "CT_USERNAME=cfguser\nCT_PASSWORD=cfgpass\n");

    const creds = getCredentials();
    expect(creds).toEqual({ username: "cfguser", password: "cfgpass" });
  });
});

// ---------------------------------------------------------------------------
// clearUserData
// ---------------------------------------------------------------------------
describe("clearUserData", () => {
  const tmpDir = path.join(os.tmpdir(), "ct-mcp-clear-" + process.pid);
  const fakeHome = path.join(tmpDir, "fakehome");

  beforeEach(() => {
    fs.mkdirSync(fakeHome, { recursive: true });
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("deletes credentials file and reports it", () => {
    const configDir = path.join(fakeHome, ".config", "cellartracker-mcp");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, ".env"), "CT_USERNAME=u\nCT_PASSWORD=p\n");

    const result = clearUserData({ credentials: true, cache: false });
    expect(result.credentials).toBe("deleted");
    expect(fs.existsSync(path.join(configDir, ".env"))).toBe(false);
  });

  it("reports 'not_found' when no credentials file exists", () => {
    const result = clearUserData({ credentials: true, cache: false });
    expect(result.credentials).toBe("not_found");
  });

  it("deletes cache directory contents and reports count", () => {
    const cacheDir = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "List_latest.csv"), "data");
    fs.writeFileSync(path.join(cacheDir, "Notes_latest.csv"), "data");

    const result = clearUserData({ credentials: false, cache: true });
    expect(result.cacheFilesRemoved).toBe(2);
    expect(fs.readdirSync(cacheDir)).toHaveLength(0);
  });

  it("clears every account's exports, and exports from before per-account directories", () => {
    const root = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    for (const dir of [getCacheDir("alice"), getCacheDir("bob"), root]) {
      fs.writeFileSync(path.join(dir, "List_latest.csv"), "data");
    }

    expect(clearUserData({ credentials: false, cache: true }).cacheFilesRemoved).toBe(3);
    expect(fs.readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".csv"))).toEqual([]);
  });

  it("leaves account directories in place, so an export in progress can still write", () => {
    const alice = getCacheDir("alice");
    clearUserData({ credentials: false, cache: true });
    expect(() => fs.writeFileSync(path.join(alice, "List_latest.csv"), "data")).not.toThrow();
  });

  it("leaves unrelated files and directories that sit beside or inside account directories", () => {
    const root = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    const alice = getCacheDir("alice");
    fs.writeFileSync(path.join(alice, "notes.txt"), "mine");
    fs.mkdirSync(path.join(root, "account-savings"));
    fs.writeFileSync(path.join(root, "account-savings", "List_latest.csv"), "not ours");

    expect(clearUserData({ credentials: false, cache: true }).cacheFilesRemoved).toBe(0);
    expect(fs.readFileSync(path.join(alice, "notes.txt"), "utf-8")).toBe("mine");
    expect(fs.existsSync(path.join(root, "account-savings", "List_latest.csv"))).toBe(true);
  });

  it("gives each account its own private directory", () => {
    const alice = getCacheDir("alice");
    expect(getCacheDir("alice")).toBe(alice);
    expect(getCacheDir("bob")).not.toBe(alice);
    if (process.platform !== "win32") expect(fs.statSync(alice).mode & 0o777).toBe(0o700);
  });

  it("does not delete unrelated files in a shared cache dir", () => {
    const cacheDir = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "List_latest.csv"), "data");
    fs.writeFileSync(path.join(cacheDir, "unrelated-file.txt"), "do not touch");
    fs.writeFileSync(path.join(cacheDir, "SomeOtherApp_data.json"), "{}");

    const result = clearUserData({ credentials: false, cache: true });
    expect(result.cacheFilesRemoved).toBe(1);
    const remaining = fs.readdirSync(cacheDir);
    expect(remaining).toContain("unrelated-file.txt");
    expect(remaining).toContain("SomeOtherApp_data.json");
    expect(remaining).not.toContain("List_latest.csv");
  });

  it("does not delete a same-prefix csv that isn't a real table export", () => {
    const cacheDir = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "List_latest.csv"), "data");
    fs.writeFileSync(path.join(cacheDir, "List_report_for_taxes.csv"), "not a real export");

    const result = clearUserData({ credentials: false, cache: true });
    expect(result.cacheFilesRemoved).toBe(1);
    const remaining = fs.readdirSync(cacheDir);
    expect(remaining).toContain("List_report_for_taxes.csv");
    expect(remaining).not.toContain("List_latest.csv");
  });

  it("deletes timestamped table exports, not just _latest", () => {
    const cacheDir = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "Notes_20260315_143000.csv"), "data");

    const result = clearUserData({ credentials: false, cache: true });
    expect(result.cacheFilesRemoved).toBe(1);
    expect(fs.readdirSync(cacheDir)).toHaveLength(0);
  });

  it("reports 0 cache files when cache dir is empty", () => {
    const cacheDir = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    fs.mkdirSync(cacheDir, { recursive: true });

    const result = clearUserData({ credentials: false, cache: true });
    expect(result.cacheFilesRemoved).toBe(0);
  });

  it("reports 0 cache files when cache dir does not exist", () => {
    const result = clearUserData({ credentials: false, cache: true });
    expect(result.cacheFilesRemoved).toBe(0);
  });

  it("respects CT_CACHE_DIR override when clearing cache", () => {
    const customCache = path.join(tmpDir, "custom-cache");
    fs.mkdirSync(customCache, { recursive: true });
    fs.writeFileSync(path.join(customCache, "List_latest.csv"), "data");

    process.env.CT_CACHE_DIR = customCache;
    try {
      const result = clearUserData({ credentials: false, cache: true });
      expect(result.cacheFilesRemoved).toBe(1);
      expect(fs.readdirSync(customCache)).toHaveLength(0);
    } finally {
      delete process.env.CT_CACHE_DIR;
    }
  });

  it("deletes both credentials and cache when both requested", () => {
    const configDir = path.join(fakeHome, ".config", "cellartracker-mcp");
    const cacheDir = path.join(fakeHome, ".cache", "cellartracker-mcp", "exports");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, ".env"), "CT_USERNAME=u\nCT_PASSWORD=p\n");
    fs.writeFileSync(path.join(cacheDir, "List_latest.csv"), "data");

    const result = clearUserData({ credentials: true, cache: true });
    expect(result.credentials).toBe("deleted");
    expect(result.cacheFilesRemoved).toBe(1);
  });

  // Root ignores directory permissions, and Windows has no POSIX modes.
  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "when something can't be deleted (issue #181)",
    () => {
      const locked: string[] = [];
      const lock = (dir: string, mode: number) => {
        fs.chmodSync(dir, mode);
        locked.push(dir);
      };
      afterEach(() => {
        for (const dir of locked.splice(0)) fs.chmodSync(dir, 0o700);
      });

      it("reports a credentials file it failed to delete, with its path", () => {
        const configDir = path.join(fakeHome, ".config", "cellartracker-mcp");
        const envPath = path.join(configDir, ".env");
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(envPath, "CT_USERNAME=u\nCT_PASSWORD=p\n");
        lock(configDir, 0o500);

        const result = clearUserData({ credentials: true, cache: false });
        expect(result.credentials).toBe("failed");
        expect(result.notDeleted).toEqual([envPath]);
        expect(fs.existsSync(envPath)).toBe(true);
      });

      it("reports a cached export it failed to delete, and still deletes the others", () => {
        const alice = getCacheDir("alice");
        const bob = getCacheDir("bob");
        for (const dir of [alice, bob]) fs.writeFileSync(path.join(dir, "List_latest.csv"), "data");
        lock(alice, 0o500);

        const result = clearUserData({ credentials: false, cache: true });
        expect(result.cacheFilesRemoved).toBe(1);
        expect(result.notDeleted).toEqual([path.join(alice, "List_latest.csv")]);
      });

      it("reports a cache directory it can't look inside", () => {
        const alice = getCacheDir("alice");
        fs.writeFileSync(path.join(alice, "List_latest.csv"), "data");
        lock(alice, 0o000);

        const result = clearUserData({ credentials: false, cache: true });
        expect(result.cacheFilesRemoved).toBe(0);
        expect(result.notDeleted).toEqual([]); // the folder isn't ours to tell anyone to delete
        expect(result.notReadable).toEqual([alice]);
      });
    }
  );

  it("reports nothing as undeleted when there was nothing to delete", () => {
    expect(clearUserData({ credentials: true, cache: true })).toEqual({
      credentials: "not_found",
      cacheFilesRemoved: 0,
      notDeleted: [],
      notReadable: [],
    });
  });
});
