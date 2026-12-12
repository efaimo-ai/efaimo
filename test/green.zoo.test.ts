/**
 * The zoo: one small repository per verdict, built here, judged by the real
 * engine end to end. Each states the verdict it must get. The first rule of the
 * design is that an accusation comes with proof, so the zoo also holds greens
 * that must NOT be accused, and checks that the judged checkout comes out of
 * every run byte for byte as it went in.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runGreen, type GreenReport } from "../src/green/green.js";
import { githubAnnotations, predicate } from "../src/green/emit.js";
import { exitCode } from "../src/green/verdict.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const VITEST = fs.realpathSync(path.join(here, "..", "node_modules", "vitest"));
const made: string[] = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

// A case that fails on a CI runner leaves only the assertion behind, so print what green said:
// on 2026-12-07 one windows-latest run ended a case with no verdict rule and nothing to say why.
let last: GreenReport | null = null;
beforeEach(({ onTestFailed }) => {
  last = null;
  onTestFailed(() => {
    if (!last) return;
    const { verdict, gaps, reverse, mutate, ms } = last;
    console.log(`green said: ${JSON.stringify({ verdict, gaps, reverse, mutate: mutate && { ran: mutate.ran.slice(-3), skipped: mutate.skipped, ms: mutate.ms }, ms })}`);
  });
});

type Files = Record<string, string | null>;

function zoo(base: Files, opts: { vitest?: boolean; install?: string[]; jest?: string; venv?: string } = {}) {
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
  if (opts.jest) {
    fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
    fs.symlinkSync(opts.jest, path.join(dir, "node_modules", "jest"), "junction");
  }
  // the judged repository's own virtualenv, where green looks for pytest and mutmut (base must ignore .venv)
  if (opts.venv) fs.symlinkSync(opts.venv, path.join(dir, ".venv"), "junction");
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
  last = r;
  expect(snapshot(dir), "the judged checkout changed").toBe(before);
  expect(execFileSync("git", ["worktree", "list"], { cwd: dir, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  return r;
}

const PKG = (test: string) => JSON.stringify({ name: "zoo", private: true, type: "module", scripts: { test } });
const T = { timeout: 120_000 };

// The shapes that got H3 without proof before the tripwire: the changed lines are reached, by a child process a test
// spawns or by a test that notices nothing, and an engine or a report said no test reaches them.
const LAB_BASE = 'export function label(n) {\n  return "x";\n}\n';
const LAB = 'export function label(n) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n';
const VT = 'import { test, expect } from "vitest";\n';
const T0 = `${VT}test("a", () => expect(1).toBe(1));\n`;
const RUN = 'import { label } from "./lab.mjs";\nfor (const n of [0, 5, 20, -1]) console.log(label(n));\n';
const T_CHILD = `import { test, expect } from "vitest";\nimport { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\ntest("a", () => expect(1).toBe(1));\ntest("cli runs", () => { const out = execFileSync(process.execPath, [fileURLToPath(new URL("./run.mjs", import.meta.url))], { encoding: "utf8" }); expect(out.length).toBeGreaterThan(0); });\n`;
const T_INPROC = `import { test, expect } from "vitest";\nimport { label } from "./lab.mjs";\ntest("a", () => expect(1).toBe(1));\ntest("label runs", () => { for (const n of [0, 5, 20, -1]) label(n); expect(true).toBe(true); });\n`;
const UNREACHED = 'export function label(n: number) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n';

/** A hand-made mutation-testing-report-schema report on src/lab.mjs lines 2, 3 and 4, every mutant with `status`. */
function labReport(name: string, status: string, replacement = true): string {
  const at = (line: number, c1: number, c2: number) => ({ start: { line, column: c1 }, end: { line, column: c2 } });
  const mutants = [
    { id: "1", mutatorName: "EqualityOperator", replacement: "n !== 0", location: at(2, 7, 14), status },
    { id: "2", mutatorName: "EqualityOperator", replacement: "n >= 9", location: at(3, 7, 12), status },
    { id: "3", mutatorName: "EqualityOperator", replacement: "n <= 0", location: at(4, 10, 15), status },
  ].map((m) => (replacement ? m : { ...m, replacement: undefined }));
  const file = path.join(fs.realpathSync(os.tmpdir()), `green-report-${name}-${process.pid}.json`);
  made.push(file);
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: "2", thresholds: { high: 80, low: 60 }, files: { "src/lab.mjs": { language: "javascript", source: LAB, mutants } }, framework: { name: "StrykerJS", version: "10.1.1" } }));
  return file;
}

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
    expect(r.cause?.notes).toEqual(["apps/b is not a project in vitest.config.ts:1 (projects: a)", "apps/b/vitest.config.ts is never loaded by npm test"]);
    expect(r.cause?.via).toBe("runner");
  });

  it("H2: a check that cannot go red", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run || exit 0"), "src/a.ts": "export const a = 1;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n` });
    z.commit({ "src/a.ts": "export const a = 2;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(2));\n` });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("H2");
    expect([r.canary?.exit, r.canary?.asWrittenExit]).toEqual([1, 0]);
  });

  it("H2 from || exit 0, with the script line as its cause and a warning on that line", T, async () => {
    // || exit 0, not || true: npm runs scripts with cmd.exe on Windows, which has no true unless Git usr/bin is on PATH
    const z = zoo({ "package.json": PKG("vitest run || exit 0"), "src/a.ts": "export const a = 1;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(1));\n` });
    z.commit({ "src/a.ts": "export const a = 2;\n", "src/a.test.ts": `import { test, expect } from "vitest";\nimport { a } from "./a";\ntest("a", () => expect(a).toBe(2));\n` });
    const r = await judge(z.dir);
    expect([r.verdict.code, r.canary?.asWrittenExit]).toEqual(["H2", 0]);
    expect(r.hints?.found.map((h) => [h.kind, h.file, h.line])).toEqual([["exit-swallowed", "package.json", 1]]);
    expect(r.cause).toEqual({ step: { what: "package.json:1", result: '"test": "vitest run || exit 0"' }, notes: ["package.json:1: || exit replaces a failing exit code with 0"], via: "hint" });
    expect(githubAnnotations(r)).toContain("::warning file=package.json,line=1,title=green%3A exit-swallowed::|| exit replaces a failing exit code with 0");
    expect(predicate(r).hints).toEqual({ read: 1, found: 1 });
  });

  it("H1: a project list built in code, read from vitest itself", T, async () => {
    const z = zoo({
      "package.json": PKG("vitest run"),
      "vitest.config.ts": `import { readdirSync } from "node:fs";\n\nconst dirs = readdirSync("packages");\nexport default {\n  test: {\n    projects: dirs.map((d) => \`packages/\${d}\`),\n  },\n};\n`,
      "packages/a/package.json": JSON.stringify({ name: "a", type: "module" }),
      "packages/a/a.test.ts": `import { test, expect } from "vitest";\ntest("a", () => expect(1).toBe(1));\n`,
      "packages/c/package.json": JSON.stringify({ name: "c", type: "module" }),
      "packages/c/vitest.config.ts": `export default {\n  test: {\n    include: ["src/**/*.test.ts"],\n  },\n};\n`,
      "packages/c/src/c.test.ts": `import { test, expect } from "vitest";\ntest("c", () => expect(1).toBe(1));\n`,
    });
    z.commit({
      "apps/b/package.json": JSON.stringify({ name: "b", type: "module" }),
      "apps/b/b.test.ts": `import { test, expect } from "vitest";\ntest("b", () => expect(1).toBe(1));\n`,
      "packages/c/c.test.ts": `import { test, expect } from "vitest";\ntest("c2", () => expect(1).toBe(1));\n`,
    });
    const r = await judge(z.dir);
    expect(r.verdict.code).toBe("H1");
    expect(r.inventory?.missing.map((m) => m.file)).toEqual(["apps/b/b.test.ts", "packages/c/c.test.ts"]);
    expect(r.cause?.via).toBe("runner");
    expect(r.cause?.notes).toEqual(["apps/b is not a project in vitest.config.ts:6 (projects: a, c)", "packages/c/c.test.ts is matched by no include of project c (packages/c/vitest.config.ts:3): src/**/*.test.ts"]);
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

  it("a report whose mutants decide nothing leaves the verdict no weaker: green's own fill in on the lines it missed", T, async () => {
    const head = 'export const fmt = (n: number) => String(n);\nexport function label(n: number) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n';
    const test1 = `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n`;
    const z = zoo({ "package.json": PKG("vitest run"), "src/fmt.ts": "export const fmt = (n: number) => String(n);\n", "src/fmt.test.ts": test1 });
    z.commit({ "src/fmt.ts": head, "src/fmt.test.ts": test1 + `test("fmt 2", () => expect(fmt(2)).toBe("2"));\n` });
    const one = { id: "1", mutatorName: "EqualityOperator", replacement: "n !== 0", location: { start: { line: 3, column: 7 }, end: { line: 3, column: 14 } }, status: "Survived" };
    const file = path.join(fs.realpathSync(os.tmpdir()), `green-report-one-${process.pid}.json`);
    made.push(file);
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: "2", thresholds: { high: 80, low: 60 }, files: { "src/fmt.ts": { language: "typescript", source: head, mutants: [one] } }, framework: { name: "StrykerJS", version: "10.1.1" } }));
    const r = await judge(z.dir, { mutationReport: file });
    // 0.7.0 stopped at the report's one survivor: unproven, where green's own mutator alone gives H4
    expect([r.verdict.code, r.mutate?.engine.inferred], r.verdict.reason).toEqual(["H4", true]);
    expect(r.mutate?.ran.map((m) => [m.at, m.reported, m.result, m.filled])).toEqual([
      ["src/fmt.ts:3", "survived", "survived", undefined],
      ["src/fmt.ts:4", undefined, "survived", true],
      ["src/fmt.ts:5", undefined, "survived", true],
    ]);
    expect(predicate(r).probes.mutants).toMatchObject({ ran: 3, survived: 3, filled: 2 });
  });

  it("never H3 when the changed lines run, in a child process or in the test, whatever a report says about them", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/lab.mjs": LAB_BASE, "src/run.mjs": RUN, "src/lab.test.ts": T0 });
    z.commit({ "src/lab.mjs": LAB, "src/lab.test.ts": T_CHILD });
    const lines = ["src/lab.mjs:2", "src/lab.mjs:3", "src/lab.mjs:4"];
    const child = await judge(z.dir);
    expect([child.verdict.code, child.reverse?.cls], child.verdict.reason).toEqual(["H4", "pass"]);
    expect(child.reach).toMatchObject({ tripped: lines, marked: lines, pass: true });
    // a report that calls all three lines NoCoverage: shown, run, and still H4
    const said = await judge(z.dir, { mutationReport: labReport("child", "NoCoverage"), cache: false });
    expect([said.verdict.code, said.mutate?.engine.inferred], said.verdict.reason).toEqual(["H4", true]);
    expect(said.mutate?.ran.map((m) => [m.reported, m.result])).toEqual(Array(3).fill(["unreached", "survived"]));
    expect(said.reach?.marked).toEqual(lines);
    // the same with a test that calls label itself and checks nothing
    z.commit({ "src/lab.test.ts": T_INPROC });
    const inproc = await judge(z.dir, { mutationReport: labReport("inproc", "NoCoverage"), base: "HEAD~2", cache: false });
    expect([inproc.verdict.code, inproc.reach?.marked], inproc.verdict.reason).toEqual(["H4", lines]);
  });

  it("a new module whose new test runs it in a child process stays unproven, with or without a report", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": T0 });
    z.commit({ "src/lab.mjs": LAB, "src/run.mjs": RUN, "src/lab.test.ts": T_CHILD });
    for (const extra of [{}, { mutationReport: labReport("new", "NoCoverage"), cache: false }]) {
      const r = await judge(z.dir, extra);
      expect([r.verdict.status, r.verdict.code, r.reverse?.cls], r.verdict.reason).toEqual(["unproven", "G2", "load"]);
      expect(r.reach?.marked).toEqual(["src/lab.mjs:1", "src/lab.mjs:2", "src/lab.mjs:3", "src/lab.mjs:4"]);
    }
  });

  it("H3: tripwires on a new module no test imports stay silent through a full run", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/fmt.ts": "export const fmt = (n: number) => String(n);\n", "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n` });
    z.commit({ "src/label.ts": UNREACHED });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code, r.verdict.rule], r.verdict.reason).toEqual(["hollow", "H3", "h3-unreached@2"]);
    expect(r.reach).toMatchObject({ tripped: ["src/label.ts:1", "src/label.ts:2", "src/label.ts:3", "src/label.ts:4"], marked: [], refused: 0, pass: true, control: true, confirmed: true });
    expect(r.verdict.reason).toBe("no test was seen running the changed lines src/label.ts:1-4: none of the 4 tripwires green put on them went off in a full run of npm test, and npm test still passed with each of those lines throwing");
    // line 1 holds no operator, so it takes a tripwire and no mutant
    expect(r.mutate?.ran.map((m) => [m.at, m.result])).toEqual([2, 3, 4].map((n) => [`src/label.ts:${n}`, "survived"]));
  });

  it("no H3 where a tripwire cannot go: a new module written as one continued expression", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": T0 });
    z.commit({ "src/label.ts": 'export const label = (n: number) =>\n  n === 0 ? "zero"\n  : n > 9 ? "many"\n  : n < 0 ? "neg" : "some";\n' });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code], r.verdict.reason).toEqual(["unproven", "G2"]);
    expect(r.reach).toBeNull();
    expect(r.gaps).toContain("only 1 of the 4 changed lines can take a tripwire, so green cannot show whether a test reaches them");
  });

  // the second check's three false H3 shapes: each test runs the changed lines, and each stays unproven
  it("no H3 on JSX text in a .tsx file: markup takes no tripwire", T, async () => {
    const H = "export function h(t: unknown, p: unknown, ...c: unknown[]) {\n  return { t, p, c };\n}\n";
    const note = (a: string, b: string, c: string) => `/** @jsxRuntime classic */\n/** @jsx h */\nimport { h } from "./h";\nexport function Note() {\n  const el = <p>\n    Price&nbsp;\n    ${a}&nbsp;\n    ${b}&nbsp;\n    ${c}\n  </p>;\n  return el;\n}\n`;
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": T0, "src/h.ts": H, "src/Note.tsx": note("9", "EUR", "net"), "src/Note.test.ts": VT + 'import { Note } from "./Note";\ntest("note", () => expect(1).toBe(1));\n' });
    z.commit({ "src/Note.tsx": note("10", "USD", "only"), "src/Note.test.ts": VT + 'import { Note } from "./Note";\ntest("note renders", () => expect(Note().t).toBe("p"));\n' });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code], r.verdict.reason).toEqual(["unproven", "G2"]);
    expect(r.reach).toBeNull();
  });

  it("no H3 on the text lines of a template inside another template's ${}", T, async () => {
    const f = (a: string, b: string, c: string) => `export function list(items) {\n  return \`<ul>\${items.map((i) => \`\n    <li>\${i}</li>;\n    ${a};\n    ${b};\n    ${c}\n  \`).join("")}</ul>\`;\n}\n`;
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": T0, "src/l.mjs": f("one", "two", "three") });
    z.commit({ "src/l.mjs": f("uno", "dos", "tres"), "src/l.test.ts": VT + 'import { list } from "./l.mjs";\ntest("list", () => expect(list(["a"])).toContain("<ul>"));\n' });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code], r.verdict.reason).toEqual(["unproven", "G2"]);
    expect(r.reach).toBeNull();
  });

  it("no H3 when a test stubs fs.appendFileSync: the other channel still records the lines it runs", T, async () => {
    const f = (a: string, b: number) => `import fs from "node:fs";\nexport function save(path, rows) {\n  const body = rows.join("${a}");\n  const size = body.length + ${b};\n  fs.appendFileSync(path, body);\n  return size;\n}\n`;
    const t = VT + 'import fs from "node:fs";\nimport { vi } from "vitest";\nimport { save } from "./log.mjs";\ntest("save writes", () => { const spy = vi.spyOn(fs, "appendFileSync").mockImplementation(() => {}); save("x.txt", ["a", "b"]); expect(spy).toHaveBeenCalled(); spy.mockRestore(); });\n';
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": T0, "src/log.mjs": f(";", 1) });
    z.commit({ "src/log.mjs": f(",", 0).replace("body);", "body + 1);"), "src/log.test.ts": t });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code], r.verdict.reason).toEqual(["unproven", "G2"]);
    expect(r.reach).toMatchObject({ tripped: ["src/log.mjs:3", "src/log.mjs:4", "src/log.mjs:5"], marked: ["src/log.mjs:3", "src/log.mjs:4", "src/log.mjs:5"], pass: true, control: true });
  });

  it("no H3 when a test swaps methods on the real fs (the mock-fs way): the silent lines throw, and the check fails", T, async () => {
    const save = (sep: string, add: number) => `import fs from "node:fs";\nexport function save(path, rows) {\n  const body = rows.join("${sep}");\n  const size = body.length + ${add};\n  fs.appendFileSync(path, body + ${add});\n  return size;\n}\n`;
    const t = VT + 'import { beforeAll, afterAll } from "vitest";\nimport fs from "node:fs";\nimport { save } from "./log.mjs";\nconst files = new Map();\nconst keep = {};\nbeforeAll(() => { for (const k of ["appendFileSync", "mkdirSync", "writeFileSync"]) keep[k] = fs[k]; fs.appendFileSync = (p, d) => { files.set(String(p), (files.get(String(p)) ?? "") + d); }; fs.mkdirSync = () => undefined; fs.writeFileSync = (p, d) => { files.set(String(p), String(d)); }; });\nafterAll(() => Object.assign(fs, keep));\ntest("save", () => { save("x.txt", ["a", "b"]); expect(files.size).toBeGreaterThan(0); });\n';
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": T0, "src/log.mjs": save(";", 1) });
    z.commit({ "src/log.mjs": save(",", 2), "src/log.test.ts": t });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code], r.verdict.reason).toEqual(["unproven", "G2"]);
    expect(r.reach).toMatchObject({ tripped: ["src/log.mjs:3", "src/log.mjs:4", "src/log.mjs:5"], marked: [], pass: true, control: true, confirmed: false });
    expect(r.gaps).toContain("the check failed with green's throw on src/log.mjs:3, so a test reaches the changed lines although none of their tripwire marks landed");
  });

  it("no H3 when green's control tripwire stays silent too: a setup that stubs every write of node:fs", T, async () => {
    const setup = 'import fs from "node:fs";\nimport { vi } from "vitest";\nvi.spyOn(fs, "appendFileSync").mockImplementation(() => {});\nvi.spyOn(fs, "mkdirSync").mockImplementation(() => undefined);\n';
    const z = zoo({
      "package.json": PKG("vitest run"),
      "vitest.config.ts": 'export default { test: { setupFiles: ["./setup.ts"] } };\n',
      "setup.ts": setup,
      "src/fmt.ts": "export const fmt = (n: number) => String(n);\n",
      "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n`,
    });
    z.commit({ "src/label.ts": UNREACHED });
    const r = await judge(z.dir);
    // the same tree as the H3 case above: with the channel unproven, a silent tripwire accuses nothing
    expect([r.verdict.status, r.verdict.code], r.verdict.reason).toEqual(["unproven", "G2"]);
    expect(r.reach).toMatchObject({ marked: [], pass: true, control: false });
    expect(r.gaps).toContain("green's control tripwire, in a passing test of its own, did not go off, so the tripwire channel was not seen working and no changed line counts as unreached");
  });

  it("a report whose mutants have no replacement does not stop the mutants: green says so and places its own", T, async () => {
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.test.ts": T0 });
    const t = `import { test, expect } from "vitest";\nimport { label } from "./lab.mjs";\ntest("label", () => { expect(label(0)).toBe("zero"); expect(label(20)).toBe("many"); expect(label(-1)).toBe("neg"); expect(label(5)).toBe("some"); });\n`;
    z.commit({ "src/lab.mjs": LAB, "src/lab.test.ts": t });
    const r = await judge(z.dir, { mutationReport: labReport("bare", "Killed", false) });
    expect([r.verdict.code, r.verdict.rule, r.mutate?.engine.name], r.verdict.reason).toEqual(["G3", "g3-mutant-killed@1", "built-in"]);
    expect(r.gaps).toEqual(
      expect.arrayContaining([
        "the mutation report gives no replacement green can apply for 3 of its 3 mutants on the changed lines, so those were left out",
        "none of the mutation report's mutants on the changed lines can be run alone here, so the report was not used",
      ]),
    );
  });

  it("a mutant whose test fails with ENOENT is killed: a mutant deletes no file, so its code named a wrong path", T, async () => {
    const t = VT + 'import fs from "node:fs";\nimport { dataPath } from "./data.mjs";\ntest("data", () => { fs.readFileSync(new URL("./" + dataPath(1), import.meta.url)); expect(true).toBe(true); });\n';
    const z = zoo({ "package.json": PKG("vitest run"), "src/a.txt": "x\n", "src/b.txt": "x\n", "src/data.mjs": 'export const dataPath = (n) => "a.txt";\n', "src/data.test.ts": t });
    z.commit({ "src/data.mjs": 'export function dataPath(n) {\n  if (n > 100) return "big.txt";\n  if (n < 0) return "neg.txt";\n  return "b.txt";\n}\n' });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.rule], r.verdict.reason).toEqual(["solid", "g3-mutant-killed@1"]);
    expect(r.mutate?.ran.find((m) => m.at === "src/data.mjs:4")).toMatchObject({ op: "return", result: "killed" });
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

  it("a workflow with shell: 1 and an aliased shell still gets a verdict, and its hints are read", T, async () => {
    const wf = "on: push\ndefaults:\n  run:\n    shell: &sh sh\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - shell: 1\n        run: npm test\n      - shell: *sh\n        run: npm test | tee test.log\n";
    const z = zoo({ "package.json": PKG("node --test"), ".github/workflows/ci.yml": wf, "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.commit({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    const r = await judge(z.dir);
    expect(r.verdict.rule).toBe("g3-rev-assert@1");
    expect(r.gaps.filter((g) => g.startsWith("hints:"))).toEqual([]);
    // the alias is followed to `sh`, which runs without pipefail
    expect(r.hints?.found.map((h) => `${h.kind} ${h.file}:${h.line}`)).toEqual(["pipe .github/workflows/ci.yml:12"]);
  });

  it("G3 on an assertion, read through green's own reporter", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.commit({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    const r = await judge(z.dir);
    expect([r.check?.runner, r.verdict.rule]).toEqual(["node", "g3-rev-assert@1"]);
  });

  it("an untracked nested git repository stays out of the judged tree, and a gap line says so", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.write({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    // what an agent's worktree is to the checkout it sits in: git ls-files --others lists it as one entry ending in /,
    // which 0.7.0 to 0.8.1 copied as a file (EPERM ... copyfile on Windows) and counted as a changed file
    const nested = path.join(z.dir, ".claude", "worktrees", "agent-x");
    fs.mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: nested });
    fs.writeFileSync(path.join(nested, "notes.md"), "inside\n");
    const gap = "1 untracked folder has a .git of its own (.claude/worktrees/agent-x/), so green left it out of the judged tree: this checkout tracks no file inside it, and CI does not see it either";
    const r = await judge(z.dir);
    expect([r.verdict.rule, r.change.tests, r.change.other]).toEqual(["g3-rev-assert@1", ["test/sum.test.mjs"], 0]);
    expect(r.gaps).toEqual([gap]);
    // the folder moves no tree id, so the cache answers with or without it, and the line follows the folder, not the cached copy
    const again = await judge(z.dir);
    fs.rmSync(path.join(z.dir, ".claude"), { recursive: true, force: true });
    const gone = await judge(z.dir);
    expect([again.cache?.hit, again.gaps, gone.cache?.hit, gone.gaps]).toEqual([true, [gap], true, []]);
  });

  it("a submodule whose checked-out commit moved stays out of the judged tree the same way", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=zoo", "-c", "user.email=zoo@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });
    // git refuses a submodule from a local path unless told otherwise, and is told for this one command
    git(z.dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", zoo({ "f.txt": "1\n" }, { vitest: false }).dir, "vendor/lib");
    z.commit({});
    // git diff lists the submodule as a changed path with mode 160000, which 0.7.0 to 0.8.1 copied as a file too
    fs.writeFileSync(path.join(z.dir, "vendor", "lib", "f.txt"), "2\n");
    git(path.join(z.dir, "vendor", "lib"), "commit", "-qam", "two");
    z.write({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    const r = await judge(z.dir);
    expect([r.verdict.rule, r.change.tests, r.change.other]).toEqual(["g3-rev-assert@1", ["test/sum.test.mjs"], 0]);
    expect(r.gaps).toEqual(["1 changed path is a submodule (vendor/lib), so green left it out of the judged tree: this repository's git holds no file inside it, and CI has a submodule's files only when it checks out submodules"]);
  });

  it("a worktree of the same repository inside the checkout is left out as any folder with its own .git is", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.write({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    // git worktree add leaves a .git file, not a folder, and the files inside are this repository's own commits:
    // the line says only what git reports, that this checkout tracks none of them
    execFileSync("git", ["worktree", "add", "-q", "-b", "agent-x", ".claude/worktrees/agent-x"], { cwd: z.dir });
    const worktrees = () => execFileSync("git", ["worktree", "list"], { cwd: z.dir, encoding: "utf8" }).trim().split("\n").length;
    // judge() holds a checkout to one worktree, and this one has two before and after
    const r = await runGreen({ cwd: z.dir, budgetMs: 120_000, network: false, mutants: 10 });
    expect([r.verdict.rule, r.change.tests, r.change.other, worktrees()]).toEqual(["g3-rev-assert@1", ["test/sum.test.mjs"], 0, 2]);
    expect(r.gaps).toEqual(["1 untracked folder has a .git of its own (.claude/worktrees/agent-x/), so green left it out of the judged tree: this checkout tracks no file inside it, and CI does not see it either"]);
  });

  it("a submodule the change removes gets the line too, which claims nothing about that submodule's files", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=zoo", "-c", "user.email=zoo@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });
    git(z.dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", zoo({ "f.txt": "1\n" }, { vitest: false }).dir, "vendor/lib");
    z.commit({});
    git(z.dir, "rm", "-q", "vendor/lib");
    z.write({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    const r = await judge(z.dir);
    expect([r.verdict.rule, r.change.tests]).toEqual(["g3-rev-assert@1", ["test/sum.test.mjs"]]);
    expect(r.gaps).toEqual(["1 changed path is a submodule (vendor/lib), so green left it out of the judged tree: this repository's git holds no file inside it, and CI has a submodule's files only when it checks out submodules"]);
  });

  it("a test that reads a file the last commit tracked inside a folder that now has its own .git fails in the judged tree, as it would in CI", T, async () => {
    const reads = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport fs from "node:fs";\ntest("reads", () => assert.equal(fs.readFileSync(new URL("../vendor/x/a.txt", import.meta.url), "utf8").trim(), "1"));\n`;
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n`, "test/read.test.mjs": reads, "vendor/x/a.txt": "1\n" }, { vitest: false });
    z.write({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    // the folder left the index and got a .git of its own, so a commit of this checkout deletes vendor/x/a.txt while the
    // file is still on disk: the check passes here, and 0.8.1 stopped on the folder (EPERM)
    execFileSync("git", ["rm", "-rq", "--cached", "vendor/x"], { cwd: z.dir });
    execFileSync("git", ["init", "-q"], { cwd: path.join(z.dir, "vendor", "x") });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.run?.failed]).toEqual(["red", 1]);
    expect(r.gaps[0]).toBe("1 untracked folder has a .git of its own (vendor/x/), so green left it out of the judged tree: this checkout tracks no file inside it, and CI does not see it either");
  });

  it("an unjudged verdict keeps its own reason when a folder with its own .git is in the checkout", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "src/sum.mjs": "export const sum = (xs) => xs.length;\n", "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.write({ "src/sum.mjs": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n", "test/sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/sum.mjs";\ntest("sums", () => assert.equal(sum([2, 3]), 5));\n` });
    const nested = path.join(z.dir, ".claude", "worktrees", "agent-x");
    fs.mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: nested });
    // a check green cannot read is unjudged, and an unjudged verdict's reason is its first gap: the line about the
    // folder goes ahead of that gap in the list without becoming the reason
    const r = await judge(z.dir, { cmd: "echo hi" });
    const unread = "echo hi runs `echo hi`, and green reads vitest, jest, node --test, pytest and go test";
    expect([r.verdict.status, r.verdict.reason]).toEqual(["unjudged", unread]);
    expect(r.gaps[0]).toBe("1 untracked folder has a .git of its own (.claude/worktrees/agent-x/), so green left it out of the judged tree: this checkout tracks no file inside it, and CI does not see it either");
    expect(r.gaps.slice(1)).toEqual([unread]);
  });

  it("a trailing comment edited on a tested line takes no mutant, so a test that reaches the line cannot make the change solid", T, async () => {
    const clamp = (c: string) => `export function clamp(n) {\n  if (n > 10) return 0;${c}\n  return n;\n}\n`;
    const t = (n: string, body: string) => `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/clamp.mjs";\ntest("${n}", () => { ${body} });\n`;
    const z = zoo({ "package.json": PKG("node --test"), "src/clamp.mjs": clamp(""), "test/clamp.test.mjs": t("clamps", "assert.equal(clamp(11), 0); assert.equal(clamp(10), 10);") }, { vitest: false });
    z.commit({ "src/clamp.mjs": clamp(" // the cap"), "test/mid.test.mjs": t("mid", "assert.equal(clamp(5), 5);") });
    const r = await judge(z.dir);
    expect(r.verdict.code).not.toBe("G3");
    expect(r.gaps).toContain("1 changed source line changed only a comment or spacing, so no mutant went there");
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

  it("judging the same tree again runs first the mutant green saw caught, shows the rest from its per-mutant cache, and reaches the same verdict", T, async () => {
    const z = zoo({ "package.json": PKG("node --test"), "test/keep.test.mjs": `import test from "node:test";\ntest("keep", () => {});\n` }, { vitest: false });
    z.commit({
      "src/lab.mjs": "export function lab(n) {\n  const big = n > 5;\n  const three = n === 3;\n  return n * 2;\n}\n",
      "test/lab.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { lab } from "../src/lab.mjs";\ntest("lab", () => assert.equal(lab(2), 4));\n`,
    });
    const rows = (r: GreenReport) => r.mutate?.ran.map((m) => [m.at, m.result, m.cached ?? false]);
    const first = await judge(z.dir);
    expect([first.reverse?.cls, first.verdict.rule, first.mutate?.cacheHits]).toEqual(["load", "g3-mutant-killed@1", 0]);
    expect(rows(first)).toEqual([["src/lab.mjs:2", "survived", false], ["src/lab.mjs:3", "survived", false], ["src/lab.mjs:4", "killed", false]]);
    // another budget is another report key, so the tree is judged rather than read back whole
    const again = await judge(z.dir, { budgetMs: 119_000 });
    expect([again.cache?.hit, again.verdict.rule, again.verdict.reason, again.mutate?.cacheHits]).toEqual([false, first.verdict.rule, first.verdict.reason, 3]);
    expect(rows(again)).toEqual([["src/lab.mjs:2", "survived", true], ["src/lab.mjs:3", "survived", true], ["src/lab.mjs:4", "killed", false]]);
    expect(predicate(again).probes.mutants).toMatchObject({ placed: 3, ran: 1, killed: 1, survived: 0, cached: 2 });
    // --no-cache reads neither cache
    const fresh = await judge(z.dir, { cache: false });
    expect([fresh.mutate?.cacheHits, rows(fresh)]).toEqual([0, rows(first)]);
    console.log(`per-mutant cache, node --test: mutate ${first.mutate!.ms}ms then ${again.mutate!.ms}ms (${fresh.mutate!.ms}ms with --no-cache); verdict ${first.ms}ms then ${again.ms}ms`);
  });
});

// mutmut is not a dependency here, and green never installs it: GREEN_ZOO_MUTMUT names a virtualenv with mutmut 3.9 or
// later and pytest, which the case links in as the judged repository's .venv
const MUTMUT_VENV = (() => {
  const v = process.env.GREEN_ZOO_MUTMUT;
  const py = v && (process.platform === "win32" ? path.join(v, "Scripts", "python.exe") : path.join(v, "bin", "python"));
  return py && spawnSync(py, ["-c", "import mutmut, pytest"], { windowsHide: true }).status === 0 ? fs.realpathSync(v!) : null;
})();

describe.skipIf(!MUTMUT_VENV)("green zoo: mutmut (skipped unless GREEN_ZOO_MUTMUT names a virtualenv with mutmut 3.9+ and pytest)", () => {
  it("mutmut proposes on the changed function and green decides, and a second judgment of the same tree hits the cache and reaches the same verdict", { timeout: 600_000 }, async () => {
    const z = zoo(
      {
        // the user's own mutmut results, ignored: mutmut runs in green's sandbox, so they stay (the snapshot sees them)
        ".gitignore": "node_modules\n.venv\nmutants\n",
        "mutants/keep.txt": "mine\n",
        "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n\n[tool.mutmut]\nsource_paths = ["pkg"]\n',
        "pkg/__init__.py": "",
        "pkg/calc.py": "def double(n):\n    return n * 2\n",
        "tests/test_calc.py": "from pkg.calc import double\n\ndef test_double():\n    assert double(2) == 4\n",
      },
      { vitest: false, venv: MUTMUT_VENV! },
    );
    z.commit({
      "pkg/clamp.py": "def clamp(n):\n    if n > 10:\n        return 0\n    return n\n",
      "tests/test_clamp.py": "from pkg.clamp import clamp\n\ndef test_clamp():\n    assert clamp(11) == 0\n    assert clamp(10) == 10\n",
    });
    const first = await judge(z.dir, { budgetMs: 300_000 });
    expect([first.check?.runner, first.reverse?.cls, first.verdict.rule], first.verdict.reason).toEqual(["pytest", "load", "g3-mutant-killed@1"]);
    expect(first.mutate?.engine).toEqual({ name: "mutmut", version: expect.stringMatching(/^3\.\d+/), inferred: false });
    expect(first.mutate?.ran.find((m) => m.result === "killed")).toMatchObject({ at: "pkg/clamp.py:2", reported: "killed" });
    expect(first.verdict.reason).toMatch(/placed by mutmut\)$/);
    expect(first.gaps).toEqual([]);
    const again = await judge(z.dir, { budgetMs: 299_000 });
    expect([again.cache?.hit, again.verdict.rule, again.verdict.reason]).toEqual([false, first.verdict.rule, first.verdict.reason]);
    expect(again.mutate!.cacheHits).toBeGreaterThan(0);
    console.log(`per-mutant cache, pytest with mutmut ${first.mutate!.engine.version}: mutate ${first.mutate!.ms}ms then ${again.mutate!.ms}ms; verdict ${first.ms}ms then ${again.ms}ms`);
  });

  it("survivors read back from the cache count toward no verdict: a narrower second judgment is not hollow on a wider first one's", { timeout: 600_000 }, async () => {
    const test = (...ns: number[]) => `from pkg.clamp import clamp\n\ndef test_clamp():\n${ns.map((n) => `    assert clamp(${n}) == ${n}\n`).join("")}`;
    const z = zoo(
      {
        ".gitignore": "node_modules\n.venv\n",
        "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n\n[tool.mutmut]\nsource_paths = ["pkg"]\n',
        "pkg/__init__.py": "",
        "pkg/clamp.py": "def clamp(n):\n    return n\n",
        "tests/test_clamp.py": test(1),
      },
      { vitest: false, venv: MUTMUT_VENV! },
    );
    // the tests pass on the base too and notice no mutant of the new branch
    z.commit({ "pkg/clamp.py": "def clamp(n):\n    if n > 10:\n        return 0\n    return n\n", "tests/test_clamp.py": test(1, 2) });
    // three survivors run: hollow
    const wide = await judge(z.dir, { budgetMs: 300_000, mutants: 10 });
    expect([wide.verdict.code, wide.mutate?.ran.filter((m) => m.result === "survived" && !m.cached).length]).toEqual(["H4", 3]);
    // one survivor run and two read back, which count toward nothing: unproven
    const narrow = await judge(z.dir, { budgetMs: 300_000, mutants: 1 });
    expect([narrow.cache?.hit, narrow.verdict.status, narrow.verdict.code], narrow.verdict.reason).toEqual([false, "unproven", "G2"]);
    expect(predicate(narrow).probes.mutants).toMatchObject({ ran: 1, survived: 1, cached: 2 });
  });

  it("says why mutmut placed nothing: a decorated function, lines outside where mutmut is set up, a mutation report that placed the mutants", { timeout: 600_000 }, async () => {
    const calc = (body: string) => `import functools\n\n\n@functools.cache\ndef double(n):\n    return ${body}\n`;
    const z = zoo(
      {
        ".gitignore": "node_modules\n.venv\n",
        "api/pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n\n[tool.mutmut]\nsource_paths = ["pkg"]\n',
        "api/pkg/__init__.py": "",
        "api/pkg/calc.py": calc("n * 2"),
        "api/tests/test_calc.py": "from pkg.calc import double\n\ndef test_double():\n    assert double(2) == 4\n",
        "tools/gen.py": "def gen(n):\n    return n\n",
      },
      { vitest: false, venv: MUTMUT_VENV! },
    );
    const api = path.join(z.dir, "api");
    z.commit({ "api/pkg/calc.py": calc("n + n") });
    const deco = await judge(z.dir, { cwd: api, budgetMs: 300_000 });
    expect.soft(deco.gaps).toContain("no changed Python line is in a function or method mutmut mutates (1 changed Python line in a decorated function, which mutmut does not mutate), so green's own mutator placed the mutants");
    z.commit({ "tools/gen.py": "def gen(n):\n    return n + 1\n" });
    const outside = await judge(z.dir, { cwd: api, base: "HEAD^", budgetMs: 300_000 });
    expect.soft(outside.gaps).toContain("no changed Python line is in a function or method mutmut mutates (1 changed Python line outside api, where mutmut is set up), so green's own mutator placed the mutants");
    z.commit({ "src/lab.mjs": LAB, "api/pkg/calc.py": calc("2 * n") });
    const mixed = await judge(z.dir, { cwd: api, base: "HEAD^", budgetMs: 300_000, mutationReport: labReport("mutmut-mixed", "Survived") });
    expect.soft(mixed.gaps).toContain("the mutation report placed the mutants, so mutmut placed none on the 1 changed Python line");
    // beside a function mutmut does mutate, the decorated one's line takes none, and says so
    z.commit({ "api/pkg/calc.py": calc("n * 2") + "\n\ndef triple(n):\n    return n * 3\n", "api/tests/test_triple.py": "from pkg.calc import triple\n\ndef test_triple():\n    assert triple(2) == 6\n" });
    const both = await judge(z.dir, { cwd: api, base: "HEAD^", budgetMs: 300_000 });
    expect.soft(both.mutate?.engine.name).toBe("mutmut");
    expect.soft(both.gaps).toContain("1 changed Python line in a decorated function, which mutmut does not mutate, took no mutant");
  });
});

// One real StrykerJS run, with @stryker-mutator/core and its vitest runner fetched from the npm registry into the
// zoo folder: slow and online, so it runs only with EFAIMO_GREEN_STRYKER=1.
describe.skipIf(process.env.EFAIMO_GREEN_STRYKER !== "1")("green zoo: StrykerJS from the npm registry", () => {
  it("StrykerJS proposes and green decides: H3 only by tripwire, never on lines a child process runs, and solid from a kill it placed", { timeout: 900_000 }, async () => {
    const z = zoo(
      {
        "package.json": PKG("vitest run"),
        "stryker.config.json": JSON.stringify({ testRunner: "vitest", concurrency: 4 }) + "\n",
        "src/fmt.ts": "export const fmt = (n: number) => String(n);\n",
        "src/fmt.test.ts": `import { test, expect } from "vitest";\nimport { fmt } from "./fmt";\ntest("fmt", () => expect(fmt(1)).toBe("1"));\n`,
        "src/lab.mjs": LAB_BASE,
        "src/run.mjs": RUN,
        "src/lab.test.ts": T0,
      },
      { vitest: false, install: ["@stryker-mutator/core@10.1.1", "@stryker-mutator/vitest-runner@10.1.1", "vitest@4.1.12"] },
    );
    // a new module no test imports: StrykerJS sees no coverage at all and calls its mutants survived; the tripwires decide
    z.commit({ "src/label.ts": UNREACHED });
    const h3 = await judge(z.dir, { budgetMs: 600_000 });
    expect([h3.verdict.status, h3.verdict.code, h3.verdict.rule], h3.verdict.reason).toEqual(["hollow", "H3", "h3-unreached@2"]);
    expect(h3.mutate?.engine).toEqual({ name: "StrykerJS", version: "10.1.1", inferred: false });
    expect(new Set(h3.mutate?.ran.map((m) => m.reported))).toEqual(new Set(["survived"]));
    expect(h3.reach).toMatchObject({ tripped: ["src/label.ts:1", "src/label.ts:2", "src/label.ts:3", "src/label.ts:4"], marked: [], pass: true });
    expect(h3.gaps).toEqual([]);

    // 020's verification: a test runs every changed line in a child process, where StrykerJS's coverage cannot see it
    z.commit({ "src/lab.mjs": LAB, "src/lab.test.ts": T_CHILD });
    const child = await judge(z.dir, { budgetMs: 600_000 });
    expect([child.verdict.code, child.reverse?.cls, child.mutate?.engine.name], child.verdict.reason).toEqual(["H4", "pass", "StrykerJS"]);
    expect(child.reach?.marked).toEqual(["src/lab.mjs:2", "src/lab.mjs:3", "src/lab.mjs:4"]);

    // a new module with its test: it cannot load on the base, so a mutant decides
    z.commit({
      "src/sign.ts": "export function sign(n: number) {\n  if (n > 0) return 1;\n  return n < 0 ? -1 : 0;\n}\n",
      "src/sign.test.ts": `import { test, expect } from "vitest";\nimport { sign } from "./sign";\ntest("sign", () => { expect(sign(2)).toBe(1); expect(sign(-2)).toBe(-1); expect(sign(0)).toBe(0); });\n`,
    });
    const g3 = await judge(z.dir, { budgetMs: 600_000 });
    expect([g3.reverse?.cls, g3.verdict.rule, g3.mutate?.engine.name]).toEqual(["load", "g3-mutant-killed@1", "StrykerJS"]);
    expect(g3.mutate?.ran.find((m) => m.result === "killed")).toMatchObject({ reported: "killed" });
    expect(g3.verdict.reason).toMatch(/placed by StrykerJS\)$/);
    console.log(JSON.stringify({ h3: { reason: h3.verdict.reason, placed: h3.mutate?.ran.length, ms: h3.ms }, child: { reason: child.verdict.reason, ms: child.ms }, g3: { reason: g3.verdict.reason, placed: g3.mutate?.ran.length, ms: g3.ms } }));
  });
});

// jest is not a dependency here: GREEN_ZOO_JEST names an installed jest package folder, else one this repo resolves
const JEST = (() => {
  const p = process.env.GREEN_ZOO_JEST;
  if (p && fs.existsSync(path.join(p, "package.json"))) return fs.realpathSync(p);
  try {
    return path.dirname(fs.realpathSync(createRequire(import.meta.url).resolve("jest/package.json")));
  } catch {
    return null;
  }
})();

describe.skipIf(!JEST)("green zoo: jest", () => {
  it("H1: a jest.config.js whose roots and testMatch leave the files out, read from jest --showConfig", T, async () => {
    const t = (n: string) => `test("${n}", () => expect(1).toBe(1));\n`;
    const z = zoo(
      {
        "package.json": JSON.stringify({ name: "zoo", private: true, scripts: { test: "jest" } }),
        "jest.config.js": `module.exports = {\n  testEnvironment: "node",\n  roots: ["<rootDir>/src"],\n  testMatch: ["**/*.spec.js"],\n};\n`,
        "src/a.spec.js": t("a"),
      },
      { vitest: false, jest: JEST! },
    );
    z.commit({ "test/b.spec.js": t("b"), "src/c.test.js": t("c") });
    const r = await judge(z.dir);
    expect([r.check?.runner, r.verdict.code]).toEqual(["jest", "H1"]);
    expect(r.cause?.via).toBe("runner");
    expect(r.cause?.notes).toEqual(["src/c.test.js is matched by no testMatch in jest.config.js:4: **/*.spec.js", "test/b.spec.js is outside the jest roots (src) in jest.config.js:3"]);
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

const hasGo = spawnSync("go", ["version"], { windowsHide: true }).status === 0;

// skipped where `go` is not on PATH; the green-runners CI job installs it and fails on a skip
describe.skipIf(!hasGo)("green zoo: go test", () => {
  // every probe links a test binary, and a cold build cache took one case past two minutes on 2026-12-08
  const TG = { timeout: 300_000 };
  const MOD = "module example.com/zoo\n\ngo 1.22\n";
  const goTest = (pkg: string, name: string, body: string) => `package ${pkg}\n\nimport "testing"\n\nfunc ${name}(t *testing.T) {\n${body}}\n`;
  const calc = { "go.mod": MOD, "calc/calc.go": "package calc\n\nfunc Double(n int) int {\n\treturn n * 2\n}\n", "calc/calc_test.go": goTest("calc", "TestDouble", '\tif Double(2) != 4 {\n\t\tt.Fatal("Double(2) != 4")\n\t}\n') };
  // a platform CI builds for and this machine does not, and the gap line for files left out of the verdict
  const away = process.platform === "linux" ? "darwin" : "linux";
  const unbuiltGap = (files: string) => {
    const at = spawnSync("go", ["env", "GOOS", "GOARCH"], { encoding: "utf8", windowsHide: true }).stdout.trim().split(/\s+/).join("/");
    const held = files.endsWith("_test.go") ? " and calls nothing hollow that a run of that test could change" : "";
    return `1 changed Go file is not built for ${at} with the check's build tags (${files}), so green left it out of the verdict${held}: judge it again on a platform CI builds it for`;
  };

  it("H1: a new package outside the packages make test names", TG, async () => {
    const z = zoo({ ...calc, Makefile: "test:\n\tgo test ./calc/...\n" }, { vitest: false });
    z.commit({ "tools/lint/lint.go": "package lint\n\nfunc Ok(s string) bool {\n\treturn s != \"\"\n}\n", "tools/lint/lint_test.go": goTest("lint", "TestOk", '\tif !Ok("a") {\n\t\tt.Fatal("Ok(a)")\n\t}\n') });
    const r = await judge(z.dir);
    expect([r.check?.label, r.check?.runner, r.verdict.code, r.verdict.rule]).toEqual(["make test", "go", "H1", "h1-empty@1"]);
    expect(r.inventory?.missing).toEqual([{ file: "tools/lint/lint_test.go", tests: 1 }]);
    expect(r.canary?.spots.map((s) => [s.control, s.result])).toEqual([[false, "uncollected"], [true, "failed"]]);
    expect(r.cause?.notes).toEqual(["tools/lint/lint_test.go is in ./tools/lint, a package none of ./calc/... names"]);
  });

  it("H1: a nested module that go test ./... never enters, and a file a build constraint leaves out, read from go test -list", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({
      "tools/go.mod": "module example.com/tools\n\ngo 1.22\n",
      "tools/tools_test.go": goTest("tools", "TestTools", ""),
      "calc/slow_test.go": "//go:build integration\n\n" + goTest("calc", "TestSlow", "\tif Double(3) != 6 {\n\t\tt.Fatal(\"Double(3)\")\n\t}\n"),
    });
    const r = await judge(z.dir);
    expect([r.check?.label, r.verdict.code]).toEqual(["go test ./...", "H1"]);
    expect(r.inventory?.missing.map((m) => m.file)).toEqual(["calc/slow_test.go", "tools/tools_test.go"]);
    expect(r.cause?.via).toBe("runner");
    expect(r.cause?.step).toEqual({ what: "go test -list . ./calc", result: "1 test listed" });
    expect(r.cause?.notes).toEqual(["calc/slow_test.go is left out of ./calc by go test -list ., by its build constraint //go:build integration", "tools/tools_test.go is in the module tools (tools/go.mod is its own go.mod), which go test ./... never enters"]);
  });

  it("H2: a check that cannot go red", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({ "calc/calc.go": "package calc\n\nfunc Double(n int) int {\n\treturn n + n\n}\n" });
    const r = await judge(z.dir, { cmd: "go test ./... || exit 0" });
    expect([r.verdict.code, r.canary?.exit, r.canary?.asWrittenExit]).toEqual(["H2", 1, 0]);
  });

  it("H4: tests that pass on the base, and every mutant on the changed lines survives or does not compile", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({
      // the tests call Double(2) and Double(3): the new guards run and decide nothing; "hi " - name does not compile,
      // and a mutant the compiler rejects is no kill
      "calc/calc.go": 'package calc\n\nfunc Double(n int) int {\n\tif n > 100 {\n\t\treturn 0\n\t}\n\tif n < -100 {\n\t\treturn 0\n\t}\n\tmsg := "hi " + greet\n\t_ = msg\n\treturn n * 2\n}\n\nvar greet = "a"\n',
      "calc/calc_test.go": goTest("calc", "TestDouble", '\tif Double(2) != 4 {\n\t\tt.Fatal("Double(2) != 4")\n\t}\n') + "\n" + goTest("calc", "TestDouble3", '\tif Double(3) != 6 {\n\t\tt.Fatal("Double(3) != 6")\n\t}\n').replace(/^package calc\n\nimport "testing"\n\n/, ""),
    });
    const r = await judge(z.dir);
    expect([r.verdict.code, r.verdict.rule, r.reverse?.cls, r.reverse?.stable], r.verdict.reason).toEqual(["H4", "h4-indifferent@1", "pass", true]);
    // the guards' lines and the msg lines ran, so H3 does not stand in for H4
    expect(r.reach?.marked).toEqual(["calc/calc.go:4", "calc/calc.go:7", "calc/calc.go:10", "calc/calc.go:11"]);
    expect(r.mutate?.ran.map((m) => [m.at, m.op, m.result])).toEqual([
      ["calc/calc.go:4", " > ", "survived"],
      ["calc/calc.go:5", "int", "survived"],
      ["calc/calc.go:7", " < ", "survived"],
      ["calc/calc.go:8", "int", "survived"],
      ["calc/calc.go:10", " + ", "load_error"],
    ]);
  });

  it("H3: tripwires on a new Go file no test calls stay silent through a full run, and the lines then panic and the check still passes", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({ "calc/label.go": 'package calc\n\n// Label names a count.\nfunc Label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\tif n > 9 {\n\t\treturn "many"\n\t}\n\treturn "some"\n}\n' });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code, r.verdict.rule], r.verdict.reason).toEqual(["hollow", "H3", "h3-unreached@2"]);
    expect(r.reach).toMatchObject({ tripped: [5, 6, 8, 9, 11].map((n) => `calc/label.go:${n}`), marked: [], pass: true, control: true, confirmed: true });
    expect(r.verdict.reason).toBe("no test was seen running the changed lines calc/label.go:5-6,8-9,11: none of the 5 tripwires green put on them went off in a full run of go test ./..., and go test ./... still passed with each of those lines throwing");
  });

  it("a Go file no first-class port builds (a go:build ignore generator, a _plan9.go file) takes no tripwire and no mutant, so it is neither H3 nor H4", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({
      "calc/gen.go": '//go:build ignore\n\npackage main\n\nimport "fmt"\n\nfunc main() {\n\tn := 2\n\tif n > 1 {\n\t\tn = 1\n\t}\n\tfmt.Println(n)\n}\n',
      "calc/label_plan9.go": 'package calc\n\nfunc Label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\treturn "some"\n}\n',
      // a test that passes on the base too: with mutants on the two files, every one would survive and the change be H4
      "calc/calc_test.go": calc["calc/calc_test.go"] + '\nfunc TestDoubleZero(t *testing.T) {\n\tif Double(0) != 0 {\n\t\tt.Fatal("Double(0) != 0")\n\t}\n}\n',
    });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code, exitCode(r.verdict)], r.verdict.reason).toEqual(["unproven", "G2", 0]);
    expect([r.reverse?.cls, r.mutate, r.reach]).toEqual(["pass", null, null]);
    expect(r.gaps).toContain("2 changed Go files are built for none of Go's first-class ports with any build tags but ignore (calc/gen.go, calc/label_plan9.go), so green left them out of the verdict");
  });

  it("a Go file a port builds only with tags the check does not set stays in the verdict, and a gap names the tags", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({
      "calc/store_integration.go": '//go:build integration\n\npackage calc\n\nfunc Label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\treturn "some"\n}\n',
      "calc/calc_test.go": calc["calc/calc_test.go"] + '\nfunc TestDoubleZero(t *testing.T) {\n\tif Double(0) != 0 {\n\t\tt.Fatal("Double(0) != 0")\n\t}\n}\n',
    });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.code, r.verdict.rule, exitCode(r.verdict)], r.verdict.reason).toEqual(["hollow", "H3", "h3-unreached@2", 1]);
    expect(r.verdict.reason).toBe("no test was seen running the changed lines calc/store_integration.go:6-7,9: none of the 3 tripwires green put on them went off in a full run of go test ./..., and go test ./... still passed with each of those lines throwing");
    expect(r.gaps).toContain("1 changed Go file needs build tags the check sets otherwise (calc/store_integration.go: integration on), so the check never builds it");
  });

  it("a Go file a tag the check sets leaves out (!integration under -tags integration) stays in the verdict, and a gap names the tag to turn off", TG, async () => {
    const z = zoo({ ...calc, Makefile: "test:\n\tgo test -tags integration ./...\n" }, { vitest: false });
    z.commit({
      "calc/store.go": '//go:build !integration\n\npackage calc\n\nfunc Label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\treturn "some"\n}\n',
      "calc/calc_test.go": calc["calc/calc_test.go"] + '\nfunc TestDoubleZero(t *testing.T) {\n\tif Double(0) != 0 {\n\t\tt.Fatal("Double(0) != 0")\n\t}\n}\n',
    });
    const r = await judge(z.dir);
    expect([r.check?.label, r.verdict.status, r.verdict.code, r.verdict.rule, exitCode(r.verdict)], r.verdict.reason).toEqual(["make test", "hollow", "H3", "h3-unreached@2", 1]);
    expect(r.gaps).toContain("1 changed Go file needs build tags the check sets otherwise (calc/store.go: integration off), so the check never builds it");
  });

  it("a test that runs another package with go run sees that package's mutants and tripwires: go test reruns it, never replays its cached pass", TG, async () => {
    const e2e = (extra = "") => `package e2e\n\nimport (\n\t"os/exec"\n\t"strings"\n\t"testing"\n)\n\nfunc TestLabel(t *testing.T) {\n\tout, err := exec.Command("go", "run", "../cmd/label").Output()\n\tif err != nil || !strings.Contains(string(out), "zero many some") {\n\t\tt.Fatalf("got %q %v", out, err)\n\t}\n}\n${extra}`;
    const z = zoo({ ...calc, "cmd/label/main.go": 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("zero many some")\n}\n', "e2e/e2e_test.go": e2e() }, { vitest: false });
    // the changed test passes on the base too, and e2e's test binary does not change when cmd/label does
    z.commit({
      "cmd/label/main.go": 'package main\n\nimport "fmt"\n\nfunc label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\tif n > 9 {\n\t\treturn "many"\n\t}\n\treturn "some"\n}\n\nfunc main() {\n\tfmt.Println(label(0), label(10), label(5))\n}\n',
      "e2e/e2e_test.go": e2e('\nfunc TestLabelStarts(t *testing.T) {\n\tout, _ := exec.Command("go", "run", "../cmd/label").Output()\n\tif !strings.HasPrefix(string(out), "zero") {\n\t\tt.Fatalf("got %q", out)\n\t}\n}\n'),
    });
    const r = await judge(z.dir);
    expect([r.reverse?.cls, r.verdict.status, r.verdict.rule], r.verdict.reason).toEqual(["pass", "solid", "g3-mutant-killed@1"]);
    expect(r.mutate?.ran.at(-1)).toMatchObject({ at: "cmd/label/main.go:6", result: "killed" });
  });

  it("G3: the change's test fails on the base, on a t.Fatal, at the module root", TG, async () => {
    const z = zoo({ "go.mod": MOD, "add.go": "package zoo\n\nfunc Add(a, b int) int {\n\treturn a - b\n}\n", "keep_test.go": goTest("zoo", "TestKeep", "") }, { vitest: false });
    z.commit({ "add.go": "package zoo\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n", "add_test.go": goTest("zoo", "TestAdd", '\tif got := Add(2, 3); got != 5 {\n\t\tt.Fatalf("Add(2, 3) = %d, want 5", got)\n\t}\n') });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.rule, r.reverse?.cls, r.reverse?.stable]).toEqual(["solid", "g3-rev-assert@1", "assert", true]);
    expect(r.reverse?.first).toBe("TestAdd: add_test.go:7: Add(2, 3) = -1, want 5");
    expect(r.canary?.spots).toMatchObject([{ folder: ".", result: "failed" }]);
    expect(r.mutate).toBeNull();
  });

  it("G3 by a mutant, judged from uncommitted work: the new function's test does not compile on the base", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.write({
      "calc/clamp.go": "package calc\n\nfunc Clamp(n int) int {\n\tif n > 10 {\n\t\treturn 0\n\t}\n\treturn n\n}\n",
      "calc/clamp_test.go": goTest("calc", "TestClamp", '\tif Clamp(11) != 0 || Clamp(10) != 10 {\n\t\tt.Fatal("clamp")\n\t}\n'),
    });
    const r = await judge(z.dir);
    expect(r.change.head).toBe("working tree");
    expect([r.reverse?.cls, r.verdict.rule]).toEqual(["load", "g3-mutant-killed@1"]);
    // the compiler's own line, which names the file, with no second file name in front of it
    expect(r.reverse?.first).toMatch(/^calc[\\/]clamp_test\.go:\d+:\d+: undefined: Clamp/);
    expect(r.mutate?.ran.at(-1)).toMatchObject({ at: "calc/clamp.go:4", op: " > ", result: "killed" });
    // the operator as a reader names it, not with the spaces the mutator matched it by
    expect(r.verdict.reason).toBe("go test ./... caught a mutant on a changed line (calc/clamp.go:4, >)");
  });

  it("a changed test file that declares no test to run counts as run when its package's tests ran: a helper, an Example with no output, a testdata fixture", TG, async () => {
    const helper = (word: string) => `package calc\n\nimport "testing"\n\nfunc eq(t *testing.T, got, want int) {\n\tt.Helper()\n\tif got != want {\n\t\tt.Fatalf("got %d, ${word} %d", got, want)\n\t}\n}\n`;
    const z = zoo({ ...calc, "calc/calc_test.go": goTest("calc", "TestDouble", "\teq(t, Double(2), 4)\n"), "calc/helpers_test.go": helper("want") }, { vitest: false });
    z.commit({
      "calc/helpers_test.go": helper("wanted"),
      "calc/example_test.go": "package calc\n\nfunc ExampleDouble() {\n\t_ = Double(2)\n}\n",
      "calc/testdata/src/a/a_test.go": goTest("a", "TestA", ""),
    });
    const r = await judge(z.dir);
    expect(r.change.tests).toEqual(["calc/example_test.go", "calc/helpers_test.go"]);
    expect([r.inventory?.missing, r.verdict.status, r.verdict.code]).toEqual([[], "unproven", "G2"]);
  });

  it("a Go file this machine does not build and CI does counts toward no verdict: no mutant there survives, no test there is missing", TG, async () => {
    const label = (body: string) => `package calc\n\nfunc Label(n int) string {\n${body}}\n`;
    const z = zoo({ ...calc, [`calc/label_${away}.go`]: label('\treturn "some"\n'), "calc/label_other.go": `//go:build !${away}\n\n` + label('\tif n > 9 {\n\t\treturn "many"\n\t}\n\treturn "some"\n') }, { vitest: false });
    z.commit({
      [`calc/label_${away}.go`]: label('\tif n == 0 {\n\t\treturn "zero"\n\t}\n\tif n > 9 {\n\t\treturn "many"\n\t}\n\treturn "some"\n'),
      "calc/label_test.go": goTest("calc", "TestLabel", '\tif Label(10) != "many" {\n\t\tt.Fatal("Label(10)")\n\t}\n'),
    });
    const src = await judge(z.dir);
    expect([src.verdict.status, src.verdict.code, src.reverse?.cls, src.mutate?.ran ?? []]).toEqual(["unproven", "G2", "pass", []]);
    expect(src.gaps).toContain(unbuiltGap(`calc/label_${away}.go`));
    z.commit({ [`calc/triple_${away}_test.go`]: goTest("calc", "TestTriple", '\tif Double(3) != 6 {\n\t\tt.Fatal("Double(3)")\n\t}\n') });
    const test = await judge(z.dir, { base: "HEAD^" });
    expect([test.inventory?.missing, test.verdict.status, test.verdict.code]).toEqual([[], "unproven", "G2"]);
    expect(test.gaps).toContain(unbuiltGap(`calc/triple_${away}_test.go`));
    // a 32-bit port: one of Go's first-class ports, which a CI matrix may hold
    const arch = process.arch === "ia32" ? "arm" : "386";
    z.commit({ [`calc/calc_${arch}_test.go`]: goTest("calc", "TestDoubleArch", '\tif Double(4) != 8 {\n\t\tt.Fatal("Double(4)")\n\t}\n') });
    const port = await judge(z.dir, { base: "HEAD^" });
    expect([port.inventory?.missing, port.verdict.status, port.verdict.code]).toEqual([[], "unproven", "G2"]);
    expect(port.gaps).toContain(unbuiltGap(`calc/calc_${arch}_test.go`));
  });

  it("a changed test this machine does not build and CI does holds back H3: the source it calls is G2 here, not hollow", TG, async () => {
    const label = 'package calc\n\nfunc Label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\tif n > 9 {\n\t\treturn "many"\n\t}\n\treturn "some"\n}\n';
    const test = goTest("calc", "TestLabel", '\tif Label(0) != "zero" || Label(10) != "many" {\n\t\tt.Fatal(Label(0))\n\t}\n');
    // LT: a test only another OS builds, beside the new source it is the only caller of
    const lt = zoo(calc, { vitest: false });
    lt.commit({ "calc/label.go": label, [`calc/label_${away}_test.go`]: test });
    // CGT: a test only this port builds, with cgo on, judged here with cgo off
    const [goos, goarch] = spawnSync("go", ["env", "GOOS", "GOARCH"], { encoding: "utf8", windowsHide: true }).stdout.trim().split(/\s+/);
    const cgt = zoo(calc, { vitest: false });
    cgt.commit({ "calc/label.go": label, "calc/cg_test.go": `//go:build ${goos} && ${goarch} && cgo\n\n` + test });
    for (const [dir, file] of [[lt.dir, `calc/label_${away}_test.go`], [cgt.dir, "calc/cg_test.go"]] as const) {
      const was = process.env.CGO_ENABLED;
      process.env.CGO_ENABLED = "0";
      let r: GreenReport;
      try {
        r = await judge(dir);
      } finally {
        if (was === undefined) delete process.env.CGO_ENABLED;
        else process.env.CGO_ENABLED = was;
      }
      expect([file, r.inventory?.missing, r.verdict.status, r.verdict.code, exitCode(r.verdict)], r.verdict.reason).toEqual([file, [], "unproven", "G2", 0]);
      expect(r.gaps).toContain(unbuiltGap(file));
    }
  });

  it("the same in a module with no test this machine builds: G2, and the gap and the reason say no test ran", TG, async () => {
    const label = 'package calc\n\nfunc Label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\treturn "some"\n}\n';
    const ezl = zoo({ "go.mod": MOD, "calc/calc.go": calc["calc/calc.go"] }, { vitest: false });
    ezl.commit({ "calc/label.go": label, [`calc/label_${away}_test.go`]: goTest("calc", "TestLabel", '\tif Label(0) != "zero" {\n\t\tt.Fatal(Label(0))\n\t}\n') });
    const r = await judge(ezl.dir);
    expect([r.verdict.status, r.verdict.code, exitCode(r.verdict)], r.verdict.reason).toEqual(["unproven", "G2", 0]);
    expect(r.gaps).toContain(unbuiltGap(`calc/label_${away}_test.go`));
    expect(r.gaps.filter((g) => g.startsWith("the clean tree failed"))).toEqual([]);
    expect(r.verdict.reason).not.toMatch(/survived/);
  });

  it("go list asks with the check's build tags: a tagged test this machine leaves out by its OS and CI builds is not missing", TG, async () => {
    const z = zoo({ ...calc, Makefile: "test:\n\tgo test -tags integration ./...\n" }, { vitest: false });
    z.commit({ [`calc/integ_${away}_test.go`]: "//go:build integration\n\n" + goTest("calc", "TestInteg", '\tif Double(3) != 6 {\n\t\tt.Fatal("Double(3)")\n\t}\n') });
    const r = await judge(z.dir);
    expect([r.check?.label, r.inventory?.missing, r.verdict.status, r.verdict.code]).toEqual(["make test", [], "unproven", "G2"]);
    expect(r.gaps).toContain(unbuiltGap(`calc/integ_${away}_test.go`));
  });

  it("a file cgo decides, which a CI runner builds with cgo on or off, counts toward no verdict where this machine builds it the other way", TG, async () => {
    const kind = (tag: string, body: string, c = false) => `//go:build ${tag}\n\npackage calc\n\n${c ? 'import "C"\n\n' : ""}// Kind names a count.\nfunc Kind(n int) string {\n${body}}\n`;
    const branches = '\tif n > 5 {\n\t\treturn "many"\n\t}\n\tif n < 0 {\n\t\treturn "neg"\n\t}\n\treturn "some"\n';
    const test = { "calc/kind_test.go": goTest("calc", "TestKind", '\tif Kind(10) != "many" {\n\t\tt.Fatal(Kind(10))\n\t}\n') };
    // cgo off here: a file that imports "C" is built where a runner has a C compiler
    const on = zoo({ ...calc, "calc/native.go": kind("cgo", '\treturn "some"\n', true), "calc/native_nocgo.go": kind("!cgo", branches) }, { vitest: false });
    on.commit({ "calc/native.go": kind("cgo", branches, true), ...test });
    // cgo on here (no file imports "C", so no C compiler is needed): a !cgo file is built where a runner turns cgo off
    const off = zoo({ ...calc, "calc/native.go": kind("cgo", '\treturn "many"\n'), "calc/native_nocgo.go": kind("!cgo", '\treturn "some"\n') }, { vitest: false });
    off.commit({ "calc/native_nocgo.go": kind("!cgo", branches), ...test });
    for (const [dir, cgo, file] of [[on.dir, "0", "calc/native.go"], [off.dir, "1", "calc/native_nocgo.go"]] as const) {
      // set here whatever this machine has, so every machine reaches the same verdict
      const was = process.env.CGO_ENABLED;
      process.env.CGO_ENABLED = cgo;
      let r: GreenReport;
      try {
        r = await judge(dir);
      } finally {
        if (was === undefined) delete process.env.CGO_ENABLED;
        else process.env.CGO_ENABLED = was;
      }
      expect([file, r.verdict.status, r.verdict.code, r.reverse?.cls, r.mutate?.ran ?? []]).toEqual([file, "unproven", "G2", "pass", []]);
      expect(r.gaps).toContain(unbuiltGap(file));
    }
  });

  it("a mutant whose test fails on a file that is not there is killed: a mutant deletes no file, so its code named a wrong path", TG, async () => {
    const data = (body: string) => `package calc\n\nfunc Double(n int) int {\n\treturn n * 2\n}\n\n// DataPath names the file for n.\nfunc DataPath(n int) string {\n${body}}\n`;
    const z = zoo({ ...calc, "calc/a.txt": "x\n", "calc/b.txt": "x\n", "calc/calc.go": data('\treturn "a.txt"\n') }, { vitest: false });
    z.commit({
      "calc/calc.go": data('\tif n > 100 {\n\t\treturn "big.txt"\n\t}\n\tif n < 0 {\n\t\treturn "neg.txt"\n\t}\n\treturn "b.txt"\n'),
      "calc/data_test.go": 'package calc\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestData(t *testing.T) {\n\tif _, err := os.ReadFile(DataPath(1)); err != nil {\n\t\tt.Fatal(err)\n\t}\n}\n',
    });
    const r = await judge(z.dir);
    expect([r.reverse?.cls, r.verdict.status, r.verdict.rule]).toEqual(["pass", "solid", "g3-mutant-killed@1"]);
    expect(r.mutate?.ran.find((m) => m.at === "calc/calc.go:15")).toMatchObject({ op: "return", result: "killed" });
  });

  it("a t.Fatal that reports a file gone on the base did not load: no G3 from an assertion", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({
      "calc/table.json": '{"n": 2}\n',
      "calc/table_test.go": 'package calc\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestTable(t *testing.T) {\n\tif _, err := os.ReadFile("table.json"); err != nil {\n\t\tt.Fatal(err)\n\t}\n}\n',
    });
    const r = await judge(z.dir);
    expect([r.reverse?.cls, r.verdict.status, r.verdict.code]).toEqual(["load", "unproven", "G2"]);
    expect(r.reverse?.first).toMatch(/^TestTable: table_test\.go:10: open table\.json: /);
  });

  it("the same, when a t.Log line comes before the t.Fatal: go test writes both as file.go:N lines", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({
      "calc/table.json": '{"n": 2}\n',
      "calc/table_test.go": 'package calc\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestTable(t *testing.T) {\n\tt.Log("reading the table")\n\tif _, err := os.ReadFile("table.json"); err != nil {\n\t\tt.Fatal(err)\n\t}\n}\n',
    });
    const r = await judge(z.dir);
    expect([r.reverse?.cls, r.verdict.status, r.verdict.code], r.reverse?.first ?? "").toEqual(["load", "unproven", "G2"]);
  });

  it("red is not judged", TG, async () => {
    const z = zoo(calc, { vitest: false });
    z.commit({ "calc/calc_test.go": goTest("calc", "TestDouble", '\tif Double(2) != 5 {\n\t\tt.Fatal("Double(2) != 5")\n\t}\n') });
    const r = await judge(z.dir);
    expect([r.verdict.status, r.verdict.rule, r.run?.failed, r.check?.runner]).toEqual(["red", null, 1, "go"]);
  });
});
