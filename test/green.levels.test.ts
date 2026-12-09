/**
 * The published zoo (spec/green-levels/zoo), built by its own builder and
 * judged by the engine. Each case states the verdict a conforming judge must
 * give; this is where green is held to that sheet. green.zoo.test.ts checks
 * the probes' details on similar repositories.
 */
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGreen } from "../src/green/green.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ZOO = path.join(here, "..", "spec", "green-levels", "zoo");
const VITEST = fs.realpathSync(path.join(here, "..", "node_modules", "vitest"));
const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-levels-")));
afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

interface Case {
  id: string;
  runner: string;
  expect: { status: string; code: string | null; rule?: string; missing?: string[] };
}
const cases: Case[] = fs
  .readdirSync(path.join(ZOO, "cases"))
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(fs.readFileSync(path.join(ZOO, "cases", f), "utf8")));
const built = new Map(
  execFileSync(process.execPath, [path.join(ZOO, "build.mjs"), out, "--vitest", VITEST], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((l) => l.split("\t"))
    .map(([id, , dir]) => [id!, dir!]),
);
const hasPytest = spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", "import pytest"], { windowsHide: true }).status === 0;
// the green-runners CI job installs go and pytest and fails on a skip
const hasGo = spawnSync("go", ["version"], { windowsHide: true }).status === 0;

describe("green levels zoo", () => {
  it("has a case for every verdict, and the builder built every case", () => {
    // denominator: an empty or shrunken zoo must not pass as a clean one
    expect(cases.length).toBeGreaterThanOrEqual(19);
    expect(cases.filter((c) => c.runner === "go").length).toBeGreaterThanOrEqual(4);
    expect([...built.keys()].sort()).toEqual(cases.map((c) => c.id).sort());
    const seen = new Set(cases.map((c) => `${c.expect.status} ${c.expect.code ?? ""}`.trim()));
    for (const v of ["solid G3", "hollow H1", "hollow H2", "hollow H3", "hollow H4", "unproven G2", "nothing to check", "red"]) expect(seen, v).toContain(v);
  });

  for (const c of cases) {
    it.skipIf((c.runner === "pytest" && !hasPytest) || (c.runner === "go" && !hasGo))(`${c.id}: ${c.expect.status}${c.expect.code ? ` (${c.expect.code})` : ""}`, { timeout: 300_000 }, async () => {
      const r = await runGreen({ cwd: built.get(c.id)!, budgetMs: 150_000, network: false, mutants: 10, cache: false });
      expect([r.verdict.status, r.verdict.code], r.verdict.reason).toEqual([c.expect.status, c.expect.code]);
      if (c.expect.rule) expect(r.verdict.rule).toBe(c.expect.rule);
      if (c.expect.missing) expect(r.inventory?.missing.map((m) => m.file)).toEqual(c.expect.missing);
    });
  }
});
