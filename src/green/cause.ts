import fs from "node:fs";
import path from "node:path";
import type { Check } from "./check.js";
import type { Proc } from "./proc.js";
import { keyLine } from "./hints.js";
import { GO_VALUE, goTests, splitArgs } from "./runners.js";

export interface Cause {
  /** one line for the step list: what was read, and what it says */
  step: { what: string; result: string } | null;
  /** short sentences under the verdict, each one checkable */
  notes: string[];
  /** runner: the runner reported its resolved configuration; files: config files were read as text; hint: a CI or script hint explains it */
  via: "runner" | "files" | "hint";
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const MARK = "@@efaimo-green@@";
const posix = (p: string) => p.split(path.sep).join("/");
const inside = (dir: string, abs: string) => {
  const r = path.relative(dir, abs);
  return !r.startsWith("..") && !path.isAbsolute(r);
};
const readOr = (abs: string) => {
  try {
    return fs.readFileSync(abs, "utf8");
  } catch {
    return "";
  }
};
/** `file:line` of the first `key:` in a config file, or the file alone */
const where = (root: string, rel: string, key: string, from = 0) => {
  const n = keyLine(readOr(path.join(root, rel)), key, from);
  return n ? `${rel}:${n}` : rel;
};
const subject = (fs_: string[]) => (fs_.length === 1 ? `${fs_[0]} is` : fs_.length === 2 ? `${fs_[0]} and ${fs_[1]} are` : `${fs_.length} files are`);

/** One note per reason, with the files that share it. */
function grouped(reasons: Array<[string, string]>): string[] {
  const by = new Map<string, string[]>();
  for (const [f, r] of reasons) by.set(r, [...(by.get(r) ?? []), f]);
  return [...by].map(([r, fs_]) => `${subject(fs_)} ${r}`);
}

// Run with `node --input-type=module -e` where the check's runner runs, so it loads the vitest the check would. Vitest 4's
// node API (`vitest/node`): parseCLI reads the check's own flags, createVitest resolves the projects without running a
// test, and TestProject.matchesTestGlob answers whether a project collects a file. `--project` is taken out so every
// project is listed, and reported back as `want`.
const VITEST_PROBE = [
  `const { createVitest, parseCLI } = await import("vitest/node")`,
  `const { args, files } = JSON.parse(process.argv[1])`,
  `const { options } = parseCLI(["vitest", ...args])`,
  `const want = options.project ?? null`,
  `delete options.project`,
  `const v = await createVitest("test", { ...options, watch: false, run: true })`,
  `const res = { want: want && [].concat(want), config: v.vite.config.configFile || null, projects: v.projects.map((p) => ({ name: p.name, root: p.config.root, dir: p.config.dir || null, include: p.config.include, exclude: p.config.exclude, config: p.vite.config.configFile || null, has: files.filter((f) => p.matchesTestGlob(f)) })) }`,
  `process.stdout.write("\\n${MARK}" + JSON.stringify(res) + "\\n")`,
  `await v.close()`,
  `process.exit(0)`,
].join("; ");

interface VitestProjects {
  want: string[] | null;
  config: string | null;
  projects: Array<{ name: string; root: string; dir: string | null; include: string[]; exclude: string[]; config: string | null; has: string[] }>;
}

function marked<T>(out: string): T | null {
  const i = out.lastIndexOf(MARK);
  if (i < 0) return null;
  try {
    return JSON.parse(out.slice(i + MARK.length).split("\n")[0]!) as T;
  } catch {
    return null;
  }
}

const globMatch = (p: string, g: string) => {
  try {
    return path.posix.matchesGlob(p, g);
  } catch {
    return false;
  }
};

/** Vitest's own project list: which project's include or exclude leaves each file out, or that no project holds its folder. */
async function vitestFromRunner(root: string, check: Check, missing: string[], ask: Ask): Promise<(Cause & { loaded: string[] }) | null> {
  const dir = check.runnerDir;
  const abs = (f: string) => posix(path.join(root, f));
  const p = await ask(["--input-type=module", "-e", VITEST_PROBE, JSON.stringify({ args: check.runner!.args, files: missing.map(abs) })], path.join(root, dir));
  const res = p.code === 0 ? marked<VitestProjects>(p.out) : null;
  if (!res || !Array.isArray(res.projects)) return null;
  const rel = (x: string) => posix(path.relative(root, x));
  const rootCfg = res.config ? rel(res.config) : null;
  const ws = fs.readdirSync(path.join(root, dir)).find((f) => /^vitest\.workspace\.[cm]?[jt]s(on)?$/.test(f));
  const listedIn = ws ? posix(path.join(dir, ws)) : rootCfg;
  const reasons: Array<[string, string]> = [];
  const folders: string[] = [];
  for (const f of missing) {
    const holder = res.projects.find((x) => x.has.includes(abs(f)));
    if (holder) {
      reasons.push([f, `in project ${holder.name}, and ${check.label} runs only ${res.want?.join(", ") ?? "other projects"}`]);
      continue;
    }
    // the deepest project whose folder holds the file is the one whose globs left it out
    const home = res.projects.filter((x) => inside(x.dir ?? x.root, path.join(root, f))).sort((a, b) => (b.dir ?? b.root).length - (a.dir ?? a.root).length)[0];
    if (!home) {
      folders.push(nearest(root, f, dir || ".", /^package\.json$/)?.replace(/\/package\.json$/, "") ?? path.posix.dirname(f));
      continue;
    }
    const cfg = home.config ? rel(home.config) : rootCfg;
    const fromHome = posix(path.relative(home.dir ?? home.root, path.join(root, f)));
    const ex = home.exclude.find((g) => globMatch(fromHome, g));
    const proj = home.name ? `project ${home.name}` : "the root project";
    const at = cfg ? where(root, cfg, ex ? "exclude" : "include") : "vitest's defaults";
    reasons.push([f, ex ? `excluded by ${ex} in ${proj} (${at})` : `matched by no include of ${proj} (${at}): ${home.include.join(", ")}`]);
  }
  const notes = grouped(reasons);
  const at = listedIn ? where(root, listedIn, "projects") : "vitest's defaults";
  const names = res.projects.map((x) => x.name || "root").sort();
  for (const d of [...new Set(folders)].reverse()) notes.unshift(`${d} is not a project in ${at} (${names.length <= 4 ? `projects: ${names.join(", ")}` : plural(names.length, "project")})`);
  const tops = [...new Set(missing.map((f) => f.slice(dir ? dir.length + 1 : 0).split("/")[0]!))];
  const inTop = res.projects.some((x) => tops.some((t) => inside(path.join(root, dir, t), x.dir ?? x.root)));
  return {
    step: { what: listedIn ?? "vitest", result: `${plural(res.projects.length, "project")}, ${inTop ? "none covers those files" : `none in ${tops.map((t) => t + "/").join(", ")}`}` },
    notes,
    via: "runner",
    loaded: res.projects.flatMap((x) => (x.config ? [rel(x.config)] : [])),
  };
}

interface JestProject {
  rootDir: string;
  roots: string[];
  testMatch: string[];
  testRegex: string[];
  testPathIgnorePatterns: string[];
  displayName?: string | { name: string };
}

/** The config file jest reads: --config, else jest.config.*, else the "jest" key of package.json. Relative to the repository root. */
function jestConfigFile(root: string, dir: string, args: string[]): string | null {
  const i = args.findIndex((a) => a === "-c" || a === "--config" || a.startsWith("--config="));
  const named = i < 0 ? null : args[i]!.startsWith("--config=") ? args[i]!.slice(9) : (args[i + 1] ?? null);
  if (named && !named.trim().startsWith("{")) return posix(path.join(dir, named));
  const own = fs.readdirSync(path.join(root, dir)).sort().find((f) => /^jest\.config\.[cm]?[jt]s(on)?$/.test(f));
  if (own) return posix(path.join(dir, own));
  return /"jest"\s*:/.test(readOr(path.join(root, dir, "package.json"))) ? posix(path.join(dir, "package.json")) : null;
}

/** What `jest --showConfig` resolved, roots and testMatch per project, against each file it never collected. */
async function jestFromRunner(root: string, check: Check, missing: string[], ask: Ask, bin: string): Promise<Cause | null> {
  const dir = check.runnerDir;
  const args = check.runner!.args.filter((a) => !/^--(json|outputFile|watch|watchAll)\b/.test(a));
  const p = await ask([bin, ...args, "--showConfig"], path.join(root, dir));
  if (p.code !== 0) return null;
  let configs: JestProject[];
  try {
    configs = (JSON.parse(p.out.slice(p.out.indexOf("{"), p.out.lastIndexOf("}") + 1)) as { configs: JestProject[] }).configs;
  } catch {
    return null;
  }
  if (!Array.isArray(configs) || !configs.length) return null;
  const main = jestConfigFile(root, dir, check.runner!.args);
  const jestKey = main?.endsWith("package.json") ? (keyLine(readOr(path.join(root, main)), "jest") ?? 1) - 1 : 0;
  const at = (file: string | null, key: string) => (file ? where(root, file, key, file === main ? jestKey : 0) : "jest's defaults");
  const rel = (x: string) => posix(path.relative(root, x)) || ".";
  const nameOf = (c: JestProject) => (typeof c.displayName === "string" ? c.displayName : (c.displayName?.name ?? rel(c.rootDir)));
  const fileOf = (c: JestProject) => {
    if (configs.length === 1) return main;
    const own = readdir(c.rootDir).find((f) => /^jest\.config\.[cm]?[jt]s(on)?$/.test(f));
    return own ? rel(path.join(c.rootDir, own)) : main;
  };
  const reasons: Array<[string, string]> = [];
  for (const f of missing) {
    const a = path.join(root, f);
    const c = configs.find((x) => x.roots.some((r) => inside(r, a)));
    if (!c) {
      reasons.push([
        f,
        configs.length === 1
          ? `outside the jest roots (${configs[0]!.roots.map(rel).join(", ")}) in ${at(main, "roots")}`
          : `outside the roots of every jest project (${configs.map(nameOf).join(", ")}) in ${at(main, "projects")}`,
      ]);
      continue;
    }
    const proj = configs.length === 1 ? "" : ` of project ${nameOf(c)}`;
    const ig = c.testPathIgnorePatterns.find((re) => {
      try {
        return new RegExp(re).test(a);
      } catch {
        return false;
      }
    });
    if (ig) reasons.push([f, `left out by testPathIgnorePatterns ${ig}${proj} in ${at(fileOf(c), "testPathIgnorePatterns")}`]);
    else if (c.testRegex.length) reasons.push([f, `matched by no testRegex${proj} in ${at(fileOf(c), "testRegex")}: ${c.testRegex.join(", ")}`]);
    else reasons.push([f, `matched by no testMatch${proj} in ${at(fileOf(c), "testMatch")}: ${c.testMatch.join(", ")}`]);
  }
  const roots = [...new Set(configs.flatMap((c) => c.roots.map(rel)))];
  return { step: { what: main ?? "jest", result: configs.length === 1 ? `roots ${roots.join(" ")}` : `${plural(configs.length, "project")}, roots ${roots.join(" ")}` }, notes: grouped(reasons), via: "runner" };
}

function readdir(abs: string): string[] {
  try {
    return fs.readdirSync(abs).sort();
  } catch {
    return [];
  }
}

/** Runs node (or `cmd`) with `args` in `cwd`, in the sandbox's environment. */
type Ask = (args: string[], cwd: string, cmd?: string) => Promise<Proc>;

/** Whether a `go test` package pattern, relative to the module's folder or under its module path, names the package folder `pkg` ("" for the module's own). Unsure is yes. */
export function goMatches(pattern: string, pkg: string, module: string | null): boolean {
  let p = pattern.replace(/\\/g, "/");
  if (module && (p === module || p.startsWith(module + "/"))) p = "./" + p.slice(module.length + 1);
  else if (!p.startsWith(".")) return true;
  p = path.posix.normalize(p).replace(/^\.$/, "").replace(/^\.\//, "");
  if (p === "..." || p === "") return p === "..." || pkg === "";
  if (p.endsWith("/...")) {
    const prefix = p.slice(0, -4);
    return prefix === "." || pkg === prefix || pkg.startsWith(prefix + "/");
  }
  return p.includes("...") || p === pkg;
}

/** The nearest file matching `re` above `from`, stopping below `stop`; within a folder, the earlier pattern in `re` wins. */
function nearest(root: string, from: string, stop: string, re: RegExp, prefer: RegExp[] = []): string | null {
  for (let d = path.posix.dirname(from); d !== "." && d !== stop && d !== "/"; d = path.posix.dirname(d)) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(root, d)).filter((x) => re.test(x));
    } catch {
      continue;
    }
    // vitest loads vitest.config before vite.config when a folder has both
    const f = prefer.map((p) => names.find((x) => p.test(x))).find(Boolean) ?? names[0];
    if (f) return `${d}/${f}`;
  }
  return null;
}

/**
 * Why changed test files never ran. Each note is either read off a file (and
 * says which) or confirmed by asking the runner; nothing here is guessed from a
 * path alone.
 */
export async function explainMissing(
  root: string,
  check: Check,
  missing: string[],
  ask: Ask,
  runnerBin: string | null,
): Promise<Cause> {
  const dir = check.runnerDir;
  const at = (p: string) => path.join(root, dir, p);
  const notes: string[] = [];
  let step: Cause["step"] = null;
  let via: Cause["via"] = "files";
  const runner = check.runner!.runner;
  const tops = [...new Set(missing.map((f) => f.slice(dir ? dir.length + 1 : 0).split("/")[0]!))];

  // the script hands the test to workspace packages, and the files are in none of them
  const runDirs = [...new Set(check.steps.flatMap((s) => (s.kind === "runner" ? [s.dir] : [])))];
  if (runDirs.some((d) => d !== check.dir) && missing.every((f) => !runDirs.some((d) => !d || f.startsWith(d + "/")))) {
    const named = runDirs.length <= 3 ? runDirs.join(" and ") : plural(runDirs.length, "package");
    step = { what: check.label, result: `runs ${named} only` };
    notes.push(`${check.label} hands the tests to ${named}, and the changed test files are outside ${runDirs.length === 1 ? "it" : "them"}`);
  }

  if (runner === "vitest") {
    const asked = runnerBin ? await vitestFromRunner(root, check, missing, ask) : null;
    if (asked) {
      if (asked.step) step = asked.step;
      notes.push(...asked.notes);
      via = "runner";
    }
    // when the runner cannot say: the string literals of the workspace file or the root config's test.projects, read as text
    const ws = fs.readdirSync(path.join(root, dir)).find((f) => /^vitest\.workspace\.[cm]?[jt]s(on)?$/.test(f));
    const cfg = fs.readdirSync(path.join(root, dir)).find((f) => /^vit(e|est)\.config\.[cm]?[jt]s$/.test(f));
    const src = ws ?? (cfg && /\bprojects\s*:/.test(fs.readFileSync(at(cfg), "utf8")) ? cfg : undefined);
    if (src && !asked) {
      const text = fs.readFileSync(at(src), "utf8");
      const projects = [...text.matchAll(/["'`]([^"'`\n]+)["'`]/g)]
        .map((m) => m[1]!.replace(/^\.\//, ""))
        .filter((p) => !/^(vitest|vite|node:)/.test(p) && fs.existsSync(at(p.replace(/\/?\*.*$/, "") || ".")));
      const inTop = projects.filter((p) => tops.some((t) => p === t || p.startsWith(t + "/")));
      step = { what: src, result: inTop.length ? `${plural(projects.length, "project")}, none covers those files` : `${plural(projects.length, "project")}, none in ${tops.map((t) => t + "/").join(", ")}` };
      const pkgs = [...new Set(missing.map((f) => nearest(root, f, dir || ".", /^package\.json$/)?.replace(/\/package\.json$/, "") ?? path.posix.dirname(f)))];
      if (!inTop.length) notes.push(`${pkgs.length === 1 ? `${pkgs[0]} is not` : pkgs.length === 2 ? "neither folder is" : "none of these folders is"} a project in ${src}`);
    }
    // a config of their own that the check never loads: ask vitest whether it collects the file from there
    const own = new Map<string, string[]>();
    for (const f of missing) {
      const c = nearest(root, f, dir || ".", /^vit(e|est)\.config\.[cm]?[jt]s$/, [/^vitest\./]);
      if (c) own.set(c, [...(own.get(c) ?? []), f]);
    }
    for (const [c, files] of own) {
      if (!runnerBin) break;
      // a config the runner reported as one of the check's projects is loaded; its include is named above
      if (asked?.loaded.includes(c)) continue;
      const r = await ask([runnerBin, "list", "--filesOnly", "--json", "--root", path.join(root, path.posix.dirname(c))], path.join(root, dir));
      // the whole path, not the file name: a sibling folder can hold a file of the same name
      const listed = r.code === 0 ? r.out.replace(/\\\\/g, "/").toLowerCase() : "";
      if (files.some((f) => listed.includes(posix(path.join(root, f)).replace(/\\/g, "/").toLowerCase()))) notes.push(`${c} is never loaded by ${check.label}`);
    }
  } else if (runner === "pytest") {
    for (const [file, re] of [["pytest.ini", /^\s*testpaths\s*=\s*(.+)$/m], ["pyproject.toml", /^\s*testpaths\s*=\s*\[([^\]]*)\]/m], ["setup.cfg", /^\s*testpaths\s*=\s*(.+)$/m], ["tox.ini", /^\s*testpaths\s*=\s*(.+)$/m]] as const) {
      let text: string;
      try {
        text = fs.readFileSync(at(file), "utf8");
      } catch {
        continue;
      }
      const m = re.exec(text);
      if (!m) continue;
      const paths = m[1]!.split(/[\s,]+/).map((p) => p.replace(/["']/g, "")).filter(Boolean);
      step = { what: file, result: `testpaths ${paths.join(" ")}` };
      if (missing.every((f) => !paths.some((p) => f.slice(dir ? dir.length + 1 : 0).startsWith(p.replace(/\/$/, "") + "/")))) {
        notes.push(`${missing.length === 1 ? "it is" : "they are"} outside the testpaths in ${file}`);
      }
      break;
    }
  } else if (runner === "go") {
    const args = check.runner!.args;
    const cut = args.findIndex((a) => a === "-args" || a === "--args");
    const { flags, positionals } = splitArgs(cut < 0 ? args : args.slice(0, cut), GO_VALUE);
    const pats = positionals.length ? positionals : ["."];
    const module = /^module\s+"?([^\s"]+)/m.exec(readOr(at("go.mod")))?.[1] ?? null;
    // the build tags decide which files a package has, so the listing gets the check's
    const tags = flags.flatMap((f, i) => (/^--?tags=/.test(f) ? [f] : /^--?tags$/.test(f) && flags[i + 1] ? [f, flags[i + 1]!] : []));
    const reasons: Array<[string, string]> = [];
    const rel = (pkg: string) => (pkg ? `./${pkg}` : ".");
    const listed = new Map<string, Set<string> | null>();
    for (const f of missing) {
      const own = nearest(root, f, dir || ".", /^go\.mod$/);
      if (own) {
        reasons.push([f, `in the module ${path.posix.dirname(own)} (${own} is its own go.mod), which ${check.label} never enters`]);
        continue;
      }
      const pkg = path.posix.dirname(path.posix.relative(dir, f)).replace(/^\.$/, "");
      if (!pats.some((p) => goMatches(p, pkg, module))) {
        reasons.push([f, `in ${rel(pkg)}, a package none of ${pats.join(" ")} names`]);
        continue;
      }
      const skip = pkg.split("/").find((s) => s === "testdata" || s === "vendor" || /^[._]/.test(s));
      if (skip && pats.every((p) => p === "./..." || p.endsWith("/..."))) {
        reasons.push([f, `under ${skip}, a folder go test skips when it expands ...`]);
        continue;
      }
      // go itself lists the tests the package has with the check's tags; the file's tests missing there were left out
      if (!listed.has(pkg)) {
        const p = await ask(["test", "-list", ".", ...tags, rel(pkg)], path.join(root, dir), "go");
        listed.set(pkg, p.code === 0 ? new Set(p.out.split("\n").map((l) => l.trim())) : null);
      }
      const names = listed.get(pkg);
      const text = readOr(path.join(root, f));
      const decl = goTests(text).tops;
      if (!names || !decl.length || decl.some((n) => names.has(n))) continue;
      const tag = /^\/\/go:build\s+(.+)$/m.exec(text)?.[1]?.trim();
      reasons.push([f, `left out of ${rel(pkg)} by go test -list .${tag ? `, by its build constraint //go:build ${tag}` : ""}`]);
      via = "runner";
    }
    if (listed.size) {
      const sets = [...listed.values()];
      const n = sets.reduce((k, s) => k + [...(s ?? [])].filter((x) => /^(Test|Example|Fuzz)/.test(x)).length, 0);
      step = { what: `go test -list . ${[...listed.keys()].map(rel).join(" ")}`, result: sets.every(Boolean) ? `${plural(n, "test")} listed` : "go could not list them" };
    }
    notes.push(...grouped(reasons));
  } else if (runner === "node" || runner === "jest") {
    const positionals = check.runner!.args.filter((a) => !a.startsWith("-") && a !== "--test");
    if (positionals.length) {
      step = { what: check.label, result: `reads ${positionals.join(" ")} only` };
      notes.push(`${check.label} names ${positionals.join(" ")}, and the changed test files are not in it`);
    }
    const asked = runner === "jest" && runnerBin ? await jestFromRunner(root, check, missing, ask, runnerBin) : null;
    if (asked) {
      step = asked.step;
      notes.push(...asked.notes);
      via = "runner";
    }
    if (runner === "jest" && !asked) {
      // when the runner cannot say: roots from package.json "jest" or jest.config.json, read as text; a jest.config.js is code and is not evaluated
      for (const [file, pick] of [["package.json", (j: any) => j?.jest?.roots], ["jest.config.json", (j: any) => j?.roots]] as const) {
        let roots: unknown;
        try {
          roots = pick(JSON.parse(fs.readFileSync(at(file), "utf8")));
        } catch {
          continue;
        }
        if (!Array.isArray(roots) || !roots.every((r) => typeof r === "string")) continue;
        const rels = (roots as string[]).map((r) => r.replace(/^<rootDir>\/?/, "").replace(/^\.\//, "").replace(/\/$/, ""));
        step = { what: file, result: `roots ${rels.map((r) => r || ".").join(" ")}` };
        const inRoots = (f: string) => rels.some((r) => !r || f.slice(dir ? dir.length + 1 : 0).startsWith(r + "/"));
        if (missing.every((f) => !inRoots(f))) notes.push(`${missing.length === 1 ? "it is" : "they are"} outside the jest roots in ${file}`);
        break;
      }
    }
    if (runner === "jest") {
      for (const f of missing) {
        const c = nearest(root, f, dir || ".", /^jest\.config\.[cm]?[jt]s(on)?$/);
        if (c && !notes.some((n) => n.startsWith(c))) notes.push(`${c} is never loaded by ${check.label}`);
      }
    }
  }
  return { step, notes, via };
}
