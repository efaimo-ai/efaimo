/**
 * Hints never stop a verdict. A workflow the hint pass cannot read becomes a gap
 * line and the other files are still read; a hint pass that throws anyway leaves
 * the verdict standing. The failures are forced with module mocks, because no
 * workflow file known to break the reader is left after the fixes. The last
 * test uses those gap lines as the four that would push another off the screen.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCheck } from "../src/green/check.js";
import { githubSummary } from "../src/green/emit.js";
import { PrettyUi } from "../src/green/render.js";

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

// the workflow reader throws on a file that says "# boom"
function boom(): void {
  vi.resetModules();
  vi.doMock("yaml", async (importOriginal) => {
    const m = await importOriginal<typeof import("yaml")>();
    return { ...m, parseDocument: (t: string, o?: object) => (t.includes("# boom") ? (() => { throw new Error("boom"); })() : m.parseDocument(t, o)) };
  });
}

const wf = (run: string, extra = "") => `on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n${extra}`;

describe("green hints that cannot be read", () => {
  it("a workflow the reader throws on is a gap line, and the script and the other workflow are still read", async () => {
    boom();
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

  it("what the judged tree leaves out is said first, a line for each kind, so four gaps after them push neither off the screen or the GitHub summary", { timeout: 120_000 }, async () => {
    boom();
    const { runGreen } = await import("../src/green/green.js");
    const workflows = Object.fromEntries(["a", "b", "c", "d"].map((n) => [`.github/workflows/${n}.yml`, "# boom\n" + wf("npm test")]));
    const d = tree({ ".gitignore": "node_modules\n", "package.json": JSON.stringify({ name: "f", private: true, type: "module", scripts: { test: "node --test" } }), ...workflows, "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` });
    const lib = tree({ "f.txt": "1\n" });
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=f", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { cwd });
    for (const repo of [lib, d]) {
      git(repo, "init", "-q", "-b", "main");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "base");
    }
    // git refuses a submodule from a local path unless told otherwise, and is told for this one command
    git(d, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, "vendor/lib");
    git(d, "commit", "-qm", "submodule");
    // the submodule moves to a commit of its own, and an agent's worktree sits in the checkout
    fs.writeFileSync(path.join(d, "vendor/lib/f.txt"), "2\n");
    git(path.join(d, "vendor/lib"), "commit", "-qam", "two");
    fs.mkdirSync(path.join(d, ".claude/worktrees/agent-x"), { recursive: true });
    git(path.join(d, ".claude/worktrees/agent-x"), "init", "-q");
    fs.writeFileSync(path.join(d, "src/sum.mjs"), "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n");
    fs.writeFileSync(path.join(d, "test/sum.test.mjs"), `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n`);
    const untracked = "1 untracked folder is a git repository of its own (.claude/worktrees/agent-x/), so green left it out of the judged tree: git holds nothing inside it for this repository, and CI does not see it either";
    const submodule = "1 changed path is a submodule (vendor/lib), so green left it out of the judged tree: this repository's git holds no file inside it, and CI has those files only when it checks out submodules";
    const runs = [await runGreen({ cwd: d, budgetMs: 120_000, network: false, mutants: 10 }), await runGreen({ cwd: d, budgetMs: 120_000, network: false, mutants: 10 })];
    // judged, then answered from the cache: the cached copy holds the hints' four lines and neither of these
    expect(runs.map((r) => [r.verdict.rule, r.cache?.hit])).toEqual([["g3-rev-assert@1", false], ["g3-rev-assert@1", true]]);
    for (const r of runs) {
      expect(r.gaps).toEqual([untracked, submodule, ...["a", "b", "c", "d"].map((n) => `hints: could not read .github/workflows/${n}.yml: boom`)]);
      let screen = "";
      new PrettyUi((s) => (screen += s), 400, false).verdict(r);
      for (const shown of [screen, githubSummary(r)]) expect([shown.includes(untracked), shown.includes(submodule)]).toEqual([true, true]);
    }
  });
});
