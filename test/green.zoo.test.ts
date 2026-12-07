/**
 * The zoo: one small repository per verdict, built here, judged by the real
 * engine end to end. Each states the verdict it must get. The first rule of the
 * design is that an accusation comes with proof, so the zoo also holds greens
 * that must NOT be accused, and checks that the judged checkout comes out of
 * every run byte for byte as it went in.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGreen, type GreenReport } from "../src/green/green.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const VITEST = fs.realpathSync(path.join(here, "..", "node_modules", "vitest"));
const made: string[] = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

type Files = Record<string, string | null>;

function zoo(base: Files, opts: { vitest?: boolean } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-zoo-")));
  made.push(dir);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=zoo", "-c", "user.email=zoo@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8" });
  const write = (files: Files) => {
    for (const [p, body] of Object.entries(files)) {
      const abs = path.join(dir, p);
      if (body === null) fs.rmSync(abs, { force: true });
      else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
      }
    }
  };
  git("init", "-q", "-b", "main");
  write({ ".gitignore": "node_modules\n", ...base });
  if (opts.vitest !== false) {
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.symlinkSync(VITEST, path.join(dir, "node_modules", "vitest"), "junction");
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  return {
    dir,
    write,
    commit(files: Files) {
      write(files);
      git("add", "-A");
      git("commit", "-qm", "head");
    },
  };
}

/** Every file under dir (git metadata included) with its hash: what "untouched" means. */
function snapshot(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.name === "node_modules" || e.isSymbolicLink()) continue;
      // git rewrites its index stat cache and its logs on any read; the trees and refs are what matter
      if (e.isDirectory()) walk(p);
      else if (!/[\\/]\.git[\\/](index|logs|FETCH_HEAD|ORIG_HEAD)/.test(p) && !/[\\/]\.git[\\/]objects[\\/]/.test(p)) h.update(p + "\0" + fs.readFileSync(p).toString("base64") + "\0");
    }
  };
  walk(dir);
  return h.digest("hex");
}

async function judge(dir: string, extra: Partial<Parameters<typeof runGreen>[0]> = {}): Promise<GreenReport> {
  const before = snapshot(dir);
  const r = await runGreen({ cwd: dir, budgetMs: 120_000, network: false, mutants: 10, ...extra });
  expect(snapshot(dir), "the judged checkout changed").toBe(before);
  expect(execFileSync("git", ["worktree", "list"], { cwd: dir, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  return r;
}

const PKG = (test: string) => JSON.stringify({ name: "zoo", private: true, type: "module", scripts: { test } });
const T = { timeout: 120_000 };

describe("green zoo: vitest", () => {
  it("D1: a new app outside the projects the check runs", T, async () => {
    const z = zoo({
      "package.json": PKG("vitest run"),
      "vitest.config.ts": `export default { test: { projects: ["packages/a"] } };\n`,
      "packages/a/math.ts": "export const twice = (n: number) => n * 2;\n",
      "packages/a/math.test.ts": `import { test, expect } from "vitest";\nimport { twice } from "./math";\ntest("twice", () => expect(twice(2)).toBe(4));\n`,
    });
    z.commit({
      "apps/b/vitest.config.ts": "export default {};\n",
      "apps/b/greet.ts": "export const greet = (n: string) => `hi ${n}`;\n",
      "apps/b/greet.test.ts": `import { test, expect } from "vitest";\nimport { greet } from "./greet";\ntest("greets", () => expect(greet("a")).toBe("hi a"));\n`,
    });
    const r = await judge(z.dir);
    expect([r.verdict.code, r.verdict.rule]).toEqual(["D1", "d1-empty@1"]);
    expect(r.inventory?.missing.map((m) => m.file)).toEqual(["apps/b/greet.test.ts"]);
    expect(r.canary?.spots.map((s) => [s.control, s.result])).toEqual([[false, "uncollected"], [true, "failed"]]);
    expect(r.cause?.notes).toEqual(["apps/b is not a project in vitest.config.ts", "apps/b/vitest.config.ts is never loaded by npm test"]);
  });

  it("D2: a check that cannot go red", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run || exit 0"), "src/a.ts": "export const a = 1;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n` });
    z.commit({ "src/a.ts": "export const a = 2;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(2));\n` });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("D2");
    expect([r.canary?.exit, r.canary?.asWrittenExit]).toEqual([1, 0]);
  });

  it("G3: the change's test fails on the base, on an assertion", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/add.ts": "export const add = (a: number, b: number) => a - b;\n", "src/other.test.ts": `import { test, expect } from "vitest";\ntest("other", () => expect(1).toBe(1));\n` });
    z.commit({ "src/add.ts": "export const add = (a: number, b: number) => a + b;\n", "src/add.test.ts": `import { test, expect } from "vitest";\nimport { add } from "./add";\ntest("adds", () => expect(add(2, 3)).toBe(5));\n` });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.rule, r.reverse?.cls, r.reverse?.stable]).toEqual(["load-bearing", "g3-rev-assert@1", "assert", true]);
    expect(r.mutate).toBeNull();
  });

  it("G3 by a mutant, judged from uncommitted work, and the checkout untouched", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/keep.test.ts": `import { test, expect } from "vitest";\ntest("keep", () => expect(1).toBe(1));\n` });
    // a new module with its test: reverse-apply cannot load it, so a mutant has to make the case
    z.write({
      "src/clamp.ts": "export function clamp(n: number) {\n  if (n > 10) return 0;\n  return n;\n}\n",
      "src/clamp.test.ts": `import { test, expect } from "vitest";\nimport { clamp } from "./clamp";\ntest("clamps", () => { expect(clamp(11)).toBe(0); expect(clamp(10)).toBe(10); });\n`,
    });
    const r = await judge(z.dir);
    expect(r.change.head).toBe("working tree");
    expect([r.reverse?.cls, r.verdict.rule]).toEqual(["load", "g3-mutant-killed@1"]);
    expect(r.mutate?.ran.at(-1)).toMatchObject({ at: "src/clamp.ts:2", result: "killed" });
  });

  it("D4: tests that pass on the base, and no changed line any test notices", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/fmt.ts": "export const fmt = (n: number) => String(n);\n", "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n` });
    z.commit({
      "src/fmt.ts": 'export const fmt = (n: number) => String(n);\nexport function label(n: number) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n',
      "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\ntest("fmt 2", () => expect(fmt(2)).toBe("2"));\n`,
    });
    const r = await judge(z.dir);
    expect([r.verdict.code, r.reverse?.cls]).toEqual(["D4", "pass"]);
    expect(r.mutate?.ran.map((m) => m.result)).toEqual(["survived", "survived", "survived"]);
  });

  it("red is not judged", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": `import { test, expect } from "vitest";\ntest("a", () => expect(1).toBe(1));\n` });
    z.commit({ "src/a.test.ts": `import { test, expect } from "vitest";\ntest("a", () => expect(1).toBe(2));\n` });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.run?.failed]).toEqual(["red", 1]);
  });
});

describe("green zoo: no test run needed", () => {
  it("nothing to bear: documentation, and comments in a source and a test file", T, async () => {
    const t = `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n`;
    const z = zoo({ "package.json": PKG("vitest run"), "README.md": "a\n", "src/a.ts": "export const a = 1;\n", "src/a.test.ts": t });
    z.commit({ "README.md": "b\n", "src/a.ts": "// the answer\nexport const a = 1;\n", "src/a.test.ts": "// generated from the template\n" + t });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.run, r.check]).toEqual(["nothing to bear", null, null]);
  });

  it("a changed string is behaviour, not a comment", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.ts": 'export const a = "x";\n', "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a.length).toBe(1));\n` });
    z.commit({ "src/a.ts": 'export const a = "y";\n' });
    const r = await judge(z.dir);
    expect(r.verdict.status).not.toBe("nothing to bear");
  });
});

describe("green zoo: node --test", () => {
  it("D1: a test outside the files the script names", T, async () => {
    const t = (n: string) => `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("${n}", () => assert.equal(1, 1));\n`;
    const z = zoo({ "package.json": PKG("node --test test/*.test.mjs"), "test/a.test.mjs": t("a") }, { vitest: false });
    z.commit({ "src/x.mjs": "export const x = 1;\n", "spec/x.test.mjs": t("x") });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("D1");
    expect(r.cause?.notes[0]).toMatch(/names test\/\*\.test\.mjs/);
  });

  it("a new module's test does not load on the base, says why, and a mutant decides", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.commit({
      "src/clamp.mjs": "export function clamp(n) {\n  if (n > 10) return 0;\n  return n;\n}\n",
      "test/clamp.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/clamp.mjs";\ntest("clamps", () => { assert.equal(clamp(11), 0); assert.equal(clamp(10), 10); });\n`,
    });
    const r = await judge(z.dir);
    expect([r.reverse?.cls, r.verdict.rule]).toEqual(["load", "g3-mutant-killed@1"]);
    expect(r.reverse?.first).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
  });

  it("G3 on an assertion, read through green's own reporter", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.commit({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    const r = await judge(z.dir);
    expect([r.check?.runner, r.verdict.rule]).toEqual(["node", "g3-rev-assert@1"]);
  });
});

describe("green zoo: what green remembers", () => {
  const WITNESS = path.join(here, "..", "plugin", "hooks", "witness.mjs");

  it("meets the agent's witnessed run on the tree id, answers the same tree from the cache, and judges again on --no-cache", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.commit({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    // the plugin's hook, as Claude Code calls it after the agent ran `npm test` here
    const hook = spawnSync(process.execPath, [WITNESS], {
      input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", cwd: z.dir, tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "", stderr: "" } }),
      encoding: "utf8",
    });
    expect([hook.status, hook.stdout]).toEqual([0, ""]);

    const first = await judge(z.dir);
    expect([first.verdict.rule, first.cache?.hit]).toEqual(["g3-rev-assert@1", false]);
    expect(first.witness).toEqual({ runs: 1, ok: 1, failed: 0, masked: 0, last: { at: expect.any(String), cmd: "npm test", ok: true } });

    const again = await judge(z.dir);
    expect([again.cache?.hit, again.cache?.ms, again.replay, again.verdict]).toEqual([true, first.ms, first.replay, first.verdict]);
    expect(again.mutate).toEqual(first.mutate);

    const fresh = await judge(z.dir, { cache: false });
    expect([fresh.cache?.hit, fresh.replay, fresh.verdict.rule]).toEqual([false, first.replay, "g3-rev-assert@1"]);
  });
});

const hasPytest = spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", "import pytest"], { windowsHide: true }).status === 0;

describe.skipIf(!hasPytest)("green zoo: pytest", () => {
  const py = { "pytest.ini": "[pytest]\ntestpaths = tests\n", "pkg/__init__.py": "", "pkg/calc.py": "def double(n):\n    return n * 2\n", "tests/test_calc.py": "from pkg.calc import double\n\ndef test_double():\n    assert double(2) == 4\n" };

  it("D2: a conftest that turns failures into passes", T, async () => {
    const z = zoo(py, { vitest: false });
    z.commit({
      "pkg/calc.py": "def double(n):\n    return n + n\n",
      "tests/conftest.py": "import pytest\n\n@pytest.hookimpl(hookwrapper=True)\ndef pytest_runtest_makereport(item, call):\n    outcome = yield\n    rep = outcome.get_result()\n    if rep.when == 'call' and rep.failed:\n        rep.outcome = 'passed'\n",
    });
    const r = await judge(z.dir);
    expect([r.check?.runner, r.verdict.code]).toEqual(["pytest", "D2"]);
    expect(r.canary?.spots[0]?.result).toBe("passed");
  });

  it("G3 by a Python mutant, after a new module does not import on the base", T, async () => {
    const z = zoo(py, { vitest: false });
    z.commit({
      "pkg/clamp.py": "def clamp(n):\n    if n > 10:\n        return 0\n    return n\n",
      "tests/test_clamp.py": "from pkg.clamp import clamp\n\ndef test_clamp():\n    assert clamp(11) == 0\n    assert clamp(10) == 10\n",
    });
    const r = await judge(z.dir);
    expect([r.reverse?.cls, r.verdict.rule]).toEqual(["load", "g3-mutant-killed@1"]);
    expect(r.mutate?.ran.at(-1)).toMatchObject({ at: "pkg/clamp.py:2", result: "killed" });
  });

  it("D1: a test outside testpaths", T, async () => {
    const z = zoo(py, { vitest: false });
    z.commit({ "pkg/calc.py": "def double(n):\n    return n + n\n", "other/test_more.py": "from pkg.calc import double\n\ndef test_more():\n    assert double(3) == 6\n" });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("D1");
    expect(r.cause?.notes).toEqual(["it is outside the testpaths in pytest.ini"]);
  });
});
