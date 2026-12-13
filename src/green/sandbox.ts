import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeSync } from "../util/remove.js";
import { git, type Change } from "./change.js";
import { getEnv, killRunning, SECRET_NAME, setEnv } from "./proc.js";

/**
 * The judged tree, built where the tests can do anything to it: a detached git
 * worktree of the head commit, with the working tree's uncommitted changes laid
 * over it. green itself reads the user's checkout and never writes it; the tests
 * share its .git and its linked node_modules, so a test that runs git or writes
 * into node_modules reaches them. Canaries, reverse-applied files and mutants
 * only ever exist in here.
 */
export interface Sandbox {
  root: string;
  /** reports, plugins and the like; outside the judged tree */
  scratch: string;
  /** dependency entries linked in from the user's checkout */
  links: number;
  /** the isolated environment for a process started in `rel` (a directory of the judged tree) */
  envAt(rel: string, extra?: Record<string, string>): NodeJS.ProcessEnv;
  dispose(): void;
}

// Tool caches are left out, so a run here never writes into the user's node_modules.
const CACHES = new Set([".vite", ".vitest", ".cache", ".tmp"]);
const live = new Set<() => void>();
let hooked = false;

/**
 * Ctrl-C or SIGTERM to green: the tests still running die with their process groups (on POSIX they run
 * detached, so the terminal's signal never reaches them), every sandbox is removed, and green exits 130 or 143.
 */
export function onSignal(sig: "SIGINT" | "SIGTERM", exit: (code: number) => void = process.exit): void {
  killRunning();
  for (const d of [...live]) d();
  exit(sig === "SIGINT" ? 130 : 143);
}

export function makeSandbox(change: Change, opts: { network: boolean }): Sandbox {
  // .native gives the long form of a Windows 8.3 temp path (C:UsersRUNNER~1), the form git and the runners report
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "efaimo-green-")));
  for (const d of ["scratch", "home", "appdata", "localappdata", "tmp", "xdg", "no-hooks"]) fs.mkdirSync(path.join(dir, d));
  // asdf reads the global tool versions from HOME; the file names versions and nothing else
  const toolVersions = path.join(os.homedir(), ".tool-versions");
  if (fs.existsSync(toolVersions)) fs.copyFileSync(toolVersions, path.join(dir, "home", ".tool-versions"));
  let added = false;
  const dispose = () => {
    if (!live.delete(dispose)) return;
    // removeSync removes a junction as a link and leaves its target alone (test/green.test.ts, "green plumbing", holds it to that)
    try {
      removeSync(dir, { recursive: true, maxRetries: 3 });
    } catch {
      /* a process may still hold a file on Windows; the temp folder keeps it */
    }
    if (added) {
      try {
        git(change.root, ["worktree", "prune"]);
      } catch {
        /* metadata for a missing worktree is harmless, and the next prune takes it */
      }
    }
  };
  live.add(dispose);
  if (!hooked) {
    hooked = true;
    process.on("exit", () => {
      for (const d of [...live]) d();
    });
    for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => onSignal(s));
  }
  try {
    const root = path.join(dir, "tree");
    // hooksPath points at an empty folder: the user's post-checkout hooks are theirs, not ours to run
    git(change.root, ["-c", `core.hooksPath=${path.join(dir, "no-hooks")}`, "worktree", "add", "--detach", "--quiet", root, change.headCommit]);
    added = true;
    for (const p of change.overlay.copy) {
      const to = path.join(root, p);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(change.root, p), to);
    }
    for (const p of change.overlay.remove) removeSync(path.join(root, p));
    const real = fs.realpathSync.native(root);
    const links = shadowNodeModules(change.root, real);
    const base = isolatedEnv(dir, opts.network);
    const envAt = (rel: string, extra: Record<string, string> = {}) => {
      const env = { ...base };
      const bins: string[] = [];
      for (let d = rel; ; d = path.posix.dirname(d)) {
        bins.push(path.join(real, d === "." ? "" : d, "node_modules", ".bin"));
        if (d === "" || d === "." || d === "/") break;
      }
      setEnv(env, "PATH", [...new Set(bins), getEnv(env, "PATH") ?? ""].join(path.delimiter));
      for (const [k, v] of Object.entries(extra)) setEnv(env, k, v);
      return env;
    };
    return { root: real, scratch: path.join(dir, "scratch"), links, envAt, dispose };
  } catch (e) {
    dispose();
    throw e;
  }
}

/**
 * Gives the sandbox the user's installed dependencies without copying them:
 * each entry of every node_modules is linked in, except that a link back into
 * the repository (a workspace package) is pointed at the sandbox's own copy, so
 * a reverse-applied or mutated package is the one the tests import.
 */
function shadowNodeModules(repo: string, root: string): number {
  const dirs = new Set<string>([""]);
  for (const f of git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0")) {
    if (f === "package.json" || f.endsWith("/package.json")) dirs.add(path.posix.dirname(f) === "." ? "" : path.posix.dirname(f));
  }
  let n = 0;
  for (const d of dirs) {
    const src = path.join(repo, d, "node_modules");
    let st: fs.Stats;
    try {
      st = fs.lstatSync(src);
    } catch {
      continue;
    }
    const dst = path.join(root, d, "node_modules");
    if (st.isSymbolicLink()) {
      fs.symlinkSync(fs.realpathSync.native(src), dst, "junction");
      n++;
    } else if (st.isDirectory()) n += shadow(src, dst, repo, root, true);
  }
  return n;
}

function shadow(src: string, dst: string, repo: string, root: string, top: boolean): number {
  fs.mkdirSync(dst, { recursive: true });
  let n = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (top && CACHES.has(e.name)) continue;
    const s = path.join(src, e.name);
    const t = path.join(dst, e.name);
    try {
      if (top && e.name.startsWith("@") && e.isDirectory()) {
        n += shadow(s, t, repo, root, false);
        continue;
      }
      let target = s;
      if (e.isSymbolicLink()) {
        const rel = path.relative(repo, fs.realpathSync.native(s));
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(path.sep).includes("node_modules")) target = path.join(root, rel);
      }
      if (fs.statSync(target).isDirectory()) fs.symlinkSync(target, t, "junction");
      else fs.copyFileSync(target, t);
      n++;
    } catch {
      /* a dangling link stays out of the sandbox */
    }
  }
  return n;
}

// Test-runner state from a parent process. NODE_TEST_CONTEXT in particular makes
// a child `node --test` report over a private channel instead of to its reporter.
const RUNNER_STATE = /^(VITEST|JEST_WORKER_ID$|NODE_TEST_CONTEXT$|PYTEST_CURRENT_TEST$|TEST_WORKER_INDEX$)/i;

function isolatedEnv(dir: string, network: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !SECRET_NAME.test(k) && !RUNNER_STATE.test(k)) env[k] = v;
  }
  const at = (d: string) => path.join(dir, d);
  const set = (k: string, v: string) => setEnv(env, k, v);
  set("HOME", at("home"));
  set("USERPROFILE", at("home"));
  set("APPDATA", at("appdata"));
  set("LOCALAPPDATA", at("localappdata"));
  for (const k of ["TEMP", "TMP", "TMPDIR"]) set(k, at("tmp"));
  for (const k of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) set(k, at("xdg"));
  set("CLAUDE_CONFIG_DIR", path.join(at("home"), ".claude"));
  set("CI", "1");
  set("NO_COLOR", "1");
  set("FORCE_COLOR", "0");
  set("PYTHONDONTWRITEBYTECODE", "1");
  // tools that find their installs and caches through HOME keep finding them where they really are; none of these
  // folders holds a credential, and ~/.npmrc stays out of reach (npm_config_* variables are still dropped, then the
  // cache path alone is set again)
  const home = os.homedir();
  const parent = (k: string) => getEnv(process.env, k);
  set("COREPACK_HOME", parent("COREPACK_HOME") ?? path.join(parent("XDG_CACHE_HOME") ?? parent("LOCALAPPDATA") ?? path.join(home, process.platform === "win32" ? "AppData/Local" : ".cache"), "node", "corepack"));
  set("npm_config_cache", parent("npm_config_cache") ?? (process.platform === "win32" ? path.join(parent("LOCALAPPDATA") ?? path.join(home, "AppData", "Local"), "npm-cache") : path.join(home, ".npm")));
  for (const [k, d] of [["VOLTA_HOME", ".volta"], ["ASDF_DATA_DIR", ".asdf"]] as const) {
    if (!parent(k) && fs.existsSync(path.join(home, d))) set(k, path.join(home, d));
  }
  // Go's defaults, from HOME and the user cache folder: the module cache a check's dependencies were downloaded to, and
  // the build cache (content-addressed, so a mutant's build never stands in for the real one's)
  // shortcut: values set with `go env -w` live in the config folder moved above and are not read; run `go env` when a check needs one
  const gopath = parent("GOPATH") ?? path.join(home, "go");
  set("GOPATH", gopath);
  set("GOMODCACHE", parent("GOMODCACHE") ?? path.join(gopath.split(path.delimiter)[0]!, "pkg", "mod"));
  const userCache = process.platform === "win32" ? (parent("LOCALAPPDATA") ?? path.join(home, "AppData", "Local")) : process.platform === "darwin" ? path.join(home, "Library", "Caches") : (parent("XDG_CACHE_HOME") ?? path.join(home, ".cache"));
  set("GOCACHE", parent("GOCACHE") ?? path.join(userCache, "go-build"));
  if (!network) {
    // a closed local port as the proxy: clients that honor these variables (Node with NODE_USE_ENV_PROXY, Python,
    // most tools) cannot go out. Raw sockets and DNS are not blocked; this is not a firewall.
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) set(k, "http://127.0.0.1:9");
    for (const k of ["NO_PROXY", "no_proxy"]) set(k, "localhost,127.0.0.1,::1");
    // Node 22 answers NODE_USE_ENV_PROXY with a warning on stderr at every start, which turned a check comparing stderr
    // red under green alone (0.8.0's own release verdict), so it is set only where node starts silently with it
    if (nodeQuietWithProxy(env)) set("NODE_USE_ENV_PROXY", "1");
  }
  return env;
}

let quietWithProxy: boolean | undefined;
/** Whether the node on the check's PATH prints nothing with NODE_USE_ENV_PROXY on; asked once per process. */
function nodeQuietWithProxy(env: NodeJS.ProcessEnv): boolean {
  if (quietWithProxy === undefined) {
    const r = spawnSync("node", ["-e", ""], { env: { ...env, NODE_USE_ENV_PROXY: "1" }, encoding: "utf8", windowsHide: true });
    quietWithProxy = r.status === 0 && r.stderr === "";
  }
  return quietWithProxy;
}
