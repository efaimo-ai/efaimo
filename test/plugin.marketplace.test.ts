/**
 * The marketplace file at the repository root is what `/plugin marketplace add
 * efaimo-ai/efaimo` reads. `claude plugin validate .` passed with a source path
 * that did not exist (2026-12-07), so the paths and names are held here.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));

describe("plugin marketplace", () => {
  const market = read(".claude-plugin/marketplace.json");

  it("lists at least one plugin, and each source holds a plugin of the same name", () => {
    expect(market.plugins.length).toBeGreaterThan(0);
    for (const p of market.plugins) {
      const manifest = path.join(p.source, ".claude-plugin", "plugin.json");
      expect(fs.existsSync(path.join(root, manifest)), manifest).toBe(true);
      expect(read(manifest).name).toBe(p.name);
    }
  });

  it("pins the plugin to the CLI version it ships with", () => {
    expect(read("plugin/.claude-plugin/plugin.json").version).toBe(read("package.json").version);
  });
});
