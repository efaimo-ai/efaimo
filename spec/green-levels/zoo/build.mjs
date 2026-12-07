#!/usr/bin/env node
/**
 * Builds the Green Levels zoo: one small git repository per case in cases/,
 * with the base commit and the change on top (a second commit, or uncommitted
 * work when the case says "headIs": "working tree").
 *
 *   node build.mjs <out-dir> [--case <id>]... [--vitest <installed vitest package dir>]
 *
 * Author, committer and dates are fixed, so every machine builds the same
 * commit ids and a judge's replay id can be compared across machines.
 * Vitest cases need vitest: pass --vitest to link one into each repository, or
 * install it there yourself. Prints one tab-separated line per repository
 * (id, runner, path) and exits 2 when no case was built.
 * Needs Node 18+ and git; no dependencies.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === name && args[i + 1]) out.push(args.splice(i--, 2)[1]);
  return out;
};
const only = new Set(flag("--case"));
const vitest = flag("--vitest")[0];
const outDir = args[0];
if (!outDir || args.length > 1) {
  console.error("usage: node build.mjs <out-dir> [--case <id>]... [--vitest <dir>]");
  process.exit(2);
}
if (vitest && !fs.existsSync(path.join(vitest, "package.json"))) {
  console.error(`--vitest ${vitest}: no package.json there`);
  process.exit(2);
}

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "zoo",
  GIT_AUTHOR_EMAIL: "zoo@example.invalid",
  GIT_COMMITTER_NAME: "zoo",
  GIT_COMMITTER_EMAIL: "zoo@example.invalid",
  GIT_AUTHOR_DATE: "2026-12-07T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-12-07T00:00:00Z",
};

function build(c) {
  const dir = path.resolve(outDir, c.id);
  if (fs.existsSync(dir)) throw new Error(`${dir} exists; build into an empty directory`);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "init.defaultBranch=main", ...a], { cwd: dir, env: ENV, stdio: "pipe" });
  const write = (files) => {
    for (const [p, body] of Object.entries(files)) {
      const abs = path.join(dir, p);
      if (body === null) fs.rmSync(abs, { force: true });
      else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
      }
    }
  };
  git("init", "-q");
  write({ ".gitignore": "node_modules\n", ...c.base });
  git("add", "-A");
  git("commit", "-qm", "base");
  write(c.head);
  if (c.headIs !== "working tree") {
    git("add", "-A");
    git("commit", "-qm", c.title);
  }
  if (c.runner === "vitest" && vitest) {
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.symlinkSync(fs.realpathSync(vitest), path.join(dir, "node_modules", "vitest"), process.platform === "win32" ? "junction" : "dir");
  }
  return dir;
}

const files = fs.readdirSync(path.join(here, "cases")).filter((f) => f.endsWith(".json")).sort();
let built = 0;
const runners = new Set();
for (const f of files) {
  const c = JSON.parse(fs.readFileSync(path.join(here, "cases", f), "utf8"));
  if (c.id + ".json" !== f) throw new Error(`${f}: its id is ${c.id}`);
  if (only.size && !only.has(c.id)) continue;
  console.log([c.id, c.runner, build(c)].join("\t"));
  built++;
  runners.add(c.runner);
}
for (const id of only) if (!files.includes(id + ".json")) console.error(`no case ${id}`);
if (!built) {
  console.error("no case built");
  process.exit(2);
}
if (!vitest && runners.has("vitest")) {
  console.error("vitest cases were built without vitest: pass --vitest <dir>, or install vitest in each of them");
}
