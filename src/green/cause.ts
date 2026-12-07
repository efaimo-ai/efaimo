import fs from "node:fs";
import path from "node:path";
import type { Check } from "./check.js";
import type { Proc } from "./proc.js";

export interface Cause {
  /** one line for the step list: what was read, and what it says */
  step: { what: string; result: string } | null;
  /** short sentences under the verdict, each one checkable */
  notes: string[];
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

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
  ask: (args: string[], cwd: string) => Promise<Proc>,
  runnerBin: string | null,
): Promise<Cause> {
  const dir = check.runnerDir;
  const at = (p: string) => path.join(root, dir, p);
  const notes: string[] = [];
  let step: Cause["step"] = null;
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
    // shortcut: reads the string literals of the workspace file (or the root config's test.projects); a project list built in code is not read
    const ws = fs.readdirSync(path.join(root, dir)).find((f) => /^vitest\.workspace\.[cm]?[jt]s(on)?$/.test(f));
    const cfg = fs.readdirSync(path.join(root, dir)).find((f) => /^vit(e|est)\.config\.[cm]?[jt]s$/.test(f));
    const src = ws ?? (cfg && /\bprojects\s*:/.test(fs.readFileSync(at(cfg), "utf8")) ? cfg : undefined);
    if (src) {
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
      const r = await ask([runnerBin, "list", "--filesOnly", "--json", "--root", path.join(root, path.posix.dirname(c))], path.join(root, dir));
      const listed = r.code === 0 ? r.out : "";
      if (files.some((f) => listed.includes(path.posix.basename(f)))) notes.push(`${c} is never loaded by ${check.label}`);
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
  } else if (runner === "node" || runner === "jest") {
    const positionals = check.runner!.args.filter((a) => !a.startsWith("-") && a !== "--test");
    if (positionals.length) {
      step = { what: check.label, result: `reads ${positionals.join(" ")} only` };
      notes.push(`${check.label} names ${positionals.join(" ")}, and the changed test files are not in it`);
    }
    if (runner === "jest") {
      // shortcut: reads roots from package.json "jest" or jest.config.json; a jest.config.js is code and is not evaluated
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
        const inside = (f: string) => rels.some((r) => !r || f.slice(dir ? dir.length + 1 : 0).startsWith(r + "/"));
        if (missing.every((f) => !inside(f))) notes.push(`${missing.length === 1 ? "it is" : "they are"} outside the jest roots in ${file}`);
        break;
      }
      for (const f of missing) {
        const c = nearest(root, f, dir || ".", /^jest\.config\.[cm]?[jt]s(on)?$/);
        if (c && !notes.some((n) => n.startsWith(c))) notes.push(`${c} is never loaded by ${check.label}`);
      }
    }
  }
  return { step, notes };
}
