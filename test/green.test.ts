import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { explainMissing } from "../src/green/cause.js";
import { kindOf, isHarness } from "../src/green/change.js";
import { resolveCheck, splitScript, words } from "../src/green/check.js";
import { codeMask, diffLines, mutantsFor, mutateLine, onlyInert } from "../src/green/mutate.js";
import { setEnv } from "../src/green/proc.js";
import { splitArgs } from "../src/green/runners.js";
import { decide, exitCode, mutantEvidence, type Evidence } from "../src/green/verdict.js";
import { PrettyUi, wrap } from "../src/green/render.js";
import { spans, type GreenReport } from "../src/green/green.js";
import { findStryker, loadReport, mapStatus, onChangedLines, parseReport, strykerRanges } from "../src/green/engine.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mutation-report", "stryker.json");

const ok = { exit: 0, passed: 5, failed: 0, timedOut: false, failedStep: null };
const canary = { planted: 1, failed: 1, passed: 0, uncollected: 0, broken: 0, exit: 1, asWrittenExit: null };
const ev = (e: Partial<Evidence>): Evidence => ({ bearable: true, run: ok, changedTests: 1, missing: [], canary, reverse: null, mutants: null, ...e });

describe("green verdict rules", () => {
  it("nothing to check when the change cannot bear load", () => {
    const v = decide(ev({ bearable: false }));
    expect(v.status).toBe("nothing to check");
    expect(exitCode(v)).toBe(0);
  });

  it("red is not judged, and exits 2", () => {
    expect(decide(ev({ run: { ...ok, exit: 1, failed: 1 } })).status).toBe("red");
    expect(decide(ev({ run: { ...ok, failedStep: "tsc" } })).status).toBe("red");
    expect(exitCode(decide(ev({ run: { ...ok, exit: 1 } })))).toBe(2);
  });

  it("H1: zero tests, or a changed test file the run never collected", () => {
    expect(decide(ev({ run: { ...ok, passed: 0 } })).code).toBe("H1");
    const v = decide(ev({ missing: ["a.test.ts"] }));
    expect([v.code, v.rule, exitCode(v)]).toEqual(["H1", "h1-empty@1", 1]);
  });

  it("H2: a failing canary that leaves the exit code at 0, or one reported as passing", () => {
    expect(decide(ev({ canary: { ...canary, exit: 0 } })).code).toBe("H2");
    expect(decide(ev({ canary: { ...canary, asWrittenExit: 0 } })).code).toBe("H2");
    expect(decide(ev({ canary: { ...canary, failed: 0, passed: 1 } })).code).toBe("H2");
  });

  it("G3 needs a caught canary and a stable red caused by the change", () => {
    expect(decide(ev({ reverse: { cls: "assert", stable: true } })).code).toBe("G3");
    expect(decide(ev({ reverse: { cls: "assert", stable: false } })).code).toBe("G2");
    expect(decide(ev({ canary: { ...canary, failed: 0, uncollected: 1 }, reverse: { cls: "assert", stable: true } })).code).toBe("G2");
    expect(decide(ev({ mutants: { killed: 1, survived: 2, other: 0, sane: true } })).rule).toBe("g3-mutant-killed@1");
    // a kill on a tree that then fails clean is flakiness, not evidence
    expect(decide(ev({ mutants: { killed: 1, survived: 0, other: 0, sane: false } })).code).toBe("G2");
  });

  it("H4 only when the tests pass on the base and three or more mutants all survive", () => {
    const pass = { cls: "pass" as const, stable: true };
    expect(decide(ev({ reverse: pass, mutants: { killed: 0, survived: 3, other: 0, sane: true } })).code).toBe("H4");
    expect(decide(ev({ reverse: pass, mutants: { killed: 0, survived: 2, other: 0, sane: true } })).code).toBe("G2");
    // a refactor whose tests pass on the base is not accused on that alone
    expect(decide(ev({ reverse: pass })).code).toBe("G2");
    expect(decide(ev({ reverse: { cls: "load", stable: true }, mutants: { killed: 0, survived: 5, other: 0, sane: true } })).code).toBe("G2");
  });

  it("H3 when a coverage engine reached none of three or more mutants on the changed lines and each stayed green here", () => {
    const un = { killed: 0, survived: 3, other: 0, sane: true, unreached: 3, reached: 0 };
    const v = decide(ev({ mutants: un }));
    expect([v.status, v.code, v.rule, v.level, exitCode(v)]).toEqual(["hollow", "H3", "h3-unreached@1", 2, 1]);
    // before H4: the tests pass on the base too, and the reason is that nothing reaches the lines
    expect(decide(ev({ reverse: { cls: "pass", stable: true }, mutants: un })).code).toBe("H3");
    expect(decide(ev({ reverse: { cls: "load", stable: true }, mutants: un })).code).toBe("H3");
    expect(decide(ev({ mutants: { ...un, survived: 2, unreached: 2 } })).code).toBe("G2");
    // the engine saw a test reach one of them, the reverse probe failed on an assertion, or the clean tree failed
    expect(decide(ev({ mutants: { ...un, reached: 1 } })).code).toBe("G2");
    expect(decide(ev({ reverse: { cls: "assert", stable: false }, mutants: un })).code).toBe("G2");
    expect(decide(ev({ mutants: { ...un, sane: false } })).code).toBe("G2");
    // a mutant green ran and the check caught decides solid first
    expect(decide(ev({ mutants: { ...un, killed: 1 } })).code).toBe("G3");
  });

  it("an engine's word, or a report made elsewhere, never decides until green runs the mutant alone", () => {
    const rep = loadReport(FIXTURE).report;
    const text = rep.files.get("src/label.ts")!.source!;
    const rows = onChangedLines(rep, new Map([["src/label.ts", [2, 4]]]), () => text).mutants.map((m) => ({ at: `${m.file}:${m.line}`, reported: m.reported }));
    expect(rows.filter((m) => m.reported === "killed")).toHaveLength(2);
    // the report says killed twice, and green ran nothing: inferred, so it is not solid
    expect(decide(ev({ mutants: mutantEvidence(rows, true) })).code).toBe("G2");
    const ranOne = rows.map((m, i) => (i === rows.findIndex((x) => x.reported === "killed") ? { ...m, result: "killed" } : m));
    expect(decide(ev({ mutants: mutantEvidence(ranOne, true) })).rule).toBe("g3-mutant-killed@1");
    // unreached rows count toward H3 only once each stayed green in green's own run
    const un = [1, 2, 3].map((n) => ({ at: `a.ts:${n}`, reported: "unreached" }));
    expect(decide(ev({ mutants: mutantEvidence(un, true) })).code).toBe("G2");
    expect(mutantEvidence(un.map((m) => ({ ...m, result: "survived" })), true)).toEqual({ killed: 0, survived: 3, other: 0, sane: true, unreached: 3, reached: 0 });
    expect(decide(ev({ mutants: mutantEvidence(un.map((m) => ({ ...m, result: "survived" })), true) })).code).toBe("H3");
  });
});

describe("green check resolution", () => {
  it("splits at top-level operators and keeps quoted ones", () => {
    expect(splitScript(`tsc -p x && vitest run || echo "a || b"`).map((s) => [s.text, s.op])).toEqual([
      ["tsc -p x", "&&"],
      ["vitest run", "||"],
      [`echo "a || b"`, null],
    ]);
    expect(splitScript("vitest run 2>&1 | tee log").map((s) => s.op)).toEqual(["|", null]);
  });

  it("drops redirections and unquotes words", () => {
    expect(words(`vitest run "a b" > out.txt 2>&1`)).toEqual(["vitest", "run", "a b"]);
  });

  function pkgDir(scripts: Record<string, string>, lock?: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-check-"));
    fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts }));
    if (lock) fs.writeFileSync(path.join(d, lock), "");
    return d;
  }

  it("expands scripts down to the runner, with pretest for npm", () => {
    const d = pkgDir({ pretest: "tsc", test: "npm run unit -- --coverage", unit: "cross-env NODE_ENV=test vitest run" });
    const c = resolveCheck(d, "", undefined);
    expect(c.label).toBe("npm test");
    expect(c.runner).toEqual({ runner: "vitest", args: ["run", "--coverage"], env: { NODE_ENV: "test" } });
    expect(c.steps.map((s) => s.kind)).toEqual(["shell", "runner"]);
    expect(c.wrapped).toBe(false);
  });

  it("marks a check whose exit code can differ from its runner's", () => {
    const c = resolveCheck(pkgDir({ test: "vitest run || true" }, "pnpm-lock.yaml"), "", undefined);
    expect([c.label, c.wrapped, c.asWritten]).toEqual(["pnpm test", true, "vitest run || true"]);
  });

  it("finds node --test and python -m pytest, and refuses two runners", () => {
    expect(resolveCheck(pkgDir({ test: "node --test test/" }), "", undefined).runner?.runner).toBe("node");
    expect(resolveCheck(pkgDir({}), "", "python -m pytest -q").runner).toMatchObject({ runner: "pytest", args: ["-q"], exe: "python" });
    expect(() => resolveCheck(pkgDir({ test: "vitest run && node --test" }), "", undefined)).toThrow(/vitest and node/);
    expect(() => resolveCheck(pkgDir({ test: 'echo "Error: no test specified" && exit 1' }), "", undefined)).toThrow(/placeholder/);
  });

  function mono(top: object, pkgs: Record<string, object>, extra: Record<string, string> = {}): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-mono-"));
    fs.writeFileSync(path.join(d, "package.json"), JSON.stringify(top));
    for (const [dir, p] of Object.entries(pkgs)) {
      fs.mkdirSync(path.join(d, dir), { recursive: true });
      fs.writeFileSync(path.join(d, dir, "package.json"), JSON.stringify(p));
    }
    for (const [f, body] of Object.entries(extra)) fs.writeFileSync(path.join(d, f), body);
    return d;
  }

  it("follows a script into the workspace package it hands the test to", () => {
    const pkgs = { "packages/core": { name: "@x/core", scripts: { pretest: "tsc", test: "vitest run" } }, "packages/ui": { name: "@x/ui", scripts: { test: "vitest run --dom" } }, "apps/a": { name: "a" } };
    const one = resolveCheck(mono({ workspaces: ["packages/*", "apps/*"], scripts: { test: "npm run test -w @x/core" } }, pkgs), "", undefined);
    expect([one.runnerDir, one.asWritten, one.steps.map((s) => `${s.kind}:${s.dir}`)]).toEqual(["packages/core", "(in packages/core) tsc && (in packages/core) vitest run", ["shell:packages/core", "runner:packages/core"]]);
    const all = resolveCheck(mono({ workspaces: ["packages/*", "apps/*"], scripts: { test: "npm test --workspaces --if-present" } }, pkgs), "", undefined);
    expect(all.steps.flatMap((s) => (s.kind === "runner" ? [s.dir] : []))).toEqual(["packages/core", "packages/ui"]);
    const pn = { "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  # apps later\n", "pnpm-lock.yaml": "" };
    expect(resolveCheck(mono({ scripts: { test: "pnpm --filter ./packages/ui test" } }, pkgs, pn), "", undefined).runnerDir).toBe("packages/ui");
    expect(resolveCheck(mono({ scripts: { test: "pnpm -r test" } }, pkgs, pn), "", undefined).steps.filter((s) => s.kind === "runner")).toHaveLength(2);
    expect(resolveCheck(mono({ scripts: { test: "pnpm --filter @x/* test" } }, pkgs, pn), "", undefined).steps.filter((s) => s.kind === "runner")).toHaveLength(2);
  });

  it("leaves a script that names itself as written", () => {
    const c = resolveCheck(mono({ scripts: { test: "npm test" } }, {}), "", undefined);
    expect([c.runner, c.asWritten]).toEqual([null, "npm test"]);
  });

  it("says why jest never collected a file outside its roots", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-check-"));
    fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts: { test: "jest" }, jest: { roots: ["<rootDir>/src"] } }));
    const never = async () => {
      throw new Error("not asked");
    };
    const c = await explainMissing(d, resolveCheck(d, "", undefined), ["test/a.test.js"], never, null);
    expect(c).toEqual({ step: { what: "package.json", result: "roots src" }, notes: ["it is outside the jest roots in package.json"] });
    expect((await explainMissing(d, resolveCheck(d, "", undefined), ["src/deep/a.test.js"], never, null)).notes).toEqual([]);
  });

  it("splits runner arguments into flags and file filters", () => {
    expect(splitArgs(["run", "--project", "a", "--coverage", "src/x.test.ts"], new Set(["--project"]))).toEqual({
      flags: ["--project", "a", "--coverage"],
      positionals: ["run", "src/x.test.ts"],
    });
  });
});

describe("green change classification", () => {
  it("knows tests, support, runner config and source by name", () => {
    expect(["a/b.test.ts", "x/__tests__/y.tsx", "tests/test_a.py", "pkg/a_test.py"].map(kindOf)).toEqual(["test", "test", "test", "test"]);
    expect(["test/helpers.ts", "tests/conftest.py", "test/fixtures/x.json"].map(kindOf)).toEqual(["support", "support", "support"]);
    expect(["vitest.config.ts", "package.json", "setup.py", "tsconfig.build.json"].map(kindOf)).toEqual(["config", "config", "config", "config"]);
    expect(["src/a.ts", "lib/b.py", "types.d.ts", "README.md"].map(kindOf)).toEqual(["source", "source", "other", "other"]);
    expect(["vitest.workspace.ts", "apps/a/vite.config.ts", "jest.config.js", "package.json"].map(isHarness)).toEqual([true, true, true, false]);
  });
});

describe("green mutation", () => {
  const mask = (s: string) => codeMask(s);
  it("mutates code, never a string or a comment", () => {
    expect(mutateLine(`if (a === b) return 1;`, mask(`if (a === b) return 1;`))?.text).toBe(`if (a !== b) return 1;`);
    const s = `log("a === b") // x === y`;
    expect(mutateLine(s, mask(s))).toBeNull();
    expect(mutateLine(`  return total + 1;`, mask(`  return total + 1;`))?.text).toBe(`  return undefined;`);
  });

  it("mutates Python with Python's own operators", () => {
    const py = (s: string) => mutateLine(s, codeMask(s, true), true)?.text ?? null;
    expect(py("    if a == b and c:")).toBe("    if a != b and c:");
    expect(py("    if ok and ready:")).toBe("    if ok or ready:");
    expect(py("    flag = True")).toBe("    flag = False");
    expect(py("    return total + 1")).toBe("    return None");
    expect(py("    return None")).toBeNull();
    expect(py('    log("a == b")  # x == y')).toBeNull();
    const files = new Map([["pkg/calc.py", { text: '"""Doc."""\nimport os\ndef f(n):\n    return n * 2\n', lines: [1, 2, 3, 4] }]]);
    const { pick, skipped } = mutantsFor(files, 5);
    expect(pick.map((m) => [m.line, m.text])).toEqual([[4, "    return None"]]);
    expect(skipped).toEqual({ no_code: 1, import: 1, no_operator: 1 });
  });

  it("reads added and removed lines from a -U0 diff", () => {
    const d = diffLines(["--- a/src/x.ts", "+++ b/src/x.ts", "@@ -3,2 +3 @@", "-old one", "-old two", "+new", "--- /dev/null", "+++ b/src/y.ts", "@@ -0,0 +1,2 @@", "+a", "+b"].join("\n"));
    expect([...d.added]).toEqual([["src/x.ts", [3]], ["src/y.ts", [1, 2]]]);
    expect([...d.removed]).toEqual([["src/x.ts", [3, 4]]]);
  });

  it("fills the cap from the best-ranked files first", () => {
    const text = Array.from({ length: 6 }, (_, i) => `if (v === ${i}) n = 1;`).join("\n");
    const files = new Map([["far.ts", { text, lines: [1, 2, 3, 4, 5, 6] }], ["near.ts", { text, lines: [1, 2] }]]);
    const { pick, eligible } = mutantsFor(files, 3, (f) => (f === "near.ts" ? 0 : 1));
    expect(eligible).toBe(8);
    expect(pick.map((m) => m.file)).toEqual(["near.ts", "near.ts", "far.ts"]);
  });

  it("calls a comment-only edit inert and a changed string live", () => {
    expect(onlyInert([{ text: "const a = 1; // note\n// more\n", lines: [2], python: false }])).toBe(true);
    expect(onlyInert([{ text: 'const a = "x";\n', lines: [1], python: false }])).toBe(false);
    expect(onlyInert([{ text: 'def f():\n    """Doc."""\n    return 1\n', lines: [2], python: true }])).toBe(true);
  });
});

describe("green mutation engines", () => {
  it("maps every mutation-testing-report-schema status", () => {
    const all = ["Killed", "Timeout", "Survived", "NoCoverage", "CompileError", "RuntimeError", "Ignored", "Pending", "SomethingNew"];
    expect(all.map(mapStatus)).toEqual(["killed", "killed", "survived", "unreached", "other", "other", "skipped", "skipped", "other"]);
  });

  it("keeps only mutants that start on an added line, finds the file a report means, and leaves out a stale copy", () => {
    const rep = loadReport(FIXTURE).report;
    expect(rep.framework).toEqual({ name: "StrykerJS", version: "10.1.1" });
    const label = rep.files.get("src/label.ts")!.source!;
    const tree: Record<string, string> = { "src/label.ts": label.replace(/\n/g, "\r\n"), "src/stale.ts": "export const a = 2;\n", "packages/a/lib/util.ts": "export const twice = (n: number) => n * 2;\n" };
    const added = new Map([["src/label.ts", [2, 4]], ["src/stale.ts", [1]], ["packages/a/lib/util.ts", [1]]]);
    const { mutants, stale } = onChangedLines(rep, added, (p) => tree[p] ?? null);
    expect(stale).toEqual(["src/stale.ts"]);
    // ids 4 (line 3) and 10 (starts on line 1) are off the added lines; the CRLF checkout is the same source
    expect(mutants.map((m) => [m.file, m.line, m.op, m.reported])).toEqual([
      ["src/label.ts", 2, "ConditionalExpression", "unreached"],
      ["src/label.ts", 2, "EqualityOperator", "survived"],
      ["src/label.ts", 2, "StringLiteral", "killed"],
      ["src/label.ts", 4, "ConditionalExpression", "other"],
      ["src/label.ts", 4, "EqualityOperator", "other"],
      ["src/label.ts", 4, "StringLiteral", "skipped"],
      ["src/label.ts", 4, "StringLiteral", "skipped"],
      ["src/label.ts", 4, "EqualityOperator", "killed"],
      ["src/label.ts", 2, "ConditionalExpression", "survived"],
      ["packages/a/lib/util.ts", 1, "ArithmeticOperator", "survived"],
    ]);
    const apply = (m: (typeof mutants)[number]) => { const t = tree[m.file]!; return t.slice(0, m.swap!.a) + m.swap!.text + t.slice(m.swap!.b); };
    expect(apply(mutants[1]!).split("\r\n")[1]).toBe('  if (n !== 0) return "zero";');
    expect(apply(mutants[7]!).split("\r\n")[3]).toBe('  return n >= 0 ? "neg" : "some";');
    expect(apply(mutants[9]!)).toBe("export const twice = (n: number) => n / 2;\n");
    // no replacement in the report (a PIT conversion, say): it is shown, and green cannot run it
    expect(mutants[8]!.swap).toBeNull();
  });

  it("reads survivors of a per-test coverage run that has no coverage at all as unreached, and nothing else", () => {
    const survivor = { mutatorName: "X", status: "Survived", replacement: "b", location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } };
    const run = (mutants: object[], config: object) => parseReport({ config, files: { "a.ts": { source: "a\n", mutants } } }, "r");
    const said = (r: ReturnType<typeof parseReport>) => onChangedLines(r, new Map([["a.ts", [1]]]), () => "a\n").mutants.map((m) => m.reported);
    const vitest = { coverageAnalysis: "perTest", testRunner: "vitest" };
    expect(said(run([survivor, survivor], vitest))).toEqual(["unreached", "unreached"]);
    // a covered mutant, a kill, the command runner, or coverage off: Stryker's survived stands
    expect(said(run([survivor, { ...survivor, coveredBy: ["0"] }], vitest))).toEqual(["survived", "survived"]);
    expect(said(run([survivor, { ...survivor, status: "Killed" }], vitest))).toEqual(["survived", "killed"]);
    expect(said(run([survivor], { coverageAnalysis: "perTest", testRunner: "command" }))).toEqual(["survived"]);
    expect(said(run([survivor], { coverageAnalysis: "off", testRunner: "vitest" }))).toEqual(["survived"]);
    expect(said(run([survivor], {}))).toEqual(["survived"]);
  });

  it("refuses a file that is not a report, and reads a path from where the engine ran", () => {
    expect(() => parseReport({ mutants: [] }, "x.json")).toThrow(/not a mutation-testing-report-schema report/);
    expect(() => loadReport(path.join(os.tmpdir(), "no-such-green-report.json"))).toThrow(/cannot read the mutation report/);
    const rep = parseReport({ files: { "src/a.ts": { source: "a\n", mutants: [{ mutatorName: "X", status: "Killed", replacement: "b", location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }] } } }, "r");
    const added = new Map([["packages/a/src/a.ts", [1]], ["packages/b/src/a.ts", [1]]]);
    expect(onChangedLines(rep, added, () => "a\n", "packages/b").mutants.map((m) => m.file)).toEqual(["packages/b/src/a.ts"]);
    // two changed files end the same way and nothing says which: neither is guessed
    expect(onChangedLines(rep, added, () => "a\n").mutants).toEqual([]);
  });

  it("hands StrykerJS line ranges from where it runs, and finds it and its config without installing anything", () => {
    const lines = [5, 6, 7, 9].map((line) => ({ file: "pkg/src/a.ts", line })).concat([{ file: "other/b.ts", line: 1 }]);
    expect(strykerRanges(lines, "pkg")).toEqual(["src/a.ts:5-7", "src/a.ts:9-9"]);
    expect(strykerRanges(lines, "")).toEqual(["pkg/src/a.ts:5-7", "pkg/src/a.ts:9-9", "other/b.ts:1-1"]);
    expect(spans(["a.ts:9", "a.ts:5", "a.ts:6", "b.ts:1", "a.ts:7"])).toEqual(["a.ts:5-7,9", "b.ts:1"]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "green-stryker-"));
    try {
      fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
      expect(findStryker(root, "pkg")).toBeNull();
      const core = path.join(root, "node_modules", "@stryker-mutator", "core");
      fs.mkdirSync(core, { recursive: true });
      fs.writeFileSync(path.join(core, "package.json"), JSON.stringify({ version: "10.1.1", bin: { stryker: "./bin/stryker.js" } }));
      fs.writeFileSync(path.join(root, "pkg", "stryker.config.mjs"), "export default {};\n");
      expect(findStryker(root, "pkg")).toEqual({ bin: path.join(core, "bin", "stryker.js"), version: "10.1.1", config: "pkg/stryker.config.mjs" });
      expect(findStryker(root, "")?.config).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("green plumbing", () => {
  it("removing a sandbox removes a junction, never what it points at", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-link-"));
    fs.mkdirSync(path.join(d, "target"));
    fs.writeFileSync(path.join(d, "target", "keep.txt"), "x");
    fs.mkdirSync(path.join(d, "sb"));
    fs.symlinkSync(path.join(d, "target"), path.join(d, "sb", "node_modules"), "junction");
    expect(fs.readFileSync(path.join(d, "sb", "node_modules", "keep.txt"), "utf8")).toBe("x");
    fs.rmSync(path.join(d, "sb"), { recursive: true, force: true });
    expect(fs.existsSync(path.join(d, "target", "keep.txt"))).toBe(true);
  });

  it("sets an environment variable under the spelling it already has", () => {
    const env: NodeJS.ProcessEnv = { Path: "a" };
    setEnv(env, "PATH", "b");
    expect(env).toEqual(process.platform === "win32" ? { Path: "b" } : { Path: "a", PATH: "b" });
  });

  it("keeps every header line inside a narrow terminal", () => {
    let out = "";
    const ui = new PrettyUi((s) => (out += s), 52, false);
    const report = {
      change: { base: "2895dc4f00", head: "34fb10bf00", tests: ["a", "b", "c"], sources: Array(44).fill("s"), config: ["c"], deletedTests: [] },
      check: { label: "npm test", asWritten: "(in packages/core-finance) vitest run", runner: "vitest", version: "3.2.7" },
    };
    ui.header(report as unknown as GreenReport);
    expect(out.split("\n").filter((l) => l.length > 52)).toEqual([]);
    expect(out.replace(/\s+/g, " ")).toContain("3 test files, 44 source files, 1 config file changed");
    out = "";
    new PrettyUi((s) => (out += s), 80, false).header(report as unknown as GreenReport);
    expect(out.split("\n")[1]).toBe("change  2895dc4..34fb10b · 3 test files, 44 source files, 1 config file changed");
  });

  it("wraps on word boundaries", () => {
    expect(wrap("one two three four", 9)).toEqual(["one two", "three", "four"]);
  });
});
