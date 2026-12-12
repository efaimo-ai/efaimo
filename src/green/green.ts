import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, gitBytes, isHarness, overlayBlobs, resolveChange, short, treeKey, type Change, type ChangedFile } from "./change.js";
import { appendVerdict, cacheable, cacheKey, filesDigest, lockPaths, mutantKey, readCache, readMutantMemo, witnessFor, writeCache, writeMutantMemo, type MutantMemo, type Witness } from "./store.js";
import { VERSION } from "../version.js";
import { resolveCheck, type Check, type RunnerStep } from "./check.js";
import { explainMissing, type Cause } from "./cause.js";
import { deafCause, deafHints, type Hints } from "./hints.js";
import { diffLines, langOf, liveLines, mutantsFor, onlyInert, sameCode } from "./mutate.js";
import { findMutmut, findStryker, loadReport, mutmutDecorated, mutmutModule, mutmutName, mutmutProposed, mutmutReadable, onChangedLines, parseReport, runMutmut, runStryker, strykerRanges, type Proposed, type Reported } from "./engine.js";
import { GreenError, runProc, type Proc } from "./proc.js";
import { ADAPTERS, goTests, goUnbuilt, type Adapter, type FileResult, type RunReport } from "./runners.js";
import { makeSandbox, type Sandbox } from "./sandbox.js";
import { plant, readMarks, throwAt, trip, trippable, tripwireSpots } from "./tripwire.js";
import { decide, exitCode, mutantEvidence, RULES, type CanaryEvidence, type Evidence, type RevClass, type Verdict } from "./verdict.js";

export interface GreenOptions {
  cwd: string;
  base?: string;
  head?: string;
  cmd?: string;
  budgetMs: number;
  network: boolean;
  /** caps mutants per change */
  mutants: number;
  /** false: judge again even when the same tree, check and engine were judged before */
  cache?: boolean;
  /** a mutation-testing-report-schema JSON made elsewhere; its results are inferred and count only once green runs them */
  mutationReport?: string;
  ui?: GreenUi;
}

/** What the terminal shows while the probes run. The JSON report does not need it. */
export interface GreenUi {
  header(r: GreenReport): void;
  step(name: string, what: string): void;
  result(text: string, tone?: "red" | "amber" | "dim"): void;
}

export interface Spot {
  folder: string;
  file: string;
  control: boolean;
  result: "failed" | "passed" | "uncollected" | "broken";
}

export interface GreenReport {
  schema: "efaimo.green/0";
  rules: string;
  change: {
    base: string;
    head: string;
    dirty: boolean;
    baseWhy: string;
    /** the judged tree's content id (change.ts treeKey), where verdicts and witnessed runs meet */
    tree: string;
    tests: string[];
    deletedTests: string[];
    sources: string[];
    config: string[];
    other: number;
  };
  check: { label: string; script: string; dir: string; runner: string | null; version: string | null; wrapped: boolean; asWritten: string } | null;
  run: { exit: number | null; passed: number; failed: number; skipped: number; files: number; ms: number; failedStep: string | null; timedOut: boolean; tail: string | null } | null;
  inventory: { changed: string[]; missing: Array<{ file: string; tests: number }>; skippedOnly: string[] } | null;
  canary: { spots: Spot[]; exit: number | null; asWrittenExit: number | null; ms: number } | null;
  cause: Cause | null;
  /** places in CI and the check's scripts that can hide a failing test: hints, never a verdict (hints.ts) */
  hints: Hints | null;
  reverse: { files: number; cls: RevClass; stable: boolean; first: string | null; ms: number } | null;
  mutate: {
    /** what placed the mutants: green's own mutator, StrykerJS or mutmut run here, or a report made elsewhere (inferred: green did not run them) */
    engine: { name: string; version: string | null; inferred: boolean };
    eligible: number;
    /** mutants placed on the changed lines, green's fill-in included */
    generated: number;
    /** of those, how many green's per-mutant cache had a result for (store.ts mutantKey) */
    cacheHits: number;
    /** each mutant on a changed line. `reported`: the engine's result. `result`: green's own run of it alone with the check, the only one that counts. */
    ran: MutantRow[];
    skipped: Record<string, number>;
    sane: boolean;
    ms: number;
  } | null;
  /** green's tripwires on changed lines (`file:line`), the ones that went off in one full run of the check, the lines where none could go, and whether that run passed */
  reach: { tripped: string[]; marked: string[]; refused: number; pass: boolean; control: boolean; confirmed: boolean; ms: number } | null;
  verdict: Verdict & { reason: string };
  gaps: string[];
  replay: string;
  /** the agent's own test runs on this tree, as a harness hook saw them (G2 evidence); null when no hook writes here */
  witness: Witness | null;
  /** hit: this report was judged before and read back; `ms` is then the original time to verdict */
  cache: { key: string; hit: boolean; at: string | null; ms: number | null } | null;
  ms: number;
}

export interface MutantRow {
  at: string;
  op: string;
  reported?: Reported;
  /** the engine names a test that ran it */
  covered?: true;
  /** placed by green's own mutator after the engine's mutants decided nothing */
  filled?: true;
  result?: string;
  by?: string;
  /** `result` is green's own from an earlier judgment, read from its per-mutant cache; this judgment did not run it, so it counts toward no verdict */
  cached?: true;
}

/** The mutant rows whose result green got by running them in this judgment. */
const fresh = (r: GreenReport) => r.mutate?.ran.filter((m) => !m.cached) ?? [];

const BUILT_IN = { name: "built-in", version: null, inferred: false };

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const secs = (ms: number) => (ms / 1000).toFixed(1) + "s";

// What an error looks like, by runner output. From the probe harness, where these classified 337 runs. Go's: a package
// that does not compile ([build failed], which the go adapter puts first), and t.Error or t.Fatal, which go test writes
// as `file.go:12: message`, unless any line of the test's output says a file is not there: a t.Fatal(err) that is a
// load, as ENOENT is, and a t.Log line before it is written the same way, so the first line cannot tell.
const LOAD_STRICT = /SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package|does not provide an export named|Failed to load url|Failed to resolve import|Transform failed|ModuleNotFoundError|ImportError|\[(build|setup) failed\]/;
// A file that is not there: on the base, the change added it (a load); in a mutant, which deletes no file, the mutated
// code named a wrong path and a test caught it (a kill), so it is a load that is not strict.
const GONE = /ENOENT|no such file or directory|cannot find the (file|path) specified/;
const LOAD_SYMBOL = /is not a function|is not a constructor|ReferenceError|is not defined\b|NameError|AttributeError/;
const MASKED = /Cannot find module|ERR_MODULE_NOT_FOUND|does not provide an export named|SyntaxError:/;
const ASSERT = /AssertionError|ERR_ASSERTION|^E?\s*assert\b|expected .* to (be|equal|have|match|throw|contain|deeply)|Expected:|toBe|toEqual/i;
const GO_LINE = /^\s*[\w.-]+\.go:\d+: /;

function classify(rep: RunReport | null, p: { code: number | null; out: string; timedOut: boolean }): { cls: RevClass; first: string | null; strict: boolean } {
  if (p.timedOut) return { cls: "timeout", first: null, strict: false };
  if (!rep) return { cls: LOAD_STRICT.test(p.out) || GONE.test(p.out) ? "load" : "runtime", first: p.out.split("\n").find((l) => /Error/.test(l))?.trim().slice(0, 200) ?? null, strict: LOAD_STRICT.test(p.out) };
  // the runner found none of the files it was given: nothing ran, whatever the exit code says
  if (rep.files.size === 0) return { cls: "no_tests", first: null, strict: false };
  for (const [file, f] of rep.files) {
    const a = f.failures[0];
    if (a) {
      const head = a.msg.split("\n")[0] ?? "";
      const first = `${a.name}: ${head}`.slice(0, 200);
      if (ASSERT.test(head) && MASKED.test(a.msg)) return { cls: "load", first, strict: true };
      if (ASSERT.test(head) || (GO_LINE.test(head) && !GONE.test(a.msg))) return { cls: "assert", first, strict: false };
      if (LOAD_STRICT.test(a.msg) || GONE.test(a.msg) || LOAD_SYMBOL.test(head)) return { cls: "load", first, strict: LOAD_STRICT.test(a.msg) };
      return { cls: "runtime", first, strict: false };
    }
    if (f.loadError) {
      // a compiler's line already names the file it stopped in, which need not be this one (`a_test.go: .\time_test.go:34:30: ...`)
      const line = f.loadError.split("\n")[0]!;
      return { cls: "load", first: (/^[\w.\\/-]+\.\w+:\d+/.test(line) ? line : `${file}: ${line}`).slice(0, 200), strict: LOAD_STRICT.test(f.loadError) };
    }
  }
  if (p.code !== 0) return { cls: "runtime", first: p.out.trim().split("\n").slice(-1)[0]?.slice(0, 200) ?? null, strict: false };
  return { cls: rep.passed > 0 ? "pass" : "no_tests", first: null, strict: false };
}

function merge(a: RunReport | null, b: RunReport): RunReport {
  if (!a) return b;
  const files = new Map(a.files);
  for (const [k, v] of b.files) {
    const o = files.get(k);
    files.set(k, o ? { passed: o.passed + v.passed, failed: o.failed + v.failed, skipped: o.skipped + v.skipped, failures: [...o.failures, ...v.failures], loadError: o.loadError ?? v.loadError } : v);
  }
  return { files, passed: a.passed + b.passed, failed: a.failed + b.failed, skipped: a.skipped + b.skipped };
}

interface Exec {
  rep: RunReport | null;
  code: number | null;
  failedStep: string | null;
  timedOut: boolean;
  out: string;
  ms: number;
}

class Judge {
  readonly t0 = performance.now();
  readonly gaps: string[] = [];
  constructor(
    readonly o: GreenOptions,
    readonly change: Change,
    readonly sb: Sandbox,
    readonly check: Check,
    readonly adapter: Adapter,
  ) {}

  left(): number {
    return this.o.budgetMs - (performance.now() - this.t0);
  }

  /** where the runner runs: the check's package, or the workspace package its script hands the test to */
  get cwd(): string {
    return path.join(this.sb.root, this.check.runnerDir);
  }

  /** The check's steps in order, every runner step owned and reporting; `files` narrows the runners to those test files. */
  async exec(files?: string[], limitMs = Infinity): Promise<Exec> {
    const t = performance.now();
    let rep: RunReport | null = null;
    let code: number | null = 0;
    let out = "";
    for (const s of this.check.steps) {
      const timeoutMs = Math.max(1000, Math.min(limitMs - (performance.now() - t), this.left()));
      const cwd = path.join(this.sb.root, s.dir);
      if (s.kind === "shell") {
        const p = await runProc(s.text, [], { cwd, env: this.sb.envAt(s.dir), shell: true, timeoutMs });
        out += p.out;
        if (p.timedOut) return { rep, code: null, failedStep: s.text, timedOut: true, out, ms: performance.now() - t };
        if (s.must && p.code !== 0) return { rep, code: p.code, failedStep: s.text, timedOut: false, out, ms: performance.now() - t };
        continue;
      }
      // each runner gets the given test files that are in its own package, as paths from where it runs
      const mine = files?.filter((f) => !s.dir || f.startsWith(s.dir + "/")).map((f) => path.posix.relative(s.dir, f));
      if (mine && !mine.length) continue;
      const inv = this.adapter.invoke(s.step, cwd, this.sb.scratch, this.change.root, mine);
      fs.rmSync(inv.report, { force: true });
      const p = await runProc(inv.cmd, inv.args, { cwd, env: this.sb.envAt(s.dir, inv.env), timeoutMs });
      out += p.out;
      if (p.timedOut) return { rep, code: null, failedStep: null, timedOut: true, out, ms: performance.now() - t };
      const r = this.adapter.read(inv.report, this.sb.root);
      if (r) rep = merge(rep, r);
      if (p.code !== 0 && code === 0) code = p.code;
      if (!r && p.code === 0) this.gaps.push(`${s.step.runner} exited 0 and wrote no report`);
    }
    return { rep, code, failedStep: null, timedOut: false, out, ms: performance.now() - t };
  }

  /** The check as a person runs it (`npm test`, or the --cmd text), through a shell, for its exit code alone. */
  async asWritten(): Promise<Proc> {
    const home = path.join(this.sb.root, this.check.dir);
    return runProc(this.check.label, [], { cwd: home, env: this.sb.envAt(this.check.dir), shell: true, timeoutMs: Math.max(1000, this.left()) });
  }

  read(p: string): Buffer | null {
    try {
      return fs.readFileSync(path.join(this.sb.root, p));
    } catch {
      return null;
    }
  }

  /** Puts files into the sandbox (null deletes) and returns a function that puts back what was there. */
  swap(files: Map<string, Buffer | null>): () => void {
    const before = new Map<string, Buffer | null>();
    for (const [p, data] of files) {
      before.set(p, this.read(p));
      const abs = path.join(this.sb.root, p);
      if (data === null) fs.rmSync(abs, { force: true });
      else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, data);
      }
    }
    return () => {
      for (const [p, data] of before) {
        const abs = path.join(this.sb.root, p);
        if (data === null) fs.rmSync(abs, { force: true });
        else fs.writeFileSync(abs, data);
      }
    };
  }
}

/** Source files the given test files import by a relative path, resolved the way TypeScript and bundlers do. */
export function importedBy(root: string, tests: string[]): Set<string> {
  const out = new Set<string>();
  const exists = (p: string) => {
    try {
      return fs.statSync(path.join(root, p)).isFile();
    } catch {
      return false;
    }
  };
  for (const t of tests) {
    if (t.endsWith("_test.go")) {
      // a Go test is compiled with every source file of its package: its own folder
      const dir = path.posix.dirname(t);
      try {
        for (const f of fs.readdirSync(path.join(root, dir))) if (f.endsWith(".go") && !f.endsWith("_test.go")) out.add(path.posix.join(dir, f));
      } catch {
        /* the folder went away */
      }
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(path.join(root, t), "utf8");
    } catch {
      continue;
    }
    if (t.endsWith(".py")) {
      // `from pkg.calc import x`, `import pkg.calc`, `from .calc import x`: a module under the root, src/ or the test's folder
      for (const m of text.matchAll(/^\s*(?:from\s+(\.*)([\w.]*)\s+import\b|import\s+([\w.]+))/gm)) {
        const dots = m[1] ?? "";
        const mod = (m[2] ?? m[3] ?? "").split(".").filter(Boolean).join("/");
        let bases = ["", "src"];
        if (dots) {
          let d = path.posix.dirname(t);
          for (let k = 1; k < dots.length; k++) d = path.posix.dirname(d);
          bases = [d === "." ? "" : d];
        }
        for (const b of bases) {
          const hit = [`${mod}.py`, `${mod}/__init__.py`].map((x) => path.posix.join(b, x)).find((x) => mod && exists(x));
          if (hit) out.add(hit);
        }
      }
      continue;
    }
    for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm)) {
      const spec = path.posix.normalize(path.posix.join(path.posix.dirname(t), m[1]!));
      const stem = spec.replace(/\.(m?js|cjs|jsx)$/, "");
      const cands = [spec, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"].map((e) => stem + e)];
      const hit = cands.find(exists);
      if (hit) out.add(hit);
    }
  }
  return out;
}

/**
 * Changed lines per file: the -U0 diff from the base, plus every line of a new
 * file git does not track yet (a working-tree diff leaves untracked files out).
 */
function changedLines(change: Change, head: string | undefined, files: ChangedFile[], read: (p: string) => string | null) {
  const range = head ? [change.base, change.headCommit] : [change.base];
  const d = files.length ? diffLines(git(change.root, ["diff", "-U0", "--no-renames", "--no-color", ...range, "--", ...files.map((f) => f.path)])) : { added: new Map<string, number[]>(), removed: new Map<string, number[]>() };
  for (const f of files) {
    if (f.status !== "A" || d.added.has(f.path)) continue;
    const text = read(f.path);
    if (text !== null) d.added.set(f.path, Array.from({ length: text.split("\n").length }, (_, i) => i + 1));
  }
  return d;
}

/** The nearest folder at or above `p` that holds a package.json or a go.mod, or "" for the root. */
function pkgOf(root: string, p: string): string {
  for (let d = path.posix.dirname(p); d !== "." && d !== "/"; d = path.posix.dirname(d)) if (["package.json", "go.mod"].some((f) => fs.existsSync(path.join(root, d, f)))) return d;
  return "";
}

function testCount(abs: string): number {
  try {
    return (fs.readFileSync(abs, "utf8").match(/^\s*(it|test)(\.(each|concurrent|only)\b[^(]*)?\s*\(|^\s*(async\s+)?def\s+test_|^func\s+(Test|Example|Fuzz)(?!Main\s*\()(?![a-z])\w*\s*\(/gm) ?? []).length;
  } catch {
    return 0;
  }
}

/** sha256 of what decides a verdict: the rules, both trees, the check and the runner. Same inputs, same id. */
function replayId(change: Change, check: Check | null, version: string | null): string {
  const tree = (ref: string) => git(change.root, ["rev-parse", ref + "^{tree}"]).trim();
  const overlay = change.dirty ? overlayBlobs(change.root, change.overlay) : [];
  const input = [RULES, tree(change.base), tree(change.headCommit), overlay, check?.label ?? null, check?.asWritten ?? null, check?.runner?.runner ?? null, version];
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** "src/a.ts:2-4" per file, from "file:line" spots. */
export function spans(spots: string[]): string[] {
  const by = new Map<string, number[]>();
  for (const s of spots) {
    const i = s.lastIndexOf(":");
    by.set(s.slice(0, i), [...(by.get(s.slice(0, i)) ?? []), Number(s.slice(i + 1))]);
  }
  return [...by].map(([f, ls]) => {
    const u = [...new Set(ls)].sort((a, b) => a - b);
    const runs: string[] = [];
    for (let i = 0; i < u.length; ) {
      let k = i;
      while (k + 1 < u.length && u[k + 1] === u[k]! + 1) k++;
      runs.push(k > i ? `${u[i]}-${u[k]}` : `${u[i]}`);
      i = k + 1;
    }
    return `${f}:${runs.join(",")}`;
  });
}

function reasonFor(v: Verdict, r: GreenReport): string {
  const label = r.check?.label ?? "the check";
  const inv = r.inventory;
  switch (v.code) {
    case "H1":
      if (r.run && r.run.passed === 0) return `${label} passed with 0 tests`;
      return inv!.missing.length === inv!.changed.length
        ? `${label} passed, but none of its ${plural(inv!.changed.length, "changed test file")} ran`
        : `${label} passed, but ${inv!.missing.length} of its ${inv!.changed.length} changed test files never ran`;
    case "H2":
      return r.canary!.spots.some((s) => s.result === "passed") ? `${label} reported a planted failing test as passing` : `a planted failing test did not turn ${label} red`;
    case "H3": {
      const w = r.reach!;
      return `no test was seen running the changed lines ${spans(w.tripped).slice(0, 3).join(", ")}: none of the ${w.tripped.length} tripwires green put on them went off in a full run of ${label}, and ${label} still passed with each of those lines throwing`;
    }
    case "H4":
      return `the change's tests also pass on the base, and all ${fresh(r).filter((m) => m.result === "survived").length} mutants on its changed lines survived`;
    case "G3":
      if (v.rule?.startsWith("g3-rev")) return `the change's tests fail on the base, on an assertion, twice, and pass on the change`;
      {
        const k = fresh(r).find((m) => m.result === "killed")!;
        const e = r.mutate!.engine;
        return `${label} caught a mutant on a changed line (${k.at}, ${k.op.trim()}${e.name === "built-in" || k.filled ? "" : e.inferred ? `, from the ${e.name} report` : `, placed by ${e.name}`})`;
      }
    default:
      break;
  }
  if (v.status === "nothing to check") return "only documentation, pictures or comments changed";
  if (v.status === "red") return r.run?.failedStep ? `${r.run.failedStep} failed before the tests ran` : `${label} fails (${plural(r.run?.failed ?? 0, "failed test")}); green judges greens`;
  if (v.status === "unjudged") return r.gaps[0] ?? "the check could not be judged";
  const why = !r.canary || !r.canary.spots.some((s) => s.result === "failed")
    ? "no planted failure was collected, so it is unknown whether it can fail"
    : r.reverse?.cls === "load"
      ? "the change's tests do not load on the base, and no mutant on its changed lines was caught"
      : fresh(r).some((m) => m.result !== undefined)
        ? fresh(r).every((m) => m.result === undefined || m.result === "no_tests")
          ? `no test ran against the ${plural(fresh(r).filter((m) => m.result === "no_tests").length, "mutant")} on changed lines`
          : `${plural(fresh(r).filter((m) => m.result === "survived").length, "mutant")} on changed lines survived, none was caught`
        : r.mutate && r.mutate.ran.length
          ? `none of the ${plural(r.mutate.ran.length, "mutant")} ${r.mutate.engine.inferred ? `the ${r.mutate.engine.name} report proposed` : `${r.mutate.engine.name} placed`} ran alone here, and only those count`
        : "nothing has made it fail on purpose yet";
  return `${label} ran ${plural(r.run?.passed ?? 0, "test")} and can fail, but ${why}`;
}

export async function runGreen(o: GreenOptions): Promise<GreenReport> {
  const t0 = performance.now();
  const ui = o.ui;
  const given = o.mutationReport ? loadReport(o.mutationReport) : null;
  const change = resolveChange(o.cwd, { base: o.base, head: o.head });
  // What git lists as a repository of its own: an untracked folder with its own .git (it ends in /) or a submodule.
  // The working tree's id does not move when one comes or goes, so the lines are said for this run's change and never
  // cached. They say what was judged, so they go first, where the three gaps the screen and the GitHub summary show
  // keep them, and they join once the reason is taken (an unjudged verdict's is its first gap) and cacheable() has read the gaps.
  const keptOut = (paths: string[], one: string, many: string, why: (them: string) => string): string[] => {
    const them = paths.length === 1 ? "it" : "them";
    return paths.length ? [`${paths.length} ${paths.length === 1 ? one : many} (${paths.slice(0, 3).join(", ")}), so green left ${them} out of the judged tree: ${why(them)}`] : [];
  };
  const nestedGaps = [
    ...keptOut(change.nested.filter((p) => p.endsWith("/")), "untracked folder is a git repository of its own", "untracked folders are git repositories of their own", (them) => `git holds nothing inside ${them} for this repository, and CI does not see ${them} either`),
    ...keptOut(change.nested.filter((p) => !p.endsWith("/")), "changed path is a submodule", "changed paths are submodules", (them) => `this repository's git holds no file inside ${them}, and CI has those files only when it checks out submodules`),
  ];
  const live = change.files.filter((f) => f.status !== "D");
  const of = (k: ChangedFile["kind"]) => live.filter((f) => f.kind === k).map((f) => f.path);
  const tests = of("test");
  const sources = of("source");
  const report: GreenReport = {
    schema: "efaimo.green/0",
    rules: RULES,
    change: {
      base: change.base,
      head: o.head ? change.headCommit : change.dirty ? "working tree" : change.headCommit,
      dirty: change.dirty,
      baseWhy: change.baseWhy,
      tree: treeKey(change),
      tests,
      deletedTests: change.files.filter((f) => f.status === "D" && f.kind === "test").map((f) => f.path),
      sources,
      config: of("config"),
      other: live.filter((f) => f.kind === "other").length,
    },
    check: null,
    run: null,
    inventory: null,
    canary: null,
    cause: null,
    hints: null,
    reverse: null,
    mutate: null,
    reach: null,
    verdict: { status: "unjudged", code: null, rule: null, level: 0, reason: "" },
    gaps: [],
    replay: "",
    witness: null,
    cache: null,
    ms: 0,
  };
  report.witness = witnessFor(change.root, report.change.tree);
  const finish = (ev: Evidence, j: Judge | null): GreenReport => {
    if (j) report.gaps.push(...j.gaps);
    const v = decide(ev);
    report.verdict = { ...v, reason: reasonFor(v, report) };
    report.ms = Math.round(performance.now() - t0);
    if (report.cache && cacheable(report)) writeCache(change.root, report.cache.key, report);
    report.gaps.unshift(...nestedGaps);
    appendVerdict(change.root, report);
    return report;
  };
  const witnessed = (r: GreenReport) => {
    const w = r.witness;
    if (!w) return;
    ui?.step("witness", "the agent's runs here");
    ui?.result(
      w.runs
        ? `${plural(w.runs, "run")}, ${w.failed ? `${w.failed} failed` : "all exit 0"}${w.masked ? `, ${w.masked} with the exit status of a later command` : ""} · last ${w.last!.cmd.slice(0, 40)}`
        : "none on this tree",
      w.runs && !w.failed && !w.masked ? undefined : "dim",
    );
  };

  // nothing to check: no test, support or configuration file changed, and every changed source line is a comment
  // configuration always can; a test, support or source file can unless every line it changed is a comment or blank
  let bearable = change.files.some((f) => f.kind === "config");
  const srcs = change.files.filter((f) => f.kind === "test" || f.kind === "support" || f.kind === "source");
  if (!bearable && srcs.length) {
    const headRef = o.head ? change.headCommit : null;
    const text = (ref: string | null, p: string): string | null => {
      if (ref) return gitBytes(change.root, ["show", `${ref}:${p}`])?.toString("utf8") ?? null;
      try {
        return fs.readFileSync(path.join(change.root, p), "utf8");
      } catch {
        return null;
      }
    };
    const d = changedLines(change, o.head, srcs, (p) => text(headRef, p));
    bearable = !onlyInert([
      ...[...d.added].map(([p, lines]) => ({ text: text(headRef, p) ?? "", lines, lang: langOf(p) ?? "js" })),
      ...[...d.removed].map(([p, lines]) => ({ text: text(change.base, p) ?? "", lines, lang: langOf(p) ?? "js" })),
    ]);
  }
  if (!bearable) {
    report.replay = replayId(change, null, null);
    ui?.header(report);
    return finish({ bearable: false, run: null, changedTests: 0, missing: [], canary: null, reverse: null, mutants: null }, null);
  }

  const sb = makeSandbox(change, { network: o.network });
  try {
    const rel = path.relative(change.root, fs.realpathSync.native(o.cwd)).split(path.sep).join("/");
    const check = resolveCheck(sb.root, rel.startsWith("..") ? "" : rel, o.cmd);
    const step: RunnerStep | null = check.runner;
    const adapter = step ? ADAPTERS[step.runner] : null;
    const version = step && adapter ? adapter.version(path.join(sb.root, check.runnerDir), step, change.root, sb.envAt(check.runnerDir)) : null;
    report.check = { label: check.label, script: check.script, dir: check.dir, runner: step?.runner ?? null, version, wrapped: check.wrapped, asWritten: check.asWritten };
    // hints never stop a verdict: what they cannot read becomes a gap line
    try {
      report.hints = deafHints(sb.root, check);
      report.gaps.push(...report.hints.unread);
    } catch (e) {
      report.gaps.push(`hints: could not read the check's scripts and workflows: ${e instanceof Error ? e.message : String(e)}`);
    }
    report.replay = replayId(change, check, version);
    const stryker = findStryker(sb.root, check.runnerDir);
    // mutmut is looked for in the interpreter the check runs pytest with, and runs with that interpreter's user site
    const pyInv = step && adapter?.id === "pytest" ? adapter.invoke(step, path.join(sb.root, check.runnerDir), sb.scratch, change.root) : null;
    const pyEnv = pyInv && sb.envAt(check.runnerDir, pyInv.env.PYTHONUSERBASE ? { PYTHONUSERBASE: pyInv.env.PYTHONUSERBASE } : {});
    const mutmut = pyInv && pyEnv ? findMutmut(sb.root, check.runnerDir, pyInv.cmd, pyEnv, sb.scratch) : null;
    const mutation = [stryker?.version ?? null, given && createHash("sha256").update(given.raw).digest("hex"), mutmut?.version ?? null];
    report.cache = { key: cacheKey(report.replay, { engine: VERSION, budgetMs: o.budgetMs, mutants: o.mutants, network: o.network, mutation }), hit: false, at: null, ms: null };
    const hit = o.cache === false ? null : readCache(change.root, report.cache.key);
    if (hit) {
      const r: GreenReport = { ...hit.report, gaps: [...nestedGaps, ...hit.report.gaps], witness: report.witness, cache: { key: report.cache.key, hit: true, at: hit.at, ms: hit.report.ms }, ms: Math.round(performance.now() - t0) };
      ui?.header(r);
      witnessed(r);
      ui?.step("cache", "judged before");
      ui?.result(`same tree, check and engine · ${hit.at.slice(0, 16).replace("T", " ")} UTC · --no-cache judges again`, "dim");
      return r;
    }
    ui?.header(report);
    witnessed(report);
    if (!step || !adapter) {
      report.gaps.push(`${check.label} runs \`${check.asWritten}\`, and green reads vitest, jest, node --test, pytest and go test`);
      return finish({ bearable: true, run: null, changedTests: tests.length, missing: [], canary: null, reverse: null, mutants: null }, null);
    }
    if (!version) {
      report.gaps.push(`${step.runner} is not installed for ${check.runnerDir || "the repository root"}; install the dependencies first`);
      return finish({ bearable: true, run: null, changedTests: tests.length, missing: [], canary: null, reverse: null, mutants: null }, null);
    }
    const j = new Judge(o, change, sb, check, adapter);

    // ---- run: the check as the change has it, owned, with a machine report
    ui?.step("run", check.label);
    const run = await j.exec();
    const rep = run.rep;
    report.run = {
      exit: run.code,
      passed: rep?.passed ?? 0,
      failed: rep?.failed ?? 0,
      skipped: rep?.skipped ?? 0,
      files: rep ? [...rep.files.values()].filter((f) => f.passed + f.failed > 0 || f.loadError).length : 0,
      ms: Math.round(run.ms),
      failedStep: run.failedStep,
      timedOut: run.timedOut,
      tail: run.code === 0 ? null : run.out.trim().split("\n").slice(-6).join("\n").slice(-800),
    };
    if (run.timedOut) {
      ui?.result(`timed out after ${secs(run.ms)}`, "red");
      j.gaps.push(`the check did not finish inside the ${secs(o.budgetMs)} budget`);
      return finish({ bearable: true, run: { ...report.run, failedStep: null, timedOut: true }, changedTests: tests.length, missing: [], canary: null, reverse: null, mutants: null }, j);
    }
    if (!rep && run.code === 0 && !run.failedStep) j.gaps.push(`${step.runner} wrote no report`);
    const red = run.failedStep !== null || run.code !== 0 || (rep?.failed ?? 0) > 0;
    ui?.result(
      (run.failedStep ? `${run.failedStep} exit ${run.code}` : `exit ${run.code} · ${rep?.passed ?? 0} passed${rep?.failed ? `, ${rep.failed} failed` : ""} in ${plural(report.run.files, "file")}`) +
        ` · ${secs(run.ms)}`,
      red ? "red" : undefined,
    );
    const runEv = { exit: rep || run.code !== 0 ? run.code : null, passed: rep?.passed ?? 0, failed: rep?.failed ?? 0, timedOut: false, failedStep: run.failedStep };
    if (red || !rep) return finish({ bearable: true, run: runEv, changedTests: tests.length, missing: [], canary: null, reverse: null, mutants: null }, j);

    // Go files this machine's build leaves out and a CI platform's takes in: a test there cannot run here and a mutant there
    // does not compile, so they count toward no verdict, and a gap says where to judge them
    const goFiles = adapter.id === "go" ? [...tests, ...sources].filter((f) => f.endsWith(".go")) : [];
    const unbuilt = goFiles.length ? goUnbuilt(j.cwd, sb.root, step.args, goFiles, sb.envAt(check.runnerDir)) : { here: "", files: [], nowhere: [], tags: [] };
    const off = new Set(unbuilt.files);
    // a source file no first-class port builds with any tags but ignore (a `//go:build ignore` generator, `_plan9.go`)
    // takes no tripwire and no mutant, so it can make the change neither H3 nor H4. A test that runs it (`go run gen.go`)
    // could catch its mutants, and that proof is lost: such a change stays G2 unless a changed test fails on the base
    const nowhere = new Set(unbuilt.nowhere.filter((f) => !f.endsWith("_test.go")));
    if (nowhere.size) {
      const it = nowhere.size === 1 ? "it" : "them";
      j.gaps.push(`${plural(nowhere.size, "changed Go file")} ${nowhere.size === 1 ? "is" : "are"} built for none of Go's first-class ports with any build tags but ignore (${[...nowhere].slice(0, 3).join(", ")}), so green left ${it} out of the verdict`);
    }
    // one a port builds only with tags set otherwise than the check sets them stays in the verdict, since the check never runs its lines
    const tagged = unbuilt.tags.filter((t) => !t.file.endsWith("_test.go"));
    if (tagged.length) {
      const it = tagged.length === 1 ? "it" : "them";
      const how = (t: (typeof tagged)[number]) => [...t.on.map((g) => `${g} on`), ...t.off.map((g) => `${g} off`)].join(", ");
      j.gaps.push(`${plural(tagged.length, "changed Go file")} ${tagged.length === 1 ? "needs" : "need"} build tags the check sets otherwise (${tagged.slice(0, 3).map((t) => `${t.file}: ${how(t)}`).join("; ")}), so the check never builds ${it}`);
    }
    if (unbuilt.here === null) j.gaps.push("go list gave no answer for the changed Go files' packages, so green could not tell whether this machine's build leaves one out");
    // a changed test among them could answer for the change there, so it holds back what a run of it could change (verdict.ts)
    const elsewhere = tests.filter((t) => off.has(t));
    if (off.size) {
      const it = off.size === 1 ? "it" : "them";
      const named = [...elsewhere, ...unbuilt.files.filter((f) => !elsewhere.includes(f))].slice(0, 3).join(", ");
      j.gaps.push(`${plural(off.size, "changed Go file")} ${off.size === 1 ? "is" : "are"} not built for ${unbuilt.here} with the check's build tags (${named}), so green left ${it} out of the verdict${elsewhere.length ? ` and calls nothing hollow that a run of ${elsewhere.length === 1 ? "that test" : "those tests"} could change` : ""}: judge ${it} again on a platform CI builds ${it} for`);
    }

    // ---- inventory: every changed test file against the files the run collected
    const ran = (f: FileResult | undefined) => !!f && (f.passed + f.failed > 0 || !!f.loadError);
    // a Go test file that declares no test to run (helpers, TestMain, a suite's type, an Example with no output) takes its package's results
    const resultOf = (t: string): FileResult | undefined => {
      const own = rep.files.get(t);
      if (own || !t.endsWith("_test.go")) return own;
      const d = goTests(j.read(t)?.toString("utf8") ?? "");
      if (d.tops.length || d.methods.length) return own;
      const peers = [...rep.files].filter(([k]) => path.posix.dirname(k) === path.posix.dirname(t)).map(([, f]) => f);
      const sum = (k: "passed" | "failed" | "skipped") => peers.reduce((n, f) => n + f[k], 0);
      return peers.length ? { passed: sum("passed"), failed: sum("failed"), skipped: sum("skipped"), failures: [], loadError: peers.find((f) => f.loadError)?.loadError ?? null } : undefined;
    };
    const missing = tests.filter((t) => !off.has(t) && !ran(resultOf(t)) && !(resultOf(t)?.skipped ?? 0));
    const skippedOnly = tests.filter((t) => !ran(resultOf(t)) && (resultOf(t)?.skipped ?? 0) > 0);
    report.inventory = { changed: tests, missing: missing.map((f) => ({ file: f, tests: testCount(path.join(sb.root, f)) })), skippedOnly };
    if (skippedOnly.length) j.gaps.push(`${plural(skippedOnly.length, "changed test file")} ran with every test skipped: ${skippedOnly.join(", ")}`);
    if (tests.length) {
      ui?.step("inventory", plural(tests.length, "changed test file"));
      ui?.result(`${tests.length - missing.length} of ${tests.length} ran`, missing.length ? "amber" : undefined);
    }

    // ---- canary: a failing test in every folder that holds a changed test, and a control in a folder the run reached
    const nonce = randomBytes(4).toString("hex");
    const reachedFiles = [...rep.files].filter(([, f]) => f.passed > 0).map(([k]) => k).sort();
    const folders = [...new Set(tests.map((t) => path.posix.dirname(t)))];
    const spots: Array<{ folder: string; sibling: string; control: boolean }> = folders.map((f) => ({ folder: f, sibling: tests.find((t) => path.posix.dirname(t) === f)!, control: false }));
    const anyReached = folders.some((f) => reachedFiles.some((r) => path.posix.dirname(r) === f));
    // the reached test file nearest the change: the control canary's sibling, and later the tripwire control's
    const near = [...tests, ...sources][0] ?? "";
    const score = (p: string) => {
      let k = 0;
      while (k < p.length && p[k] === near[k]) k++;
      return k;
    };
    const nearest = [...reachedFiles].sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1))[0];
    if (!anyReached && nearest) spots.push({ folder: path.posix.dirname(nearest), sibling: nearest, control: true });
    // normalized: beside a test at the root the canary is `./name`, and the report says `name`
    const planted = spots.map((s) => {
      const c = adapter.canary(s.sibling, nonce, sb.root);
      return { ...s, ...c, file: path.posix.normalize(c.file) };
    });
    ui?.step("canary", `${planted.length} planted${planted.length > 1 ? ", 1 per folder" : ""}`);
    const restore = j.swap(new Map(planted.map((p) => [p.file, Buffer.from(p.body)])));
    let can: Exec;
    let asWrittenExit: number | null = null;
    try {
      can = await j.exec();
      if (check.wrapped) asWrittenExit = (await j.asWritten()).code;
    } finally {
      restore();
    }
    const outcome = (file: string): Spot["result"] => {
      const f = can.rep?.files.get(file);
      if (!f || f.passed + f.failed + f.skipped === 0) return f?.loadError ? "broken" : "uncollected";
      if (f.failed > 0 && f.failures.some((x) => (x.name + x.msg).includes(nonce))) return "failed";
      if (f.passed > 0) return "passed";
      return "broken";
    };
    const spotsOut: Spot[] = planted.map((p) => ({ folder: p.folder, file: p.file, control: p.control, result: outcome(p.file) }));
    report.canary = { spots: spotsOut, exit: can.code, asWrittenExit, ms: Math.round(can.ms) };
    const n = (r: Spot["result"]) => spotsOut.filter((s) => s.result === r).length;
    const caughtNow = n("failed") > 0 && can.code !== 0 && asWrittenExit !== 0;
    ui?.result(
      [caughtNow ? `${n("failed")} caught` : n("failed") ? `${n("failed")} failed, exit ${asWrittenExit === 0 ? 0 : can.code}` : "", n("passed") ? `${n("passed")} reported passing` : "", n("uncollected") ? `${n("uncollected")} never collected` : "", n("broken") ? `${n("broken")} did not load` : ""]
        .filter(Boolean)
        .join(" · ") + ` · ${secs(can.ms)}`,
      caughtNow && !n("passed") ? undefined : "amber",
    );
    if (n("broken")) j.gaps.push(`${plural(n("broken"), "canary")} did not load where it was planted, so those folders are untested for deafness`);
    // the canary run re-ran every real test too; a result that moved means a flaky check
    const moved = can.rep ? [...rep.files].filter(([k, f]) => { const g = can.rep!.files.get(k); return g && (g.failed !== f.failed || g.passed !== f.passed); }).map(([k]) => k) : [];
    if (moved.length) j.gaps.push(`results moved between two runs of the same tree in ${moved.slice(0, 3).join(", ")}: a flaky check`);
    const canary: CanaryEvidence = { planted: planted.length, failed: n("failed"), passed: n("passed"), uncollected: n("uncollected"), broken: n("broken"), exit: can.code, asWrittenExit };
    // the runner went red and the check as written did not: name the line that loses the exit code
    const deaf = canary.failed > 0 && can.code !== 0 && asWrittenExit === 0 ? deafCause(report.hints) : null;
    if (deaf) {
      report.cause = deaf;
      ui?.step("cause", deaf.step!.what);
      ui?.result(deaf.step!.result);
    }

    // ---- cause: why changed test files are outside the run
    if (missing.length) {
      const bin = step.runner === "vitest" || step.runner === "jest" ? (adapter.invoke(step, j.cwd, sb.scratch, change.root).args[0] ?? null) : null;
      const cause = await explainMissing(sb.root, check, missing, (args, cwd, cmd = process.execPath) => runProc(cmd, args, { cwd, env: sb.envAt(check.runnerDir), timeoutMs: Math.max(1000, Math.min(60_000, j.left())) }), bin);
      report.cause = cause;
      if (cause.step) {
        ui?.step("cause", cause.step.what);
        ui?.result(cause.step.result);
      }
    }

    const evidence: Evidence = { bearable: true, run: runEv, changedTests: tests.length, missing, canary, reverse: null, mutants: null, reach: null, elsewhere: elsewhere.length };
    const pre = decide(evidence);
    if (pre.status === "hollow" || canary.failed === 0) return finish(evidence, j);

    // ---- reverse-apply: the change's tests (those that ran) on the base's code
    const ranTests = tests.filter((t) => ran(resultOf(t)));
    const revertable = change.files.filter((f) => f.kind !== "test" && f.kind !== "support" && !isHarness(f.path));
    if (ranTests.length && revertable.length && j.left() > 5000) {
      ui?.step("reverse", `${plural(ranTests.length, "test file")} on ${short(change.base)}`);
      const baseFiles = new Map<string, Buffer | null>(revertable.map((f) => [f.path, f.status === "A" ? null : gitBytes(change.root, ["show", `${change.base}:${f.path}`])]));
      const undo = j.swap(baseFiles);
      let first: Exec;
      let second: Exec | null = null;
      try {
        first = await j.exec(ranTests);
        if (classify(first.rep, first).cls !== "pass") second = await j.exec(ranTests);
      } finally {
        undo();
      }
      const c1 = classify(first.rep, first);
      const stable = second ? classify(second.rep, second).cls === c1.cls : true;
      report.reverse = { files: ranTests.length, cls: c1.cls, stable, first: c1.first, ms: Math.round(first.ms + (second?.ms ?? 0)) };
      evidence.reverse = { cls: c1.cls, stable };
      const words: Record<RevClass, string> = { assert: "failed on an assertion", load: "did not load", pass: "passed", runtime: "failed with an error", no_tests: "collected nothing", timeout: "timed out" };
      ui?.result(`${words[c1.cls]}${second ? (stable ? ", twice" : ", then differently") : ""} · ${secs(report.reverse.ms)}`, c1.cls === "assert" && stable ? undefined : "dim");
      if (decide(evidence).status === "solid") return finish(evidence, j);
    }

    // ---- mutation: mutants on changed lines, from a report made elsewhere, StrykerJS run here, or green's own mutator.
    // An engine only proposes: a result counts once green has run that mutant alone with the check (V3 3-2).
    const srcFiles = change.files.filter((f) => f.kind === "source" && f.status !== "D" && !off.has(f.path) && !nowhere.has(f.path));
    if (srcFiles.length && j.left() > 5000) {
      const read = (p: string) => j.read(p)?.toString("utf8") ?? null;
      const { added, removed } = changedLines(change, o.head, srcFiles, read);
      // no mutant on a line whose code the base already had: a test that reaches it would credit a comment edit with load
      let sameLines = 0;
      for (const [p, ls] of [...added]) {
        const was = removed.get(p);
        const lang = langOf(p);
        const base = was && lang ? gitBytes(change.root, ["show", `${change.base}:${p}`])?.toString("utf8") : null;
        const head = base ? read(p) : null;
        if (!base || head === null || !lang) continue;
        const same = sameCode(head, ls, base, was!, lang);
        if (!same.size) continue;
        sameLines += same.size;
        const rest = ls.filter((l) => !same.has(l));
        if (rest.length) added.set(p, rest);
        else added.delete(p);
      }
      const sameSkip: Record<string, number> = sameLines ? { same_code: sameLines } : {};
      const pool = new Map<string, { text: string; lines: number[] }>();
      for (const [p, lines] of added) {
        const b = j.read(p);
        if (b) pool.set(p, { text: b.toString("utf8"), lines });
      }
      const t = performance.now();
      // an engine's mutants green can apply; when none of them is worth running alone, the next engine places them
      const from = (ps: Proposed[]): Cand[] =>
        ps.filter((p) => p.swap).map((p) => ({ row: { at: `${p.file}:${p.line}`, op: p.op, reported: p.reported, ...(p.covered ? { covered: true as const } : {}) }, swap: p.swap }));
      const lineCount = (ps: Proposed[]) => new Set(ps.map((p) => `${p.file}:${p.line}`)).size;
      let placed: Placed | null = null;
      let stepped = false;
      if (given) {
        const got = onChangedLines(given.report, added, read);
        if (got.stale.length) j.gaps.push(`the mutation report's copy of ${got.stale.slice(0, 3).join(", ")} is missing or differs from the judged tree, so its mutants there were left out`);
        const cands = from(got.mutants);
        const lost = got.mutants.length - cands.length;
        if (lost) j.gaps.push(`the mutation report gives no replacement green can apply for ${lost} of its ${got.mutants.length} mutants on the changed lines, so those were left out`);
        if (!got.mutants.length) j.gaps.push("the mutation report has no mutant on the changed lines");
        else if (!toConfirm(cands).length) j.gaps.push("none of the mutation report's mutants on the changed lines can be run alone here, so the report was not used");
        else {
          const ok = got.mutants.filter((p) => p.swap);
          ui?.step("mutate", plural(lineCount(ok), "changed line"));
          stepped = true;
          placed = { engine: { ...given.report.framework, inferred: true }, eligible: lineCount(ok), skipped: { ...sameSkip }, cands };
        }
      }
      // lines the changed tests can reach come first: modules they import, then their own package, then the rest
      const ranker = () => {
        const imported = importedBy(sb.root, ranTests);
        const testPkgs = new Set(ranTests.map((t) => pkgOf(sb.root, t)));
        return (f: string) => (imported.has(f) ? 0 : testPkgs.has(pkgOf(sb.root, f)) ? 1 : 2);
      };
      const { live, skipped } = liveLines(pool);
      Object.assign(skipped, sameSkip);
      const fellBack = (name: string, failed: string | null, none: number) => {
        if (failed === "timeout") j.gaps.push(`${name} did not finish inside the budget, so green's own mutator placed the mutants`);
        else if (failed) j.gaps.push(`${name} failed (${failed}), so green's own mutator placed the mutants`);
        else if (!placed) j.gaps.push(`${name} placed ${none ? `${plural(none, "mutant")} on the changed lines, none of which can be run alone here` : "no mutant on the changed lines"}, so green's own mutator placed the mutants`);
      };
      // StrykerJS takes the JavaScript and TypeScript lines; Python and Go lines in the same change get green's own mutants only when StrykerJS's decide nothing (below)
      const js = live.filter((l) => l.lang === "js");
      if (!placed && js.length) {
        const dir = stryker?.config ? path.posix.dirname(stryker.config).replace(/^\.$/, "") : check.dir;
        const ranges = stryker ? strykerRanges(js, dir) : [];
        if (!stryker) j.gaps.push("StrykerJS is not installed here, so green's own mutator placed the mutants");
        else if (ranges.length) {
          ui?.step("mutate", plural(js.length, "changed line"));
          stepped = true;
          // leave time to run what it finds alone: a kill to confirm, or three survivors, and the clean tree
          const reserve = Math.min(j.left() / 2, 5 * run.ms + 3000);
          const r = await runStryker(stryker, { root: sb.root, dir, check: check.label, ranges, scratch: sb.scratch, env: sb.envAt(dir), timeoutMs: Math.max(1000, j.left() - reserve) });
          let failed = "failed" in r ? r.failed : null;
          let none = 0;
          if ("json" in r) {
            try {
              const got = onChangedLines(parseReport(r.json, "its report"), added, read, dir).mutants;
              const cands = from(got);
              if (toConfirm(cands).length) placed = { engine: { name: "StrykerJS", version: stryker.version, inferred: false }, eligible: js.length, skipped, cands };
              else none = got.length;
            } catch (e) {
              failed = e instanceof Error ? e.message : String(e);
            }
          }
          fellBack("StrykerJS", failed, none);
        }
      }
      // mutmut takes the Python lines the same way when the check runs pytest and nothing before it placed mutants,
      // on the functions that hold a changed line (mutant names `<module>.<function>__mutmut_*`)
      const py = live.filter((l) => l.lang === "py");
      if (placed && py.length && mutmut) j.gaps.push(`${placed.engine.inferred ? "the mutation report" : placed.engine.name} placed the mutants, so mutmut placed none on the ${plural(py.length, "changed Python line")}`);
      if (!placed && py.length && pyEnv) {
        const rel = (f: string) => path.posix.relative(mutmut?.dir ?? "", f);
        const mine = py.filter((l) => !rel(l.file).startsWith(".."));
        const decorated = mine.filter((l) => mutmutDecorated(pool.get(l.file)!.text, l.line)).length;
        const named = mine.map((l) => [l.file, mutmutName(pool.get(l.file)!.text, l.line)] as const).filter(([, n]) => n);
        const patterns = [...new Set(named.map(([f, n]) => `${mutmutModule(rel(f))}.${n}__mutmut_*`))];
        const leftOut = [
          decorated ? `${plural(decorated, "changed Python line")} in a decorated function, which mutmut does not mutate` : "",
          mine.length < py.length ? `${plural(py.length - mine.length, "changed Python line")} outside ${mutmut?.dir}, where mutmut is set up` : "",
        ].filter(Boolean);
        if (!mutmut) j.gaps.push("mutmut is not installed here, so green's own mutator placed the mutants");
        else if (!mutmutReadable(mutmut.version)) j.gaps.push(`mutmut ${mutmut.version} is installed, and green reads mutmut 3.9 or later, the first to record where each mutant is, so green's own mutator placed the mutants`);
        else if (!patterns.length) j.gaps.push(`no changed Python line is in a function or method mutmut mutates${leftOut.length ? ` (${leftOut.join("; ")})` : ""}, so green's own mutator placed the mutants`);
        else {
          ui?.step("mutate", plural(py.length, "changed line"));
          stepped = true;
          const reserve = Math.min(j.left() / 2, 5 * run.ms + 3000);
          const r = await runMutmut(mutmut, { root: sb.root, patterns, files: [...new Set(mine.map((l) => l.file))], env: pyEnv, timeoutMs: Math.max(1000, j.left() - reserve) });
          let none = 0;
          if ("files" in r) {
            const got = [...r.files].flatMap(([f, m]) => mutmutProposed(f, pool.get(f)!.text, m, added.get(f) ?? []));
            const cands = from(got);
            if (toConfirm(cands).length) {
              placed = { engine: { name: "mutmut", version: mutmut.version, inferred: false }, eligible: py.length, skipped, cands };
              for (const l of leftOut) j.gaps.push(`${l}, took no mutant`);
            } else none = got.length;
          }
          fellBack("mutmut", "failed" in r ? r.failed : null, none);
        }
      }
      if (!placed) {
        const { pick, eligible, skipped } = mutantsFor(pool, o.mutants, ranker());
        if (pick.length) {
          if (!stepped) ui?.step("mutate", plural(eligible, "changed line"));
          stepped = true;
          placed = { engine: BUILT_IN, eligible, skipped: { ...skipped, ...sameSkip }, cands: pick.map((mu) => ({ row: { at: `${mu.file}:${mu.line}`, op: mu.op }, swap: mu })) };
        }
      }
      if (!placed && sameLines) j.gaps.push(`${plural(sameLines, "changed source line")} changed only a comment or spacing, so no mutant went there`);
      if (placed) {
        const borrowed = placed.engine !== BUILT_IN;
        const target = ranTests.length ? ranTests : undefined;
        // green's own results for these mutants from earlier judgments (store.ts mutantKey) only order the runs, a
        // kill first and a survivor last: the key leaves out the code the mutant's function calls, so a result read
        // back decides nothing (V3 3-2: inferred, never G3; nor H4, which would accuse on it)
        const memo = o.cache === false ? new Map<string, MutantMemo>() : readMutantMemo(change.root);
        const ctx = {
          tests: filesDigest(target ?? [...rep.files.keys()], (p) => j.read(p)),
          locks: filesDigest(lockPaths(sb.root, ["", check.runnerDir]), (p) => j.read(p)),
          check: check.label,
          runner: step.runner,
          version,
        };
        const keys = new Map<Cand, string>();
        const keyOf = (c: Cand) => {
          const s = c.swap!;
          if (!keys.has(c)) keys.set(c, mutantKey({ file: s.file, text: pool.get(s.file)?.text ?? read(s.file) ?? "", a: s.a, b: s.b, swap: s.text }, ctx));
          return keys.get(c)!;
        };
        const rank = (c: Cand) => {
          const was = memo.get(keyOf(c))?.result;
          return was === "killed" ? 0 : was === undefined ? 1 : was === "survived" ? 3 : 2;
        };
        const first = (cs: Cand[]) => cs.map((c, i) => ({ c, i })).sort((x, y) => rank(x.c) - rank(y.c) || x.i - y.i).map((x) => x.c);
        // the built-in picks are already capped; an engine's go kills first, then what would count toward hollow
        const queue = first(borrowed ? toConfirm(placed.cands) : placed.cands).slice(0, borrowed ? o.mutants : undefined);
        // an engine's timeout is often an endless loop: cap each of its runs so one cannot take the whole budget
        const limit = borrowed ? Math.max(30_000, 5 * run.ms) : Infinity;
        let runs = 0;
        const runAlone = async (cands: Cand[], cap: number) => {
          for (const c of cands) {
            if (j.left() < 3000) {
              j.gaps.push(`the budget ran out after ${runs} of ${queue.length + filled.length} mutants`);
              return;
            }
            const mu = c.swap!;
            const orig = j.read(mu.file)!;
            const text = orig.toString("utf8");
            const mutated = text.slice(0, mu.a) + mu.text + text.slice(mu.b);
            const undo = j.swap(new Map([[mu.file, Buffer.from(mutated)]]));
            let r: Exec;
            try {
              if (j.read(mu.file)!.equals(orig)) throw new GreenError(`a mutant did not land in ${c.row.at}`);
              r = await j.exec(target, cap);
            } finally {
              undo();
            }
            Object.assign(c.row, mutantResult(r));
            runs++;
            if (c.row.result === "killed") return;
          }
        };
        let filled: Cand[] = [];
        await runAlone(queue, limit);
        // an engine's mutants that decide nothing (no kill, fewer than the three survivors H4 needs) would leave the
        // verdict weaker than green's own: green's mutator fills in on the changed lines they did not run on
        const got = (k: string) => placed.cands.filter((c) => c.row.result === k).length;
        if (borrowed && !got("killed") && got("survived") < 3 && runs < o.mutants && j.left() >= 3000) {
          const tried = new Set(placed.cands.filter((c) => c.row.result !== undefined).map((c) => c.row.at));
          filled = first(
            mutantsFor(pool, o.mutants, ranker())
              .pick.filter((mu) => !tried.has(`${mu.file}:${mu.line}`))
              .slice(0, o.mutants - runs)
              .map((mu) => ({ row: { at: `${mu.file}:${mu.line}`, op: mu.op, filled: true as const }, swap: mu })),
          );
          placed.cands.push(...filled);
          await runAlone(filled, Infinity);
        }
        // the clean tree has to pass again, or a "kill" above was the check being flaky
        const clean = runs ? await j.exec(target) : null;
        const cleanCls = clean ? classify(clean.rep, clean).cls : null;
        const sane = cleanCls === "pass";
        if (clean && !sane) j.gaps.push(`the clean tree ${cleanCls === "no_tests" ? "ran no tests" : "failed"} after the mutants ran, so the mutation result is not used`);
        // what green ran here goes into the cache before any row takes a result from it
        if (sane) writeMutantMemo(change.root, placed.cands.filter((c) => c.row.result !== undefined).map((c) => [keyOf(c), { result: c.row.result!, by: c.row.by }]));
        let cacheHits = 0;
        for (const c of placed.cands) {
          const m = memo.get(keyOf(c));
          if (!m) continue;
          cacheHits++;
          if (c.row.result === undefined) Object.assign(c.row, { result: m.result, ...(m.by ? { by: m.by } : {}), cached: true as const });
        }
        // an engine's rows stay whether or not green ran them; a built-in pick that never ran says nothing unless the cache does
        const ran = placed.cands.filter((c) => (borrowed && !c.row.filled) || c.row.result !== undefined).map((c) => c.row);
        report.mutate = { engine: placed.engine, eligible: placed.eligible, generated: placed.cands.length, cacheHits, ran, skipped: placed.skipped, sane, ms: Math.round(performance.now() - t) };
        evidence.mutants = mutantEvidence(ran, sane);
        const { killed } = evidence.mutants;
        const said = (["killed", "survived", "unreached", "other"] as const).map((k) => [k, ran.filter((m) => m.reported === k).length] as const).filter(([, n]) => n);
        const own = ran.filter((m) => m.filled).length;
        const engine = borrowed ? ` · ${placed.engine.name}${placed.engine.inferred ? " report" : ""} ${said.map(([k, n]) => `${n} ${k}`).join(", ") || "placed none"}${own ? `, then ${own} of green's own` : ""}` : "";
        ui?.result(`${killed ? `${killed} caught` : "none caught"} of ${runs}${engine}${cacheHits ? ` · ${cacheHits} in the cache` : ""} · ${secs(report.mutate.ms)}`, killed && sane ? undefined : "dim");
      } else if (stepped) ui?.result(`no mutant placed · ${secs(performance.now() - t)}`, "dim");

      // ---- reach: green's own proof that no test reaches the changed lines (H3). A line counts as unreached only when its
      // tripwire stays silent through a full run of the check that passes; no engine's coverage stands in for that.
      const m = evidence.mutants;
      if (!m?.killed && !m?.reached && m?.sane !== false && evidence.reverse?.cls !== "assert") {
        // shortcut: Python lines take no tripwire yet, so a Python change never gets H3; give them one when a Python H3 case needs it
        const wires = [...pool]
          .filter(([f]) => trippable(f))
          .map(([file, { text }]) => ({ file, text, lang: langOf(file) ?? "js", ...tripwireSpots(text, live.filter((l) => l.file === file).map((l) => l.line), langOf(file) ?? "js") }));
        const tripped = wires.flatMap((w) => w.spots.map((s) => `${w.file}:${s.line}`));
        if (tripped.length < 3) {
          if (live.length >= 3) j.gaps.push(`only ${tripped.length} of the ${live.length} changed lines can take a tripwire, so green cannot show whether a test reaches them`);
        } else if (j.left() < 3000) j.gaps.push("the budget ran out before the tripwire run, so whether a test reaches the changed lines is unknown");
        else {
          ui?.step("reach", `${plural(tripped.length, "tripwire")} on changed lines`);
          const t2 = performance.now();
          const marks = path.join(sb.scratch, "tripwires.txt");
          fs.rmSync(marks, { force: true });
          fs.rmSync(`${marks}.d`, { recursive: true, force: true });
          // the control: a passing test of green's own beside the reached test file nearest the change, tripping the mark
          // "control" in the same run; a silent tripwire counts only once the channel is seen working
          const ctl = nearest && adapter.id !== "pytest" ? adapter.canary(nearest, nonce, sb.root, trip(marks, "control", adapter.id === "go" ? "go" : "js")) : null;
          const undo = j.swap(new Map([...wires.filter((w) => w.spots.length).map((w) => [w.file, Buffer.from(plant(w.text, w.file, w.spots, (id) => trip(marks, id, w.lang)))] as const), ...(ctl ? [[ctl.file, Buffer.from(ctl.body)] as const] : [])]));
          let r: Exec;
          try {
            r = await j.exec();
          } finally {
            undo();
          }
          const hit = readMarks(marks);
          const pass = !r.failedStep && !r.timedOut && classify(r.rep, r).cls === "pass";
          const control = hit.has("control");
          const marked = tripped.filter((x) => hit.has(x));
          if (!pass) j.gaps.push("the check failed with green's tripwires in place, so whether a test reaches the changed lines is unknown");
          else if (!control) j.gaps.push("green's control tripwire, in a passing test of its own, did not go off, so the tripwire channel was not seen working and no changed line counts as unreached");
          ui?.result(`${!pass ? "the check failed with them in place" : marked.length ? `${marked.length} went off` : control ? "none went off in a full run" : "none went off, nor did the control"} · ${secs(performance.now() - t2)}`, pass && control && !marked.length ? undefined : "dim");
          // a test that swaps methods on the real fs (the mock-fs way) swallows a mark while the control, in its own file,
          // still lands; control flow it cannot swallow, so every silent line throws once, and only a check that still passes
          // shows that no test runs them
          let confirmed = false;
          if (pass && control && !marked.length) {
            if (j.left() < 3000) j.gaps.push("the budget ran out before the run that throws on the silent changed lines, so whether a test reaches them is unknown");
            else {
              ui?.step("throw", `${plural(tripped.length, "throw")} on the silent lines`);
              const t3 = performance.now();
              const undoThrow = j.swap(new Map(wires.filter((w) => w.spots.length).map((w) => [w.file, Buffer.from(plant(w.text, w.file, w.spots, (id) => throwAt(id, w.lang)))] as const)));
              let r2: Exec;
              try {
                r2 = await j.exec();
              } finally {
                undoThrow();
              }
              confirmed = !r2.failedStep && !r2.timedOut && classify(r2.rep, r2).cls === "pass";
              const said = [...(r2.rep?.files.values() ?? [])].flatMap((f) => [...f.failures.map((x) => x.name + x.msg), f.loadError ?? ""]).join("\n");
              const at = tripped.find((id) => said.includes(`green tripwire [${id}]`));
              if (!confirmed) j.gaps.push(r2.timedOut ? "the run with green's throws on the silent changed lines did not finish, so whether a test reaches them is unknown" : `the check failed with green's throw on ${at ?? "each silent changed line"}, so a test reaches the changed lines although none of their tripwire marks landed`);
              ui?.result(`${confirmed ? `${check.label} still passed` : `${check.label} failed${at ? ` at ${at}` : ""}`} · ${secs(performance.now() - t3)}`, confirmed ? undefined : "dim");
            }
          }
          report.reach = { tripped, marked, refused: live.length - tripped.length, pass, control, confirmed, ms: Math.round(performance.now() - t2) };
          evidence.reach = { tripped: tripped.length, marked: marked.length, pass, control, confirmed };
        }
      }
    }
    return finish(evidence, j);
  } finally {
    sb.dispose();
  }
}

interface Cand {
  row: MutantRow;
  swap: { file: string; a: number; b: number; text: string } | null;
}

interface Placed {
  engine: NonNullable<GreenReport["mutate"]>["engine"];
  eligible: number;
  skipped: Record<string, number>;
  cands: Cand[];
}

/** What green runs alone of an engine's mutants: kills first (one confirmed decides), then the unreached and the survivors; the first mutant of each line before a second on any. */
export function toConfirm<C extends Pick<Cand, "row" | "swap">>(cands: C[]): C[] {
  const order: Array<Reported | undefined> = ["killed", "unreached", "survived"];
  const nth = new Map<string, number>();
  return cands
    .filter((c) => c.swap && order.includes(c.row.reported))
    .map((c) => {
      const k = `${c.row.reported} ${c.row.at}`;
      const n = nth.get(k) ?? 0;
      nth.set(k, n + 1);
      return { c, rank: order.indexOf(c.row.reported), n };
    })
    .sort((x, y) => x.rank - y.rank || x.n - y.n)
    .map((x) => x.c);
}

function mutantResult(r: Exec): { result: string; by?: string } {
  if (r.timedOut) return { result: "timeout" };
  if (r.failedStep) return { result: "killed", by: r.failedStep };
  const c = classify(r.rep, { code: r.code, out: r.out, timedOut: false });
  if (c.cls === "pass") return { result: "survived" };
  if (c.cls === "load" && c.strict) return { result: "load_error" };
  if (c.cls === "no_tests") return { result: "no_tests" };
  return { result: "killed" };
}

export { exitCode };
