import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { explainMissing } from "../src/green/cause.js";
import { kindOf, isHarness, resolveChange } from "../src/green/change.js";
import { resolveCheck, splitScript, words } from "../src/green/check.js";
import { blockAt, codeMask, diffLines, goZero, mutantsFor, mutateLine, onlyInert, sameCode } from "../src/green/mutate.js";
import { filesDigest, lockPaths, mutantKey } from "../src/green/store.js";
import { getEnv, runProc, setEnv } from "../src/green/proc.js";
import { ADAPTERS, goBuildable, goUnbuilt, splitArgs } from "../src/green/runners.js";
import { makeSandbox, onSignal } from "../src/green/sandbox.js";
import { decide, exitCode, mutantEvidence, type Evidence } from "../src/green/verdict.js";
import { PrettyUi, wrap } from "../src/green/render.js";
import { spans, toConfirm, type GreenReport } from "../src/green/green.js";
import { findStryker, loadReport, mapMutmut, mapStatus, mutmutDecorated, mutmutModule, mutmutName, mutmutProposed, mutmutReadable, onChangedLines, parseReport, strykerRanges, type Reported } from "../src/green/engine.js";
import { plant, readMarks, throwAt, trip, trippable, tripwireSpots } from "../src/green/tripwire.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mutation-report", "stryker.json");
// what mutmut 3.10.0 wrote for pkg/clamp.py (the source, its mutated copy, .meta and .spans), from a real run
const MUTMUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mutmut");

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

  it("H3 only on green's own tripwires: three or more on changed lines, none went off, the control did, the run with them passed, and so did one with the lines throwing", () => {
    const silent = { tripped: 3, marked: 0, pass: true, control: true, confirmed: true };
    const v = decide(ev({ reach: silent }));
    expect([v.status, v.code, v.rule, v.level, exitCode(v)]).toEqual(["hollow", "H3", "h3-unreached@2", 2, 1]);
    // before H4: the tests pass on the base too, and the reason is that nothing reaches the lines
    const h4 = { reverse: { cls: "pass" as const, stable: true }, mutants: { killed: 0, survived: 3, other: 0, sane: true } };
    expect(decide(ev({ ...h4, reach: silent })).code).toBe("H3");
    expect(decide(ev({ reverse: { cls: "load", stable: true }, reach: silent })).code).toBe("H3");
    // a tripwire went off, fewer than three went in, or the run with them failed: no proof
    expect(decide(ev({ ...h4, reach: { ...silent, marked: 1 } })).code).toBe("H4");
    expect(decide(ev({ reach: { ...silent, tripped: 2 } })).code).toBe("G2");
    expect(decide(ev({ reach: { ...silent, pass: false } })).code).toBe("G2");
    // the control tripwire did not go off, or no control was planted: the channel was not seen working
    expect(decide(ev({ reach: { ...silent, control: false } })).code).toBe("G2");
    expect(decide(ev({ ...h4, reach: { tripped: 3, marked: 0, pass: true, confirmed: true } })).code).toBe("H4");
    // the check failed once the silent lines threw, or that run did not happen: a test may reach them
    expect(decide(ev({ ...h4, reach: { ...silent, confirmed: false } })).code).toBe("H4");
    expect(decide(ev({ reach: { tripped: 3, marked: 0, pass: true, control: true } })).code).toBe("G2");
    // an engine says a test reaches one, the reverse probe failed on an assertion, or the clean tree failed after the mutants
    expect(decide(ev({ reach: silent, mutants: { killed: 0, survived: 3, other: 0, sane: true, reached: 1 } })).code).toBe("G2");
    expect(decide(ev({ reverse: { cls: "assert", stable: false }, reach: silent })).code).toBe("G2");
    expect(decide(ev({ reach: silent, mutants: { killed: 0, survived: 3, other: 0, sane: false } })).code).toBe("G2");
    // a mutant green ran and the check caught decides solid first
    expect(decide(ev({ reach: silent, mutants: { killed: 1, survived: 2, other: 0, sane: true } })).code).toBe("G3");
    // survivors an engine called unreached are not proof: without tripwires there is no H3
    const said = [1, 2, 3].map((n) => ({ at: `a.ts:${n}`, reported: "unreached", result: "survived" }));
    expect(decide(ev({ reverse: { cls: "load", stable: true }, mutants: mutantEvidence(said, true) })).code).toBe("G2");
  });

  it("a changed test this machine does not build and CI does holds back what a run of it could change: an empty run, H3, H4", () => {
    const silent = { tripped: 3, marked: 0, pass: true, control: true, confirmed: true };
    const h4 = { reverse: { cls: "pass" as const, stable: true }, mutants: { killed: 0, survived: 3, other: 0, sane: true } };
    const away = { elsewhere: 1 };
    expect([decide(ev({ ...away, run: { ...ok, passed: 0 } })).code, decide(ev({ ...away, reach: silent })).code, decide(ev({ ...away, ...h4 })).code]).toEqual(["G2", "G2", "G2"]);
    // a changed test never collected here, or a deaf check, is not that test's to change
    expect(decide(ev({ ...away, missing: ["a_test.go"] })).code).toBe("H1");
    expect(decide(ev({ ...away, canary: { ...canary, exit: 0 } })).code).toBe("H2");
    // and solid stays solid
    expect(decide(ev({ ...away, reverse: { cls: "assert", stable: true } })).code).toBe("G3");
    expect(decide(ev({ ...away, mutants: { killed: 1, survived: 2, other: 0, sane: true } })).code).toBe("G3");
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
    // an engine's claim that a test reaches a line holds H3 back, counted on every row, whether green ran it or not
    const silent = { tripped: 3, marked: 0, pass: true, control: true, confirmed: true };
    const survived = [1, 2, 3].map((n) => ({ at: `a.ts:${n}`, reported: "unreached", result: "survived" }));
    expect(decide(ev({ reach: silent, mutants: mutantEvidence(survived, true) })).code).toBe("H3");
    expect(decide(ev({ reach: silent, mutants: mutantEvidence([...survived, { reported: "killed" }], true) })).code).toBe("G2");
    expect(decide(ev({ reach: silent, mutants: mutantEvidence([...survived, { reported: "survived", covered: true }], true) })).code).toBe("G2");
    // a survivor with no test named claims nothing either way
    expect(mutantEvidence([...survived, { reported: "survived" }], true)).toEqual({ killed: 0, survived: 3, other: 0, sane: true, reached: 0 });
  });

  it("runs an engine's claimed kills first, then the unreached, then the survivors, one mutant per line before a second", () => {
    const c = (at: string, reported: Reported) => ({ row: { at, op: "X", reported }, swap: { file: "a.ts", a: 0, b: 1, text: "x" } });
    const order = toConfirm([c("a.ts:1", "survived"), c("a.ts:1", "survived"), c("a.ts:2", "unreached"), c("a.ts:3", "killed"), c("a.ts:4", "other"), { ...c("a.ts:5", "killed"), swap: null }, c("a.ts:6", "survived")]);
    expect(order.map((x) => `${x.row.at} ${x.row.reported}`)).toEqual(["a.ts:3 killed", "a.ts:2 unreached", "a.ts:1 survived", "a.ts:6 survived", "a.ts:1 survived"]);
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
    expect(c).toEqual({ step: { what: "package.json", result: "roots src" }, notes: ["it is outside the jest roots in package.json"], via: "files" });
    expect((await explainMissing(d, resolveCheck(d, "", undefined), ["src/deep/a.test.js"], never, null)).notes).toEqual([]);
  });

  it("splits runner arguments into flags and file filters", () => {
    expect(splitArgs(["run", "--project", "a", "--coverage", "src/x.test.ts"], new Set(["--project"]))).toEqual({
      flags: ["--project", "a", "--coverage"],
      positionals: ["run", "src/x.test.ts"],
    });
  });

  function goTree(files: Record<string, string>): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-go-"));
    execFileSync("git", ["init", "-q"], { cwd: d });
    for (const [f, body] of Object.entries({ "go.mod": "module example.com/m\n\ngo 1.22\n", ...files })) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), body);
    }
    return d;
  }

  it("finds a Go module's check: the Makefile's test recipe, else the first go test step in CI, else go test ./... when it has tests", () => {
    const mk = resolveCheck(goTree({ Makefile: "GO ?= go\nPKGS := ./internal/...\n\n.PHONY: test\ntest: build\n\t@echo testing\n\t$(GO) test -race $(PKGS)\n", "a_test.go": "" }), "", undefined);
    expect([mk.label, mk.asWritten, mk.runner]).toEqual(["make test", "echo testing && go test -race ./internal/...", { runner: "go", args: ["-race", "./internal/..."], env: {} }]);
    // a line with an Actions expression is not the command that ran; a Makefile without a test target is passed over
    const wf = "jobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: go vet ./...\n      - run: |\n          go test -count=1 ${{ matrix.pkg }}\n          go test -short ./... | tee out.txt\n";
    const ci = resolveCheck(goTree({ ".github/workflows/ci.yml": wf, Makefile: "build:\n\tgo build ./...\n", "a_test.go": "" }), "", undefined);
    expect([ci.label, ci.runner?.args]).toEqual(["go test -short ./...", ["-short", "./..."]]);
    expect(resolveCheck(goTree({ "x/a_test.go": "" }), "", undefined).label).toBe("go test ./...");
    expect(() => resolveCheck(goTree({ "a.go": "" }), "", undefined)).toThrow(/no go\.mod with test files/);
    expect(resolveCheck(goTree({ "a_test.go": "" }), "", "go test -v ./pkg/...").runner).toEqual({ runner: "go", args: ["-v", "./pkg/..."], env: {} });
    // a "-" line ignores its failure, so what follows it decides alone
    expect(resolveCheck(goTree({ Makefile: "test:\n\t-go vet ./...\n\tgo test ./...\n", "a_test.go": "" }), "", undefined).wrapped).toBe(true);
  });

  it("reads go test -json into test files: subtests under their test, a suite's methods in their own file, a package that does not compile", () => {
    const d = goTree({
      "a/a_test.go": 'package a\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {}\n\nfunc TestOK(t *testing.T) {}\n\nfunc TestSuite(t *testing.T) {}\n',
      "a/suite_test.go": "package a\n\nfunc (s *S) TestM() {}\n",
      "b/b_test.go": "package b\n\nfunc TestB(t *testing.T) {}\n",
      "c/c_test.go": "package c\n\nfunc TestC(t *testing.T) {}\n",
      // a folder whose name ends in _test holds a package of its own, not another package's external tests
      "e2e_test/e2e_test.go": "package e2e_test\n\nfunc TestE2E(t *testing.T) {}\n",
    });
    const ev = (o: object) => JSON.stringify(o);
    const report = path.join(d, "report.jsonl");
    fs.writeFileSync(report, [
      ev({ efaimo: { cwd: d } }),
      ev({ ImportPath: "example.com/m/b_test [example.com/m/b.test]", Action: "build-output", Output: "b/b_test.go:3:28: undefined: Missing\n" }),
      ev({ ImportPath: "example.com/m/b_test [example.com/m/b.test]", Action: "build-fail" }),
      ev({ Action: "fail", Package: "example.com/m/b", FailedBuild: "example.com/m/b [example.com/m/b.test]" }),
      ev({ Action: "output", Package: "example.com/m/a", Test: "TestAdd", Output: "=== RUN   TestAdd\n" }),
      ev({ Action: "output", Package: "example.com/m/a", Test: "TestAdd/two", Output: "    a_test.go:7: got 5, want 6\n" }),
      ev({ Action: "fail", Package: "example.com/m/a", Test: "TestAdd/two" }),
      ev({ Action: "fail", Package: "example.com/m/a", Test: "TestAdd" }),
      ev({ Action: "pass", Package: "example.com/m/a", Test: "TestOK" }),
      ev({ Action: "pass", Package: "example.com/m/a", Test: "TestSuite/TestM" }),
      ev({ Action: "pass", Package: "example.com/m/a", Test: "TestSuite" }),
      ev({ Action: "fail", Package: "example.com/m/a" }),
      ev({ Action: "output", Package: "example.com/m/c", Output: "exit status 3\n" }),
      ev({ Action: "fail", Package: "example.com/m/c" }),
      ev({ Action: "pass", Package: "example.com/m/e2e_test", Test: "TestE2E" }),
      ev({ efaimo: { stderr: "" } }),
    ].join("\n"));
    const r = ADAPTERS.go.read(report, d)!;
    const f = (k: string) => r.files.get(k)!;
    expect([f("a/a_test.go").passed, f("a/a_test.go").failed, f("a/suite_test.go").passed]).toEqual([2, 1, 1]);
    expect(f("a/a_test.go").failures).toEqual([{ name: "TestAdd", msg: "a_test.go:7: got 5, want 6" }]);
    expect(f("b/b_test.go").loadError).toBe("b/b_test.go:3:28: undefined: Missing\n[build failed]");
    expect(f("c/c_test.go").loadError).toBe("the package failed outside any test\nexit status 3");
    expect(f("e2e_test/e2e_test.go")?.passed).toBe(1);
    expect([r.passed, r.failed]).toEqual([4, 3]);
    // the canary takes the package clause of the test it is planted beside, and a root-level one has no folder
    expect(ADAPTERS.go.canary("a/suite_test.go", "ab12", d)).toMatchObject({ file: "a/efaimo_canary_ab12_test.go", body: expect.stringContaining("package a\n") });
    expect(ADAPTERS.go.canary("x_test.go", "ab12", d).file).toBe("efaimo_canary_ab12_test.go");
  });

  it("says when go list gave no answer about which Go files this machine builds", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-golist-"));
    // a flag go does not know: go list stops before it lists anything, and where go is missing the spawn fails
    expect(goUnbuilt(d, d, [], ["calc/x_linux.go"], { ...process.env, GOFLAGS: "-efaimo-no-such-flag" })).toEqual({ here: null, files: [], nowhere: [], tags: [] });
    fs.rmSync(d, { recursive: true, force: true });
  });

  it("reads a Go build constraint and file name on each first-class port with ignore off and the other tags free, and names the tags the check sets otherwise", () => {
    const can = (name: string, constraint: string, set: string[] = []) => goBuildable(name, `${constraint}\n\npackage calc\n`, set, 27);
    const on = (...t: string[]) => ({ on: t, off: [] });
    const off = (...t: string[]) => ({ on: [], off: t });
    // a tag the check sets that the file needs off, alone and in a negated group
    expect(can("store.go", "//go:build !integration", ["integration"])).toEqual(off("integration"));
    expect(can("store.go", "//go:build !(integration || e2e)", ["integration"])).toEqual(off("integration"));
    // a tag to turn on beside tags to leave off, and the fewest changes from the check's tags
    expect(can("store.go", "//go:build e2e && !(integration || slow)")).toEqual(on("e2e"));
    expect(can("store_e2e.go", "//go:build e2e && !integration")).toEqual(on("e2e"));
    expect(can("store.go", "//go:build e2e && !(integration || slow)", ["integration", "slow"])).toEqual({ on: ["e2e"], off: ["integration", "slow"] });
    expect(can("store.go", "//go:build integration")).toEqual(on("integration"));
    // ignore is off: what else the constraint allows decides
    expect(can("tools.go", "//go:build ignore || tools")).toEqual(on("tools"));
    expect(can("gen.go", "//go:build ignore")).toBeNull();
    // no port: another port's name, a contradiction, the other compiler, a later Go release
    expect(can("label_plan9.go", "")).toBeNull();
    expect(can("x.go", "//go:build linux && windows")).toBeNull();
    expect(can("x.go", "//go:build unix && windows")).toBeNull();
    expect(can("x.go", "//go:build gccgo")).toBeNull();
    expect(can("x.go", "//go:build go1.28")).toBeNull();
    expect(can("x.go", "//go:build !go1.21")).toBeNull();
    expect(can("x.go", "//go:build go1.21 && unix && gc")).toEqual(on());
    // the name's _GOOS, _GOARCH and _GOOS_GOARCH before _test, and the constraint on top of it
    expect(can("x_windows.go", "//go:build linux")).toBeNull();
    expect(can("x_linux_386_test.go", "//go:build 386 && integration")).toEqual(on("integration"));
    expect(can("x_linux_386_test.go", "//go:build amd64")).toBeNull();
    expect(can("x_arm_test.go", "//go:build darwin")).toBeNull();
    expect(can("x_darwin_386.go", "")).toBeNull();
    expect(can("linux_test.go", "//go:build windows")).toEqual(on());
    // cgo on or off, as a runner may have it, and only on for a file that imports "C"
    expect(can("x.go", "//go:build windows && amd64 && !cgo")).toEqual(on());
    expect(goBuildable("ic.go", '//go:build integration && !cgo\n\npackage calc\n\nimport "C"\n', [], 27)).toBeNull();
    expect(goBuildable("ic.go", '//go:build !cgo\n\npackage calc\n\nimport (\n\t"C"\n\t"fmt"\n)\n', [], 27)).toBeNull();
    expect(goBuildable("ic.go", '//go:build integration\n\npackage calc\n\nimport "C"\n', [], 27)).toEqual(on("integration"));
    // the rarer forms: a comment after it, a one-line group, a preamble whose C code starts a line with const
    expect(goBuildable("ic.go", '//go:build integration && !cgo\n\npackage calc\n\nimport "C" // cgo\n', [], 27)).toBeNull();
    expect(goBuildable("ic.go", '//go:build integration && !cgo\n\npackage calc\n\nimport ("C"; "fmt")\n', [], 27)).toBeNull();
    expect(goBuildable("ic.go", '//go:build integration && !cgo\n\npackage calc\n\n/*\nconst int n = 1;\n*/\nimport "C"\n', [], 27)).toBeNull();
    // and a "C" that is no import: in a comment, in a string after the imports
    expect(goBuildable("rs.go", '//go:build integration && !cgo\n\npackage calc\n\n// import "C"\nimport "fmt"\n\nvar s = `\n"C"\n`\n', [], 27)).toEqual(on("integration"));
    // && binds before ||, and of the tag sets that build a file the one fewest away from the check's
    expect(can("x.go", "//go:build plan9 && e2e || windows")).toEqual(on());
    expect(can("x.go", "//go:build a || b")).toEqual(on("a"));
    expect(can("x.go", "//go:build a || b", ["b"])).toEqual(on());
    expect(can("x.go", "//go:build (a && b) || c")).toEqual(on("c"));
    // the old form: lines AND, options OR, terms AND; a //go:build line wins over it
    expect(can("x.go", "// +build !integration\n// +build linux,386 darwin", ["integration"])).toEqual(off("integration"));
    expect(can("x.go", "// +build linux,windows")).toBeNull();
    expect(can("x.go", "//go:build e2e\n// +build ignore")).toEqual(on("e2e"));
    // go stops at a constraint it cannot parse
    expect(can("x.go", "//go:build linux &&")).toBeNull();
    expect(can("x.go", "//go:build (linux")).toBeNull();
  });

  it.skipIf(spawnSync("go", ["version"], { windowsHide: true }).status !== 0)("asks each Go file on its own whether a port builds it with other tags, and one this machine builds with cgo the other way is built elsewhere", { timeout: 120_000 }, () => {
    const [goos, goarch] = spawnSync("go", ["env", "GOOS", "GOARCH"], { encoding: "utf8", windowsHide: true }).stdout.trim().split(/\s+/);
    const d = goTree({
      "calc/calc.go": "package calc\n",
      "calc/doc_integration.go": "//go:build integration\n\npackage calc\n",
      // turning on every tag the other files name at once would leave this out
      "calc/store_e2e.go": "//go:build e2e && !integration\n\npackage calc\n",
      "calc/gen.go": "//go:build ignore\n\npackage main\n",
      "calc/here.go": `//go:build ${goos} && ${goarch} && !cgo\n\npackage calc\n`,
    });
    const files = ["calc/doc_integration.go", "calc/store_e2e.go", "calc/gen.go", "calc/here.go"];
    const r = goUnbuilt(d, d, [], files, { ...process.env, CGO_ENABLED: "1" });
    expect(r).toEqual({ here: `${goos}/${goarch}`, files: ["calc/here.go"], nowhere: ["calc/gen.go"], tags: [{ file: "calc/doc_integration.go", on: ["integration"], off: [] }, { file: "calc/store_e2e.go", on: ["e2e"], off: [] }] });
    fs.rmSync(d, { recursive: true, force: true });
  });
});

describe("green change classification", () => {
  it("knows tests, support, runner config and source by name", () => {
    expect(["a/b.test.ts", "x/__tests__/y.tsx", "tests/test_a.py", "pkg/a_test.py", "calc_test.go", "pkg/x/y_test.go"].map(kindOf)).toEqual(["test", "test", "test", "test", "test", "test"]);
    expect(["test/helpers.ts", "tests/conftest.py", "test/fixtures/x.json", "pkg/testdata/in.txt"].map(kindOf)).toEqual(["support", "support", "support", "support"]);
    // go test never builds a package under testdata, so a _test.go there is a fixture
    expect(["pkg/testdata/src/a/a_test.go", "testdata/x_test.go", "pkg/testdata_test.go"].map(kindOf)).toEqual(["support", "support", "test"]);
    expect(["vitest.config.ts", "package.json", "setup.py", "tsconfig.build.json", "go.mod", "go.sum", "go.work"].map(kindOf)).toEqual(["config", "config", "config", "config", "config", "config", "config"]);
    expect(["src/a.ts", "lib/b.py", "types.d.ts", "README.md", "calc.go"].map(kindOf)).toEqual(["source", "source", "other", "other", "source"]);
    expect(["vitest.workspace.ts", "apps/a/vite.config.ts", "jest.config.js", "package.json"].map(isHarness)).toEqual([true, true, true, false]);
  });

  it("says a shallow clone needs its history, and the first commit needs --base, apart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "green-shallow-"));
    const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: "pipe" });
    try {
      const src = path.join(dir, "src");
      fs.mkdirSync(src);
      g(src, "init", "-q");
      fs.writeFileSync(path.join(src, "a.txt"), "1\n");
      g(src, "add", "-A");
      g(src, "commit", "-qm", "one");
      expect(() => resolveChange(src, {})).toThrow(/is the repository's first, so there is no earlier commit .*; pass --base$/);
      fs.writeFileSync(path.join(src, "a.txt"), "2\n");
      g(src, "commit", "-qam", "two");
      // actions/checkout's default: one commit, its parent left out
      g(dir, "clone", "-q", "--depth", "1", "file://" + src.replace(/\\/g, "/"), "shallow");
      expect(() => resolveChange(path.join(dir, "shallow"), {})).toThrow(/shallow clone.*fetch-depth: 0.*or pass --base$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

  it("reads a template inside another template's ${} to its own end: its text is never mutated, its code and the code after it are", () => {
    const text = 'const html = `<ul>${items.map((i) => `\n  <li>${a === b}</li> a === b\n`).filter((i) => i !== "").join("")}</ul>`;\n';
    const { pick } = mutantsFor(new Map([["t.ts", { text, lines: [2, 3] }]]), 5);
    expect(pick.map((m) => [m.line, m.text])).toEqual([
      [2, "  <li>${a !== b}</li> a === b"],
      [3, '`).filter((i) => i === "").join("")}</ul>`;'],
    ]);
  });

  it("mutates Python with Python's own operators", () => {
    const py = (s: string) => mutateLine(s, codeMask(s, "py"), "py")?.text ?? null;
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

  it("mutates Go with Go's operators, and a return to the zero values of its function's results", () => {
    const go = (s: string, zeros?: string[]) => mutateLine(s, codeMask(s, "go"), "go", zeros)?.text ?? null;
    expect(go("\tif a == b && c {")).toBe("\tif a != b && c {");
    expect(go("\tif n >= 10 {")).toBe("\tif n > 10 {");
    expect(go("\tn := a + b")).toBe("\tn := a - b");
    expect(go("\treturn x + 1", ["0"])).toBe("\t_ = x + 1; return 0");
    // a trailing comment stays after the mutant: inside it, `; return 0` would be commented out
    expect(go("\treturn n * 2 // twice", ["0"])).toBe("\t_ = n * 2; return 0 // twice");
    expect(go("\treturn nil", ["nil"])).toBeNull();
    expect(go("\treturn x + 1")).toBe("\treturn x - 1");
    expect(go("\ts := `a == b ${c}`")).toBeNull();
    expect(go('\tfmt.Println("a == b") // x == y')).toBeNull();
    const src = [
      "package calc",
      "",
      'import "errors"',
      "",
      "func Div(a, b int) (int, error) {",
      "\tif b == 0 {",
      '\t\treturn 0, errors.New("a, b")',
      "\t}",
      "\tq := a / b",
      "\treturn q, nil",
      "}",
      "",
      "func (c *Calc) Name() string {",
      "\treturn c.name",
      "}",
      "",
      "func Apply(f func(int) int) func() *T {",
      "\treturn func() *T { return nil }",
      "}",
      "",
      "func Pair[K comparable](k K) (n int, ok bool) {",
      "\treturn len(k), ok",
      "}",
      "",
    ].join("\n");
    const { pick, skipped } = mutantsFor(new Map([["calc.go", { text: src, lines: [1, 3, 6, 7, 9, 10, 14, 18, 22] }]]), 10);
    expect(pick.map((m) => [m.line, m.text])).toEqual([
      [6, "\tif b != 0 {"],
      [7, '\t\t_, _ = 0, errors.New("a, b"); return 0, nil'],
      [10, "\t_ = q; return 0, nil"],
      [14, '\t_ = c.name; return ""'],
      [18, "\t_ = func() *T { return nil }; return nil"],
      [22, "\t_, _ = len(k), ok; return 0, false"],
    ]);
    expect(skipped).toEqual({ import: 2, no_operator: 1 });
    expect(["int64", "string", "bool", "error", "[]byte", "map[string]int", "*T", "time.Duration", "[2]int"].map(goZero)).toEqual(["0", '""', "false", "nil", "nil", "nil", "nil", "*new(time.Duration)", "*new([2]int)"]);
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
    expect(onlyInert([{ text: "const a = 1; // note\n// more\n", lines: [2], lang: "js" }])).toBe(true);
    expect(onlyInert([{ text: 'const a = "x";\n', lines: [1], lang: "js" }])).toBe(false);
    expect(onlyInert([{ text: 'def f():\n    """Doc."""\n    return 1\n', lines: [2], lang: "py" }])).toBe(true);
    expect(onlyInert([{ text: "func f() int {\n\t// the answer\n\treturn 42\n}\n", lines: [2], lang: "go" }])).toBe(true);
    expect(onlyInert([{ text: "var s = `x ${y}\n// not a comment`\n", lines: [2], lang: "go" }])).toBe(false);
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
    // no replacement in the report (a PIT conversion, say): green cannot run it and leaves it out with a gap
    expect(mutants[8]!.swap).toBeNull();
  });

  it("reads a survivor as a survivor whatever coverage the report has, a named test as a claim of reach, and no source as stale", () => {
    const survivor = { mutatorName: "X", status: "Survived", replacement: "b", location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } };
    const run = (mutants: object[], config: object) => parseReport({ config, files: { "a.ts": { source: "a\n", mutants } } }, "r");
    const said = (r: ReturnType<typeof parseReport>) => onChangedLines(r, new Map([["a.ts", [1]]]), () => "a\n").mutants.map((m) => [m.reported, m.covered]);
    const vitest = { coverageAnalysis: "perTest", testRunner: "vitest" };
    // per-test coverage and no coverage at all (no test ran a mutated line, or one ran it in a child process): survived, no claim
    expect(said(run([survivor, survivor], vitest))).toEqual([["survived", false], ["survived", false]]);
    const cov = [{ ...survivor, coveredBy: ["0"] }, { ...survivor, coveredBy: [] }, { ...survivor, status: "NoCoverage", coveredBy: [] }];
    expect(said(run(cov, vitest))).toEqual([["survived", true], ["survived", false], ["unreached", false]]);
    // a file the report gives no source for cannot be checked against the judged tree, so it is left out like a stale one
    const bare = parseReport({ files: { "a.ts": { mutants: [survivor] } } }, "r");
    expect(onChangedLines(bare, new Map([["a.ts", [1]]]), () => "a\n")).toEqual({ mutants: [], stale: ["a.ts"] });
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

  it("maps mutmut's exit codes, and reads only mutmut 3.9 or later", () => {
    expect([1, 3, 36, -24, 0, 5, 33, null, 34, 37, 35, -11].map(mapMutmut)).toEqual(["killed", "killed", "killed", "killed", "survived", "unreached", "unreached", "skipped", "skipped", "other", "other", "other"]);
    expect(["2.5.1", "3.8.1", "3.9.0", "3.10.0", "4.0"].map(mutmutReadable)).toEqual([false, false, true, true, true]);
  });

  it("reads mutmut's mutants as swaps on the source, through a method, a multi-line node and an emoji before the span", () => {
    const fx = (f: string) => fs.readFileSync(path.join(MUTMUT, f), "utf8");
    const src = fx("clamp.py.txt");
    const got = { meta: JSON.parse(fx("clamp.py.meta")), spans: JSON.parse(fx("clamp.py.spans")), mutated: fx("mutants-clamp.py.txt") };
    const every = Array.from({ length: 20 }, (_, i) => i + 1);
    const ps = mutmutProposed("pkg/clamp.py", src, got, every);
    expect(ps.map((p) => [p.line, p.op, p.reported, p.covered])).toEqual([
      [2, "> 10 -> >= 10", "killed", false],
      [2, "10 -> 11", "survived", true],
      [3, "0 -> 1", "survived", true],
      [8, '"\u{1F642}" + name -> "\u{1F642}" - name', "unreached", false],
      [8, '"\u{1F642}" -> "XX\u{1F642}XX"', "unreached", false],
      [16, "n * 2 -> n / 2", "killed", false],
      [16, "2 -> 3", "killed", false],
      [19, "== b -> != b", "unreached", false],
    ]);
    // each swap gives the code mutmut's copy of that function has
    const apply = (t: string, p: (typeof ps)[number]) => t.slice(0, p.swap!.a) + p.swap!.text + t.slice(p.swap!.b);
    expect(apply(src, ps[0]!).split("\n")[1]).toBe("    if n >= 10:");
    expect(apply(src, ps[3]!).split("\n")[7]).toBe('    return "\u{1F642}" - name');
    expect(apply(src, ps[4]!).split("\n")[7]).toBe('    return "XX\u{1F642}XX" + name');
    expect(apply(src, ps[5]!).split("\n")[15]).toBe("        return n / 2");
    expect(apply(src, ps[7]!).split("\n").slice(18)).toEqual(["        return (a != b)", ""]);
    // only mutants that start on a changed line; a CRLF checkout and a CRLF copy give the same code
    const crlf = src.replace(/\n/g, "\r\n");
    const onCrlf = mutmutProposed("pkg/clamp.py", crlf, { ...got, mutated: got.mutated.replace(/\n/g, "\r\n") }, [19]);
    expect(onCrlf.map((p) => p.line)).toEqual([19]);
    expect(apply(crlf, onCrlf[0]!).split("\r\n")[18]).toBe("        return (a != b)");
    // a span that does not hold the whole difference gives no swap; no line index gives nothing
    const meta = structuredClone(got.meta);
    meta.source_span_by_key["pkg.clamp.x_clamp__mutmut_1"] = [2, 4, 2, 6];
    expect(mutmutProposed("pkg/clamp.py", src, { ...got, meta }, [2])[0]!.swap).toBeNull();
    expect(mutmutProposed("pkg/clamp.py", src, { ...got, spans: {} }, every)).toEqual([]);
  });

  it("names the function mutmut mutates for a Python line, and its module", () => {
    const src = fs.readFileSync(path.join(MUTMUT, "clamp.py.txt"), "utf8");
    expect([1, 2, 3, 8, 11, 14, 16, 19, 20].map((l) => mutmutName(src, l))).toEqual(["x_clamp", "x_clamp", "x_clamp", "x_greet", null, null, "xǁBoxǁsize", "xǁBoxǁsame", "xǁBoxǁsame"]);
    // a nested function is its outer function's, and a docstring written flush left does not end the function
    expect(mutmutName('def outer(n):\n    """doc\nflush left\n    """\n    def inner():\n        return n + 1\n    return inner()\n', 6)).toBe("x_outer");
    expect(["pkg/clamp.py", "src/pkg/__init__.py", "__init__.py"].map(mutmutModule)).toEqual(["pkg.clamp", "pkg", "__init__"]);
    // mutmut leaves a decorated function alone, but for one with a lone @staticmethod or @classmethod: no name, so no run that matches nothing
    const deco = 'import functools\n\n@functools.cache\ndef a(n):\n    return n\n\nclass C:\n    @staticmethod\n    def s(n):\n        return n\n\n    @app.get(\n        "/p",\n    )\n    def p(self):\n        return 1\n';
    expect([5, 10, 16].map((l) => mutmutName(deco, l))).toEqual([null, "xǁCǁs", null]);
    expect([5, 10, 16].map((l) => mutmutDecorated(deco, l))).toEqual([true, false, true]);
  });

  it("keys a mutant on its function: the same when code around it moves or changes, another when the function, the mutant or the run's inputs change", () => {
    const ctx = { tests: "t", locks: "l", check: "npm test", runner: "vitest", version: "4.1.12" };
    const src = 'import x from "y";\n\nexport function f(n) {\n  if (n > 1) {\n    return n;\n  }\n  return 0;\n}\n\nexport function g() {\n  return 2;\n}\n';
    const key = (t: string, swap = "n >= 1", c = ctx) => {
      const a = t.indexOf("n > 1");
      return mutantKey({ file: "src/a.js", text: t, a, b: a + 5, swap }, c);
    };
    const k = key(src);
    expect(src.slice(blockAt(src, src.indexOf("n > 1"), "js").a, blockAt(src, src.indexOf("n > 1"), "js").b)).toBe(src.slice(src.indexOf("export function f"), src.indexOf("\n\nexport function g")));
    expect([key(src.replace("return 2;", "return 3;")), key("// moved\n\n" + src)]).toEqual([k, k]);
    expect(new Set([k, key(src.replace("return 0;", "return 9;")), key(src, "n < 1"), ...[{ tests: "t2" }, { locks: "l2" }, { check: "npm run t" }, { runner: "jest" }, { version: "4.1.13" }].map((c) => key(src, "n >= 1", { ...ctx, ...c }))]).size).toBe(8);
    // a Python method is its own block, and a module-level line is its own
    const py = fs.readFileSync(path.join(MUTMUT, "clamp.py.txt"), "utf8");
    const block = (needle: string) => {
      const b = blockAt(py, py.indexOf(needle), "py");
      return py.slice(b.a, b.b);
    };
    expect([block("n * 2"), block("LIMIT")]).toEqual(["    def size(self, n):\n        return n * 2", "LIMIT = 3"]);
    expect(filesDigest(["a", "b"], (p) => (p === "a" ? Buffer.from("1") : null))).not.toBe(filesDigest(["a", "b"], () => Buffer.from("1")));
    // a Python repository that pins its dependencies in requirements files only: a new pin is a new key
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-locks-"));
    fs.mkdirSync(path.join(d, "api"));
    for (const f of ["requirements.txt", "api/requirements-dev.txt", "api/notes.txt"]) fs.writeFileSync(path.join(d, f), "pytest==9.1.0\n");
    const locks = lockPaths(d, ["", "api"]);
    expect(locks.filter((p) => p.endsWith(".txt"))).toEqual(["requirements.txt", "api/requirements-dev.txt"]);
    const digest = () => filesDigest(locks, (p) => (fs.existsSync(path.join(d, p)) ? fs.readFileSync(path.join(d, p)) : null));
    const before = digest();
    fs.writeFileSync(path.join(d, "api/requirements-dev.txt"), "pytest==9.2.0\n");
    expect(digest()).not.toBe(before);
    fs.rmSync(d, { recursive: true, force: true });
  });

  it("counts a mutant result read back from the cache toward no verdict", () => {
    expect(mutantEvidence([{ result: "killed", cached: true }, { result: "survived" }, { result: "survived", cached: true }], true)).toMatchObject({ killed: 0, survived: 1, other: 0 });
  });
});

describe("green tripwires", () => {
  const at = (text: string) => tripwireSpots(text, Array.from({ length: text.split("\n").length - 1 }, (_, i) => i + 1)).spots.map((s) => s.line);

  it("go only where a statement can start", () => {
    expect(at('export function label(n) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n')).toEqual([1, 2, 3, 4]);
    // a continued expression, a branch without braces and a for header, a template literal
    expect(at('export const label = (n) =>\n  n === 0 ? "zero"\n  : n > 9 ? "many"\n  : n < 0 ? "neg" : "some";\n')).toEqual([1]);
    expect(at("if (x)\n  foo();\nelse\n  bar();\nfor (let i = 0;\n  i < 3;\n  i++) baz();\n")).toEqual([1, 5]);
    expect(at("const s = `a\n${b}\nc`;\nfoo();\n")).toEqual([1, 4]);
    // a template inside another template's ${} (the second check's t2b): its text lines are not code
    expect(at('export function list(items) {\n  return `<ul>${items.map((i) => `\n    <li>${i}</li>;\n    uno;\n    dos;\n    tres\n  `).join("")}</ul>`;\n}\n')).toEqual([1, 2]);
    // a line inside a template's ${} is in an expression, though a function body there takes statements; a template may start a statement
    expect(at('foo();\n`${\nbar()\n}`;\nconst s = `${items.map((i) => {\n  const x = i * 2;\n  return x;\n}).join("")}`;\n')).toEqual([1, 2, 5, 6, 7]);
    // a class body, an object literal, a type: only the blocks inside a method or a function
    expect(at("export class A extends mixin(B) {\n  x = 1;\n  foo(): number {\n    return this.x;\n  }\n}\n")).toEqual([1, 4]);
    expect(at("const o = {\n  a: 1,\n  b() {\n    return 2;\n  },\n};\nfoo();\n")).toEqual([1, 4, 7]);
    expect(at("interface I {\n  f: () => {\n    b: string;\n  };\n}\nfunction g(): { a: number } {\n  return { a: 1 };\n}\n")).toEqual([1, 7]);
    // a case label and the statement right after it, the while of a do loop
    expect(at("switch (x) {\n  case 1:\n    a();\n    b();\n}\ndo {\n  c();\n}\nwhile (x);\n")).toEqual([1, 4, 6, 7]);
    // brackets that do not balance once strings and comments are set aside (a regular expression here): none in that file
    expect(at("const r = /[(]/;\nfoo();\nbar();\n")).toEqual([]);
  });

  it("go only into plain JavaScript and TypeScript modules, never into markup", () => {
    expect(["a.js", "a.mjs", "a.cjs", "a.ts", "a.mts", "a.cts"].filter(trippable)).toHaveLength(6);
    expect(["a.jsx", "a.tsx", "a.vue", "a.svelte", "a.astro", "a.d.ts", "a.d.mts", "a.py", "a.json"].filter(trippable)).toEqual([]);
  });

  it("record each line any process of the check runs, in ESM and CommonJS, and no line moves", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-tripwire-")));
    try {
      const marks = path.join(dir, "marks.txt");
      const lab = 'function label(n) {\n  if (n === 0) return "zero";\n  if (n > 9) return "many";\n  return n < 0 ? "neg" : "some";\n}\n';
      const esm = plant("export " + lab, "src/lab.mjs", tripwireSpots("export " + lab, [2, 3, 4]).spots, (id) => trip(marks, id));
      expect(esm.split("\n")).toHaveLength(lab.split("\n").length);
      fs.writeFileSync(path.join(dir, "lab.mjs"), esm);
      fs.writeFileSync(path.join(dir, "run.mjs"), 'import { label } from "./lab.mjs";\nconsole.log(label(0));\n');
      // a child process that inherits nothing of green's environment, and runs line 2 only
      expect(execFileSync(process.execPath, [path.join(dir, "run.mjs")], { env: {}, encoding: "utf8" }).trim()).toBe("zero");
      expect([...readMarks(marks)]).toEqual(["src/lab.mjs:2"]);
      const clear = () => {
        fs.rmSync(marks, { force: true });
        fs.rmSync(`${marks}.d`, { recursive: true, force: true });
      };
      clear();
      const cjs = lab + "module.exports = label;\n";
      fs.writeFileSync(path.join(dir, "lab.cjs"), plant(cjs, "src/lab.cjs", tripwireSpots(cjs, [2, 3, 4]).spots, (id) => trip(marks, id)));
      expect(execFileSync(process.execPath, ["-e", "console.log(require('./lab.cjs')(20))"], { cwd: dir, encoding: "utf8" }).trim()).toBe("many");
      expect([...readMarks(marks)].sort()).toEqual(["src/lab.cjs:2", "src/lab.cjs:3"]);
      expect(readMarks(path.join(dir, "none.txt")).size).toBe(0);
      // a test that stubs appendFileSync (the second check's t7b) leaves the other channel; stubbing both silences the
      // marks, never the line, and the control (the same statement) is silenced with them
      const stubbed = (names: string[]) => {
        clear();
        const run = `const fs = require("node:fs"); for (const n of ${JSON.stringify(names)}) fs[n] = () => { throw new Error("stubbed"); }; ${trip(marks, "control")}console.log(require("./lab.cjs")(0));`;
        expect(execFileSync(process.execPath, ["-e", run], { cwd: dir, encoding: "utf8" }).trim()).toBe("zero");
        return [...readMarks(marks)].sort();
      };
      expect(stubbed(["appendFileSync"])).toEqual(["control", "src/lab.cjs:2"]);
      expect(fs.existsSync(marks)).toBe(false);
      expect(stubbed(["mkdirSync"])).toEqual(["control", "src/lab.cjs:2"]);
      expect(stubbed(["appendFileSync", "mkdirSync"])).toEqual([]);
      // what fs cannot stub: the same spots throwing, naming the first line that ran
      fs.writeFileSync(path.join(dir, "boom.cjs"), plant(cjs, "src/lab.cjs", tripwireSpots(cjs, [2, 3, 4]).spots, throwAt));
      const boom = spawnSync(process.execPath, ["-e", "require('./boom.cjs')(20)"], { cwd: dir, encoding: "utf8" });
      expect([boom.status, boom.stderr.includes("green tripwire [src/lab.cjs:2]"), boom.stderr.includes("src/lab.cjs:3")]).toEqual([1, true, false]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const goAt = (text: string) => tripwireSpots(text, Array.from({ length: text.split("\n").length - 1 }, (_, i) => i + 1), "go").spots.map((s) => s.line);

  it("go only where a Go statement can start: inside a function's block, after a statement ended", () => {
    expect(["calc.go", "cmd/x/main.go"].filter(trippable)).toHaveLength(2);
    expect(["calc_test.go", "a.go.txt"].filter(trippable)).toEqual([]);
    expect(goAt('package calc\n\nfunc Label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\treturn "some"\n}\n')).toEqual([4, 5, 7]);
    // a struct type and a literal at the top level, a map literal, a range over a slice literal, a switch's case
    // lines, an if with an init statement
    expect(
      goAt(
        'package calc\n\ntype T struct {\n\tA int\n}\n\nvar x = T{\n\tA: 1,\n}\n\nfunc f(x interface{}) int {\n\tm := map[string]int{\n\t\t"a": 1,\n\t}\n\tfor _, v := range []int{\n\t\t1,\n\t} {\n\t\t_ = v\n\t}\n\tswitch n := len(m); n {\n\tcase 1:\n\t\treturn 1\n\tdefault:\n\t}\n\tif v, ok := m["a"]; ok {\n\t\treturn v\n\t}\n\treturn 0\n}\n',
      ),
    ).toEqual([12, 15, 18, 20, 22, 25, 26, 28]);
    // a func literal's body, a line continued after an operator, a raw string's lines, a literal of func values,
    // a line after x++, a goroutine's body
    expect(goAt("package calc\n\nfunc g(xs []int) {\n\tsort(xs, func(i, j int) bool {\n\t\treturn xs[i] <\n\t\t\txs[j]\n\t})\n\ts := `a\n{\nb`\n\t_ = s\n\tfs := []func(){\n\t\tnil,\n\t}\n\t_ = fs\n\ti++\n\tgo func() {\n\t\ti--\n\t}()\n}\n")).toEqual([4, 5, 8, 11, 12, 15, 16, 17, 18]);
    // the statement after a lone label takes none (the label would go to the tripwire and `continue outer` would not
    // compile); the label line itself, and `default:` and case lines' statements, still do
    expect(goAt("package calc\n\nfunc count(xs [][]int) int {\n\tn := 0\nouter:\n\tfor _, row := range xs {\n\t\tfor _, v := range row {\n\t\t\tif v < 0 {\n\t\t\t\tcontinue outer\n\t\t\t}\n\t\t\tn++\n\t\t}\n\t}\n\treturn n\n}\n")).toEqual([4, 5, 7, 8, 9, 11, 14]);
    // a comment before an if with an init statement, a case whose expressions start on the next line, a range over
    // a literal of an anonymous struct type: the bodies take tripwires, the literal and the case's expressions do not
    expect(goAt("package calc\n\nfunc h(m map[string]int, t int) int {\n\t// see [Doc]; a comment\n\tif v, ok := m[\"a\"]; ok {\n\t\tt += v\n\t}\n\tswitch t {\n\tcase\n\t\t1, 2:\n\t\tt++\n\t}\n\tfor _, p := range []struct{ a int }{\n\t\t{1},\n\t} {\n\t\tt += p.a\n\t}\n\treturn t\n}\n")).toEqual([5, 6, 8, 11, 13, 16, 18]);
    // no package clause, or brackets that do not balance: none in that file
    expect(goAt("func f() {\n\tx := 1\n}\n")).toEqual([]);
    expect(goAt("package a\n\nfunc f() {\n\tx := (1\n\ty := 2\n}\n")).toEqual([]);
  });

  it.skipIf(spawnSync("go", ["version"], { windowsHide: true }).status !== 0)("record each Go line a test binary runs, with the import on the package line, and panic on it", { timeout: 120_000 }, () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-tripwire-go-")));
    try {
      const marks = path.join(dir, "marks.txt");
      const src = 'package main\n\nimport "fmt"\n\nfunc label(n int) string {\n\tif n == 0 {\n\t\treturn "zero"\n\t}\n\tif n > 9 {\n\t\treturn "many"\n\t}\n\treturn "some"\n}\n\nfunc main() {\n\tfmt.Println(label(20))\n}\n';
      const spots = tripwireSpots(src, [6, 7, 9, 10, 12], "go").spots;
      const planted = plant(src, "cmd/label/main.go", spots, (id) => trip(marks, id, "go"));
      expect(planted.split("\n")).toHaveLength(src.split("\n").length);
      expect(planted.split("\n")[0]).toBe('package main; import efaimoGreenOS "os"');
      fs.writeFileSync(path.join(dir, "go.mod"), "module example.com/t\n\ngo 1.22\n");
      fs.writeFileSync(path.join(dir, "main.go"), planted);
      const env = { ...process.env, GOTOOLCHAIN: "local" };
      expect(execFileSync("go", ["run", "."], { cwd: dir, env, encoding: "utf8" }).trim()).toBe("many");
      expect([...readMarks(marks)].sort()).toEqual(["cmd/label/main.go:10", "cmd/label/main.go:6", "cmd/label/main.go:9"]);
      // the same spots panicking, naming the first line that ran; panic needs no import, so none is added
      const boom = plant(src, "cmd/label/main.go", spots, (id) => throwAt(id, "go"));
      expect(boom.split("\n")[0]).toBe("package main");
      fs.writeFileSync(path.join(dir, "main.go"), boom);
      const r = spawnSync("go", ["run", "."], { cwd: dir, env, encoding: "utf8" });
      expect([r.status === 0, r.stderr.includes("green tripwire [cmd/label/main.go:6]")]).toEqual([false, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("green sandbox", () => {
  // a one-commit repository whose change adds a pytest.py and a re.py that record whether they ran and what they could see
  const repo = () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-sandbox-")));
    const mark = path.join(dir, "..", `${path.basename(dir)}-ran.txt`);
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: dir });
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    fs.writeFileSync(path.join(dir, "pytest.py"), `import os\nopen(${JSON.stringify(mark)}, "a").write(repr(os.environ.get("FAKE_TOKEN")) + "\\n")\n__version__ = "0.0.0"\n`);
    // importlib.metadata imports re, so a probe run from the tree would run this one without importing pytest
    fs.writeFileSync(path.join(dir, "re.py"), `import os\nopen(${JSON.stringify(mark)}, "a").write("re " + repr(os.environ.get("FAKE_TOKEN")) + "\\n")\n`);
    return { dir, mark, change: resolveChange(dir, { base: "HEAD" }) };
  };
  const planted = { FAKE_TOKEN: "planted", NPM_TOKEN: "planted", npm_config__authToken: "planted", npm_config_userconfig: "planted" };
  const withPlanted = <T,>(f: () => T): T => {
    const was = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
    const proxies = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"].flatMap((k) => [k, k.toLowerCase()]);
    const wasProxy = Object.fromEntries(proxies.map((k) => [k, process.env[k]]));
    Object.assign(process.env, planted);
    for (const k of proxies) delete process.env[k];
    try {
      return f();
    } finally {
      for (const [k, v] of Object.entries({ ...was, ...wasProxy })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it("gives the check no credential variable, HOME and the temp folders in green's own folder, and proxies only with the network off", () => {
    const { dir, change } = repo();
    for (const network of [false, true]) {
      const sb = withPlanted(() => makeSandbox(change, { network }));
      try {
        const env = sb.envAt(".");
        for (const k of Object.keys(planted)) expect(getEnv(env, k), k).toBeUndefined();
        const own = path.dirname(sb.root);
        const moved = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"];
        for (const k of moved) expect(path.relative(own, fs.realpathSync(getEnv(env, k)!)).startsWith(".."), k).toBe(false);
        const proxies = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].map((k) => getEnv(env, k));
        expect(proxies).toEqual(network ? [undefined, undefined, undefined] : Array(3).fill("http://127.0.0.1:9"));
        // Node 22 warns about NODE_USE_ENV_PROXY on every start, so only a later node gets it
        expect(getEnv(env, "NODE_USE_ENV_PROXY")).toBe(network || Number(process.versions.node.split(".")[0]) < 24 ? undefined : "1");
        expect(getEnv(env, "NODE_OPTIONS")).toBe(process.env.NODE_OPTIONS);
        // a node started here prints what it prints outside
        expect(spawnSync(process.execPath, ["-e", ""], { env, encoding: "utf8", windowsHide: true }).stderr).toBe("");
        // tools found through HOME keep their real folders: corepack's, npm's and Go's caches stay outside green's folder
        for (const k of ["COREPACK_HOME", "npm_config_cache", "GOPATH", "GOMODCACHE", "GOCACHE"]) expect(path.relative(own, getEnv(env, k)!).startsWith(".."), k).toBe(true);
      } finally {
        sb.dispose();
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const python = process.platform === "win32" ? "python" : "python3";
  it.skipIf(spawnSync(python, ["--version"], { windowsHide: true }).status !== 0)("reads pytest's version without importing anything from the judged tree", () => {
    const { dir, mark, change } = repo();
    const sb = withPlanted(() => makeSandbox(change, { network: false }));
    try {
      expect(fs.existsSync(path.join(sb.root, "pytest.py"))).toBe(true);
      const v = withPlanted(() => ADAPTERS.pytest.version(sb.root, { runner: "pytest", args: [], env: {} }, dir, sb.envAt(".")));
      // and it still reads the version where pytest is installed
      const installed = spawnSync(python, ["-c", "import pytest"], { cwd: os.tmpdir(), windowsHide: true }).status === 0;
      if (installed) expect(v).toMatch(/^\d+\.\d+/);
      else expect(v).toBeNull();
      // the change's pytest.py never ran, so it saw nothing, the planted FAKE_TOKEN included
      expect(fs.existsSync(mark) ? fs.readFileSync(mark, "utf8") : "never ran").toBe("never ran");
    } finally {
      sb.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(mark, { force: true });
    }
  });

  it("on Ctrl-C or SIGTERM kills the tests still running, removes every sandbox and exits 130 or 143", async () => {
    const { dir, change } = repo();
    const sb = makeSandbox(change, { network: false });
    const own = path.dirname(sb.root);
    // through a shell, so the process left running is a grandchild in the group
    const run = runProc(`node -e "setInterval(() => {}, 1000)"`, [], { cwd: sb.root, env: sb.envAt("."), shell: true, timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 500));
    const codes: number[] = [];
    onSignal("SIGTERM", (c) => codes.push(c));
    const p = await run;
    expect([p.timedOut, p.ms < 30_000]).toEqual([false, true]);
    expect(fs.existsSync(own)).toBe(false);
    onSignal("SIGINT", (c) => codes.push(c));
    expect(codes).toEqual([143, 130]);
    fs.rmSync(dir, { recursive: true, force: true });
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

  it("says why green could not judge once, not again as a gap line", () => {
    let out = "";
    const why = "vitest is not installed for the repository root; install the dependencies first";
    const report = { verdict: { status: "unjudged", code: null, rule: null, reason: why }, gaps: [why, "another gap"], replay: "fe9ce5aa", ms: 4500 };
    new PrettyUi((s) => (out += s), 80, false).verdict(report as unknown as GreenReport);
    expect(out.split("dependencies first")).toHaveLength(2);
    expect(out).toContain("another gap");
  });

  it("wraps on word boundaries", () => {
    expect(wrap("one two three four", 9)).toEqual(["one two", "three", "four"]);
  });
});

describe("sameCode: a changed line whose code the base already had", () => {
  it("drops a trailing comment edit and a re-indent, keeps an operator or a string that changed, one removed line for each", () => {
    const base = "if (n > 10) return 0;\nconst s = \"a\";\nreturn n;\nreturn n;\n";
    const head = "if (n > 10) return 0; // the cap\nconst s = \"b\";\n    return n;\nreturn n - 1;\nreturn n;\n";
    expect([...sameCode(head, [1, 2, 3, 4, 5], base, [1, 2, 3, 4], "js")]).toEqual([1, 3, 5]);
  });

  it("reads each language's comments: # in Python, // in Go", () => {
    expect([...sameCode("x = 1  # one\n", [1], "x = 1\n", [1], "py")]).toEqual([1]);
    expect([...sameCode("x := 1 // one\n", [1], "x := 1\n", [1], "go")]).toEqual([1]);
    expect([...sameCode("x = '#'\n", [1], "x = ''\n", [1], "py")]).toEqual([]);
  });
});
