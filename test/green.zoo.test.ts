/**
 * The zoo: one small repository per verdict, built here, judged by the real
 * engine end to end. Each states the verdict it must get. The first rule of the
 * design is that an accusation comes with proof, so the zoo also holds greens
 * that must NOT be accused, and checks that the judged checkout comes out of
 * every run byte for byte as it went in.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync, execSync, spawnSync } from "node:child_process";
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

function zoo(base: Files, opts: { vitest?: boolean; install?: string[] } = {}) {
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
  // from the npm registry, into this folder only
  if (opts.install) execSync(`npm install --no-save --no-audit --no-fund --loglevel=error ${opts.install.join(" ")}`, { cwd: dir, stdio: "pipe" });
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
  it("H1: a new app outside the projects the check runs", T, async () => {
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
    expect([r.verdict.code, r.verdict.rule]).toEqual(["H1", "h1-empty@1"]);
    expect(r.inventory?.missing.map((m) => m.file)).toEqual(["apps/b/greet.test.ts"]);
    expect(r.canary?.spots.map((s) => [s.control, s.result])).toEqual([[false, "uncollected"], [true, "failed"]]);
    expect(r.cause?.notes).toEqual(["apps/b is not a project in vitest.config.ts", "apps/b/vitest.config.ts is never loaded by npm test"]);
  });

  it("H2: a check that cannot go red", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run || exit 0"), "src/a.ts": "export const a = 1;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n` });
    z.commit({ "src/a.ts": "export const a = 2;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(2));\n` });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("H2");
    expect([r.canary?.exit, r.canary?.asWrittenExit]).toEqual([1, 0]);
  });

  it("G3: the change's test fails on the base, on an assertion", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/add.ts": "export const add = (a: number, b: number) => a - b;\n", "src/other.test.ts": `import { test, expect } from "vitest";\ntest("other", () => expect(1).toBe(1));\n` });
    z.commit({ "src/add.ts": "export const add = (a: number, b: number) => a + b;\n", "src/add.test.ts": `import { test, expect } from "vitest";\nimport { add } from "./add";\ntest("adds", () => expect(add(2, 3)).toBe(5));\n` });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.rule, r.reverse?.cls, r.reverse?.stable]).toEqual(["solid", "g3-rev-assert@1", "assert", true]);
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

  it("H4: tests that pass on the base, and no changed line any test notices", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/fmt.ts": "export const fmt = (n: number) => String(n);\n", "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n` });
    z.commit({
      "src/fmt.ts": 'export const fmt = (n: number) => String(n);\nexport function label(n: number) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n',
      "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\ntest("fmt 2", () => expect(fmt(2)).toBe("2"));\n`,
    });
    const r = await judge(z.dir);
    expect([r.verdict.code, r.reverse?.cls]).toEqual(["H4", "pass"]);
    expect(r.mutate?.ran.map((m) => m.result)).toEqual(["survived", "survived", "survived"]);
  });

  it("a report made elsewhere: its claimed kill counts only once green runs it, and here the check misses it", T, async () => {
    const head = 'export const fmt = (n: number) => String(n);\nexport function label(n: number) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n';
    const test1 = `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n`;
    const z = zoo({ "package.json": PKG("vitest run"), "src/fmt.ts": "export const fmt = (n: number) => String(n);\n", "src/fmt.test.ts": test1 });
    z.commit({ "src/fmt.ts": head, "src/fmt.test.ts": test1 + `test("fmt 2", () => expect(fmt(2)).toBe("2"));\n` });
    const at = (line: number, c1: number, c2: number) => ({ start: { line, column: c1 }, end: { line, column: c2 } });
    const mutants = [
      { id: "1", mutatorName: "EqualityOperator", replacement: "n !== 0", location: at(3, 7, 14), status: "Killed" },
      { id: "2", mutatorName: "EqualityOperator", replacement: "n >= 9", location: at(4, 7, 12), status: "Survived" },
      { id: "3", mutatorName: "EqualityOperator", replacement: "n <= 0", location: at(5, 10, 15), status: "Survived" },
      { id: "4", mutatorName: "StringLiteral", replacement: '""', location: at(3, 23, 29), status: "Survived" },
      { id: "5", mutatorName: "ArrowFunction", replacement: "() => undefined", location: at(1, 20, 44), status: "Killed" },
    ];
    const file = path.join(fs.realpathSync(os.tmpdir()), `green-report-${process.pid}.json`);
    made.push(file);
    const json = { schemaVersion: "2", thresholds: { high: 80, low: 60 }, files: { "src/fmt.ts": { language: "typescript", source: head, mutants } }, framework: { name: "StrykerJS", version: "10.1.1" } };
    fs.writeFileSync(file, JSON.stringify(json));
    const r = await judge(z.dir, { mutationReport: file });
    expect([r.verdict.code, r.reverse?.cls]).toEqual(["H4", "pass"]);
    expect(r.mutate?.engine).toEqual({ name: "StrykerJS", version: "10.1.1", inferred: true });
    // line 1 did not change, so its mutant is not the change's; the claimed kill on line 3 runs first and stays green
    expect(r.mutate?.ran.map((m) => [m.at, m.reported, m.result])).toEqual([
      ["src/fmt.ts:3", "killed", "survived"],
      ["src/fmt.ts:4", "survived", "survived"],
      ["src/fmt.ts:5", "survived", "survived"],
      ["src/fmt.ts:3", "survived", "survived"],
    ]);
  });

  it("red is not judged", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": `import { test, expect } from "vitest";\ntest("a", () => expect(1).toBe(1));\n` });
    z.commit({ "src/a.test.ts": `import { test, expect } from "vitest";\ntest("a", () => expect(1).toBe(2));\n` });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.run?.failed]).toEqual(["red", 1]);
  });
});

describe("green zoo: no test run needed", () => {
  it("nothing to check: documentation, and comments in a source and a test file", T, async () => {
    const t = `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n`;
    const z = zoo({ "package.json": PKG("vitest run"), "README.md": "a\n", "src/a.ts": "export const a = 1;\n", "src/a.test.ts": t });
    z.commit({ "README.md": "b\n", "src/a.ts": "// the answer\nexport const a = 1;\n", "src/a.test.ts": "// generated from the template\n" + t });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.run, r.check]).toEqual(["nothing to check", null, null]);
  });

  it("a changed string is behaviour, not a comment", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.ts": 'export const a = "x";\n', "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a.length).toBe(1));\n` });
    z.commit({ "src/a.ts": 'export const a = "y";\n' });
    const r = await judge(z.dir);
    expect(r.verdict.status).not.toBe("nothing to check");
  });
});

describe("green zoo: node --test", () => {
  it("H1: a test outside the files the script names", T, async () => {
    const t = (n: string) => `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("${n}", () => assert.equal(1, 1));\n`;
    const z = zoo({ "package.json": PKG("node --test test/*.test.mjs"), "test/a.test.mjs": t("a") }, { vitest: false });
    z.commit({ "src/x.mjs": "export const x = 1;\n", "spec/x.test.mjs": t("x") });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("H1");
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

// One real StrykerJS run, with @stryker-mutator/core and its vitest runner fetched from the npm registry into the
// zoo folder: slow and online, so it runs only with EFAIMO_GREEN_STRYKER=1.
describe.skipIf(process.env.EFAIMO_GREEN_STRYKER !== "1")("green zoo: StrykerJS from the npm registry", () => {
  it("H3 from StrykerJS's coverage, then solid from a kill it placed and green ran alone", { timeout: 900_000 }, async () => {
    const z = zoo(
      {
        "package.json": PKG("vitest run"),
        "stryker.config.json": JSON.stringify({ testRunner: "vitest", concurrency: 4 }) + "\n",
        "src/fmt.ts": "export const fmt = (n: number) => String(n);\n",
        "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n`,
      },
      { vitest: false, install: ["@stryker-mutator/core@10.1.1", "@stryker-mutator/vitest-runner@10.1.1", "vitest@4.1.12"] },
    );
    // a new function in a module the tests load, and no test calls it
    z.commit({ "src/fmt.ts": 'export const fmt = (n: number) => String(n);\nexport function label(n: number) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n' });
    const h3 = await judge(z.dir, { budgetMs: 600_000 });
    expect([h3.verdict.status, h3.verdict.code, h3.verdict.rule]).toEqual(["hollow", "H3", "h3-unreached@1"]);
    expect(h3.mutate?.engine).toEqual({ name: "StrykerJS", version: "10.1.1", inferred: false });
    expect(new Set(h3.mutate?.ran.map((m) => m.reported))).toEqual(new Set(["unreached"]));
    expect(h3.mutate?.ran.filter((m) => m.result === "survived").length).toBeGreaterThanOrEqual(3);
    expect(h3.verdict.reason).toMatch(/^no test reaches the changed lines src\/fmt\.ts:3-5: StrykerJS covered none of the 15 mutants it placed there, and npm test stayed green with 10 of them$/);
    expect(h3.gaps).toEqual([]);

    // a new module with its test: it cannot load on the base, so a mutant decides
    z.commit({
      "src/sign.ts": "export function sign(n: number) {\n  if (n > 0) return 1;\n  return n < 0 ? -1 : 0;\n}\n",
      "src/sign.test.ts": `import { test, expect } from "vitest";\nimport { sign } from "./sign";\ntest("sign", () => { expect(sign(2)).toBe(1); expect(sign(-2)).toBe(-1); expect(sign(0)).toBe(0); });\n`,
    });
    const g3 = await judge(z.dir, { budgetMs: 600_000 });
    expect([g3.reverse?.cls, g3.verdict.rule, g3.mutate?.engine.name]).toEqual(["load", "g3-mutant-killed@1", "StrykerJS"]);
    expect(g3.mutate?.ran.find((m) => m.result === "killed")).toMatchObject({ reported: "killed" });
    expect(g3.verdict.reason).toMatch(/placed by StrykerJS\)$/);
    console.log(JSON.stringify({ h3: { reason: h3.verdict.reason, placed: h3.mutate?.ran.length, ms: h3.ms }, g3: { reason: g3.verdict.reason, placed: g3.mutate?.ran.length, ms: g3.ms } }));
  });
});

const hasPytest = spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", "import pytest"], { windowsHide: true }).status === 0;

describe.skipIf(!hasPytest)("green zoo: pytest", () => {
  const py = { "pytest.ini": "[pytest]\ntestpaths = tests\n", "pkg/__init__.py": "", "pkg/calc.py": "def double(n):\n    return n * 2\n", "tests/test_calc.py": "from pkg.calc import double\n\ndef test_double():\n    assert double(2) == 4\n" };

  it("H2: a conftest that turns failures into passes", T, async () => {
    const z = zoo(py, { vitest: false });
    z.commit({
      "pkg/calc.py": "def double(n):\n    return n + n\n",
      "tests/conftest.py": "import pytest\n\n@pytest.hookimpl(hookwrapper=True)\ndef pytest_runtest_makereport(item, call):\n    outcome = yield\n    rep = outcome.get_result()\n    if rep.when == 'call' and rep.failed:\n        rep.outcome = 'passed'\n",
    });
    const r = await judge(z.dir);
    expect([r.check?.runner, r.verdict.code]).toEqual(["pytest", "H2"]);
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

  it("H1: a test outside testpaths", T, async () => {
    const z = zoo(py, { vitest: false });
    z.commit({ "pkg/calc.py": "def double(n):\n    return n + n\n", "other/test_more.py": "from pkg.calc import double\n\ndef test_more():\n    assert double(3) == 6\n" });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("H1");
    expect(r.cause?.notes).toEqual(["it is outside the testpaths in pytest.ini"]);
  });
});
