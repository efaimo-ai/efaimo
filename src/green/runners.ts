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

export const ADAPTERS: Record<RunnerId, Adapter> = { vitest, jest, node, pytest };
