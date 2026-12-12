// Shared by the plugin's hooks. Plain Node, no dependencies: a hook runs on every
// shell command an agent makes and must start fast and never need an install.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const git = (cwd, args, input) => spawnSync("git", args, { cwd, input, encoding: "utf8", windowsHide: true, maxBuffer: 64 << 20 });
const nul = (s) => s.split("\0").filter(Boolean);

export function repoRoot(dir) {
  const r = git(dir, ["rev-parse", "--show-toplevel"]);
  return r.status === 0 ? path.resolve(r.stdout.trim()) : null;
}

/** green's store for this repository, in the user's cache folder: the same folder storeDir in src/green/store.ts names. */
export function storeDir(root) {
  const r = git(root, ["rev-parse", "--git-common-dir"]);
  if (r.status !== 0) return null;
  const common = fs.realpathSync.native(path.resolve(root, r.stdout.trim()));
  const id = createHash("sha256").update(process.platform === "win32" ? common.toLowerCase() : common).digest("hex").slice(0, 16);
  const env = process.env;
  const home = os.homedir();
  const cache =
    process.platform === "win32"
      ? (env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"))
      : process.platform === "darwin"
        ? path.join(home, "Library", "Caches")
        : (env.XDG_CACHE_HOME ?? path.join(home, ".cache"));
  return path.join(env.EFAIMO_GREEN_STORE || path.join(cache, "efaimo", "green"), id);
}

/**
 * The content id of the working tree: HEAD's tree plus every path the working
 * tree changes, adds or deletes, with its blob id. The same computation as
 * treeKey in src/green/change.ts; test/green.plugin.test.ts holds them equal.
 */
export function treeKey(root) {
  const head = git(root, ["rev-parse", "-q", "--verify", "HEAD^{tree}"]);
  if (head.status !== 0) return null;
  const copy = [];
  const remove = [];
  // a submodule (mode 160000 on either side) and an untracked nested repository (one entry ending in /) are folders,
  // which hash-object refuses, taking every blob id below with it: both stay out, as in resolveChange
  const raw = nul(git(root, ["diff", "--raw", "--no-renames", "-z", "HEAD"]).stdout);
  const others = nul(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]).stdout);
  // a path the last commit tracked under a folder that is one of those now is deleted, never copied out of it
  const walls = others.filter((p) => p.endsWith("/"));
  for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i].split(" ")[1] === "160000") walls.push(raw[i + 1] + "/");
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [was, now] = raw[i].split(" ");
    if (was !== ":160000" && now !== "160000") (!walls.some((w) => raw[i + 1].startsWith(w)) && fs.existsSync(path.join(root, raw[i + 1])) ? copy : remove).push(raw[i + 1]);
  }
  copy.push(...others.filter((p) => !p.endsWith("/")));
  let list = [];
  if (copy.length + remove.length) {
    const r = git(root, ["hash-object", "--stdin-paths"], copy.join("\n"));
    const blobs = r.status === 0 ? r.stdout.trim().split("\n") : [];
    list = [...copy.map((p, i) => `${p}:${blobs[i] ?? "?"}`), ...remove.map((p) => `${p}:-`)].sort();
  }
  return createHash("sha256").update(JSON.stringify([head.stdout.trim(), list])).digest("hex");
}

export function readRows(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split("\n")) {
    try {
      const r = JSON.parse(line);
      if (r && r.v === 1) rows.push(r);
    } catch {
      /* a torn or foreign line */
    }
  }
  return rows;
}

const RUNNERS = new Set(["vitest", "jest", "pytest", "mocha", "ava"]);
const PM = new Set(["npm", "pnpm", "yarn", "bun"]);
// package manager flags that take a value, so the value is not read as the script name
const PM_VALUE = new Set(["-C", "--dir", "--prefix", "--filter", "-F", "-w", "--workspace", "--cwd"]);
const LAUNCH = [["npx"], ["bunx"], ["pnpm", "exec"], ["pnpm", "dlx"], ["yarn", "exec"], ["uv", "run"], ["poetry", "run"], ["python", "-m"], ["python3", "-m"], ["py", "-m"]];

const words = (seg) => [...seg.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const base = (w) => path.basename(w).replace(/\.(cmd|exe|ps1)$/i, "").toLowerCase();
// Git Bash on Windows writes C:\x as /c/x
const native = (p) => (process.platform === "win32" ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, (_, d) => d.toUpperCase() + ":") : p);

function isTest(ws) {
  let w = ws;
  while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
  for (const l of LAUNCH) if (l.every((x, i) => base(w[i] ?? "") === x)) w = w.slice(l.length);
  const b = base(w[0] ?? "");
  if (RUNNERS.has(b)) return true;
  if (b === "node") return w.includes("--test");
  if (b === "go" || b === "deno") return w[1] === "test";
  if (b === "cargo") return w[1] === "test" || w[1] === "nextest";
  if (PM.has(b)) {
    const pos = [];
    for (let i = 1; i < w.length && pos.length < 3; i++) {
      if (PM_VALUE.has(w[i])) i++;
      else if (!w[i].startsWith("-")) pos.push(w[i]);
    }
    return pos.some((p) => /^test(:|$)/.test(p));
  }
  return false;
}

/**
 * Where a shell command ran its tests, or null when it ran none. Reads the
 * command as segments between `&&`, `||`, `;` and `|`, follows `cd` and
 * `Set-Location` into folders that exist, and looks through launchers (npx,
 * pnpm exec, python -m). `masked`: a later command decided the exit status the
 * harness saw (a pipe without pipefail, or `;` or `||` and more commands).
 */
export function testRun(command, cwd) {
  let dir = cwd;
  const parts = command.split(/(&&|\|\||;|\||\r?\n)/);
  for (let i = 0; i < parts.length; i += 2) {
    const w = words(parts[i]);
    if (!w.length) continue;
    if (/^(cd|set-location|pushd|sl)$/i.test(w[0]) && w[1] && !w[1].startsWith("-")) {
      const next = path.resolve(dir, native(w[1]));
      if (fs.existsSync(next)) dir = next;
      continue;
    }
    if (isTest(w)) {
      const sep = parts[i + 1];
      const more = parts.slice(i + 2).some((p, k) => k % 2 === 0 && p.trim());
      return { dir, masked: more && ((sep === "|" && !/pipefail/.test(command)) || sep === ";" || sep === "||" || /\n/.test(sep ?? "")) };
    }
  }
  return null;
}
