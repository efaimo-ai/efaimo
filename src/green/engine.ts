/**
 * Borrowed mutation engines. StrykerJS and mutmut run inside green's sandbox when
 * the judged tree has them installed, and a mutation-testing-report-schema report
 * made elsewhere (StrykerJS, Stryker.NET, Stryker4s, PIT through a converter) is
 * read as it is. Either way an engine only proposes: a result counts once green
 * has run that mutant alone with the real check (green.ts), so no engine's
 * shortcut decides a verdict.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { removeSync } from "../util/remove.js";
import { GreenError, runProc } from "./proc.js";
import { outline, type Header, type LiveLine } from "./mutate.js";

export type Reported = "killed" | "survived" | "unreached" | "other" | "skipped";

/** The schema's statuses as green counts them. A timeout is a kill, as Stryker counts it. */
export function mapStatus(status: string): Reported {
  switch (status) {
    case "Killed":
    case "Timeout":
      return "killed";
    case "Survived":
      return "survived";
    case "NoCoverage":
      return "unreached";
    case "Ignored":
    case "Pending":
      return "skipped";
    default:
      return "other"; // CompileError, RuntimeError, and whatever a later schema adds
  }
}

interface Pos {
  line: number;
  column: number;
}

export interface MutationReport {
  framework: { name: string; version: string | null };
  /** `covered`: the engine names a test that ran the mutant, a claim that its line is reached */
  files: Map<string, { source: string | null; mutants: Array<{ op: string; status: string; start: Pos; end: Pos | null; replacement: string | null; covered: boolean }> }>;
}

const isPos = (p: unknown): p is Pos => !!p && Number.isInteger((p as Pos).line) && Number.isInteger((p as Pos).column) && (p as Pos).line >= 1 && (p as Pos).column >= 1;

/** A mutation-testing-report-schema JSON, checked at the door: `from` names it in the error when it is not one. */
export function parseReport(json: unknown, from: string): MutationReport {
  const files = (json as { files?: unknown } | null)?.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new GreenError(`${from} is not a mutation-testing-report-schema report (no "files" object)`);
  const fw = (json as { framework?: { name?: unknown; version?: unknown } }).framework;
  const out: MutationReport = {
    framework: { name: typeof fw?.name === "string" && fw.name ? fw.name : "a mutation report", version: typeof fw?.version === "string" ? fw.version : null },
    files: new Map(),
  };
  for (const [name, f] of Object.entries(files as Record<string, { source?: unknown; mutants?: unknown }>)) {
    if (!Array.isArray(f?.mutants)) continue;
    const mutants = [];
    for (const m of f.mutants as Array<Record<string, unknown>>) {
      const loc = m?.location as { start?: unknown; end?: unknown } | undefined;
      if (typeof m?.status !== "string" || !isPos(loc?.start)) continue;
      mutants.push({ op: typeof m.mutatorName === "string" ? m.mutatorName : "?", status: m.status, start: loc.start, end: isPos(loc.end) ? loc.end : null, replacement: typeof m.replacement === "string" ? m.replacement : null, covered: Array.isArray(m.coveredBy) && m.coveredBy.length > 0 });
    }
    out.files.set(name, { source: typeof f.source === "string" ? f.source : null, mutants });
  }
  return out;
}

/** Reads `--mutation-report <file>`. */
export function loadReport(file: string): { report: MutationReport; raw: string } {
  let raw: string;
  let json: unknown;
  try {
    raw = fs.readFileSync(file, "utf8");
    json = JSON.parse(raw);
  } catch (e) {
    throw new GreenError(`cannot read the mutation report ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { report: parseReport(json, file), raw };
}

export interface Proposed {
  file: string;
  line: number;
  op: string;
  reported: Reported;
  /** the engine names a test that ran it */
  covered: boolean;
  /** what makes this mutant: [a, b) of the file's text becomes `text`. null when the report does not say. */
  swap: { file: string; a: number; b: number; text: string } | null;
}

/** The changed file a report's file name means: under `prefix` (where the engine ran), else the one changed file it ends with. */
function inChange(name: string, changed: string[], prefix: string): string | null {
  const k = name.replace(/\\/g, "/").replace(/^\.\//, "");
  const exact = path.posix.join(prefix, k);
  if (changed.includes(exact)) return exact;
  // shortcut: a suffix match, since a report made elsewhere has paths from a root we cannot see; two changed files with the same tail are left out
  const hits = changed.filter((p) => p.endsWith("/" + k) || k.endsWith("/" + p));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * The report's mutants that start on a line the change added. A file whose copy
 * in the report differs from the judged tree, or that has no copy to compare, is
 * left out whole (`stale`): its line numbers may belong to other code.
 */
export function onChangedLines(rep: MutationReport, added: Map<string, number[]>, read: (p: string) => string | null, prefix = ""): { mutants: Proposed[]; stale: string[] } {
  const changed = [...added.keys()];
  const mutants: Proposed[] = [];
  const stale: string[] = [];
  for (const [name, f] of rep.files) {
    const file = inChange(name, changed, prefix);
    if (!file || !f.mutants.length) continue;
    const text = read(file);
    if (text === null) continue;
    const lf = (s: string) => s.replace(/\r\n/g, "\n");
    if (f.source === null || lf(f.source) !== lf(text)) {
      stale.push(file);
      continue;
    }
    const lines = new Set(added.get(file));
    const starts = [0];
    for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
    // both line and column start at one in the schema; the end column is one past the last character
    const off = (p: Pos) => (starts[p.line - 1] === undefined ? null : starts[p.line - 1]! + p.column - 1);
    for (const m of f.mutants) {
      if (!lines.has(m.start.line)) continue;
      const a = off(m.start);
      const b = m.end ? off(m.end) : null;
      const swap = m.replacement !== null && a !== null && b !== null && a <= b && b <= text.length && text.slice(a, b) !== m.replacement ? { file, a, b, text: m.replacement } : null;
      mutants.push({ file, line: m.start.line, op: m.op, reported: mapStatus(m.status), covered: m.covered, swap });
    }
  }
  return { mutants, stale };
}

/** `file:start-end` for each run of consecutive lines, as paths from `dir`; files outside `dir` are left out. */
export function strykerRanges(lines: Array<Pick<LiveLine, "file" | "line">>, dir: string): string[] {
  const by = new Map<string, number[]>();
  for (const l of lines) {
    const rel = path.posix.relative(dir, l.file);
    if (rel.startsWith("..")) continue;
    by.set(rel, [...(by.get(rel) ?? []), l.line]);
  }
  const out: string[] = [];
  for (const [f, ls] of by) {
    const s = [...new Set(ls)].sort((x, y) => x - y);
    // shortcut: the path goes in as a glob, so a file named with [ ] * ? would need escaping; none is escaped yet
    for (let i = 0; i < s.length; ) {
      let k = i;
      while (k + 1 < s.length && s[k + 1] === s[k]! + 1) k++;
      out.push(`${f}:${s[i]}-${s[k]}`);
      i = k + 1;
    }
  }
  return out;
}

export interface StrykerAt {
  bin: string;
  version: string;
  /** the nearest config at or above the check's runner folder, from the root */
  config: string | null;
}

const CONFIGS = ["", "."].flatMap((p) => [".conf", ".config"].flatMap((s) => ["json", "js", "mjs", "cjs"].map((e) => `${p}stryker${s}.${e}`)));

/** StrykerJS as the judged tree has it: the nearest install of @stryker-mutator/core at or above `dir`. Never installs anything. */
export function findStryker(root: string, dir: string): StrykerAt | null {
  let core: { bin: string; version: string } | null = null;
  let config: string | null = null;
  for (let d = dir === "." ? "" : dir; ; d = path.posix.dirname(d) === "." ? "" : path.posix.dirname(d)) {
    if (!core) {
      try {
        const home = path.join(root, d, "node_modules", "@stryker-mutator", "core");
        const pkg = JSON.parse(fs.readFileSync(path.join(home, "package.json"), "utf8"));
        const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.stryker;
        if (typeof bin === "string" && typeof pkg.version === "string") core = { bin: path.join(home, bin), version: pkg.version };
      } catch {
        /* not installed here */
      }
    }
    config ??= CONFIGS.map((n) => path.posix.join(d, n)).find((p) => fs.existsSync(path.join(root, p))) ?? null;
    if (!d || d === "/") break;
  }
  return core && { ...core, config };
}

/**
 * Runs StrykerJS on the given line ranges in `dir` of the sandbox. The repository's
 * own config picks the test runner when it has one, else Stryker's command runner
 * runs the judged check. Bail is off (it changes scores), incremental is off, at
 * most two workers, the JSON reporter only, and `timeoutMs` kills the whole tree.
 */
export async function runStryker(
  s: StrykerAt,
  o: { root: string; dir: string; check: string; ranges: string[]; scratch: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ json: unknown } | { failed: string }> {
  const out = path.join(o.scratch, "stryker-report.json");
  const conf = path.join(o.scratch, "stryker.green.mjs");
  const own = s.config && path.join(o.root, s.config);
  const base = !own
    ? JSON.stringify({ testRunner: "command", commandRunner: { command: o.check }, coverageAnalysis: "off" })
    : own.endsWith(".json")
      ? `JSON.parse((await import("node:fs")).readFileSync(${JSON.stringify(own)}, "utf8"))`
      : `(await import(${JSON.stringify(pathToFileURL(own).href)})).default`;
  const over = { mutate: o.ranges, reporters: ["json"], jsonReporter: { fileName: out }, disableBail: true, incremental: false, tempDirName: ".stryker-tmp" };
  // vitest's `related` and jest's findRelatedTests choose tests by import graph, a shortcut that can call a reached line unreached
  const runners = `...(base.testRunner === "vitest" ? { vitest: { ...base.vitest, related: false } } : {}), ...(base.testRunner === "jest" ? { jest: { ...base.jest, enableFindRelatedTests: false } } : {})`;
  fs.writeFileSync(conf, `const base = ${base};\nexport default { ...base, ...${JSON.stringify(over)}, ${runners}, concurrency: Math.max(1, Math.min(2, typeof base.concurrency === "number" ? base.concurrency : 2)) };\n`);
  const cwd = path.join(o.root, o.dir);
  try {
    const p = await runProc(process.execPath, [s.bin, "run", conf], { cwd, env: o.env, timeoutMs: o.timeoutMs });
    if (p.timedOut) return { failed: "timeout" };
    try {
      return { json: JSON.parse(fs.readFileSync(out, "utf8")) };
    } catch {
      // Stryker's own ERROR line says why; else the last line that mentions an error
      const lines = p.out.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n");
      const err = lines.find((l) => /\bERROR\b/.test(l))?.replace(/^.*?\bERROR\s+\S+\s+/, "") ?? lines.filter((l) => /error/i.test(l)).at(-1) ?? lines.at(-1) ?? "";
      return { failed: `exit ${p.code}, no report${err.trim() ? `: ${err.trim().slice(0, 160)}` : ""}` };
    }
  } finally {
    // a killed run leaves its copies of the tests behind, and the check would collect them
    removeSync(path.join(cwd, ".stryker-tmp"), { recursive: true, maxRetries: 3 });
  }
}

/** mutmut's exit codes for a mutant (mutmut/stats.py) as green counts them. A timeout is a kill, as in the schema. */
export function mapMutmut(code: unknown): Reported {
  switch (code) {
    case 1:
    case 3:
    case 24:
    case -24:
    case 36:
    case 152:
    case 255:
      return "killed";
    case 0:
      return "survived";
    case 5:
    case 33:
      return "unreached"; // no test ran its function
    case null:
    case undefined:
    case 34:
      return "skipped"; // not checked, or skipped
    default:
      return "other"; // caught by a type check, suspicious, a segfault, interrupted
  }
}

export interface MutmutAt {
  py: string;
  version: string;
  /** where mutmut runs, from the root: the nearest folder at or above the check's runner folder whose pyproject.toml or setup.cfg configures it, else the runner folder */
  dir: string;
}

/** 3.9 is the first mutmut that records where each mutant is in the source (`source_span_by_key`) and runs on Windows. */
export const mutmutReadable = (version: string) => {
  const [major = 0, minor = 0] = version.split(".").map((n) => parseInt(n, 10));
  return major > 3 || (major === 3 && minor >= 9);
};

/** mutmut as the interpreter the check runs pytest with has it. Never installs anything. */
export function findMutmut(root: string, dir: string, py: string, env: NodeJS.ProcessEnv, cwd: string): MutmutAt | null {
  // the installed metadata, read from green's own folder: nothing in the judged tree is imported
  const r = spawnSync(py, ["-c", "from importlib.metadata import version; print(version('mutmut'))"], { cwd, env, encoding: "utf8", windowsHide: true });
  const version = r.status === 0 ? r.stdout.trim() : "";
  if (!version) return null;
  const says = (d: string, file: string, re: RegExp) => {
    try {
      return re.test(fs.readFileSync(path.join(root, d, file), "utf8"));
    } catch {
      return false;
    }
  };
  for (let d = dir === "." ? "" : dir; ; d = path.posix.dirname(d) === "." ? "" : path.posix.dirname(d)) {
    if (says(d, "pyproject.toml", /^\s*\[tool\.mutmut\]/m) || says(d, "setup.cfg", /^\s*\[mutmut\]/m)) return { py, version, dir: d };
    if (!d || d === "/") break;
  }
  return { py, version, dir };
}

const PY_DEF = /^(?:async\s+)?def\s+([\p{L}_][\p{L}\p{N}_]*)/u;

/**
 * The name mutmut gives the function a Python line is in: `x_f` for a top-level function, `xǁCǁm` for a method of a
 * top-level class, null where mutmut mutates nothing (module level, a class body, a nested class).
 */
export function mutmutName(text: string, line: number): string | null {
  const d = mutmutDef(text, line);
  return d && !decorated(text, d.def) ? d.name : null;
}

function mutmutDef(text: string, line: number): { name: string; def: Header } | null {
  const [top, next] = outline(text, line, "py");
  if (!top || top.indent) return null;
  const f = PY_DEF.exec(top.text)?.[1];
  if (f) return { name: `x_${f}`, def: top };
  const c = /^class\s+([\p{L}_][\p{L}\p{N}_]*)/u.exec(top.text)?.[1];
  const m = next && PY_DEF.exec(next.text.trimStart())?.[1];
  return c && m ? { name: `xǁ${c}ǁ${m}`, def: next! } : null;
}

/** mutmut 3.10 leaves a decorated function alone, unless its one decorator is a bare @staticmethod or @classmethod. */
function decorated(text: string, def: Header): boolean {
  const lines = text.split("\n");
  const found: string[] = [];
  for (let i = def.line - 2; i >= 0; i--) {
    const t = lines[i]!.replace(/\r$/, "");
    const s = t.trimStart();
    if (!s) break;
    // a decorator's arguments written over several lines
    if (t.length - s.length > def.indent || /^[)\]}]/.test(s)) continue;
    if (!s.startsWith("@")) break;
    found.push(s.trim());
  }
  return found.length > 0 && !(found.length === 1 && /^@(staticmethod|classmethod)\s*(#.*)?$/.test(found[0]!));
}

/** True when the Python line is in a function mutmut would name, and mutmut leaves that function alone for its decorator. */
export function mutmutDecorated(text: string, line: number): boolean {
  const d = mutmutDef(text, line);
  return !!d && decorated(text, d.def);
}

/** The module part of a mutmut key for a file, as paths from where mutmut runs (mutmut's get_mutant_name). */
export function mutmutModule(rel: string): string {
  return rel.replace(/\.py$/, "").split("/").join(".").replace(/^src\./, "").replace(/\.__init__$/, "");
}

export interface MutmutFile {
  meta: unknown;
  spans: unknown;
  mutated: string;
}

/**
 * Runs mutmut on the given mutant name patterns in `m.dir` of the sandbox and reads back, for each of `files` it
 * mutated, the results (`.meta`), the line index (`.spans`) and the mutated copy. Its `mutants` folder goes
 * afterwards, or the check would collect the copies of the tests in it.
 * shortcut: reads `mutants/`, mutmut's default; a `mutants_dir` set in its config reads as no results, so green's own
 * mutator places the mutants. Read the setting when a repository that sets it needs mutmut here.
 */
export async function runMutmut(
  m: MutmutAt,
  o: { root: string; patterns: string[]; files: string[]; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ files: Map<string, MutmutFile> } | { failed: string }> {
  const cwd = path.join(o.root, m.dir);
  const out = path.join(cwd, "mutants");
  try {
    // the console script's entry point, so its worker processes import mutmut.__main__ under its own name
    const p = await runProc(m.py, ["-c", "import sys; from mutmut.__main__ import cli; sys.exit(cli())", "run", ...o.patterns], { cwd, env: o.env, timeoutMs: o.timeoutMs });
    if (p.timedOut) return { failed: "timeout" };
    if (p.code !== 0) {
      const lines = p.out.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n");
      const err = lines.filter((l) => /error|failed/i.test(l)).at(-1) ?? lines.at(-1) ?? "";
      return { failed: `exit ${p.code}${err.trim() ? `: ${err.trim().slice(0, 160)}` : ""}` };
    }
    const files = new Map<string, MutmutFile>();
    for (const f of o.files) {
      const at = path.join(out, ...path.posix.relative(m.dir, f).split("/"));
      try {
        files.set(f, { meta: JSON.parse(fs.readFileSync(at + ".meta", "utf8")), spans: JSON.parse(fs.readFileSync(at + ".spans", "utf8")), mutated: fs.readFileSync(at, "utf8") });
      } catch {
        /* mutmut did not mutate this file: outside its source_paths, or nothing in it to mutate */
      }
    }
    return { files };
  } finally {
    removeSync(out, { recursive: true, maxRetries: 3 });
  }
}

/**
 * mutmut's mutants of one file that start on a changed line. mutmut writes each mutant as a whole copy of its
 * function; the swap green applies is the source span mutmut records for it (`source_span_by_key`: line from one,
 * column from zero in code points, end exclusive) with the text the mutant's copy has where the original copy has
 * that span. A span that does not hold the whole difference between the two copies, or holds it at more than one
 * place, gives no swap, and green leaves that mutant out.
 */
export function mutmutProposed(file: string, text: string, got: MutmutFile, lines: number[]): Proposed[] {
  const meta = got.meta as { exit_code_by_key?: Record<string, unknown>; source_span_by_key?: Record<string, unknown> } | null;
  const index = (got.spans as { version?: unknown; spans?: Record<string, unknown> } | null)?.spans;
  if (!meta?.exit_code_by_key || !meta.source_span_by_key || !index) return [];
  const copy = got.mutated.replace(/\r\n/g, "\n").split("\n");
  const fn = (name: string) => {
    const s = index[name];
    return Array.isArray(s) && Number.isInteger(s[0]) && Number.isInteger(s[1]) ? copy.slice((s[0] as number) - 1, s[1] as number).join("\n").replace(name, "\0") : null;
  };
  const starts = [0];
  for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
  const off = (line: number, col: number) => {
    const a = starts[line - 1];
    if (a === undefined) return null;
    const row = text.slice(a, starts[line] ?? text.length);
    return a + [...row].slice(0, col).join("").length;
  };
  const want = new Set(lines);
  const out: Proposed[] = [];
  for (const [key, code] of Object.entries(meta.exit_code_by_key)) {
    const span = meta.source_span_by_key[key];
    if (!Array.isArray(span) || span.length !== 4 || !span.every(Number.isInteger) || !want.has(span[0])) continue;
    const name = key.slice(key.lastIndexOf(".") + 1);
    const orig = fn(name.slice(0, name.indexOf("__mutmut_")) + "__mutmut_orig");
    const mutant = fn(name);
    const a = off(span[0], span[1]);
    const b = off(span[2], span[3]);
    let swap: Proposed["swap"] = null;
    let op = "mutmut";
    if (orig !== null && mutant !== null && a !== null && b !== null && a <= b) {
      const was = text.slice(a, b);
      const t = was.replace(/\r\n/g, "\n");
      let p = 0;
      while (p < orig.length && p < mutant.length && orig[p] === mutant[p]) p++;
      let s = 0;
      while (s < orig.length - p && s < mutant.length - p && orig[orig.length - 1 - s] === mutant[mutant.length - 1 - s]) s++;
      const at: number[] = [];
      for (let k = orig.indexOf(t); k !== -1 && t; k = orig.indexOf(t, k + 1)) if (k <= p && k + t.length >= orig.length - s) at.push(k);
      if (at.length === 1 && orig !== mutant) {
        const k = at[0]!;
        const now = mutant.slice(k, k + t.length + mutant.length - orig.length);
        const short = (x: string) => x.trim().replace(/\s+/g, " ").slice(0, 30) || "nothing";
        swap = { file, a, b, text: was.includes("\r\n") ? now.replace(/\n/g, "\r\n") : now };
        op = `${short(t)} -> ${short(now)}`;
      }
    }
    const reported = mapMutmut(code);
    // mutmut runs a mutant only with the tests that called its function, so a survivor's function was reached
    out.push({ file, line: span[0], op, reported, covered: reported === "survived", swap });
  }
  return out;
}
