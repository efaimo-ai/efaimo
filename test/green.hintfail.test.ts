/**
 * Hints never stop a verdict. A workflow the hint pass cannot read becomes a gap
 * line and the other files are still read; a hint pass that throws anyway leaves
 * the verdict standing. The failures are forced with module mocks, because no
 * workflow file known to break the reader is left after the fixes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCheck } from "../src/green/check.js";

const made: string[] = [];
afterEach(() => {
  vi.doUnmock("yaml");
  vi.doUnmock("../src/green/hints.js");
  vi.resetModules();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-hintfail-")));
  made.push(d);
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, p)), { recursive: true });
    fs.writeFileSync(path.join(d, p), body);
  }
  return d;
}

const wf = (run: string, extra = "") => `on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n${extra}`;

describe("green hints that cannot be read", () => {
  it("a workflow the reader throws on is a gap line, and the script and the other workflow are still read", async () => {
    vi.resetModules();
    vi.doMock("yaml", async (importOriginal) => {
      const m = await importOriginal<typeof import("yaml")>();
      return { ...m, parseDocument: (t: string, o?: object) => (t.includes("# boom") ? (() => { throw new Error("boom"); })() : m.parseDocument(t, o)) };
    });
    const { deafHints } = await import("../src/green/hints.js");
    const d = tree({ "package.json": JSON.stringify({ scripts: { test: "vitest run || true" } }), ".github/workflows/a.yml": "# boom\n" + wf("npm test"), ".github/workflows/b.yml": wf("npm test | tee log") });
    const h = deafHints(d, resolveCheck(d, "", undefined));
    expect(h.unread).toEqual(["hints: could not read .github/workflows/a.yml: boom"]);
    expect(h.found.map((x) => `${x.kind} ${x.file}`)).toEqual(["exit-swallowed package.json", "pipe .github/workflows/b.yml"]);
  });

  it("a hint pass that throws leaves the verdict standing, with a gap line", { timeout: 120_000 }, async () => {
    vi.resetModules();
    vi.doMock("../src/green/hints.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/green/hints.js")>()),
      deafHints: () => {
        throw new Error("boom");
      },
    }));
    const { runGreen } = await import("../src/green/green.js");
    const d = tree({ ".gitignore": "node_modules\n", "package.json": JSON.stringify({ name: "f", private: true, type: "module", scripts: { test: "node --test" } }), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` });
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { cwd: d });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "base");
    fs.writeFileSync(path.join(d, "src/sum.mjs"), "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n");
    fs.writeFileSync(path.join(d, "test/sum.test.mjs"), `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n`);
    const r = await runGreen({ cwd: d, budgetMs: 120_000, network: false, mutants: 10, cache: false });
    expect([r.verdict.status, r.verdict.rule, r.hints]).toEqual(["solid", "g3-rev-assert@1", null]);
    expect(r.gaps).toContain("hints: could not read the check's scripts and workflows: boom");
  });
});
