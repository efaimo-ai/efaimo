/**
 * plugin/README.md is the plugin directory's listing, and it names the CLI
 * version the plugin runs. The launcher reads that version from plugin.json,
 * which test/plugin.marketplace.test.ts keeps equal to package.json; this
 * keeps the listing equal to both.
 */
import { expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

it("the plugin README names the efaimo version the plugin runs, and no other", () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const readme = fs.readFileSync(path.join(root, "plugin", "README.md"), "utf8");
  const named = [...readme.matchAll(/efaimo@(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  expect(named.length).toBeGreaterThan(0);
  expect(new Set(named)).toEqual(new Set([version]));
});
