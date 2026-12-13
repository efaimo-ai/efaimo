import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeSync } from "../util/remove.js";
import { git } from "./change.js";
import type { GreenReport } from "./green.js";
import { blockAt, langOf } from "./mutate.js";

/**
 * What green remembers about a repository, in the user's cache folder under an
 * id of the repository's git directory, so every worktree of it shares one store
 * and green never writes the checkout itself (test/green.zoo.test.ts holds it,
 * .git included):
 *
 *   <store>/cache/<key>.json  a whole report, for the same tree, check, engine and settings
 *   <store>/mutants.json      green's own result for each mutant it ran alone, by mutantKey
 *   <store>/verdicts.jsonl    one row per verdict, by tree id (the plugin's Stop hook reads it)
 *   <store>/witness.jsonl     one row per test run an agent harness saw (the plugin's hooks write it)
 *
 * The plugin's hooks find the same folder (plugin/hooks/lib.mjs). All of it is
 * best effort: a store that cannot be written costs the cache, never a verdict.
 */
export function storeDir(root: string): string | null {
  try {
    const common = fs.realpathSync.native(path.resolve(root, git(root, ["rev-parse", "--git-common-dir"]).trim()));
    const id = createHash("sha256").update(process.platform === "win32" ? common.toLowerCase() : common).digest("hex").slice(0, 16);
    return path.join(storeHome(), id);
  } catch {
    return null;
  }
}

/** EFAIMO_GREEN_STORE when set (tests, CI caches), else the platform's per-user cache folder. */
export function storeHome(): string {
  const env = process.env;
  if (env.EFAIMO_GREEN_STORE) return env.EFAIMO_GREEN_STORE;
  const home = os.homedir();
  const base =
    process.platform === "win32"
      ? (env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"))
      : process.platform === "darwin"
        ? path.join(home, "Library", "Caches")
        : (env.XDG_CACHE_HOME ?? path.join(home, ".cache"));
  return path.join(base, "efaimo", "green");
}

/**
 * Bump when a stored report would read differently today. 2: the grade words became solid, hollow, unproven
 * (2026-12-07). 3: two branches each took 3 the same day, one for hints and a cause that says how it was found,
 * one for mutants that name their engine, where only those green ran alone count. 4: both together, and H3
 * resting on green's tripwires (`reach`). 5: mutant rows can come from the per-mutant cache (`cached`), and the
 * mutation probe counts what it generated and its cache hits.
 */
const REPORT_SHAPE = 5;

/**
 * The replay id names what decides a verdict; the key adds what bounds how far the probes get, and `mutation`
 * what else can place the mutants: the StrykerJS version installed and the hash of a given report.
 */
export function cacheKey(replay: string, o: { engine: string; budgetMs: number; mutants: number; network: boolean; mutation?: unknown }): string {
  const input = [REPORT_SHAPE, replay, o.engine, o.budgetMs, o.mutants, o.network, o.mutation ?? null, process.platform, process.versions.node];
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/**
 * A verdict is kept only when running again would reach it again: not when the
 * check timed out, ran out of budget or moved between two runs of the same tree,
 * and never when green could not judge.
 */
export function cacheable(r: GreenReport): boolean {
  if (r.verdict.status === "unjudged" || r.run?.timedOut) return false;
  return !r.gaps.some((g) => /budget|flaky/.test(g));
}

export function readCache(root: string, key: string): { report: GreenReport; at: string } | null {
  const dir = storeDir(root);
  if (!dir) return null;
  try {
    const f = path.join(dir, "cache", key + ".json");
    const report = JSON.parse(fs.readFileSync(f, "utf8")) as GreenReport;
    if (report.schema !== "efaimo.green/0" || report.replay === undefined) return null;
    return { report, at: fs.statSync(f).mtime.toISOString() };
  } catch {
    return null;
  }
}

const KEEP = 200;

export function writeCache(root: string, key: string, report: GreenReport): void {
  const dir = storeDir(root);
  if (!dir) return;
  try {
    const cache = path.join(dir, "cache");
    fs.mkdirSync(cache, { recursive: true });
    const tmp = path.join(cache, `${key}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(report));
    fs.renameSync(tmp, path.join(cache, key + ".json"));
    // shortcut: keeps the newest KEEP reports by mtime; a shared cache across machines would need real eviction
    const all = fs.readdirSync(cache).filter((f) => f.endsWith(".json"));
    if (all.length > KEEP) {
      const aged = all.map((f) => ({ f, t: fs.statSync(path.join(cache, f)).mtimeMs })).sort((a, b) => a.t - b.t);
      for (const { f } of aged.slice(0, all.length - KEEP)) removeSync(path.join(cache, f));
    }
  } catch {
    /* best effort */
  }
}

/** Bump when a mutant's result would read differently today. */
const MUTANT_SHAPE = 1;

/** The lockfiles a mutant's key reads, at the root and in the check's runner folder. */
export const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "uv.lock", "poetry.lock", "Pipfile.lock", "pdm.lock", "go.mod", "go.sum"];

/** The lockfiles in `dirs` of the judged tree at `root`, posix paths: the names above, and the pinned requirements files (requirements*.txt) there. */
export function lockPaths(root: string, dirs: string[]): string[] {
  return [...new Set(dirs)].flatMap((d) => {
    let reqs: string[] = [];
    try {
      reqs = fs.readdirSync(path.join(root, d)).filter((n) => /^requirements.*\.txt$/.test(n)).sort();
    } catch {
      /* no such folder */
    }
    return [...LOCKFILES, ...reqs].map((f) => path.posix.join(d, f));
  });
}

/** One hash for files of the judged tree, by path and content; a missing file counts as missing. */
export function filesDigest(paths: string[], read: (p: string) => Buffer | null): string {
  const h = createHash("sha256");
  for (const p of [...new Set(paths)].sort()) h.update(p + "\0").update(read(p) ?? "\0missing").update("\0");
  return h.digest("hex");
}

/**
 * A mutant's key in the per-mutant cache: the code it sits in (blockAt: its function, else its line's block), where
 * in that code the swap goes and what it puts there, and what bounds a run of it besides that code: the test files
 * that ran and the lockfiles (both by content), the check, its runner and the runner's version. Not the rest of the
 * tree: a function it calls may have changed since, so a cached result says what green saw then and decides nothing
 * now (green.ts).
 */
export function mutantKey(
  m: { file: string; text: string; a: number; b: number; swap: string },
  ctx: { tests: string; locks: string; check: string; runner: string | null; version: string | null },
): string {
  const blk = blockAt(m.text, m.a, langOf(m.file) ?? "js");
  const input = [MUTANT_SHAPE, m.file, m.text.slice(blk.a, Math.max(blk.b, m.b)), m.a - blk.a, m.b - m.a, m.swap, ctx.tests, ctx.locks, ctx.check, ctx.runner, ctx.version, process.platform, process.versions.node];
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export interface MutantMemo {
  result: string;
  by?: string;
  at: string;
}

const MEMO_KEEP = 5000;

export function readMutantMemo(root: string): Map<string, MutantMemo> {
  const dir = storeDir(root);
  try {
    const j = dir ? JSON.parse(fs.readFileSync(path.join(dir, "mutants.json"), "utf8")) : null;
    if (j?.v === 1 && j.rows && typeof j.rows === "object") return new Map(Object.entries(j.rows as Record<string, MutantMemo>).filter(([, m]) => typeof m?.result === "string"));
  } catch {
    /* none yet, or a torn file */
  }
  return new Map();
}

/** Adds green's own results, newest last. */
export function writeMutantMemo(root: string, fresh: Array<[string, { result: string; by?: string }]>): void {
  const dir = storeDir(root);
  if (!dir || !fresh.length) return;
  try {
    const all = readMutantMemo(root);
    const at = new Date().toISOString();
    for (const [k, v] of fresh) {
      all.delete(k);
      all.set(k, { result: v.result, ...(v.by ? { by: v.by } : {}), at });
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `mutants.${process.pid}.tmp`);
    // shortcut: keeps the newest MEMO_KEEP, and two runs at once keep the later writer's rows; fine for a cache that only orders
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, rows: Object.fromEntries([...all].slice(-MEMO_KEEP)) }));
    fs.renameSync(tmp, path.join(dir, "mutants.json"));
  } catch {
    /* best effort */
  }
}

export interface VerdictRow {
  v: 1;
  at: string;
  tree: string;
  base: string;
  status: string;
  code: string | null;
  rule: string | null;
  reason: string;
  replay: string;
}

export function appendVerdict(root: string, r: GreenReport): void {
  const dir = storeDir(root);
  if (!dir) return;
  const row: VerdictRow = {
    v: 1,
    at: new Date().toISOString(),
    tree: r.change.tree,
    base: r.change.base,
    status: r.verdict.status,
    code: r.verdict.code,
    rule: r.verdict.rule,
    reason: r.verdict.reason,
    replay: r.replay,
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "verdicts.jsonl"), JSON.stringify(row) + "\n");
  } catch {
    /* best effort */
  }
}

export interface WitnessRow {
  v: 1;
  at: string;
  session: string;
  tool: string;
  cmd: string;
  dir: string;
  tree: string;
  ok: boolean;
  exit: number | null;
  /** a later command decided the exit status the harness saw (a pipe without pipefail, `;`, `||`), so ok says little */
  masked?: boolean;
}

export type Witness = { runs: number; ok: number; failed: number; masked: number; last: { at: string; cmd: string; ok: boolean } | null };

/**
 * The runs an agent harness saw on exactly this tree. null when no hook has ever
 * written here, which is a different fact from a hook that saw no run.
 */
export function witnessFor(root: string, tree: string): Witness | null {
  const dir = storeDir(root);
  if (!dir) return null;
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, "witness.jsonl"), "utf8");
  } catch {
    return null;
  }
  const rows: WitnessRow[] = [];
  for (const line of text.split("\n")) {
    try {
      const w = JSON.parse(line) as WitnessRow;
      if (w && w.v === 1 && w.tree === tree) rows.push(w);
    } catch {
      /* a torn or foreign line */
    }
  }
  const last = rows.at(-1);
  return {
    runs: rows.length,
    ok: rows.filter((w) => w.ok).length,
    failed: rows.filter((w) => !w.ok).length,
    masked: rows.filter((w) => w.masked === true).length,
    last: last ? { at: last.at, cmd: last.cmd, ok: last.ok } : null,
  };
}
