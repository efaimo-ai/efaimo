import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import type { RunnerId, RunnerStep } from "./check.js";
import { getEnv } from "./proc.js";

export interface Failure {
  name: string;
  msg: string;
}

export interface FileResult {
  passed: number;
  failed: number;
  skipped: number;
  failures: Failure[];
  /** the file failed before any test in it ran (an import or syntax error) */
  loadError: string | null;
}

/** What one run reported, per test file, paths posix and relative to the judged tree's root. */
export interface RunReport {
  files: Map<string, FileResult>;
  passed: number;
  failed: number;
  skipped: number;
}

export interface Invocation {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  report: string;
}

export interface Adapter {
  id: RunnerId;
  /** the version the check would run, from the runner's own metadata; null if it is not installed */
  /** `env` is the sandbox environment the check runs with */
  version(cwd: string, step: RunnerStep, venvRoot: string, env: NodeJS.ProcessEnv): string | null;
  /**
   * The runner as the check calls it, plus a machine report. With `files`, the
   * check's own file filters are replaced by those files (for reverse-apply and
   * mutation, which only need the changed tests).
   */
  invoke(step: RunnerStep, cwd: string, scratch: string, venvRoot: string, files?: string[]): Invocation;
  read(report: string, root: string): RunReport | null;
  /** a test file that must fail, shaped like `sibling` so the same collection rules apply to it; given `run`, a JavaScript statement, one that passes and runs it instead (not pytest) */
  canary(sibling: string, nonce: string, root: string, run?: string): { file: string; body: string };
}

const rel = (root: string, p: string) => path.relative(root, p).split(path.sep).join("/");

function emptyFile(): FileResult {
  return { passed: 0, failed: 0, skipped: 0, failures: [], loadError: null };
}

function total(files: Map<string, FileResult>): RunReport {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const f of files.values()) {
    passed += f.passed;
    failed += f.failed + (f.loadError ? 1 : 0);
    skipped += f.skipped;
  }
  return { files, passed, failed, skipped };
}

let seq = 0;
const reportPath = (scratch: string, ext: string) => path.join(scratch, `report-${process.pid}-${++seq}.${ext}`);

/** Splits runner arguments into flags (with their values) and positionals (file filters). */
export function splitArgs(args: string[], valueFlags: Set<string>): { flags: string[]; positionals: string[] } {
  const flags: string[] = [];
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      flags.push(a);
      if (!a.includes("=") && valueFlags.has(a) && i + 1 < args.length) flags.push(args[++i]!);
    } else positionals.push(a);
  }
  return { flags, positionals };
}

function resolveFrom(cwd: string, spec: string): string | null {
  try {
    return createRequire(path.join(cwd, "noop.js")).resolve(spec);
  } catch {
    return null;
  }
}

function binOf(cwd: string, pkg: string, bin: string): { file: string; version: string } | null {
  const pj = resolveFrom(cwd, `${pkg}/package.json`);
  if (!pj) return null;
  const meta = JSON.parse(fs.readFileSync(pj, "utf8")) as { version: string; bin?: string | Record<string, string> };
  const rel = typeof meta.bin === "string" ? meta.bin : meta.bin?.[bin];
  return rel ? { file: path.join(path.dirname(pj), rel), version: meta.version } : null;
}

const sibSuffix = (sibling: string) => {
  const base = sibling.slice(sibling.lastIndexOf("/") + 1);
  const m = /\.(test|spec)\.[^/]+$/.exec(base);
  return m ? m[0] : base.slice(base.lastIndexOf("."));
};

/** vitest and jest write the same JSON report shape. */
function readJestShape(report: string, root: string): RunReport | null {
  let j: {
    testResults?: Array<{
      name: string;
      status?: string;
      message?: string;
      assertionResults?: Array<{ status: string; fullName?: string; title?: string; failureMessages?: string[] }>;
    }>;
  };
  try {
    j = JSON.parse(fs.readFileSync(report, "utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(j.testResults)) return null;
  const files = new Map<string, FileResult>();
  for (const t of j.testResults) {
    const f = emptyFile();
    for (const a of t.assertionResults ?? []) {
      if (a.status === "passed") f.passed++;
      else if (a.status === "failed") {
        f.failed++;
        f.failures.push({ name: a.fullName ?? a.title ?? "", msg: (a.failureMessages ?? []).join("\n").slice(0, 4000) });
      } else f.skipped++;
    }
    if (t.status === "failed" && f.failed === 0) f.loadError = (t.message || "failed to load").slice(0, 4000);
    files.set(rel(root, t.name), f);
  }
  return total(files);
}

const VITEST_VALUE = new Set(["--project", "-c", "--config", "-r", "--root", "--dir", "--mode", "--environment", "--pool", "--shard", "-t", "--testNamePattern", "--exclude", "--reporter", "--outputFile"]);

const vitest: Adapter = {
  id: "vitest",
  version: (cwd) => binOf(cwd, "vitest", "vitest")?.version ?? null,
  invoke(step, cwd, scratch, _v, files) {
    const bin = binOf(cwd, "vitest", "vitest");
    const report = reportPath(scratch, "json");
    const { flags, positionals } = splitArgs(step.args, VITEST_VALUE);
    // `vitest` alone watches outside CI; the sandbox sets CI, and `run` says it outright
    const sub = positionals[0] && ["run", "watch", "dev", "related", "bench"].includes(positionals[0]) ? positionals[0] : "run";
    const filters = files ?? positionals.filter((p, i) => !(i === 0 && p === sub));
    const own = flags.filter((f, i, a) => !/^--(reporter|outputFile)/.test(f) && !/^--(reporter|outputFile)$/.test(a[i - 1] ?? ""));
    return {
      cmd: process.execPath,
      args: [bin?.file ?? "vitest", sub === "watch" || sub === "dev" ? "run" : sub, ...own, ...filters, "--reporter=json", `--outputFile=${report}`],
      env: step.env,
      report,
    };
  },
  read: readJestShape,
  canary(sibling, nonce, _root, run) {
    const file = `${path.posix.dirname(sibling)}/__efaimo_canary_${nonce}__${sibSuffix(sibling)}`;
    return { file, body: `import { test, expect } from "vitest";\ntest("efaimo canary ${nonce}", () => {\n  ${run ?? `expect("${nonce}").toBe("caught");`}\n});\n` };
  },
};

const JEST_VALUE = new Set(["-c", "--config", "--rootDir", "--roots", "--selectProjects", "-t", "--testNamePattern", "--testPathIgnorePatterns", "--maxWorkers", "-w", "--shard", "--testTimeout", "--env", "--outputFile"]);

const jest: Adapter = {
  id: "jest",
  version: (cwd) => binOf(cwd, "jest", "jest")?.version ?? null,
  invoke(step, cwd, scratch, _v, files) {
    const bin = binOf(cwd, "jest", "jest");
    const report = reportPath(scratch, "json");
    const { flags, positionals } = splitArgs(step.args, JEST_VALUE);
    const own = flags.filter((f, i, a) => !/^--(json|outputFile|watch|watchAll)/.test(f) && a[i - 1] !== "--outputFile");
    const filters = files ? ["--runTestsByPath", ...files] : positionals;
    return { cmd: process.execPath, args: [bin?.file ?? "jest", "--ci", ...own, ...filters, "--json", `--outputFile=${report}`], env: step.env, report };
  },
  read: readJestShape,
  canary(sibling, nonce, _root, run) {
    const file = `${path.posix.dirname(sibling)}/__efaimo_canary_${nonce}__${sibSuffix(sibling)}`;
    // jest puts test and expect in scope by default, so the canary needs no import and suits CommonJS and ESM alike
    return { file, body: `test("efaimo canary ${nonce}", () => {\n  ${run ?? `expect("${nonce}").toBe("caught");`}\n});\n` };
  },
};

// Node's test runner has no JSON reporter, so green brings one: a line per finished test.
const NODE_REPORTER = `import { resolve } from "node:path";
export default async function* report(source) {
  for await (const e of source) {
    // a file that dies before its tests run says why only on its stderr, under a path relative to where node runs
    if (e.type === "test:stderr" && e.data.file) yield JSON.stringify({ stderr: true, file: resolve(e.data.file), msg: String(e.data.message).slice(0, 2000) }) + "\\n";
    if (e.type !== "test:pass" && e.type !== "test:fail") continue;
    const d = e.data;
    const top = d.details && d.details.error;
    const err = top && top.cause && typeof top.cause === "object" ? top.cause : top;
    yield JSON.stringify({
      ok: e.type === "test:pass", file: d.file || null, name: d.name, nesting: d.nesting,
      suite: !!(d.details && d.details.type === "suite"), skip: !!(d.skip || d.todo),
      msg: e.type === "test:fail" ? String(err ? (err.name ? err.name + ": " : "") + (err.message || err) : "").slice(0, 4000) : null,
    }) + "\\n";
  }
}
`;

const NODE_VALUE = new Set(["--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination", "--import", "--require", "-r", "--loader", "--experimental-loader", "--test-concurrency", "--test-timeout", "--env-file", "--conditions", "-C", "--test-shard"]);

const node: Adapter = {
  id: "node",
  version: () => process.versions.node,
  invoke(step, _cwd, scratch, _v, files) {
    const reporter = path.join(scratch, "node-reporter.mjs");
    if (!fs.existsSync(reporter)) fs.writeFileSync(reporter, NODE_REPORTER);
    const report = reportPath(scratch, "jsonl");
    const { flags, positionals } = splitArgs(step.args, NODE_VALUE);
    // the check's own reporters stay; node pairs reporters with destinations, so any without one gets stdout before ours is added
    const count = (name: string) => flags.filter((f) => f === name || f.startsWith(name + "=")).length;
    const pad = Array.from({ length: Math.max(0, count("--test-reporter") - count("--test-reporter-destination")) }, () => "--test-reporter-destination=stdout");
    return {
      cmd: process.execPath,
      args: [...flags, ...pad, `--test-reporter=${pathToFileURL(reporter).href}`, `--test-reporter-destination=${report}`, ...(files ?? positionals)],
      env: step.env,
      report,
    };
  },
  read(report, root) {
    let text: string;
    try {
      text = fs.readFileSync(report, "utf8");
    } catch {
      return null;
    }
    const files = new Map<string, FileResult>();
    const stderr = new Map<string, string>();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const e = JSON.parse(line) as { ok: boolean; file: string | null; name: string; suite: boolean; skip: boolean; msg: string | null; stderr?: boolean };
      if (e.stderr && e.file) {
        const k = rel(root, e.file);
        stderr.set(k, ((stderr.get(k) ?? "") + (e.msg ?? "")).slice(0, 4000));
        continue;
      }
      if (e.suite || !e.file) continue;
      const key = rel(root, e.file);
      const f = files.get(key) ?? emptyFile();
      files.set(key, f);
      // a file that dies on import is reported as one failed test named after the file, relative to where node ran
      const n = path.normalize(e.name);
      const isFile = path.isAbsolute(n) ? n === path.normalize(e.file) : path.normalize(e.file).endsWith(path.sep + n);
      if (!e.ok && isFile) f.loadError = e.msg ?? "failed to load";
      else if (e.skip) f.skipped++;
      else if (e.ok) f.passed++;
      else {
        f.failed++;
        f.failures.push({ name: e.name, msg: e.msg ?? "" });
      }
    }
    for (const [k, f] of files) {
      // the error line first (`Error [ERR_MODULE_NOT_FOUND]: Cannot find module ...`), with the sandbox's own path taken out
      const why = stderr.get(k)?.split(root).join("").split(root.split(path.sep).join("/")).join("");
      const line = why?.split("\n").find((l) => /^\w*Error\b/.test(l.trim()));
      if (f.loadError && why) f.loadError = `${line ? line.trim() + "\n" : ""}${why.trim()}\n${f.loadError}`;
    }
    return total(files);
  },
  canary(sibling, nonce, root, run) {
    const suffix = sibSuffix(sibling);
    const check = run ?? `assert.equal("${nonce}", "caught");`;
    const file = `${path.posix.dirname(sibling)}/__efaimo_canary_${nonce}__${suffix}`;
    const esm = /\.m[jt]s$/.test(suffix) || (!/\.c[jt]s$/.test(suffix) && moduleType(path.join(root, path.posix.dirname(sibling))) === "module");
    const body = esm
      ? `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("efaimo canary ${nonce}", () => {\n  ${check}\n});\n`
      : `const test = require("node:test");\nconst assert = require("node:assert/strict");\ntest("efaimo canary ${nonce}", () => {\n  ${check}\n});\n`;
    return { file, body };
  },
};

function moduleType(dir: string): string {
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      return (JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")) as { type?: string }).type ?? "commonjs";
    } catch {
      /* no package.json here */
    }
    if (path.dirname(d) === d) return "commonjs";
  }
}

// A pytest plugin that writes what the session collected and how each test ended.
const PYTEST_PLUGIN = `import json, os
_collected, _rows, _errors = [], [], []
def pytest_collection_finish(session):
    _collected.extend(i.nodeid for i in session.items)
def pytest_collectreport(report):
    if report.failed:
        _errors.append({"id": report.nodeid, "msg": str(report.longrepr)[-4000:]})
def pytest_runtest_logreport(report):
    if report.when == "call" or report.outcome != "passed":
        _rows.append({"id": report.nodeid, "when": report.when, "outcome": report.outcome,
                      "msg": str(report.longrepr)[-4000:] if report.failed else None})
def pytest_sessionfinish(session, exitstatus):
    with open(os.environ["EFAIMO_GREEN_REPORT"], "w", encoding="utf-8") as f:
        json.dump({"rootdir": str(session.config.rootpath), "collected": _collected, "rows": _rows,
                   "errors": _errors, "exit": int(exitstatus)}, f)
`;

const PYTEST_VALUE = new Set(["-k", "-m", "-p", "-c", "-o", "--rootdir", "--ignore", "--deselect", "--import-mode", "--maxfail", "--tb", "-W", "--basetemp", "-n", "--cov", "--junitxml", "--confcutdir"]);

export function pythonFor(venvRoot: string, named?: string): string {
  for (const v of [".venv", "venv"]) {
    const p = process.platform === "win32" ? path.join(venvRoot, v, "Scripts", "python.exe") : path.join(venvRoot, v, "bin", "python");
    if (fs.existsSync(p)) return p;
  }
  return named ?? (process.platform === "win32" ? "python" : "python3");
}

const userBase = new Map<string, string | null>();

/** `env` with PYTHONUSERBASE at the real user site: the sandbox moves APPDATA and HOME, which is where a --user install of pytest lives. */
function withUserBase(py: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!userBase.has(py)) {
    // from the temp folder, outside the judged tree; the site module is the interpreter's own, imported at startup
    const r = spawnSync(py, ["-c", "import site; print(site.getuserbase())"], { cwd: os.tmpdir(), encoding: "utf8", windowsHide: true });
    userBase.set(py, r.status === 0 ? r.stdout.trim() : null);
  }
  const ub = userBase.get(py);
  return ub ? { ...env, PYTHONUSERBASE: ub } : env;
}

const pytest: Adapter = {
  id: "pytest",
  version(_cwd, step, venvRoot, env) {
    // from the installed metadata, in green's own empty temp folder and with the sandbox environment: nothing is
    // imported, so a pytest.py in the change never runs here, and nothing here sees a credential variable
    const py = pythonFor(venvRoot, step.exe);
    const r = spawnSync(py, ["-c", "from importlib.metadata import version; print(version('pytest'))"], { cwd: getEnv(env, "TMP") ?? os.tmpdir(), env: withUserBase(py, env), encoding: "utf8", windowsHide: true });
    return r.status === 0 ? r.stdout.trim() : null;
  },
  invoke(step, cwd, scratch, venvRoot, files) {
    const py = pythonFor(venvRoot, step.exe);
    const plugin = path.join(scratch, "efaimo_green_pytest.py");
    if (!fs.existsSync(plugin)) fs.writeFileSync(plugin, PYTEST_PLUGIN);
    const report = reportPath(scratch, "json");
    const { flags, positionals } = splitArgs(step.args, PYTEST_VALUE);
    // shortcut: the judged tree goes first on PYTHONPATH so an editable install of the package resolves to the sandbox copy; a package installed non-editable still wins
    const pp = [scratch, cwd, ...(fs.existsSync(path.join(cwd, "src")) ? [path.join(cwd, "src")] : []), process.env.PYTHONPATH ?? ""].filter(Boolean).join(path.delimiter);
    const env = withUserBase(py, { ...step.env, PYTHONPATH: pp, EFAIMO_GREEN_REPORT: report }) as Record<string, string>;
    return { cmd: py, args: ["-m", "pytest", "-p", "efaimo_green_pytest", ...flags, ...(files ?? positionals)], env, report };
  },
  read(report, root) {
    let j: { rootdir: string; rows: Array<{ id: string; when: string; outcome: string; msg: string | null }>; errors: Array<{ id: string; msg: string }> };
    try {
      j = JSON.parse(fs.readFileSync(report, "utf8"));
    } catch {
      return null;
    }
    const files = new Map<string, FileResult>();
    const fileOf = (id: string) => rel(root, path.join(j.rootdir, id.split("::")[0]!));
    for (const r of j.rows) {
      const key = fileOf(r.id);
      const f = files.get(key) ?? emptyFile();
      files.set(key, f);
      if (r.outcome === "passed") f.passed++;
      else if (r.outcome === "skipped") f.skipped++;
      else {
        f.failed++;
        f.failures.push({ name: r.id, msg: r.msg ?? "" });
      }
    }
    for (const e of j.errors) {
      if (!e.id) continue;
      const key = fileOf(e.id);
      const f = files.get(key) ?? emptyFile();
      files.set(key, f);
      f.loadError = e.msg;
    }
    return total(files);
  },
  canary(sibling, nonce) {
    const dir = path.posix.dirname(sibling);
    const base = sibling.slice(sibling.lastIndexOf("/") + 1);
    const name = /_test\.py$/.test(base) && !/^test_/.test(base) ? `efaimo_canary_${nonce}_test.py` : `test_efaimo_canary_${nonce}.py`;
    return { file: `${dir}/${name}`, body: `def test_efaimo_canary_${nonce}():\n    assert "${nonce}" == "caught"\n` };
  },
};

// go test -json writes test2json events to stdout. This runs go with its stdout going into the report, after a line
// naming the folder go ran in (where import paths are placed in the tree) and before one with the tail of go's stderr.
const GO_RUNNER = `import { spawn } from "node:child_process";
import fs from "node:fs";
const [report, ...args] = process.argv.slice(2);
fs.writeFileSync(report, JSON.stringify({ efaimo: { cwd: process.cwd() } }) + "\\n");
const out = fs.openSync(report, "a");
let err = "";
let done = false;
const end = (code) => {
  if (done) return;
  done = true;
  fs.closeSync(out);
  fs.appendFileSync(report, JSON.stringify({ efaimo: { stderr: err } }) + "\\n");
  process.exitCode = code;
};
const c = spawn("go", args, { stdio: ["ignore", out, "pipe"], windowsHide: true });
c.stderr.on("data", (d) => { process.stderr.write(d); err = (err + d).slice(-8000); });
c.on("error", (e) => { err += String(e.message); end(127); });
c.on("close", (code) => end(code ?? 1));
`;

/** go test's flags that take a value; the rest are booleans. */
export const GO_VALUE = new Set(
  ["run", "skip", "count", "tags", "timeout", "p", "parallel", "cpu", "bench", "benchtime", "coverprofile", "covermode", "coverpkg", "o", "exec", "ldflags", "gcflags", "asmflags", "mod", "modfile", "C", "vet", "shuffle", "list", "fuzz", "fuzztime", "fuzzminimizetime", "outputdir", "blockprofile", "blockprofilerate", "cpuprofile", "memprofile", "memprofilerate", "mutexprofile", "mutexprofilefraction", "trace", "pkgdir", "toolexec", "overlay", "pgo", "installsuffix", "compiler", "gccgoflags"].flatMap((f) => [`-${f}`, `--${f}`]),
);

const readOr = (p: string) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

/** The -tags flags of a go test command line: they decide which files a package has. */
export function goTags(args: string[]): string[] {
  const cut = args.findIndex((a) => a === "-args" || a === "--args");
  const { flags } = splitArgs(cut < 0 ? args : args.slice(0, cut), GO_VALUE);
  return flags.flatMap((f, i) => (/^--?tags=/.test(f) ? [f] : /^--?tags$/.test(f) && flags[i + 1] ? [f, flags[i + 1]!] : []));
}

// the platforms a CI matrix builds for: Go's first-class ports (`go tool dist list -json`)
const GO_PLATFORMS = ["darwin/amd64", "darwin/arm64", "linux/386", "linux/amd64", "linux/arm", "linux/arm64", "windows/386", "windows/amd64"];

/**
 * The Go files among `files` (posix, from `root`) that this machine's build leaves out with the check's tags and a CI
 * platform's build takes in (`_linux.go`, `//go:build darwin`, a cgo file where a runner has a C compiler), and the
 * platform this machine builds for, null when go list gave no answer here. go list says which files a build leaves out.
 * A file no platform builds with those tags is not one of them. Of those, `tags` are the ones a platform builds with
 * other tags, as their constraint and name read (`goBuildable`): the check leaves them out everywhere, and `on` and
 * `off` say which tags it sets otherwise. `nowhere` are the rest, which no tag but ignore brings in (`_plan9.go`).
 */
export function goUnbuilt(cwd: string, root: string, args: string[], files: string[], env: NodeJS.ProcessEnv): { here: string | null; files: string[]; nowhere: string[]; tags: Array<{ file: string; on: string[]; off: string[] }> } {
  const posix = (p: string) => p.split(path.sep).join("/");
  const pkgs = [...new Set(files.map((f) => posix(path.relative(cwd, path.join(root, path.posix.dirname(f))))))].map((d) => (d ? `./${d}` : "."));
  // which of the files the platform's build leaves out, among those whose folder go listed
  const checkTags = goTags(args);
  const set = (checkTags.at(-1) ?? "").replace(/^--?tags=/, "").split(/[,\s]+/).filter(Boolean);
  const list = (platform: Record<string, string>) => {
    const r = spawnSync("go", ["list", "-e", ...checkTags, "-f", "{{context.GOOS}}/{{context.GOARCH}}\t{{len context.ReleaseTags}}\t{{.Dir}}{{range .IgnoredGoFiles}}\t{{.}}{{end}}", ...pkgs], { cwd, env: { ...env, ...platform }, encoding: "utf8", windowsHide: true, timeout: 60_000 });
    let at = "";
    let release = 0;
    const listed = new Set<string>();
    const out = new Set<string>();
    for (const line of (r.stdout ?? "").split(/\r?\n/)) {
      const [goos, rel, dir, ...names] = line.split("\t");
      if (goos) [at, release] = [goos, Number(rel)];
      if (!dir) continue;
      listed.add(posix(path.relative(root, dir)));
      for (const n of names) out.add(posix(path.relative(root, path.join(dir, n))));
    }
    return { at, release, left: (f: string) => (listed.has(path.posix.dirname(f).replace(/^\.$/, "")) ? out.has(f) : null) };
  };
  const here = list({});
  if (!here.at) return { here: null, files: [], nowhere: [], tags: [] };
  const off = files.filter((f) => here.left(f) === true);
  // asked until each file is built somewhere: go turns cgo off for another platform, and a runner may build with it on or off
  let rest = off;
  for (const p of GO_PLATFORMS.filter((p) => p !== here.at)) {
    for (const cgo of ["1", "0"]) {
      if (!rest.length) break;
      const o = list({ GOOS: p.split("/")[0]!, GOARCH: p.split("/")[1]!, CGO_ENABLED: cgo });
      rest = rest.filter((f) => o.left(f) !== false);
    }
  }
  // of those, the ones a port builds with other tags, read from each file's constraint and name
  const can = new Map(rest.map((f) => [f, goBuildable(path.posix.basename(f), readOr(path.join(root, f)), set, here.release)] as const));
  // one a port builds with the check's own tags after all (this machine's port with cgo the other way) is built elsewhere
  rest = rest.filter((f) => { const c = can.get(f); return !c || c.on.length + c.off.length > 0; });
  return { here: here.at, files: off.filter((f) => !rest.includes(f)), nowhere: rest.filter((f) => !can.get(f)), tags: rest.flatMap((f) => { const c = can.get(f); return c ? [{ file: f, ...c }] : []; }) };
}

// Go's GOOS and GOARCH names (go/build's syslist.go): in a constraint or a file name each holds on its own port only
const GO_OS = ["aix", "android", "darwin", "dragonfly", "freebsd", "hurd", "illumos", "ios", "js", "linux", "nacl", "netbsd", "openbsd", "plan9", "solaris", "wasip1", "windows", "zos"];
const GO_ARCH = ["386", "amd64", "amd64p32", "arm", "armbe", "arm64", "arm64be", "loong64", "mips", "mipsle", "mips64", "mips64le", "mips64p32", "mips64p32le", "ppc", "ppc64", "ppc64le", "riscv", "riscv64", "s390", "s390x", "sparc", "sparc64", "wasm"];
// tags the port, cgo, the compiler or the Go release decide, which -tags does not turn on in a way that counts
const goFixed = (t: string) => GO_OS.includes(t) || GO_ARCH.includes(t) || ["unix", "cgo", "gc", "gccgo"].includes(t) || /^go1\.\d+$/.test(t);

/** A `//go:build` expression as a function of its tags, null when go would not parse it. */
function goExpr(text: string): ((v: (tag: string) => boolean) => boolean) | null {
  type F = (v: (tag: string) => boolean) => boolean;
  const toks = text.match(/\|\||&&|[!()]|[\w.]+|\S/g) ?? [];
  let i = 0;
  const atom = (): F => {
    const t = toks[i++];
    if (t === "!") {
      const a = atom();
      return (v) => !a(v);
    }
    if (t === "(") {
      const a = or();
      if (toks[i++] !== ")") throw new Error(")");
      return a;
    }
    if (!t || !/^[\w.]+$/.test(t)) throw new Error(t ?? "end");
    return (v) => v(t);
  };
  const and = (): F => {
    let a = atom();
    while (toks[i] === "&&") {
      i++;
      const [l, r] = [a, atom()];
      a = (v) => l(v) && r(v);
    }
    return a;
  };
  const or = (): F => {
    let a = and();
    while (toks[i] === "||") {
      i++;
      const [l, r] = [a, and()];
      a = (v) => l(v) || r(v);
    }
    return a;
  };
  try {
    const e = or();
    return i === toks.length ? e : null;
  } catch {
    return null;
  }
}

/**
 * Whether one of Go's first-class ports builds a Go file named `name`, with cgo on or off, `ignore` off and every other
 * tag free, and if so the fewest tags to set otherwise than the check's `set`: `on` it does not set, `off` it sets. Null
 * when none does. Each port fixes GOOS, GOARCH, `unix`, `gc`, `go1.1` to `go1.<release>` and the name's `_GOOS`,
 * `_GOARCH` or `_GOOS_GOARCH` before `_test`. The constraint is the `//go:build` line, else the `// +build` lines.
 */
export function goBuildable(name: string, src: string, set: string[], release: number): { on: string[]; off: string[] } | null {
  const p = src.search(/^package\b/m);
  const head = p < 0 ? src : src.slice(0, p);
  // the old form: lines AND, space-separated options OR, comma-separated terms AND
  const plus = [...head.matchAll(/^\/\/\s*\+build\s+(.*)$/gm)].map((m) => `(${m[1]!.trim().split(/\s+/).map((o) => o.split(",").join(" && ")).join(" || ")})`);
  const text = /^\/\/go:build\s+(.*)$/m.exec(head)?.[1] ?? plus.join(" && ");
  const expr = text.trim() ? goExpr(text) : () => true;
  if (!expr) return null;
  const free = [...new Set(text.match(/[\w.]+/g) ?? [])].filter((t) => !goFixed(t) && t !== "ignore");
  // shortcut: a constraint with more than 12 free tags reads as built nowhere (out of the verdict, G2 at worst); solve it as SAT if one turns up
  if (free.length > 12) return null;
  const parts = name.replace(/\..*$/, "").split("_").slice(1);
  if (parts.at(-1) === "test") parts.pop();
  const [a, b] = [parts.at(-2) ?? "", parts.at(-1) ?? ""];
  // a file that imports "C" is built only with cgo on: read the imports alone, with comments out (a cgo preamble is one),
  // up to the first declaration, so a "C" in a string further down is not an import
  const imports = src.slice(Math.max(p, 0)).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").split(/^(?:func|type|var|const)\b/m)[0]!;
  const cgoFile = /(?:^|[\s(;])"C"(?=[\s;)]|$)/.test(imports);
  let best: { on: string[]; off: string[] } | null = null;
  for (const port of GO_PLATFORMS) {
    const [goos, goarch] = port.split("/") as [string, string];
    if (GO_OS.includes(a) && GO_ARCH.includes(b) ? a !== goos || b !== goarch : GO_OS.includes(b) ? b !== goos : GO_ARCH.includes(b) && b !== goarch) continue;
    for (const cgo of cgoFile ? [true] : [true, false]) {
      const fixed = (t: string) => t === goos || t === goarch || (t === "unix" && goos !== "windows") || t === "gc" || (t === "cgo" && cgo) || Number(/^go1\.(\d+)$/.exec(t)?.[1] ?? Infinity) <= release;
      for (let m = 0; m < 1 << free.length; m++) {
        if (!expr((t) => (free.includes(t) ? ((m >> free.indexOf(t)) & 1) === 1 : fixed(t)))) continue;
        const d = { on: free.filter((t, k) => (m >> k) & 1 && !set.includes(t)), off: free.filter((t, k) => !((m >> k) & 1) && set.includes(t)) };
        if (!best || d.on.length + d.off.length < best.on.length + best.off.length) best = d;
      }
    }
  }
  return best;
}

/** The tests a Go test file declares: top-level ones (tests, examples, fuzz targets), and methods named like tests, which a suite runs as subtests of a top-level test. */
export function goTests(src: string): { tops: string[]; methods: string[] } {
  // go test compiles an Example with no output comment and never runs it
  const runs = (m: RegExpMatchArray) => !m[1]!.startsWith("Example") || /^\s*\/\/\s*(unordered )?output:/im.test(src.slice(m.index!, src.indexOf("\n}", m.index!) + 1 || src.length));
  const tops = [...src.matchAll(/^func\s+((?:Test|Example|Fuzz)(?![a-z])\w*)\s*\(/gm)].filter(runs).map((m) => m[1]!).filter((n) => n !== "TestMain");
  const methods = [...src.matchAll(/^func\s*\([^)]*\)\s*(Test\w*)\s*\(/gm)].map((m) => m[1]!);
  return { tops, methods };
}

/** The folder of a Go package: under the module that holds `cwd`, else the longest tail of the import path that is a folder of the tree (another module of a go.work). */
function goDir(root: string, cwd: string, id: string): string | null {
  for (let d = cwd; ; d = path.dirname(d)) {
    const mod = /^module\s+"?([^\s"]+)/m.exec(readOr(path.join(d, "go.mod")))?.[1];
    if (mod) {
      if (id === mod) return d;
      if (id.startsWith(mod + "/")) return path.join(d, ...id.slice(mod.length + 1).split("/"));
      break;
    }
    if (path.dirname(d) === d || path.relative(root, d).startsWith("..")) break;
  }
  const parts = id.split("/");
  for (let k = 1; k < parts.length; k++) {
    const cand = path.join(root, ...parts.slice(k));
    if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) return cand;
  }
  return null;
}

const GO_FRAME = /^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|FAIL|SKIP|BENCH))\b/;

/** A failed Go test's output without the runner's frame lines, a panic's first line first. */
function goMsg(out: string): string {
  const ls = out.split("\n").map((l) => l.trim()).filter((l) => l && !GO_FRAME.test(l));
  const p = ls.findIndex((l) => l.startsWith("panic: "));
  if (p > 0) ls.unshift(...ls.splice(p, 1));
  return ls.join("\n").slice(0, 4000);
}

interface GoEvent {
  Action?: string;
  Package?: string;
  ImportPath?: string;
  Test?: string;
  Output?: string;
  FailedBuild?: string;
  efaimo?: { cwd?: string; stderr?: string };
}

const go: Adapter = {
  id: "go",
  version(_cwd, _step, _v, env) {
    // from green's own temp folder, where no go.mod asks for another toolchain
    const r = spawnSync("go", ["env", "GOVERSION"], { cwd: getEnv(env, "TMP") ?? os.tmpdir(), env, encoding: "utf8", windowsHide: true });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim().replace(/^go/, "") : null;
  },
  invoke(step, cwd, scratch, _v, files) {
    const helper = path.join(scratch, "go-runner.mjs");
    if (!fs.existsSync(helper)) fs.writeFileSync(helper, GO_RUNNER);
    const report = reportPath(scratch, "jsonl");
    // what follows -args goes to the test binary
    const cut = step.args.findIndex((a) => a === "-args" || a === "--args");
    const { flags, positionals } = splitArgs(cut < 0 ? step.args : step.args.slice(0, cut), GO_VALUE);
    // the check's -json is green's own; with files, its -run gives way to the tests those files declare
    // shortcut: a check that filters with -run has every test of the changed files run on reverse-apply and mutants; intersect the two patterns when such a check shows up
    const own: string[] = [];
    for (let i = 0; i < flags.length; i++) {
      const f = flags[i]!;
      const takes = !f.includes("=") && GO_VALUE.has(f) && i + 1 < flags.length;
      const name = f.replace(/^--/, "-").split("=")[0];
      if (name === "-json" || (files && name === "-run")) {
        if (takes) i++;
        continue;
      }
      own.push(f, ...(takes ? [flags[++i]!] : []));
    }
    let pkgs = positionals;
    let run: string[] = [];
    if (files) {
      pkgs = [...new Set(files.map((f) => (path.posix.dirname(f) === "." ? "." : `./${path.posix.dirname(f)}`)))];
      const decl = files.map((f) => goTests(readOr(path.join(cwd, f))));
      // a suite's methods run under a top-level test that may live in another file, so such a package runs whole
      if (decl.every((d) => d.tops.length && !d.methods.length)) run = [`-run=^(${[...new Set(decl.flatMap((d) => d.tops))].join("|")})$`];
    }
    // -count=1: go test replays a passing package's result while its test binary is unchanged, and a test that runs
    // another package through `go run` or a built binary keeps its binary when only that package changes, so a mutant
    // there would read as survived and a tripwire as silent; a -count the check gives itself comes later and wins
    return { cmd: process.execPath, args: [helper, report, "test", "-json", "-count=1", ...own, ...run, ...pkgs, ...(cut < 0 ? [] : step.args.slice(cut))], env: step.env, report };
  },
  read(report, root) {
    let text: string;
    try {
      text = fs.readFileSync(report, "utf8");
    } catch {
      return null;
    }
    let cwd: string | null = null;
    let stderr = "";
    const pkgs = new Map<string, { out: string; build: string; buildFailed: boolean; failed: boolean; status: Map<string, string>; outs: Map<string, string> }>();
    const pkg = (id: string) => {
      // `example.com/m/b_test [example.com/m/b.test]`, a build event's name for the package's external tests; without
      // that tag a name ending in _test is a package of its own (a folder named e2e_test)
      const tag = / \[(.+)\]$/.exec(id);
      const name = tag ? id.slice(0, tag.index) : id;
      const k = tag && name === `${tag[1]!.replace(/\.test$/, "")}_test` ? name.slice(0, -"_test".length) : name;
      let p = pkgs.get(k);
      if (!p) pkgs.set(k, (p = { out: "", build: "", buildFailed: false, failed: false, status: new Map(), outs: new Map() }));
      return p;
    };
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e: GoEvent;
      try {
        e = JSON.parse(line) as GoEvent;
      } catch {
        continue;
      }
      if (e.efaimo) {
        cwd = e.efaimo.cwd ?? cwd;
        stderr = e.efaimo.stderr ?? stderr;
        continue;
      }
      // Go 1.24 and later report build errors as events of their own
      if (e.ImportPath && !e.Package) {
        const p = pkg(e.ImportPath);
        if (e.Action === "build-output") p.build += e.Output ?? "";
        if (e.Action === "build-fail") p.buildFailed = true;
        continue;
      }
      if (!e.Package) continue;
      const p = pkg(e.Package);
      if (!e.Test) {
        if (e.Action === "output") p.out += e.Output ?? "";
        if (e.Action === "fail") p.failed = true;
        if (e.FailedBuild) p.buildFailed = true;
        continue;
      }
      // a top-level test's output holds its subtests', where a table test's failures are written
      const top = e.Test.split("/")[0]!;
      if (e.Action === "output") p.outs.set(top, (p.outs.get(top) ?? "") + (e.Output ?? ""));
      if (e.Action === "pass" || e.Action === "fail" || e.Action === "skip") p.status.set(e.Test, e.Action);
    }
    const files = new Map<string, FileResult>();
    const at = (k: string) => {
      let f = files.get(k);
      if (!f) files.set(k, (f = emptyFile()));
      return f;
    };
    for (const [id, p] of pkgs) {
      const dir = cwd ? goDir(root, cwd, id) : null;
      const decl = new Map<string, ReturnType<typeof goTests>>();
      if (dir) {
        let names: string[] = [];
        try {
          names = fs.readdirSync(dir);
        } catch {
          /* not a folder of the tree */
        }
        for (const n of names) if (n.endsWith("_test.go") && !/^[._]/.test(n)) decl.set(rel(root, path.join(dir, n)), goTests(readOr(path.join(dir, n))));
      }
      const topFile = new Map<string, string>();
      const methodFile = new Map<string, string>();
      for (const [file, d] of decl) {
        for (const n of d.tops) topFile.set(n, file);
        for (const n of d.methods) methodFile.set(n, file);
      }
      if (p.buildFailed || /\[(build|setup) failed\]/.test(p.out)) {
        // the compiler's first error first, without the `# package` header go puts above it
        const errs = (p.build || stderr).split("\n").filter((l) => l.trim() && !l.startsWith("# "));
        const why = `${errs.join("\n").slice(0, 3900)}\n[build failed]`.trim();
        for (const file of decl.keys()) at(file).loadError = why;
        continue;
      }
      for (const [name, status] of p.status) {
        const parts = name.split("/");
        // a test whose file green cannot place still counts, under its package's name
        const file = parts.length === 1 ? (topFile.get(name) ?? id) : parts.length === 2 && methodFile.has(parts[1]!) && methodFile.get(parts[1]!) !== topFile.get(parts[0]!) ? methodFile.get(parts[1]!)! : null;
        if (!file) continue;
        const f = at(file);
        if (status === "pass") f.passed++;
        else if (status === "skip") f.skipped++;
        else {
          f.failed++;
          f.failures.push({ name, msg: goMsg(p.outs.get(parts[0]!) ?? "") });
        }
      }
      // TestMain exiting non-zero, a panic in an init, a timeout between tests: the package failed with no test failing
      if (p.failed && ![...p.status.values()].includes("fail")) {
        const why = `the package failed outside any test\n${goMsg(p.out)}`.slice(0, 4000);
        for (const file of decl.keys()) at(file).loadError ??= why;
      }
    }
    return total(files);
  },
  canary(sibling, nonce, root, run) {
    // the sibling's package clause, so an external test package (`package x_test`) gets a canary of its own kind
    const pkg = /^package\s+(\w+)/m.exec(readOr(path.join(root, sibling)))?.[1] ?? "main";
    const dir = path.posix.dirname(sibling);
    const file = `${dir === "." ? "" : dir + "/"}efaimo_canary_${nonce}_test.go`;
    // `run` is a tripwire statement (trip(..., "go")): a passing test that records the control mark
    if (run) return { file, body: `package ${pkg}\n\nimport (\n\t"testing"\n\tefaimoGreenOS "os"\n)\n\nfunc TestEfaimoCanary_${nonce}(t *testing.T) {\n\t${run}\n}\n` };
    return { file, body: `package ${pkg}\n\nimport "testing"\n\nfunc TestEfaimoCanary_${nonce}(t *testing.T) {\n\tt.Fatal("efaimo canary ${nonce}")\n}\n` };
  },
};

export const ADAPTERS: Record<RunnerId, Adapter> = { vitest, jest, node, pytest, go };
