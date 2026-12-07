/**
 * provegreen/ is `efaimo green` under a short name, published as its own npm
 * package. release.yml publishes it from the same tag, so its version and its
 * efaimo range have to move with package.json; a stale one would publish an
 * alias that pins the previous efaimo.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));

describe("provegreen", () => {
  const efaimo = read("package.json");
  const pg = read("provegreen/package.json");

  it("carries efaimo's version and depends on that version", () => {
    expect(pg.version).toBe(efaimo.version);
    expect(pg.dependencies).toEqual({ efaimo: `^${efaimo.version}` });
  });

  it("ships the file its bin names, and that file runs efaimo green", () => {
    expect(pg.bin).toEqual({ provegreen: "cli.js" });
    expect(pg.files).toContain("cli.js");
    const cli = fs.readFileSync(path.join(root, "provegreen", "cli.js"), "utf8");
    expect(cli.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(cli).toMatch(/\[cli, "green", \.\.\.process\.argv\.slice\(2\)\]/);
  });

  it("keeps the license and the repository directory npm shows", () => {
    expect(pg.license).toBe(efaimo.license);
    expect(pg.repository).toMatchObject({ url: "git+https://github.com/efaimo-ai/efaimo.git", directory: "provegreen" });
    expect(fs.existsSync(path.join(root, "provegreen", "LICENSE"))).toBe(true);
  });
});
