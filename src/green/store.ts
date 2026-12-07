import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "./change.js";
import type { GreenReport } from "./green.js";

/**
 * What green remembers about a repository, in the user's cache folder under an
 * id of the repository's git directory, so every worktree of it shares one store
 * and the checkout itself is never written (test/green.zoo.test.ts holds it byte
 * for byte, .git included):
 *
 *   <store>/cache/<key>.json  a whole report, for the same tree, check, engine and settings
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
 * resting on green's tripwires (`reach`).
 */
const REPORT_SHAPE = 4;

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
      for (const { f } of aged.slice(0, all.length - KEEP)) fs.rmSync(path.join(cache, f), { force: true });
    }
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
