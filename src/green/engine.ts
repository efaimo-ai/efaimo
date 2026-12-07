/**
 * Borrowed mutation engines. StrykerJS runs inside green's sandbox when the
 * judged tree has it installed, and a mutation-testing-report-schema report made
 * elsewhere (StrykerJS, Stryker.NET, Stryker4s, PIT through a converter) is read
 * as it is. Either way an engine only proposes: a result counts once green has
 * run that mutant alone with the real check (green.ts), so no engine's shortcut
 * decides a verdict.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GreenError, runProc } from "./proc.js";
import type { LiveLine } from "./mutate.js";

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
  files: Map<string, { source: string | null; mutants: Array<{ op: string; status: string; start: Pos; end: Pos | null; replacement: string | null; covered: boolean }> }>;
  /** per-test coverage was on, and no test ran any mutated line: every survivor was reached by nothing */
  uncovered: boolean;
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
    uncovered: false,
  };
  for (const [name, f] of Object.entries(files as Record<string, { source?: unknown; mutants?: unknown }>)) {
    if (!Array.isArray(f?.mutants)) continue;
    const mutants = [];
    for (const m of f.mutants as Array<Record<string, unknown>>) {
      const loc = m?.location as { start?: unknown; end?: unknown } | undefined;
      if (typeof m?.status !== "string" || !isPos(loc?.start)) continue;
      mutants.push({ op: typeof m.mutatorName === "string" ? m.mutatorName : "?", status: m.status, start: loc.start, end: isPos(loc.end) ? loc.end : null, replacement: typeof m.replacement === "string" ? m.replacement : null, covered: Array.isArray(m.coveredBy) });
    }
    out.files.set(name, { source: typeof f.source === "string" ? f.source : null, mutants });
  }
  // Stryker makes its coverage table the first time a test runs a mutated line. When no test runs any, the report has no
  // coverage at all and every test ran against every mutant, so under per-test coverage those survivors were never reached.
  const cfg = (json as { config?: { coverageAnalysis?: unknown; testRunner?: unknown } }).config;
  const all = [...out.files.values()].flatMap((x) => x.mutants);
  out.uncovered =
    (cfg?.coverageAnalysis === "perTest" || cfg?.coverageAnalysis === "all") &&
    cfg.testRunner !== "command" &&
    all.some((m) => m.status === "Survived") &&
    all.every((m) => !m.covered && !["Killed", "Timeout", "NoCoverage"].includes(m.status));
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
 * in the report differs from the judged tree is left out whole (`stale`): its
 * line numbers belong to other code.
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
    if (f.source !== null && lf(f.source) !== lf(text)) {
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
      mutants.push({ file, line: m.start.line, op: m.op, reported: rep.uncovered && m.status === "Survived" ? "unreached" : mapStatus(m.status), swap });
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
    fs.rmSync(path.join(cwd, ".stryker-tmp"), { recursive: true, force: true, maxRetries: 3 });
  }
}
