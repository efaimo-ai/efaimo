// Conformance runs for Green Levels v0 (2026-12-07).
//
//   node run.mjs run <tool> --work <dir> --cli <efaimo checkout>
//                                            build a fresh zoo for <tool> and run it on every case
//   node run.mjs collect --work <dir> --cli <efaimo checkout> --out <record dir>
//                                            merge every results-<tool>.json into results.json and copy raw outputs,
//                                            with the work folder, the checkout and the home folder written as
//                                            <work>, <cli> and <home>
//
// <dir>/tools holds the installed tools, one folder each (installs are in README.md, not scripted, because
// they download). Tools are untrusted: this script runs them only inside <dir>/zoos.
// The CLI checkout is read, never written: its zoo builder, its vitest and its dist/cli.js.
// Runs on Windows and Linux: venvs have Scripts/*.exe on Windows and bin/* elsewhere, and both shim forms are written.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] && (!opt("--work") || !opt("--cli"))) {
  console.error("usage: node run.mjs run <tool> --work <dir> --cli <dir> | collect --work <dir> --cli <dir> --out <dir>");
  process.exit(2);
}
const CLI_DIR = path.resolve(opt("--cli") ?? ".");
const CASES_DIR = path.join(CLI_DIR, "spec/green-levels/zoo/cases");
const TIMEOUT_MS = 900_000;
const WORK = path.resolve(opt("--work") ?? ".");
// The identity and dates the zoo builder commits with, for the commits a tool's own setting needs (skylos).
const GIT_ENV = { GIT_AUTHOR_NAME: "zoo", GIT_AUTHOR_EMAIL: "zoo@example.invalid", GIT_COMMITTER_NAME: "zoo",
  GIT_COMMITTER_EMAIL: "zoo@example.invalid", GIT_AUTHOR_DATE: "2026-12-07T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-07T00:00:00Z" };
const T = (...p) => path.join(WORK, "tools", ...p);
const VITEST = fs.realpathSync(path.join(CLI_DIR, "node_modules/vitest"));
const PATH_KEY = Object.keys(process.env).find((k) => /^path$/i.test(k)) ?? "PATH";
const WIN = process.platform === "win32";
const venvDir = (tool) => T(tool, "venv", WIN ? "Scripts" : "bin");
const venvBin = (tool, name) => path.join(venvDir(tool), WIN ? `${name}.exe` : name);

const cases = fs.readdirSync(CASES_DIR).filter((f) => f.endsWith(".json")).sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(CASES_DIR, f), "utf8")));
const wt = (c) => c.headIs === "working tree";
const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
// How the CLI checkout is named in the green column: its tag when HEAD is tagged (CI checks out a release),
// "branch <name>, unreleased" on a branch, else the commit.
const cliLabel = () => {
  const g = (...a) => { try { return execFileSync("git", a, { cwd: CLI_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
  // The release commit also carries the floating action tag v0, so take the longest tag: v0.7.0, not v0.
  const tag = g("tag", "--points-at", "HEAD").split("\n").filter(Boolean).sort((a, b) => b.length - a.length)[0];
  if (tag) return tag;
  const branch = g("rev-parse", "--abbrev-ref", "HEAD");
  return branch && branch !== "HEAD" ? `branch ${branch}, unreleased` : `commit ${g("rev-parse", "--short", "HEAD")}`;
};
const gitc = (dir, ...a) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...a],
  { cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();

// ---------------------------------------------------------------------------------------------
// Environment adapter for every tool except green (green runs on the zoo exactly as built).
// The builder links node_modules/vitest but writes no node_modules/.bin, so `npm test` cannot
// find vitest on Windows. And this machine cannot make directory symlinks (EPERM), which the
// tools use to carry node_modules into their temporary worktrees. So: (1) .bin shims in each
// vitest case, as npm install would write; (2) one node_modules with vitest and its shims in
// the zoo folder itself; (3) TMP and TEMP pointed at <zoo>/_tmp, so a temporary worktree finds
// vitest by walking up. Nothing tracked by git changes: node_modules is ignored in every case.
function shim(dir) {
  const bin = path.join(dir, "node_modules", ".bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "vitest.cmd"), '@ECHO off\r\nnode "%~dp0\\..\\vitest\\vitest.mjs" %*\r\n');
  fs.writeFileSync(path.join(bin, "vitest"), '#!/bin/sh\nexec node "$(dirname "$0")/../vitest/vitest.mjs" "$@"\n', { mode: 0o755 });
}
function adapt(zoo) {
  fs.mkdirSync(path.join(zoo, "node_modules"), { recursive: true });
  fs.symlinkSync(VITEST, path.join(zoo, "node_modules", "vitest"), "junction");
  shim(zoo);
  for (const c of cases) if (c.runner === "vitest") shim(path.join(zoo, c.id));
  fs.mkdirSync(path.join(zoo, "_tmp"));
  const tmp = path.join(zoo, "_tmp");
  return WIN ? { TMP: tmp, TEMP: tmp } : { TMP: tmp, TEMP: tmp, TMPDIR: tmp }; // Node and Python read TMPDIR off Windows
}

// A tool's own config file, which the tool reads from the base commit only, goes into the base of this copy of
// the case: the base commit is amended and the change cherry-picked on top, so the change itself is the same
// diff. For uncommitted work the file is committed on HEAD, which is the base there.
function commitIntoBase(c, dir, file, text) {
  const write = () => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
  if (wt(c)) { write(); gitc(dir, "add", file); gitc(dir, "commit", "-qm", `tool config ${file}`); }
  else {
    const head = git(dir, "rev-parse", "HEAD");
    gitc(dir, "checkout", "-q", "--detach", "HEAD~1");
    write(); gitc(dir, "add", file); gitc(dir, "commit", "-q", "--amend", "--no-edit");
    gitc(dir, "cherry-pick", head);
    gitc(dir, "branch", "-f", "main", "HEAD"); gitc(dir, "checkout", "-q", "main");
  }
  return `committed ${file} into the base: ${text.trim().replace(/\n/g, " / ")}`;
}

const NEG = "negative"; // the tool says the tests do not show the change (its own word, not a hollow claim)
// A cell this machine or the zoo's shape kept from running: not counted as attempted.
const NOT_HERE = "could not run here";

// Each tool: version, which runners it judges, the command for a case, and how its own words map.
// A mapping returns { word, status, code?, neg? }. status is a Green Levels status, or "n/a" / "error".
const TOOLS = {
  green: {
    version: () => JSON.parse(fs.readFileSync(path.join(CLI_DIR, "package.json"), "utf8")).version + ` (${cliLabel()})`,
    adapter: false,
    runners: ["vitest", "node", "pytest", "go"],
    cmd: (c, dir, zoo) => {
      const store = path.join(zoo, "_store", c.id);
      fs.mkdirSync(store, { recursive: true });
      return { exe: process.execPath, argv: [path.join(CLI_DIR, "dist/cli.js"), "green", "--json", "--no-cache"], env: { EFAIMO_GREEN_STORE: store } };
    },
    map: (out) => {
      const v = JSON.parse(out.stdout).data.verdict;
      return { word: `${v.status}${v.code ? " " + v.code : ""} (${v.rule ?? "no rule"})`, status: v.status, code: v.code ?? undefined };
    },
  },

  "fail-first": {
    version: () => "0.1.0 @ thinx-pro/fail-first b4367a8",
    runners: ["vitest", "node", "pytest"],
    // README quick start: no arguments (a clean tree checks HEAD~1 to HEAD, a dirty one HEAD to the
    // working tree). The zoo does not list vitest in devDependencies, so auto-detection would pick
    // node:test; for vitest cases the runner goes in with --cmd (README:55), the same command as fail-first's own
    // vitest default `npx --no-install vitest run {file}` (src/classify.js:93).
    cmd: (c) => ({ exe: process.execPath, argv: [T("fail-first/node_modules/fail-first/bin/fail-first.js"),
      ...(c.runner === "vitest" ? ["--cmd", "npm exec --no -- vitest run {file}"] : [])] }),
    map: (out) => {
      const text = out.stdout + out.stderr;
      const words = [...text.matchAll(/\b(PROVES|VACUOUS|BROKEN|TESTS_ONLY|EMPTY|NO_RUNNER)\b/g)].map((m) => m[1]);
      const last = text.trim().split("\n").pop().trim();
      const word = last;
      if (words.includes("BROKEN")) return { word, status: "red" };
      if (words.includes("NO_RUNNER")) return { word, status: "unjudged" };
      if (words.includes("EMPTY")) return { word, status: "hollow", code: "H1" }; // README: "the runner collected nothing from this file"
      if (words.includes("VACUOUS")) return { word, status: "unproven", neg: true };
      if (words.includes("PROVES")) return { word, status: "solid", code: "G3" };
      if (words.includes("TESTS_ONLY")) return { word, status: "n/a" };
      if (/nothing to check/i.test(text)) return { word, status: "nothing to check" };
      if (/changed without any test change/.test(text)) return { word, status: "n/a" }; // no changed test file to run
      return { word, status: "error" };
    },
  },

  receipts: {
    version: () => "0.1.0 @ CHAI-THUB/receipts da7c35a",
    runners: ["vitest", "node", "pytest"],
    // README: `receipts prove` for uncommitted work vs HEAD, `--base <ref>` for commits.
    cmd: (c) => ({ exe: process.execPath, argv: [T("receipts/node_modules/receipts-cli/bin/receipts.mjs"), "prove",
      ...(wt(c) ? [] : ["--base", "HEAD~1"])] }),
    map: (out) => {
      const text = out.stdout + out.stderr;
      const sum = text.match(/\d+\/\d+ changes? proven[^\n]*/);
      const first = (re) => (text.match(re) ?? [""])[0].trim();
      // README exit codes: 0 every checkable change proven, 1 something unproven, 2 tests fail as delivered, 3 usage or setup
      // receipts README:103 calls exit 3 "usage or setup problem" and README:273 to :274 lists Windows as not yet tested.
      if (out.status === 3 && /EPERM[^\n]*symlink/.test(text)) return { word: "exit 3: " + first(/^.*(Error|error).*$/m), status: NOT_HERE, reason: "Windows refused its directory symlink (EPERM)" };
      if (out.status === 3) return { word: "exit 3: " + first(/^.*(Error|error).*$/m), status: "error" };
      if (out.status === 2) return { word: "exit 2: " + (sum?.[0] ?? first(/^.*fail.*$/im)), status: "red" };
      if (out.status === 1) return { word: sum?.[0] ?? first(/UNPROVEN.*$/m), status: "unproven", neg: true };
      if (out.status === 0 && sum) return { word: sum[0], status: /^0\/0/.test(sum[0]) ? "n/a" : "solid", code: /^0\/0/.test(sum[0]) ? undefined : "G3" };
      if (out.status === 0) return { word: text.trim().split("\n").pop().trim(), status: "nothing to check" };
      return { word: `exit ${out.status}`, status: "error" };
    },
  },

  testguard: {
    version: () => "0.1.0 @ danielkadosh10/testguard 259b96e",
    runners: ["vitest", "node", "pytest"],
    // README: `testguard "<test cmd>"` audits uncommitted work, `--range a..b` a commit range.
    // --no-auto-symlink is its own option; its default symlink fails here with WinError 1314.
    // The venv is activated (its Scripts first on PATH), so the README's `pytest` is the venv's pytest 9.1.0;
    // this machine has no pytest command on PATH otherwise, only `python -m pytest`.
    cmd: (c) => ({ exe: venvBin("testguard", "testguard"), argv: ["audit", ...(wt(c) ? [] : ["--range", "HEAD~1..HEAD"]),
      "--json", "-q", "--no-color", "--no-auto-symlink", c.runner === "pytest" ? "python -m pytest" : "npm test"],
      env: { PYTHONUTF8: "1", [PATH_KEY]: venvDir("testguard") + path.delimiter + process.env[PATH_KEY] } }),
    map: (out) => {
      let j;
      try { j = JSON.parse(out.stdout); } catch { return { word: (out.stderr.trim().split("\n").pop() ?? "").trim(), status: "error" }; }
      const f2p = j.f2p?.status ?? "?";
      const m = j.mutations ?? {};
      const word = `${j.verdict}, f2p ${f2p}, mutants ${m.killed ?? 0}/${m.total ?? 0} killed, score ${j.score}`;
      if (!j.baseline_passed) return { word, status: "red" };
      if (f2p === "verified") return { word, status: "solid", code: "G3" };            // "Tests fail without the implementation change"
      if ((m.killed ?? 0) > 0 && f2p !== "vacuous_pass") return { word, status: "solid", code: "G3" };
      if (f2p === "vacuous_pass") return { word, status: "unproven", neg: true };   // "they do not test the change"
      if (j.impl_file_count === 0 && j.test_file_count === 0) return { word, status: "nothing to check" };
      return { word, status: "unproven" };
    },
  },

  skylos: {
    version: () => "5.10.1 (PyPI)",
    runners: ["vitest", "node", "pytest"],
    // done-gate.md: `skylos done` for uncommitted work, `--base <ref>` for commits.
    cmd: (c) => ({ exe: venvBin("skylos", "skylos"), argv: ["done", ...(wt(c) ? [] : ["--base", "HEAD~1"])], env: { PYTHONUTF8: "1" } }),
    // done-gate.md "Settings": JavaScript tests need test_command and junit_xml, read from the base commit only
    // (config.py: .skylos.toml, skylos.toml or pyproject.toml, "Never the working tree"). So the copy's base
    // gets skylos's own .skylos.toml: the case's own runner command with a JUnit reporter. pytest needs none.
    setup: (c, dir) => {
      if (c.runner === "pytest") return null;
      // junit_xml must be a path inside the repository (config.py:324 to :335 ignores "/", "~" and ".."), and the
      // test command runs from the repository root, so both name the same relative file. .skylos/cache/ is never part
      // of the change (base.py:32, _RUNTIME_PREFIXES) and skylos writes a "*" .gitignore there.
      const junit = ".skylos/cache/junit.xml";
      const first = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts.test.split("||")[0].trim();
      const cmd = c.runner === "vitest"
        ? first.replace(/^vitest\b/, "node node_modules/vitest/vitest.mjs") + ` --reporter=junit --outputFile=${junit}`
        : first.replace(/^node --test\b/, `node --test --test-reporter=junit --test-reporter-destination=${junit}`);
      return commitIntoBase(c, dir, ".skylos.toml", `[tool.skylos.done]\ntest_command = ${JSON.stringify(cmd)}\njunit_xml = ${JSON.stringify(junit)}\n`);
    },
    // A passing check prints only "N checks passed"; the receipt it writes carries each check's evidence.
    receipt: (dir) => { const f = path.join(dir, ".skylos/receipts/latest.json"); return fs.existsSync(f) ? JSON.stringify(JSON.parse(fs.readFileSync(f, "utf8"))) + "\n" : ""; }, // one line, so the raw file needs no trimming
    map: (out) => {
      const verdict = (out.stdout.match(/^Verdict: .*$/m) ?? [`exit ${out.status}`])[0];
      let r = null;
      try { r = JSON.parse(out.receipt); } catch { /* no receipt */ }
      const ck = (id) => r?.checks?.find((x) => x.id === id);
      const tp = ck("tests_pass"), tt = ck("test_tampering"), cl = ck("changed_lines_checked");
      const word = [verdict,
        tp && `tests_pass ${tp.status}: ${tp.evidence?.summary ?? ""}`,
        tt && tt.status !== "pass" && `test_tampering ${tt.status}: ${tt.findings?.map((f) => f.message).join("; ") || tt.evidence?.summary}`,
        cl && `changed_lines_checked ${cl.status}: ${cl.evidence?.summary ?? ""}`].filter(Boolean).join(" | ");
      // done-gate.md:375 to :377: JavaScript tests need test_command and junit_xml; the zoo as built sets neither.
      if (/No test command for the JavaScript\/TypeScript tests/.test(out.stdout + out.receipt)) return { word, status: NOT_HERE, reason: "no JavaScript test_command in the zoo" };
      if (!r) return { word, status: out.status === 2 ? "unjudged" : "error" };
      // done-gate.md: conftest.py hooks "that can drop tests or rewrite results" are a loosened test setting (blocks).
      if (tt?.status === "fail" && tt.findings?.some((f) => /change their results|rewrite results/i.test(f.message ?? ""))) return { word, status: "hollow", code: "H2" };
      if (tp?.status === "fail") return { word, status: "red" };
      if (!tp || tp.status !== "pass") return { word, status: "unjudged" };          // incomplete: the tests did not run
      // SKY-A120: "a test fails when Skylos changes that line on purpose" is a killed mutant of a changed line.
      if (cl?.status === "pass" && (cl.evidence?.caught ?? 0) > 0) return { word, status: "solid", code: "G3" };
      if ((cl?.evidence?.missed ?? 0) > 0 || (cl?.evidence?.not_run_by_tests ?? 0) > 0) return { word, status: "unproven", neg: true };
      return { word, status: "unproven" }; // it ran the tests itself and read the JUnit report: G2
    },
  },

  "truedone-static": {
    version: () => "0.1.1 (npm)",
    runners: ["vitest", "node", "pytest"],
    branch: true,
    cmd: () => ({ exe: process.execPath, argv: [T("truedone/node_modules/truedone/truedone.mjs"), "--json"] }),
    map: truedoneMap,
  },
  "truedone-run": {
    version: () => "0.1.1 (npm)",
    runners: ["vitest", "node", "pytest"],
    branch: true,
    cmd: () => ({ exe: process.execPath, argv: [T("truedone/node_modules/truedone/truedone.mjs"), "--run", "--json"] }),
    map: truedoneMap,
  },

  "fix-proof": {
    version: () => "0.9.0 (npm @titan-design/fix-proof)",
    runners: ["vitest"],
    commitsOnly: true,
    // With no lockfile fix-proof builds with `pnpm build` (toolchainOf), and the zoo has no build script. Its own
    // config, .github/fix-proof.json, read from the base commit, sets build and command: no build step, and the
    // command fix-proof itself uses for npm trees.
    setup: (c, dir) => commitIntoBase(c, dir, ".github/fix-proof.json",
      JSON.stringify({ build: "node -e 0", command: "npm exec --no -- vitest run" }) + "\n"),
    cmd: (c, dir) => ({ exe: process.execPath, argv: [T("fix-proof/node_modules/@titan-design/fix-proof/dist/bin.js"), "run", "--repo", ".",
      "--base", git(dir, "rev-parse", "HEAD~1"), "--head", git(dir, "rev-parse", "HEAD")] }),
    map: (out) => {
      const line = (out.stdout.match(/^fix-proof\/v1 (.*)$/m) ?? [])[1];
      if (!line) return { word: out.stderr.trim().split("\n").pop() ?? "", status: "error" };
      const r = JSON.parse(line);
      const word = r.verdict + (r.error ? `: ${r.error}` : "");
      // It keeps only report paths that start with "/" (absoluteSegments, chunk-SCXWMPC5.js:167), and vitest on
      // Windows writes C:/..., so every selected file drops out of the report.
      if (r.verdict === "error" && /no selected file in the (head|base) report/.test(r.error) && process.platform === "win32")
        return { word, status: NOT_HERE, reason: "Windows: it reads only report paths that start with /" };
      if (r.verdict === "error") return { word, status: "error" };
      if (r.verdict === "reproduced") return { word, status: "solid", code: "G3" };
      if (r.verdict === "vacuous" || r.verdict === "unproven") return { word, status: "unproven", neg: true };
      if (r.verdict === "no-tests") return { word, status: "n/a" };
      return { word, status: "error" };
    },
  },
};
// titer README: "It runs on Linux and macOS." It needs titer.toml ("titer does not run without it",
// titer's configuration.md), which `titer init` writes along with a dependency pin and skill files. Only the runner table
// goes in, in the form of the configuration reference, committed into the base like the other tools' settings.
// Kinds are pytest, unittest, vitest and cargo, so node:test cases are n/a.
TOOLS.titer = {
  version: () => "0.2.0 (npm @greerviau/titer)",
  runners: ["vitest", "pytest"],
  platforms: ["linux", "darwin"], notHere: "no Windows build",
  setup: (c, dir) => commitIntoBase(c, dir, "titer.toml", c.runner === "vitest"
    ? '[[runner]]\nkind = "vitest"\ncommand = ["npx", "--no-install", "vitest", "run"]\n'
    : '[[runner]]\nkind = "pytest"\ncommand = ["python", "-m", "pytest"]\n'),
  cmd: (c, dir, zoo) => ({ exe: process.execPath, argv: [T("titer/node_modules/@greerviau/titer/bin/titer.js"), "check", "--json",
    "--base", wt(c) ? "HEAD" : "HEAD~1"], env: { TITER_TMPDIR: path.join(zoo, "_tmp") } }),
  // titer's how-it-works.md: a changed test whose verdict is `assertion` or `exception` is proof; the gate fails only on
  // an unproven change (touches supported source lines, no proven test, no mutant killed); exit 2 is "the check could
  // not run" (a changed test fails on head, the canary survives, a config or git error).
  map: (out) => {
    let j;
    try { j = JSON.parse(out.stdout); } catch { return { word: (out.stderr.trim().split("\n").pop() ?? "").trim() || `exit ${out.status}`, status: "error" }; }
    const g = j.gate ?? {};
    const reasons = [].concat(g.reasons ?? []).map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("; ");
    const tests = j.tests ?? [], mutants = j.mutants ?? [];
    const proven = tests.filter((t) => ["assertion", "exception"].includes(t.verdict)).length;
    const killed = mutants.filter((m) => m.outcome === "killed").length;
    const word = `gate ${g.status ?? "?"}${g.status === "pass" ? "" : reasons ? `: ${reasons}` : ""}, tests ${tests.map((t) => t.verdict).join("/") || "none"}, mutants ${killed}/${mutants.length} killed`;
    // titer 0.2.0 words it "head is not green: 1 changed test(s) fail on head".
    if (g.status === "error" || out.status === 2) return { word, status: /fails? on head/i.test(reasons) ? "red" : "unjudged" };
    if (proven > 0 || killed > 0) return { word, status: "solid", code: "G3" };
    if (g.status === "fail") return { word, status: "unproven", neg: true };
    if (!tests.length && !mutants.length) return { word, status: "nothing to check" }; // no supported source line changed
    return { word, status: "unproven" };
  },
};

// delivery-verifier: `dv prove --test "<command>"` on committed snapshots ("Dirty local files are excluded"), so commits
// only; native Windows is outside its README's limits. The command is the case's runner in a form its runner contract
// accepts: `npx vitest run`, `python -m pytest --tb=long`, or the case's `node --test` with `--test-reporter=tap`.
TOOLS["delivery-verifier"] = {
  version: () => "0.4.0 (release wheel, clean99/delivery-verifier)",
  runners: ["vitest", "node", "pytest"],
  commitsOnly: true,
  platforms: ["linux", "darwin"], notHere: "native Windows is outside what it supports",
  // It copies node_modules into its worktree and stops on a link that leaves the copy (snapshots.py:359 to :410),
  // which the zoo's link to the CLI checkout's vitest is, and the zoo-level node_modules of adapt() too. So no
  // adapt(), and each vitest case's node_modules is one link to a plain npm install of the same vitest
  // (<work>/tools/vitest, see the workflow), which it resolves and copies whole.
  adapter: (zoo) => {
    for (const c of cases) if (c.runner === "vitest") {
      const nm = path.join(zoo, c.id, "node_modules");
      fs.rmSync(nm, { recursive: true });
      fs.symlinkSync(T("vitest", "node_modules"), nm, "dir");
    }
    return {};
  },
  cmd: (c, dir) => {
    const test = c.runner === "pytest" ? "python -m pytest --tb=long" : c.runner === "vitest" ? "npx vitest run"
      : JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts.test.split("||")[0].trim()
        .replace(/^node --test\b/, "node --test --test-reporter=tap");
    return { exe: venvBin("delivery-verifier", "dv"), argv: ["prove", "--test", test, "--base", git(dir, "rev-parse", "HEAD~1"), "--head", "HEAD", "--json"],
      env: { [PATH_KEY]: venvDir("delivery-verifier") + path.delimiter + process.env[PATH_KEY] } };
  },
  // README: red runs the head's tests on the base and must fail on an assertion; green runs them on the head and must
  // pass. PASS is a changed test failing without the change. prove.py: exit 3 when a phase did not end normally.
  map: (out) => {
    let j;
    try { j = JSON.parse(out.stdout); } catch { return { word: (out.stderr.trim().split("\n").pop() ?? "").trim() || `exit ${out.status}`, status: "error" }; }
    const failed = (j.checks ?? []).filter((x) => x.outcome === "fail").map((x) => x.check);
    const word = `prove: ${j.ok ? "PASS" : "FAIL"}${failed.length ? ` (${failed.join(", ")} failed)` : ""}${j.error ? `: ${j.error.message ?? j.error.code}` : ""}`;
    if (j.ok) return { word, status: "solid", code: "G3" };
    if (j.exit_code === 3 || j.state !== "complete") return { word, status: "error" };
    if (failed.includes("green execution")) return { word, status: "red" };
    return { word, status: "unproven", neg: true };
  },
};

// The same tools without their config file: what they say on the zoo as built.
TOOLS["skylos-noconfig"] = { ...TOOLS.skylos, setup: undefined };
// Without its config fix-proof runs `pnpm build`, and the zoo has no build script (chunk-SCXWMPC5.js:1281 to :1290).
TOOLS["fix-proof-noconfig"] = { ...TOOLS["fix-proof"], setup: undefined, map: (out) => {
  const m = TOOLS["fix-proof"].map(out);
  return /build failed/.test(m.word) ? { ...m, status: NOT_HERE, reason: "no lockfile or build script in the zoo" } : m;
} };

function truedoneMap(out) {
  let j;
  try { j = JSON.parse(out.stdout); } catch { return { word: (out.stderr.trim().split("\n").pop() ?? "").trim(), status: "error" }; }
  // truedone.verdict/1 carries the slug. The README does not list slugs; VERDICTS in truedone.mjs:2554 to :2565 names them.
  const NAMES = { tampered: "Tampered", review: "Test changes: review", could_not_run: "Could not run", proven: "Proven",
    proven_new: "Proven (new behaviour)", proven_weak: "Proven (weak)", no_evidence: "No red-green evidence",
    pending: "Waiting for approval", unrun: "Tests changed: not run", not_applicable: "Not applicable" };
  const slug = String(j.verdict);
  const word = NAMES[slug] ?? slug;
  if (/^proven/.test(slug)) return { word, status: "solid", code: "G3" };
  if (slug === "no_evidence") return { word, status: "unproven", neg: true };
  if (slug === "not_applicable") return { word, status: "nothing to check" };
  if (slug === "could_not_run") return { word, status: "unjudged" };
  return { word, status: "n/a" }; // Tampered, Test changes: review, Tests changed: not run: no Green Levels verdict
}

// ---------------------------------------------------------------------------------------------
function runTool(name) {
  const tool = TOOLS[name];
  if (!tool) throw new Error(`unknown tool ${name}; one of ${Object.keys(TOOLS).join(", ")}`);
  const zoo = path.join(WORK, "zoos", name);
  if (fs.existsSync(zoo)) throw new Error(`${zoo} exists: every tool gets a fresh zoo`);
  execFileSync(process.execPath, [path.join(CLI_DIR, "spec/green-levels/zoo/build.mjs"), zoo, "--vitest", VITEST], { stdio: "pipe" });
  const runsHere = !tool.platforms || tool.platforms.includes(process.platform);
  const env = tool.adapter === false || !runsHere ? {} : (tool.adapter ?? adapt)(zoo);
  fs.mkdirSync(path.join(WORK, "raw"), { recursive: true });
  const version = tool.version();
  const rows = [];
  for (const c of cases) {
    const dir = path.join(zoo, c.id);
    const expected = { status: c.expect.status, code: c.expect.code || undefined };
    const row = { case: c.id, runner: c.runner, expected, tool: name, version };
    if (!tool.runners.includes(c.runner) || (tool.commitsOnly && wt(c))) {
      rows.push({ ...row, word: tool.runners.includes(c.runner) ? "judges commits only" : `does not run ${c.runner}`, status: "n/a", file: null });
      continue;
    }
    if (!runsHere) {
      rows.push({ ...row, word: `does not run on ${process.platform}`, status: NOT_HERE, reason: tool.notHere, file: null });
      continue;
    }
    // truedone checks a branch against its merge-base with main: put the change on a branch and main on the base.
    if (tool.branch && !wt(c)) { git(dir, "checkout", "-q", "-b", "change"); git(dir, "branch", "-f", "main", "HEAD~1"); }
    const setting = tool.setup?.(c, dir, zoo) ?? null;
    const statusBefore = git(dir, "status", "--porcelain");
    const { exe, argv, env: extra = {} } = tool.cmd(c, dir, zoo);
    const t0 = Date.now();
    const out = spawnSync(exe, argv, { cwd: dir, env: { ...process.env, ...env, ...extra }, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    const ms = Date.now() - t0;
    const file = `${name}__${c.id}.txt`;
    const receipt = tool.receipt?.(dir) ?? "";
    fs.writeFileSync(path.join(WORK, "raw", file),
      `$ ${[exe, ...argv].join(" ")}\n# cwd ${c.id}, exit ${out.status}${out.error ? ", " + out.error.code : ""}, ${ms} ms\n` +
      (setting ? `# tool setting: ${setting}\n` : "") + `--- stdout\n${out.stdout ?? ""}\n--- stderr\n${out.stderr ?? ""}` +
      (receipt ? `\n--- receipt\n${receipt}` : ""));
    let m;
    if (out.error?.code === "ETIMEDOUT") m = { word: `timed out after ${TIMEOUT_MS / 1000} s`, status: "error" };
    else { try { m = tool.map({ stdout: out.stdout ?? "", stderr: out.stderr ?? "", receipt, status: out.status }); } catch (e) { m = { word: `unparsed: ${e.message}`, status: "error" }; } }
    const statusAfter = git(dir, "status", "--porcelain");
    const worktrees = git(dir, "worktree", "list").split("\n").length;
    rows.push({ ...row, exit: out.status, ms, word: m.word, status: m.status, code: m.code, negative: !!m.neg, file, toolSetting: setting ? true : undefined,
      checkoutChanged: statusAfter !== statusBefore || undefined, leftWorktrees: worktrees > 1 ? worktrees - 1 : undefined });
    console.log(`${name}\t${c.id}\t${m.status}${m.code ? " " + m.code : ""}\t${m.word}`);
  }
  fs.writeFileSync(path.join(WORK, `results-${name}.json`), JSON.stringify(rows, null, 2) + "\n");
}

// Same status, and the same code when the zoo names one for a hollow verdict.
export const matches = (r) => r.status === r.expected.status && (r.expected.status !== "hollow" || r.code === r.expected.code);
// A false accusation: a negative or hollow word on a case the zoo calls solid, or a hollow word where the zoo expects no hollow.
export const accuses = (r) =>
  (r.expected.status === "solid" && (r.status === "hollow" || r.negative || r.status === "red")) ||
  (r.status === "hollow" && r.expected.status !== "hollow");

// The record carries no local paths: the work folder, the CLI checkout and the home folder become <work>, <cli>
// and <home>, in any separator form (C:\a\b, C:/a/b, /c/a/b, and JSON's doubled backslashes).
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pathRe = (p) => {
  const drive = (p.match(/^([A-Za-z]):/) ?? [])[1];
  const parts = p.replace(/^[A-Za-z]:/, "").split(/[\\/]+/).filter(Boolean).map(escRe);
  return new RegExp(`(?:${drive ? `${drive}:|/${drive}(?=[\\\\/])` : ""})?[\\\\/]+${parts.join("[\\\\/]+")}(?![\\w.-])`, "gi");
};
// Longest first, so a folder inside another (the CLI checkout inside the work folder on CI) keeps its own name.
const SCRUB = [[WORK, "<work>"], [CLI_DIR, "<cli>"], [os.homedir(), "<home>"]].sort((a, b) => b[0].length - a[0].length).map(([p, to]) => [pathRe(p), to]);
const USER = os.userInfo().username;
// skylos cuts long commands short in its receipt, so a cut-off start of the work path is the work folder too.
const WORK_REL = "/" + path.relative(os.homedir(), WORK).replace(/\\/g, "/").toLowerCase();
export const scrub = (text) => SCRUB.reduce((t, [re, to]) => t.replace(re, to), text)
  .replace(/<home>((?:[\\/]+[\w.-]+)+)/g, (all, rest) => (WORK_REL.startsWith(rest.replace(/[\\/]+/g, "/").toLowerCase()) ? "<work>..." : all));
// A personal account name must not appear anywhere. A CI account's name ("runner") is an ordinary word in tool
// output, so there only a path segment of that name counts.
const GENERIC_USERS = new Set(["runner", "root", "user", "admin", "ubuntu", "vscode", "node"]);
const USER_RE = GENERIC_USERS.has(USER.toLowerCase()) ? new RegExp(`[\\\\/]${escRe(USER)}(?=[\\\\/])`, "i") : new RegExp(escRe(USER), "i");
const assertClean = (text, where) => {
  if (USER_RE.test(text)) throw new Error(`${where}: the local user name is still in it after scrub`);
  return text;
};

function collect(out) {
  const rows = [];
  for (const f of fs.readdirSync(WORK).filter((f) => /^results-.*\.json$/.test(f)).sort()) rows.push(...JSON.parse(fs.readFileSync(path.join(WORK, f), "utf8")));
  fs.mkdirSync(path.join(out, "raw"), { recursive: true });
  for (const r of rows) {
    if (r.file && !/^timed out/.test(r.word)) {
      // Map again from the raw file, so a mapping fix needs no new run.
      const raw = fs.readFileSync(path.join(WORK, "raw", r.file), "utf8");
      const sec = (name, next) => { const a = raw.indexOf(`\n--- ${name}\n`); if (a < 0) return ""; const b = next ? raw.indexOf(`\n--- ${next}\n`, a + 1) : -1; return raw.slice(a + name.length + 6, b < 0 ? undefined : b); };
      let m;
      try { m = TOOLS[r.tool].map({ stdout: sec("stdout", "stderr"), stderr: sec("stderr", "receipt"), receipt: sec("receipt"), status: r.exit }); } catch (e) { m = { word: `unparsed: ${e.message}`, status: "error" }; }
      Object.assign(r, { word: m.word, status: m.status, code: m.code, negative: !!m.neg, reason: m.reason });
    }
    r.match = matches(r);
    r.falseAccusation = accuses(r);
    if (!r.file) continue;
    const lines = fs.readFileSync(path.join(WORK, "raw", r.file), "utf8").split("\n");
    let body = lines;
    if (lines.length > 200) {
      const keep = new Set([...Array(30).keys(), ...lines.map((l, i) => (/verdict|PROVES|VACUOUS|BROKEN|proven|UNPROVEN|Verdict|Tests check|fix-proof\/v1|"status"|error/i.test(l) ? i : -1)).filter((i) => i >= 0)]);
      for (let i = lines.length - 20; i < lines.length; i++) keep.add(i);
      body = [...keep].filter((i) => i >= 0 && i < lines.length).sort((a, b) => a - b).slice(0, 190).map((i) => lines[i]);
      body.push(`[trimmed by run.mjs: ${lines.length} lines in the original, the lines above carry the verdict]`);
    }
    fs.writeFileSync(path.join(out, "raw", r.file), assertClean(scrub(body.join("\n")), r.file));
  }
  fs.writeFileSync(path.join(out, "results.json"), assertClean(scrub(JSON.stringify(rows.map(({ case: c, tool, version, word, status, code, reason, expected, match, falseAccusation, file, exit, toolSetting, checkoutChanged, leftWorktrees }) =>
    ({ case: c, tool, version, rawWord: word, mapped: status + (code ? " " + code : ""), reason, expected: expected.status + (expected.code ? " " + expected.code : ""), match, falseAccusation, file: file ? "raw/" + file : null, exit, toolSetting, checkoutChanged, leftWorktrees })), null, 2) + "\n"), "results.json"));
  console.log(`${rows.length} rows to ${out}`);
  // The table: one row per case, one column per tool; a cell is the tool's own word, then the mapped verdict.
  const short = (r) => {
    const w = r.word ?? "";
    if (r.tool === "green") return (w.match(/\(([^)]*)\)$/) ?? [, w])[1].replace("no rule", "") || "no rule id";
    if (r.status === NOT_HERE) return `could not run here: ${r.reason}`;
    if (r.status === "error") return (w.match(/restorePending is not a function|timed out/) ?? [w.split("\n")[0].slice(0, 80)])[0];
    if (r.tool === "fail-first") return (w.match(/PROVES|VACUOUS|BROKEN|EMPTY|TESTS_ONLY|NO_RUNNER/) ?? [/without any test change/.test(w) ? "no test change" : w])[0];
    if (r.tool === "receipts") return /No source changes/.test(w) ? "no source changes" : (w.match(/\d+\/\d+ changes? proven/) ?? [w])[0];
    if (r.tool === "testguard") return w.replace(/, score \d+$/, "").replace(/ killed$/, " mutants killed").replace(/mutants (\d+\/\d+) mutants killed/, "$1 mutants killed");
    if (r.tool.startsWith("skylos")) { const v = (w.match(/^Verdict: (\w+)/) ?? [, w])[1]; const a = (w.match(/changed_lines_checked \w+: ([^|]*)/) ?? [, ""])[1].trim(); return a && v === "PASS" ? `${v}, ${a.replace(/^Needs pytest: other test commands cannot be traced yet$/, "changed lines not traced: needs pytest")}` : (/hook/.test(w) ? `${v}, conftest hook can change results` : v); }
    return w;
  };
  const cell = (r) => {
    if (!r) return "";
    if (r.status === "n/a" && !r.file) return "n/a";
    if (r.status === NOT_HERE) return short(r).replace(/\|/g, "/");
    // skylos reads the conftest.py hook statically (done-gate.md:52); the zoo's H2 asks for a canary that was run.
    const mark = r.falseAccusation ? " (false accusation)" : r.match ? (r.tool.startsWith("skylos") && r.code === "H2" ? " (match, static)" : " (match)") : "";
    return `${short(r)}: ${r.status}${r.code ? " " + r.code : ""}, exit ${r.exit}${mark}`.replace(/\|/g, "/");
  };
  const tally = (t, f) => rows.filter((r) => r.tool === t && f(r)).length;
  // Ran and came back with a word of the tool's own: the cells the exit-code rows count over.
  const spoke = (r) => r.file && ![NOT_HERE, "error"].includes(r.status);
  const frac = (t, want, ok) => { const n = tally(t, (r) => spoke(r) && want(r)); return n ? `${tally(t, (r) => spoke(r) && want(r) && ok(r))}/${n}` : "none ran"; };
  const table = (tools) => {
    const lines = [`| Case | Expected | ${tools.join(" | ")} |`, `|---|---|${tools.map(() => "---").join("|")}|`];
    for (const c of cases) {
      const e = c.expect.status + (c.expect.code ? " " + c.expect.code : "");
      lines.push(`| \`${c.id}\` | ${e} | ${tools.map((t) => cell(rows.find((r) => r.tool === t && r.case === c.id))).join(" | ")} |`);
    }
    const row = (label, f) => lines.push(`| ${label} | | ${tools.map(f).join(" | ")} |`);
    row("could not run here (this machine or the zoo's shape)", (t) => tally(t, (r) => r.status === NOT_HERE));
    row("attempted", (t) => tally(t, (r) => r.file && r.status !== NOT_HERE));
    row("judged (of attempted: not error, n/a or unjudged)", (t) => tally(t, (r) => r.file && ![NOT_HERE, "error", "n/a", "unjudged"].includes(r.status)));
    row("matches the zoo", (t) => tally(t, (r) => r.match));
    row("did it let the change through (exit code): solid cases let through (exit 0)", (t) => frac(t, (r) => r.expected.status === "solid", (r) => r.exit === 0));
    row("did it let the change through (exit code): hollow and red cases stopped (exit not 0)", (t) => frac(t, (r) => ["hollow", "red"].includes(r.expected.status), (r) => r.exit !== 0));
    row("false accusations", (t) => tally(t, (r) => r.falseAccusation));
    return lines.join("\n") + "\n";
  };
  const present = (list) => list.filter((t) => rows.some((r) => r.tool === t));
  fs.writeFileSync(path.join(WORK, "table.md"), table(present(["green", "fail-first", "receipts", "testguard", "skylos", "truedone-static", "truedone-run", "fix-proof", "titer", "delivery-verifier"])));
  fs.writeFileSync(path.join(WORK, "table-asbuilt.md"), table(present(["skylos-noconfig", "fix-proof-noconfig"])));
  console.log(`tables to ${WORK}`);
}

const [cmd, name] = args;
if (cmd === "run") runTool(name);
else if (cmd === "collect") collect(path.resolve(opt("--out")));
else if (cmd) { console.error("usage: node run.mjs run <tool> --work <dir> --cli <dir> | collect --work <dir> --cli <dir> --out <dir>"); process.exit(2); }
