import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GreenError } from "./proc.js";

export function git(cwd: string, args: string[], input?: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 << 20, windowsHide: true, input });
  if (r.error) throw new GreenError(`git is not available: ${r.error.message}`);
  if (r.status !== 0) throw new GreenError(`git ${args.join(" ")}: ${(r.stderr || "").trim().split("\n")[0]}`);
  return r.stdout;
}

export function gitBytes(cwd: string, args: string[]): Buffer | null {
  const r = spawnSync("git", args, { cwd, maxBuffer: 256 << 20, windowsHide: true });
  return r.status === 0 ? r.stdout : null;
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args).trim();
  } catch {
    return null;
  }
}

const nul = (s: string) => s.split("\0").filter(Boolean);

export type Kind = "test" | "support" | "config" | "source" | "other";

export interface ChangedFile {
  path: string;
  status: "A" | "M" | "D";
  kind: Kind;
}

const CONFIG =
  /^(package\.json|pnpm-workspace\.yaml|go\.(mod|sum|work|work\.sum)|tsconfig(\..+)?\.json|pyproject\.toml|setup\.cfg|setup\.py|pytest\.ini|tox\.ini|conftest\.py|\.babelrc|.+\.config\.[cm]?[jt]s|vitest\.workspace\..+|jest\.config\..+)$/;

/** What a changed path is, by its name alone. Test files are what the five runners collect by default. */
export function kindOf(p: string): Kind {
  const base = p.slice(p.lastIndexOf("/") + 1);
  if (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(base) ||
    /^test_.+\.py$/.test(base) ||
    /.+_test\.py$/.test(base) ||
    // go test never builds a package under testdata, so a _test.go there is a fixture
    (/.+_test\.go$/.test(base) && !/(^|\/)testdata\//.test(p)) ||
    /(^|\/)__tests__\/.+\.[cm]?[jt]sx?$/.test(p)
  ) {
    return "test";
  }
  if (base === "conftest.py" || /(^|\/)(test|tests|__tests__|__snapshots__|__mocks__|fixtures|__fixtures__|testdata)\//.test(p)) return "support";
  if (CONFIG.test(base)) return "config";
  if (/\.d\.[cm]?ts$/.test(base)) return "other";
  if (/\.([cm]?[jt]sx?|py|go)$/.test(base)) return "source";
  return "other";
}

/**
 * Runner configuration: it decides which tests are collected, so reverse-apply
 * keeps the change's copy, the way it keeps the change's tests. Reverting it
 * would ask whether the tests are collected on the base, not whether they pass.
 */
export function isHarness(p: string): boolean {
  return /^(vitest\.(workspace|config)|vite\.config|jest\.config|pytest\.ini|tox\.ini)\b/.test(p.slice(p.lastIndexOf("/") + 1));
}

export interface Change {
  root: string;
  /** the commit the change is measured from */
  base: string;
  /** the commit the judged tree starts from */
  headCommit: string;
  /** true when the judged tree is the working tree and it differs from headCommit */
  dirty: boolean;
  /** what to copy from the working tree over headCommit, and what to delete, so the sandbox is the judged tree */
  overlay: { copy: string[]; remove: string[] };
  files: ChangedFile[];
  /**
   * Paths git lists as repositories of their own: an untracked folder with its own .git (an agent's worktree, a clone;
   * it ends in /) and a submodule the change adds, moves to another commit or removes. This checkout tracks no file
   * inside them, so they are in neither the overlay nor the files, and a file the last commit tracked under one is in
   * overlay.remove whatever the folder holds.
   */
  nested: string[];
  /** how the base was chosen, printed so a surprising range explains itself */
  baseWhy: string;
}

/**
 * `git diff --raw`: each changed path with its status letter, and whether either side is a submodule's commit (mode 160000).
 * shortcut: a path that turned from a file into a submodule or back counts as the submodule, so the judged tree keeps the head commit's side of it; split the two sides when a change does that
 */
function rawDiff(root: string, range: string[]): { path: string; status: string; link: boolean; linkNow: boolean }[] {
  const parts = nul(git(root, ["diff", "--raw", "--no-renames", "-z", ...range]));
  const out: { path: string; status: string; link: boolean; linkNow: boolean }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [was, now, , , status] = parts[i]!.split(" ");
    out.push({ path: parts[i + 1]!, status: status ?? "M", link: was === ":160000" || now === "160000", linkNow: now === "160000" });
  }
  return out;
}

function defaultBranch(root: string): string | null {
  const sym = tryGit(root, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  if (sym) return sym;
  for (const b of ["origin/main", "origin/master", "main", "master"]) if (tryGit(root, ["rev-parse", "-q", "--verify", b + "^{commit}"])) return b;
  return null;
}

export function resolveChange(cwd: string, opts: { base?: string; head?: string }): Change {
  const root = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) throw new GreenError(`${cwd} is not inside a git repository; green judges a change, so it needs one`);
  const rootAbs = path.resolve(root);
  const headCommit = tryGit(rootAbs, ["rev-parse", "-q", "--verify", (opts.head ?? "HEAD") + "^{commit}"]);
  if (!headCommit) throw new GreenError(opts.head ? `--head ${opts.head} is not a commit` : "this repository has no commits yet");

  // git lists an untracked nested repository as one entry ending in /, and a submodule as a changed path with mode
  // 160000: each a folder, not a file to copy, hash or classify
  const untracked = opts.head ? [] : nul(git(rootAbs, ["ls-files", "-z", "--others", "--exclude-standard"]));
  const nested = new Set(untracked.filter((p) => p.endsWith("/")));
  const loose = untracked.filter((p) => !p.endsWith("/"));
  const overlay = { copy: [] as string[], remove: [] as string[] };
  if (!opts.head) {
    const diff = rawDiff(rootAbs, ["HEAD"]);
    // A folder that is a repository of its own in the working tree. A path the last commit tracked under one has left
    // the index, so git reports it deleted while a file of that name may sit in the folder: the judged tree deletes it,
    // as a commit of this checkout would, and never copies it out of the folder.
    const walls = [...nested, ...diff.filter((d) => d.linkNow).map((d) => d.path + "/")];
    for (const d of diff) {
      if (d.link) nested.add(d.path);
      else (!walls.some((w) => d.path.startsWith(w)) && fs.existsSync(path.join(rootAbs, d.path)) ? overlay.copy : overlay.remove).push(d.path);
    }
    overlay.copy.push(...loose);
  }
  const dirty = overlay.copy.length + overlay.remove.length > 0;

  let base: string;
  let baseWhy: string;
  if (opts.base) {
    const b = tryGit(rootAbs, ["rev-parse", "-q", "--verify", opts.base + "^{commit}"]);
    if (!b) throw new GreenError(`--base ${opts.base} is not a commit`);
    base = b;
    baseWhy = "--base";
  } else {
    const pr = !opts.head && process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null;
    const def = pr ?? defaultBranch(rootAbs);
    const mb = def ? tryGit(rootAbs, ["merge-base", headCommit, def]) : null;
    if (mb && mb !== headCommit) {
      base = mb;
      baseWhy = `merge base with ${def}`;
    } else if (dirty) {
      base = headCommit;
      baseWhy = "uncommitted changes";
    } else {
      const parent = tryGit(rootAbs, ["rev-parse", "-q", "--verify", headCommit + "^1"]);
      if (!parent) {
        // actions/checkout fetches one commit by default, and that is the first place a CI user meets this
        const shallow = tryGit(rootAbs, ["rev-parse", "--is-shallow-repository"]) === "true";
        throw new GreenError(
          shallow
            ? "this is a shallow clone, so the judged commit's parent is not here: fetch the history (actions/checkout with fetch-depth: 0, or git fetch --unshallow) or pass --base"
            : "the judged commit is the repository's first, so there is no earlier commit to judge it against; pass --base",
        );
      }
      base = parent;
      baseWhy = "last commit";
    }
  }

  const range = opts.head ? [base, headCommit] : [base];
  const files: ChangedFile[] = [];
  const seen = new Set<string>();
  for (const d of rawDiff(rootAbs, range)) {
    if (d.link) {
      nested.add(d.path);
      continue;
    }
    seen.add(d.path);
    files.push({ path: d.path, status: d.status === "A" || d.status === "D" ? d.status : "M", kind: kindOf(d.path) });
  }
  for (const p of loose) {
    if (!seen.has(p)) files.push({ path: p, status: "A", kind: kindOf(p) });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { root: rootAbs, base, headCommit, dirty, overlay, files, nested: [...nested].sort(), baseWhy };
}

export const short = (sha: string) => sha.slice(0, 7);

/** `path:blob` for each file the working tree adds or changes over the head commit, `path:-` for each it deletes; sorted. */
export function overlayBlobs(root: string, overlay: Change["overlay"]): string[] {
  const r = spawnSync("git", ["hash-object", "--stdin-paths"], { cwd: root, input: overlay.copy.join("\n"), encoding: "utf8", windowsHide: true });
  const blobs = r.status === 0 ? r.stdout.trim().split("\n") : [];
  return [...overlay.copy.map((p, i) => `${p}:${blobs[i] ?? "?"}`), ...overlay.remove.map((p) => `${p}:-`)].sort();
}

/**
 * One id for the content of the judged tree: the head commit's tree plus what the
 * working tree lays over it. The plugin's witness hook computes the same id for
 * the tree an agent ran its tests on (plugin/hooks/lib.mjs), so a verdict and a
 * witnessed run meet on it. test/green.plugin.test.ts holds the two together.
 */
export function treeKey(change: Change): string {
  const tree = git(change.root, ["rev-parse", change.headCommit + "^{tree}"]).trim();
  return createHash("sha256")
    .update(JSON.stringify([tree, change.dirty ? overlayBlobs(change.root, change.overlay) : []]))
    .digest("hex");
}
