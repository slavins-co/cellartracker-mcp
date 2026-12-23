import { describe, expect, it } from "vitest";
import fs from "node:fs";

const read = (file: string) => JSON.parse(fs.readFileSync(new URL(`../../${file}`, import.meta.url), "utf-8"));

describe("Claude Code plugin settings", () => {
  const { userConfig } = read(".claude-plugin/plugin.json");
  const { env } = read(".mcp.json").mcpServers.cellartracker;

  it("declares every setting that .mcp.json passes to the server", () => {
    // An undeclared one reaches the server as literal text, so the switch would do nothing.
    const used = JSON.stringify(env).match(/(?<=\$\{user_config\.)\w+/g);
    expect(used).toEqual(Object.keys(userConfig));
  });

  it("offers the same saved-data switch as the Desktop Extension", () => {
    const desktop = read("manifest.json").user_config.ct_use_saved_data;
    const { type, title, description, default: byDefault } = userConfig.use_saved_data;
    expect({ type, title, description, default: byDefault }).toEqual({
      type: desktop.type,
      title: desktop.title,
      description: desktop.description,
      default: desktop.default,
    });
  });
});
