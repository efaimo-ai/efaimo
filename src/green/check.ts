import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { git } from "./change.js";
import { GreenError } from "./proc.js";

export type RunnerId = "vitest" | "jest" | "node" | "pytest" | "go";

export interface RunnerStep {
  runner: RunnerId;
  args: string[];
  /** variables the script sets in front of the runner (`NODE_ENV=test vitest`) */
  env: Record<string, string>;
  /** the interpreter the script names, for pytest (`python -m pytest`) */
  exe?: string;
}

/** A step of the check, with the package directory it runs in (posix, relative to the repository root). */
export type Step = { kind: "shell"; text: string; must: boolean; dir: string } | { kind: "runner"; step: RunnerStep; dir: string };

/** The check: the command a green is claimed for, resolved down to the runner it ends in. */
export interface Check {
  /** what a person would type: `npm test`, or the --cmd text */
  label: string;
  /** the script text that defines it */
  script: string;
  /** the package directory it is run from, posix, relative to the repository root */
  dir: string;
  /** the directory the runner runs in: `dir`, or the workspace package a script hands the test to */
  runnerDir: string;
  /** every segment up to the last runner, in order; a shell step that must pass is one joined by && */
  steps: Step[];
  /** the runner the check reaches; null when it reaches none this tool reads */
  runner: RunnerStep | null;
  /** the check joins its segments with ||, ;, a pipe or a background &, so its exit code can differ from its runners' */
  wrapped: boolean;
  /** the whole command as a shell runs it, scripts expanded */
  asWritten: string;
  pm: "npm" | "pnpm" | "yarn" | "bun";
  /** the package.json scripts the check goes through, outermost first */
  scripts: ScriptRef[];
}

export interface ScriptRef {
  /** the package directory, posix, relative to the repository root */
  dir: string;
  name: string;
}

interface Seg {
  text: string;
  /** the package directory the segment runs in */
  dir?: string;
  /** the operator that joins this segment to the next */
  op: string | null;
}

/** Splits a command line at its top-level operators, outside quotes. Redirections stay in their segment. */
export function splitScript(script: string): Seg[] {
  const segs: Seg[] = [];
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    if (q) {
      cur += c;
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    const two = script.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segs.push({ text: cur.trim(), op: two });
      cur = "";
      i++;
      continue;
    }
    // `2>&1` and `&>` are redirections, not a background &
    const redirect = c === "&" && (script[i - 1] === ">" || script[i + 1] === ">");
    if ((c === "|" || c === ";" || c === "&") && !redirect) {
      segs.push({ text: cur.trim(), op: c });
      cur = "";
      continue;
    }
    cur += c;
  }
  segs.push({ text: cur.trim(), op: null });
  return segs.filter((s, i) => s.text || i === 0);
}

/** Splits one segment into words, removing quotes, and drops redirections, which never change an exit code. */
export function words(seg: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const m of seg.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]!);
  const kept: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const w = out[i]!;
    if (/^\d?>>?$|^<$|^&>$/.test(w)) {
      i++;
      continue;
    }
    if (/^\d?>>?.|^<.|^&>./.test(w)) continue;
    kept.push(w);
  }
  return kept;
}

const PM = new Set(["npm", "pnpm", "yarn", "bun"]);

export function detectRunner(ws: string[]): RunnerStep | null {
  const env: Record<string, string> = {};
  let w = [...ws];
  for (;;) {
    const head = w[0];
    if (head === undefined) return null;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      const i = head.indexOf("=");
      env[head.slice(0, i)] = head.slice(i + 1);
      w = w.slice(1);
    } else if (head === "cross-env" || head === "npx" || head === "bunx" || head === "dotenv") {
      w = w.slice(1);
      if (w[0] === "--") w = w.slice(1);
    } else if ((head === "pnpm" || head === "npm" || head === "yarn") && (w[1] === "exec" || w[1] === "dlx")) {
      w = w.slice(2);
      if (w[0] === "--") w = w.slice(1);
    } else if ((head === "uv" || head === "poetry" || head === "pipenv" || head === "hatch") && w[1] === "run") {
      w = w.slice(2);
    } else break;
  }
  const [cmd, ...rest] = w as [string, ...string[]];
  const bin = cmd.replace(/\.(cmd|exe)$/i, "").split(/[\\/]/).pop()!;
  if (bin === "vitest") return { runner: "vitest", args: rest, env };
  if (bin === "jest") return { runner: "jest", args: rest, env };
  if (bin === "node" && rest.includes("--test")) return { runner: "node", args: rest, env };
  if (bin === "pytest" || bin === "py.test") return { runner: "pytest", args: rest, env };
  if (bin === "go" && rest[0] === "test") return { runner: "go", args: rest.slice(1), env };
  if (/^(python[0-9.]*|py)$/.test(bin)) {
    const m = rest.indexOf("-m");
    if (m >= 0 && rest[m + 1] === "pytest") return { runner: "pytest", args: rest.slice(m + 2), env, exe: cmd };
  }
  return null;
}

interface Pkg {
  name?: string;
  scripts?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

function readPkg(dir: string): Pkg | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Pkg;
  } catch {
    return null;
  }
}

function pmOf(root: string): Check["pm"] {
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(root, "bun.lock")) || fs.existsSync(path.join(root, "bun.lockb"))) return "bun";
  return "npm";
}

/** The workspace packages of the repository: directories matched by package.json "workspaces" or pnpm-workspace.yaml. */
function workspaceDirs(root: string): string[] {
  const top = readPkg(root);
  let globs: string[] = Array.isArray(top?.workspaces) ? top!.workspaces : (top?.workspaces?.packages ?? []);
  if (!globs.length) {
    try {
      // shortcut: reads the `packages:` list of pnpm-workspace.yaml line by line, not as full YAML
      const y = fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
      const block = /^packages:\s*\n((?:[ \t]+-.*\n?|[ \t]*#.*\n?|\s*\n)*)/m.exec(y)?.[1] ?? "";
      globs = [...block.matchAll(/^[ \t]+-\s*["']?([^"'\s#]+)/gm)].map((m) => m[1]!);
    } catch {
      /* no pnpm workspace */
    }
  }
  const out = new Set<string>();
  const sub = (d: string) => {
    try {
      return fs.readdirSync(path.join(root, d), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith(".")).map((e) => path.posix.join(d, e.name));
    } catch {
      return [];
    }
  };
  for (const g of globs) {
    if (g.startsWith("!")) continue;
    const clean = g.replace(/^\.\//, "").replace(/\/$/, "");
    let dirs: string[];
    if (clean.endsWith("/**")) {
      dirs = [];
      const walk = (d: string, depth: number) => {
        for (const c of sub(d)) {
          dirs.push(c);
          if (depth < 3) walk(c, depth + 1);
        }
      };
      walk(clean.slice(0, -3), 0);
    } else if (clean.endsWith("/*")) dirs = sub(clean.slice(0, -2));
    else dirs = [clean];
    for (const d of dirs) if (fs.existsSync(path.join(root, d, "package.json"))) out.add(d);
  }
  for (const g of globs) if (g.startsWith("!")) out.delete(g.slice(1).replace(/^\.\//, "").replace(/\/$/, ""));
  return [...out].sort();
}

interface PmCall {
  name: string;
  extra: string[];
  /** where the script runs: the current package, chosen workspace packages, or every workspace package */
  where: { kind: "here"; dir: string } | { kind: "pick"; sel: string[] } | { kind: "all" };
  pm: string;
}

/** Reads `npm run x -w a`, `pnpm --filter a x`, `pnpm -r x`, `yarn workspace a x` and their plain forms. */
export function pmCall(w: string[], dir: string): PmCall | null {
  const pm = w[0]!;
  if (!PM.has(pm)) return null;
  if (pm === "yarn" && w[1] === "workspaces") return null;
  const sel: string[] = [];
  let all = false;
  let here = dir;
  let name: string | null = null;
  const extra: string[] = [];
  let i = 1;
  if (pm === "yarn" && w[1] === "workspace" && w[2]) {
    sel.push(w[2]);
    i = 3;
  }
  // pnpm's -w is --workspace-root; npm's is --workspace
  const valueFlags = pm === "pnpm" ? new Set(["--filter", "-F", "-C", "--dir"]) : new Set(["-w", "--workspace", "--prefix", "-C", "--cwd"]);
  for (; i < w.length; i++) {
    const x = w[i]!;
    if (x === "--") {
      extra.push(...w.slice(i + 1));
      break;
    }
    // npm parses flags anywhere as its own and passes only positionals (and what follows --); the others pass everything after the name
    if (name !== null && (pm !== "npm" || !x.startsWith("-"))) {
      extra.push(x);
      continue;
    }
    const eq = /^(--[a-z-]+)=(.*)$/.exec(x);
    const flag = eq ? eq[1]! : x;
    if (valueFlags.has(flag)) {
      const v = eq ? eq[2]! : w[++i];
      if (v === undefined) return null;
      if (flag === "--filter" || flag === "-F" || flag === "-w" || flag === "--workspace") sel.push(v);
      else here = path.posix.normalize(path.posix.join(dir, v.replace(/\\/g, "/"))).replace(/^\.$/, "");
    } else if (x === "-ws" || x === "--workspaces" || (pm === "pnpm" && (x === "-r" || x === "--recursive"))) all = true;
    else if (pm === "pnpm" && (x === "-w" || x === "--workspace-root")) here = "";
    else if (x.startsWith("-")) continue;
    else if ((x === "run" || x === "run-script") && name === null && extra.length === 0) continue;
    else name = x === "t" && pm === "npm" ? "test" : x;
  }
  if (!name) return null;
  return { name, extra, pm, where: all && !sel.length ? { kind: "all" } : sel.length ? { kind: "pick", sel } : { kind: "here", dir: here } };
}

/** Workspace packages a selector names: a package name (with * globs), a path, or pnpm's {path}. */
function pick(root: string, sel: string): string[] {
  const dirs = workspaceDirs(root);
  const asPath = sel.replace(/^\{(.*)\}$/, "$1").replace(/^\.\//, "").replace(/\/$/, "");
  if (dirs.includes(asPath)) return [asPath];
  const re = new RegExp("^" + sel.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, "\\$&")).join(".*") + "$");
  return dirs.filter((d) => re.test(readPkg(path.join(root, d))?.name ?? ""));
}

/** The packages whose script a call runs, with their scripts; null when no package is chosen or a chosen one lacks the script. */
export function scriptTargets(root: string, call: PmCall): Array<{ dir: string; scripts: Record<string, string> }> | null {
  const scriptsAt = (d: string) => readPkg(path.join(root, d))?.scripts;
  const has = (d: string) => scriptsAt(d)?.[call.name] !== undefined;
  let dirs: string[] | null;
  if (call.where.kind === "here") dirs = has(call.where.dir) ? [call.where.dir] : null;
  else if (call.where.kind === "all") dirs = workspaceDirs(root).filter(has);
  else {
    const picked = [...new Set(call.where.sel.flatMap((x) => pick(root, x)))];
    dirs = picked.length && picked.every(has) ? picked : null;
  }
  return dirs?.length ? dirs.map((dir) => ({ dir, scripts: scriptsAt(dir)! })) : null;
}

/**
 * Inlines `npm run x`, `pnpm x` and friends with the scripts they name, so a
 * check written as `npm run build && npm run unit` is seen down to its runner,
 * including a script that hands the test to workspace packages.
 */
function expand(script: string, root: string, dir: string, depth: number, seen: Set<string>, trail: ScriptRef[]): Seg[] {
  const out: Seg[] = [];
  for (const seg of splitScript(script)) {
    const call = pmCall(words(seg.text), dir);
    let targets = call && depth < 6 ? scriptTargets(root, call) : null;
    // a script that names itself (or a cycle) is left as written
    if (targets?.some((t) => seen.has(`${t.dir}:${call!.name}`))) targets = null;
    if (!call || !targets) {
      out.push({ ...seg, dir });
      continue;
    }
    const parts: Seg[] = [];
    for (const { dir: d, scripts } of targets) {
      // npm runs pre<name> and post<name> around any script it runs; pnpm and yarn do not by default
      const names = (call.pm === "npm" ? [`pre${call.name}`, call.name, `post${call.name}`] : [call.name]).filter((n) => scripts[n]);
      const text = names.map((n) => scripts[n]).join(" && ");
      const at = trail.length;
      const inner = expand(text, root, d, depth + 1, new Set([...seen, `${d}:${call.name}`]), trail);
      trail.splice(at, 0, ...names.map((name) => ({ dir: d, name })));
      if (call.extra.length) inner[inner.length - 1]!.text += " " + call.extra.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(" ");
      inner[inner.length - 1]!.op = "&&";
      parts.push(...inner);
    }
    parts[parts.length - 1]!.op = seg.op;
    out.push(...parts);
  }
  return out;
}

function fromSegs(segs: Seg[], base: Omit<Check, "steps" | "runner" | "runnerDir" | "wrapped" | "asWritten" | "scripts">, scripts: ScriptRef[]): Check {
  const at = (s: Seg) => (s.dir && s.dir !== base.dir ? `(in ${s.dir}) ` : "");
  const asWritten = segs.map((s) => at(s) + s.text + (s.op ? ` ${s.op} ` : "")).join("");
  const found = segs.map((s) => detectRunner(words(s.text)));
  let last = -1;
  found.forEach((r, i) => {
    if (r) last = i;
  });
  if (last < 0) return { ...base, steps: [], runner: null, runnerDir: base.dir, wrapped: false, asWritten, scripts };
  const steps: Step[] = segs
    .slice(0, last + 1)
    .map((s, i) => (found[i] ? { kind: "runner", step: found[i]!, dir: s.dir ?? base.dir } : { kind: "shell", text: s.text, must: s.op === "&&", dir: s.dir ?? base.dir }));
  const ids = new Set(found.flatMap((r) => (r ? [r.runner] : [])));
  if (ids.size > 1) throw new GreenError(`this check runs ${[...ids].join(" and ")}; pass --cmd with the part to judge`);
  return { ...base, steps, runner: found[last]!, runnerDir: segs[last]!.dir ?? base.dir, wrapped: segs.some((s) => s.op !== null && s.op !== "&&"), asWritten, scripts };
}

const PYTEST_CONFIG: Array<[string, RegExp]> = [
  ["pytest.ini", /\[pytest\]/],
  ["pyproject.toml", /\[tool\.pytest/],
  ["setup.cfg", /\[tool:pytest\]/],
  ["tox.ini", /\[pytest\]/],
];

/** A check whose text is a command line, found somewhere other than package.json (a Makefile recipe, a CI step, a default). */
function commandCheck(root: string, dir: string, pm: Check["pm"], label: string, text: string): Check | null {
  const trail: ScriptRef[] = [];
  const check = fromSegs(expand(text, root, dir, 0, new Set(), trail), { label, script: text, dir, pm }, trail);
  return check.runner ? check : null;
}

/**
 * The recipe of a Makefile's `test` target, one line per command, with the Makefile's own simple variables put in.
 * shortcut: prerequisites, make functions and target-specific variables are not read, so a recipe that needs one is
 * left for the next source (a CI step, then `go test ./...`); read them when such a Makefile shows up
 */
export function makeTest(text: string): string | null {
  const src = text.replace(/\\\r?\n/g, " ");
  const vars = new Map<string, string>();
  for (const m of src.matchAll(/^([A-Za-z_][\w.]*)\s*(?::{1,3}=|\?=|=)\s*(.*)$/gm)) if (!vars.has(m[1]!)) vars.set(m[1]!, m[2]!.trim());
  const block = /^test\s*:(?!=)[^\n]*\n((?:\t[^\n]*(?:\n|$))*)/m.exec(src)?.[1];
  if (!block) return null;
  const put = (s: string, depth = 0): string => (depth > 5 ? s : s.replace(/\$[({]([A-Za-z_][\w.]*)[)}]/g, (all, k: string) => (vars.has(k) ? put(vars.get(k)!, depth + 1) : all)));
  const lines = block
    .split("\n")
    .map((l) => ({ ignore: /^\t[@+\s]*-/.test(l), text: put(l.replace(/^\t[@+\-\s]*/, "").trim()).replace(/\$\$/g, "$") }))
    .filter((l) => l.text && !l.text.startsWith("#"));
  if (!lines.length || lines.some((l) => /\$[({]/.test(l.text))) return null;
  // make stops at the first command that fails, as && does, unless the line starts with "-", which ignores its failure
  return lines.map((l, i) => l.text + (i < lines.length - 1 ? (l.ignore ? " ; " : " && ") : "")).join("");
}

/** The first `go test` in a workflow step that runs in `dir`, as the step writes it; null when none does. */
function ciGoTest(root: string, dir: string): string | null {
  let files: string[] = [];
  try {
    files = fs.readdirSync(path.join(root, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch {
    return null;
  }
  const norm = (d: unknown) => (typeof d === "string" ? path.posix.normalize(d.replace(/\\/g, "/")).replace(/^\.\/?|\/$/g, "") : "");
  for (const f of files) {
    let doc: Record<string, unknown> | null;
    try {
      doc = parseYaml(fs.readFileSync(path.join(root, ".github", "workflows", f), "utf8")) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    const jobs = doc?.jobs;
    if (!jobs || typeof jobs !== "object") continue;
    const wfDir = (doc?.defaults as { run?: { "working-directory"?: unknown } } | undefined)?.run?.["working-directory"];
    for (const job of Object.values(jobs as Record<string, { steps?: unknown; defaults?: { run?: { "working-directory"?: unknown } } }>)) {
      for (const step of Array.isArray(job?.steps) ? (job.steps as Array<Record<string, unknown>>) : []) {
        if (typeof step?.run !== "string") continue;
        if (norm(step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? wfDir) !== dir) continue;
        for (const line of step.run.replace(/\\\r?\n/g, " ").split("\n")) {
          // an expression (`${{ matrix.pkg }}`) is filled in by Actions, so the line is not the command that ran
          const seg = splitScript(line).find((s) => !/\$\{\{/.test(s.text) && detectRunner(words(s.text))?.runner === "go");
          if (seg) return seg.text;
        }
      }
    }
  }
  return null;
}

/** A Go module's check: the Makefile's `test` recipe, else the first `go test` step in CI, else `go test ./...` when the module has test files. */
function goCheck(root: string, dir: string, pm: Check["pm"]): Check | null {
  if (!fs.existsSync(path.join(root, dir, "go.mod"))) return null;
  for (const name of ["GNUmakefile", "makefile", "Makefile"]) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(root, dir, name), "utf8");
    } catch {
      continue;
    }
    const recipe = makeTest(text);
    const check = recipe ? commandCheck(root, dir, pm, "make test", recipe) : null;
    if (check?.runner?.runner === "go") return check;
    break;
  }
  const ci = ciGoTest(root, dir);
  if (ci) return commandCheck(root, dir, pm, ci, ci);
  const tests = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", dir ? `${dir}/*_test.go` : "*_test.go"]);
  return tests ? commandCheck(root, dir, pm, "go test ./...", "go test ./...") : null;
}

/** Finds the check for a directory of the judged tree: --cmd, else the package's test script, else pytest, else go test. */
export function resolveCheck(root: string, rel: string, cmd: string | undefined): Check {
  const pm = pmOf(root);
  // the package that owns `rel`: the nearest directory at or above it with a package.json, a pytest config or a go.mod, or rel itself
  let dir = rel;
  for (let d = rel; ; d = path.posix.dirname(d)) {
    const here = d === "." ? "" : d;
    if (readPkg(path.join(root, here)) || [...PYTEST_CONFIG.map(([f]) => f), "go.mod"].some((f) => fs.existsSync(path.join(root, here, f)))) {
      dir = here;
      break;
    }
    if (here === "") break;
  }
  const pkg = readPkg(path.join(root, dir));
  if (cmd !== undefined) {
    const trail: ScriptRef[] = [];
    return fromSegs(expand(cmd, root, dir, 0, new Set(), trail), { label: cmd, script: cmd, dir, pm }, trail);
  }
  const script = pkg?.scripts?.test;
  if (script !== undefined) {
    const trail: ScriptRef[] = [];
    const check = fromSegs(expand(`${pm} test`, root, dir, 0, new Set(), trail), { label: `${pm} test`, script, dir, pm }, trail);
    if (!check.runner && /no test specified/.test(script)) throw new GreenError(`${dir || "the root"} package.json has npm's placeholder test script; pass --cmd`);
    return check;
  }
  const py = PYTEST_CONFIG.find(([f, re]) => {
    try {
      return re.test(fs.readFileSync(path.join(root, dir, f), "utf8"));
    } catch {
      return false;
    }
  });
  if (py || fs.existsSync(path.join(root, dir, "conftest.py"))) {
    const runner: RunnerStep = { runner: "pytest", args: [], env: {} };
    return { label: "pytest", script: "pytest", dir, runnerDir: dir, steps: [{ kind: "runner", step: runner, dir }], runner, wrapped: false, asWritten: "pytest", pm, scripts: [] };
  }
  const go = goCheck(root, dir, pm);
  if (go) return go;
  throw new GreenError(`no test check found in ${dir || "the repository root"}: no test script in package.json, no pytest configuration and no go.mod with test files. Pass --cmd "<the command CI runs>"`);
}
