/**
 * The Claude Code plugin in plugin/ and what it shares with the engine: the tree
 * id its hooks write and the engine reads, the store both find, the hooks on the
 * input Claude Code sends them, the launcher, the MCP tool, and the GitHub output.
 */
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { resolveChange, treeKey } from "../src/green/change.js";
import { appendVerdict, storeDir, witnessFor } from "../src/green/store.js";
import { denominators, githubAnnotations, githubSummary, predicate } from "../src/green/emit.js";
import type { GreenReport } from "../src/green/green.js";
import { buildMcpServer } from "../src/mcp/server.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(here, "..", "plugin");
const lib = await import(pathToFileURL(path.join(PLUGIN, "hooks", "lib.mjs")).href);

const made: string[] = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-plugin-")));
  made.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  return dir;
}

const hook = (name: string, input: unknown) =>
  spawnSync(process.execPath, [path.join(PLUGIN, "hooks", name)], { input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8" });
const engineKey = (dir: string) => treeKey(resolveChange(dir, { base: "HEAD" }));

describe("the tree id and the store, shared by the engine and the hooks", () => {
  it("the hook's tree id is the engine's, for a clean tree and one with changed, new and deleted files", () => {
    const dir = repo({ "a.txt": "1\n", "b.txt": "2\n", "sub/c.txt": "3\n" });
    const clean = lib.treeKey(dir);
    expect(clean).toBe(engineKey(dir));
    expect(treeKey(resolveChange(dir, { base: "HEAD", head: "HEAD" }))).toBe(clean);

    fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
    fs.rmSync(path.join(dir, "b.txt"));
    fs.writeFileSync(path.join(dir, "sub", "new.txt"), "new\n");
    const dirty = lib.treeKey(dir);
    expect(dirty).toBe(engineKey(dir));
    expect(dirty).not.toBe(clean);

    // an untracked nested repository adds nothing to either id: left in, git hash-object fails and every blob id turns into "?"
    fs.mkdirSync(path.join(dir, "nested"));
    execFileSync("git", ["init", "-q"], { cwd: path.join(dir, "nested") });
    expect([lib.treeKey(dir), engineKey(dir)]).toEqual([dirty, dirty]);
  });

  it("a submodule is in neither id and is no changed file, whether the change adds it, moves its commit or removes it", () => {
    const dir = repo({ "a.txt": "1\n" });
    const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });
    const sub = path.join(dir, "vendor", "lib");
    const seen = () => {
      const c = resolveChange(dir, { base: "HEAD" });
      return { nested: c.nested, overlay: c.overlay, files: c.files.map((f) => f.path), hookHasEngineId: lib.treeKey(dir) === treeKey(c) };
    };
    // git refuses a submodule from a local path unless told otherwise, and is told for this one command
    g(dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", repo({ "f.txt": "1\n" }), "vendor/lib");
    expect(seen()).toEqual({ nested: ["vendor/lib"], overlay: { copy: [".gitmodules"], remove: [] }, files: [".gitmodules"], hookHasEngineId: true });
    g(dir, "commit", "-qm", "add");
    const clean = lib.treeKey(dir);

    // its commit moved: left in, the folder is copied as a file (EPERM on Windows) and git hash-object fails on it
    fs.writeFileSync(path.join(sub, "f.txt"), "2\n");
    g(sub, "commit", "-qam", "two");
    expect(seen()).toEqual({ nested: ["vendor/lib"], overlay: { copy: [], remove: [] }, files: [], hookHasEngineId: true });
    expect(lib.treeKey(dir)).toBe(clean);
    g(dir, "commit", "-qam", "move");
    const range = resolveChange(dir, { base: "HEAD~1", head: "HEAD" });
    expect([range.nested, range.files]).toEqual([["vendor/lib"], []]);

    g(dir, "rm", "-qf", "vendor/lib");
    expect(seen()).toEqual({ nested: ["vendor/lib"], overlay: { copy: [".gitmodules"], remove: [] }, files: [".gitmodules"], hookHasEngineId: true });
  });

  it("a file the last commit tracked under a folder that is now a repository of its own is deleted from the judged tree, never copied out of that folder", () => {
    const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });
    const seen = (dir: string) => {
      const c = resolveChange(dir, { base: "HEAD" });
      return { nested: c.nested, overlay: c.overlay, files: c.files.map((f) => `${f.status} ${f.path}`), hookHasEngineId: lib.treeKey(dir) === treeKey(c) };
    };
    // the folder left the index and got a .git of its own: git reports its file as deleted, and the file is still on
    // disk. 0.8.1 stopped here (EPERM); copying the file would judge a tree no commit of this checkout can hold
    const folder = repo({ "a.txt": "1\n", "vendor/x/f.txt": "1\n" });
    g(folder, "rm", "-rq", "--cached", "vendor/x");
    execFileSync("git", ["init", "-q"], { cwd: path.join(folder, "vendor", "x") });
    expect(seen(folder)).toEqual({ nested: ["vendor/x/"], overlay: { copy: [], remove: ["vendor/x/f.txt"] }, files: ["D vendor/x/f.txt"], hookHasEngineId: true });

    // the folder was removed and a submodule added in its place, with a file of the same name inside
    const swapped = repo({ "a.txt": "1\n", "vendor/x/f.txt": "1\n" });
    g(swapped, "rm", "-rq", "vendor/x");
    g(swapped, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", repo({ "f.txt": "sub\n" }), "vendor/x");
    expect(seen(swapped)).toEqual({ nested: ["vendor/x"], overlay: { copy: [".gitmodules"], remove: ["vendor/x/f.txt"] }, files: ["A .gitmodules", "D vendor/x/f.txt"], hookHasEngineId: true });

    // the other way round is the checkout's own file and is copied: a submodule removed, a tracked file where it was
    const back = repo({ "a.txt": "1\n" });
    g(back, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", repo({ "f.txt": "sub\n" }), "vendor/lib");
    g(back, "commit", "-qm", "add");
    g(back, "rm", "-qf", "vendor/lib");
    fs.mkdirSync(path.join(back, "vendor", "lib"), { recursive: true });
    fs.writeFileSync(path.join(back, "vendor", "lib", "own.txt"), "own\n");
    g(back, "add", "vendor/lib/own.txt");
    expect(seen(back)).toEqual({ nested: ["vendor/lib"], overlay: { copy: [".gitmodules", "vendor/lib/own.txt"], remove: [] }, files: ["M .gitmodules", "A vendor/lib/own.txt"], hookHasEngineId: true });
  });

  it("both find the same store, under EFAIMO_GREEN_STORE and outside the checkout", () => {
    const dir = repo({ "a.txt": "1\n" });
    const s = storeDir(dir)!;
    expect(lib.storeDir(dir)).toBe(s);
    expect(s.startsWith(process.env.EFAIMO_GREEN_STORE!)).toBe(true);
    expect(path.relative(dir, s).startsWith("..")).toBe(true);
  });
});

describe("which shell commands ran tests", () => {
  const cases: Array<[string, boolean]> = [
    ["npm test", true],
    ["npm run test -w @efaimo/core-finance", true],
    ["pnpm -C efaimo test", true],
    ["pnpm test:unit", true],
    ["yarn workspace app test", true],
    ["npx vitest run", true],
    ["python -m pytest -q", true],
    ["node --test test/", true],
    ["go test ./...", true],
    ["cargo nextest run", true],
    ["FOO=1 pnpm exec jest", true],
    ["cd efaimo && pnpm test 2>&1 | tail -5", true],
    ["git status", false],
    ["grep -rn vitest src", false],
    ["npm install", false],
    ["npm run build", false],
    ["cat package.json | grep test", false],
  ];
  it.each(cases)("%s", (cmd, ran) => {
    expect(lib.testRun(cmd, "/r") !== null).toBe(ran);
  });
  it("follows cd into a folder that exists, and stays put for one that does not", () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green-cd-")));
    made.push(real);
    fs.mkdirSync(path.join(real, "sub"));
    expect(lib.testRun("cd sub && npm test", real)).toEqual({ dir: path.join(real, "sub"), masked: false });
    expect(lib.testRun("cd /no/such/dir && npm test", real).dir).toBe(real);
  });

  it("reads the commands Haiku ran in the 12-07 probes: a quoted Git Bash path, then an exit status a later command decides", () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "green cd ")));
    made.push(real);
    const bash = process.platform === "win32" ? real.replace(/^([A-Za-z]):/, (_, d: string) => "/" + d.toLowerCase()).split(path.sep).join("/") : real;
    expect(lib.testRun(`cd "${bash}" && npm test 2>&1 | tail -n 40; echo "EXIT=\${PIPESTATUS[0]}"`, os.homedir())).toEqual({ dir: real, masked: true });
    // and the second probe's: `;` hands the exit status to echo
    expect(lib.testRun(`cd "${bash}" && npm test; echo "EXIT=$?"`, os.homedir())).toEqual({ dir: real, masked: true });
  });

  it.each([
    ["npm test", false],
    ["npm test && echo ok", false],
    ["set -o pipefail; npm test | tail -5", false],
    ["npm test;", false],
    ["npm test | tail -5", true],
    ["npm test || echo failed", true],
    ["npm test\necho done", true],
  ])("masked: %j is %s", (cmd, masked) => {
    expect(lib.testRun(cmd, os.homedir()).masked).toBe(masked);
  });
});

describe("the witness hook", () => {
  it("writes one row per test run, by tree, with what the harness saw, and nothing for other commands", () => {
    const dir = repo({ "package.json": "{}\n" });
    const base = { session_id: "s1", cwd: dir, tool_name: "Bash" };
    const runs = [
      hook("witness.mjs", { ...base, hook_event_name: "PostToolUse", tool_input: { command: "npm test" }, tool_response: { stdout: "ok", stderr: "" } }),
      hook("witness.mjs", { ...base, hook_event_name: "PostToolUseFailure", tool_input: { command: "npm test" }, error: "Exit code 1\n1 failing" }),
      hook("witness.mjs", { ...base, hook_event_name: "PostToolUse", tool_input: { command: "git status" }, tool_response: {} }),
      hook("witness.mjs", { ...base, hook_event_name: "PostToolUse", tool_input: { command: "npm test", run_in_background: true }, tool_response: {} }),
      hook("witness.mjs", "not json"),
    ];
    for (const r of runs) expect([r.status, r.stdout]).toEqual([0, ""]);
    const rows = fs.readFileSync(path.join(storeDir(dir)!, "witness.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows.map((w) => [w.session, w.cmd, w.dir, w.ok, w.exit])).toEqual([
      ["s1", "npm test", "", true, 0],
      ["s1", "npm test", "", false, 1],
    ]);
    expect(witnessFor(dir, engineKey(dir))).toEqual({ runs: 2, ok: 1, failed: 1, masked: 0, last: { at: rows[1].at, cmd: "npm test", ok: false } });
    // a tree nobody ran tests on, in a store a hook has written to
    expect(witnessFor(dir, "0".repeat(64))).toEqual({ runs: 0, ok: 0, failed: 0, masked: 0, last: null });
  });

  it("leaves witness null where no hook ever wrote", () => {
    const dir = repo({ "a.txt": "1\n" });
    expect(witnessFor(dir, engineKey(dir))).toBeNull();
  });
});

describe("the stop hook", () => {
  const verdictFor = (tree: string): GreenReport =>
    ({ change: { tree, base: "b".repeat(40) }, verdict: { status: "hollow", code: "H1", rule: "h1-empty@1", level: 2, reason: "npm test passed, but none of its 1 changed test file ran" }, replay: "r1" }) as unknown as GreenReport;

  it("says once per tree what green knows, only to a session that ran tests here, and never blocks", () => {
    const dir = repo({ "package.json": "{}\n" });
    const stop = (session: string, extra: object = {}) => hook("stop.mjs", { hook_event_name: "Stop", session_id: session, cwd: dir, stop_hook_active: false, ...extra });
    const said = (r: ReturnType<typeof stop>) => (r.stdout ? (JSON.parse(r.stdout).systemMessage as string) : "");

    expect(said(stop("s1"))).toBe("");
    hook("witness.mjs", { session_id: "s1", cwd: dir, tool_name: "Bash", hook_event_name: "PostToolUse", tool_input: { command: "npm test" }, tool_response: {} });
    expect(said(stop("s1"))).toMatch(/^green: tests passed on this tree \(npm test\), and nothing has tried to make them fail yet/);
    expect(said(stop("s1"))).toBe("");
    expect(said(stop("s2"))).toBe("");

    appendVerdict(dir, verdictFor(engineKey(dir)));
    const r = stop("s1");
    expect(said(r)).toMatch(/^green: hollow for this tree, judged \d\d:\d\d UTC\. npm test passed, but none/);
    expect(JSON.parse(r.stdout)).not.toHaveProperty("decision");
    appendVerdict(dir, { ...verdictFor(engineKey(dir)), replay: "r2" } as GreenReport);
    expect(said(stop("s1", { stop_hook_active: true }))).toBe("");

    // the tree moved on and nobody has run or judged it
    fs.writeFileSync(path.join(dir, "new.txt"), "x\n");
    expect(said(stop("s1"))).toBe("");
    expect(hook("stop.mjs", "{").status).toBe(0);
  });
});

describe("the launcher", () => {
  it("passes every argument to the CLI it picks and returns its exit code", () => {
    const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "green-cli-")), "cli.mjs");
    made.push(path.dirname(fake));
    fs.writeFileSync(fake, "console.log(JSON.stringify(process.argv.slice(2)));\nprocess.exit(3);\n");
    const r = spawnSync(process.execPath, [path.join(PLUGIN, "scripts", "efaimo.mjs"), "green", "--cmd", "npm test", "--base", "HEAD^"], { env: { ...process.env, EFAIMO_CLI: fake }, encoding: "utf8" });
    expect([r.status, JSON.parse(r.stdout)]).toEqual([3, ["green", "--cmd", "npm test", "--base", "HEAD^"]]);
  });
});

describe("the plugin manifest", () => {
  const read = (p: string) => JSON.parse(fs.readFileSync(path.join(PLUGIN, p), "utf8"));

  it("carries the CLI's version, because the launcher runs efaimo@<that version> when installed", () => {
    expect(read(".claude-plugin/plugin.json").version).toBe(JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version);
  });

  it("names only files that exist, for every hook and the MCP server", () => {
    const commands: string[] = Object.values(read("hooks/hooks.json").hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>).flatMap((m) => m.flatMap((x) => x.hooks.map((h) => h.command)));
    expect(commands.length).toBe(3);
    const mcp = read(".mcp.json").mcpServers.efaimo;
    for (const ref of [...commands, ...mcp.args]) {
      for (const m of String(ref).matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\s]+)/g)) expect(fs.existsSync(path.join(PLUGIN, m[1]!)), m[1]).toBe(true);
    }
    expect(mcp.args.slice(1)).toEqual(["mcp", "--green"]);
  });
});

describe("efaimo mcp --green", () => {
  async function client(green: boolean): Promise<Client> {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await buildMcpServer({ green }).connect(s);
    const cl = new Client({ name: "test", version: "0" }, { capabilities: {} });
    await cl.connect(c);
    return cl;
  }

  it("adds efaimo_green_check only when asked, and says it is not read-only", async () => {
    const off = await client(false);
    expect((await off.listTools()).tools.map((t) => t.name)).not.toContain("efaimo_green_check");
    await off.close();
    const on = await client(true);
    const t = (await on.listTools()).tools.find((x) => x.name === "efaimo_green_check")!;
    expect([t.annotations?.readOnlyHint, t.annotations?.destructiveHint, t.inputSchema.required]).toEqual([false, false, ["path"]]);
    await on.close();
  });

  it("reports a path outside git, and a budget below the floor, as tool errors", async () => {
    const cl = await client(true);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "green-nogit-"));
    made.push(outside);
    const r = await cl.callTool({ name: "efaimo_green_check", arguments: { path: outside } });
    expect(r.isError).toBe(true);
    expect((r.content as Array<{ text: string }>)[0]!.text).toMatch(/not inside a git repository/);
    expect((await cl.callTool({ name: "efaimo_green_check", arguments: { path: outside, budget_seconds: 5 } })).isError).toBe(true);
    await cl.close();
  });
});

describe("GitHub output and the predicate", () => {
  const report = (over: Partial<GreenReport>): GreenReport =>
    ({
      schema: "efaimo.green/0",
      rules: "green-levels@0",
      change: { base: "a".repeat(40), head: "b".repeat(40), dirty: false, baseWhy: "--base", tree: "c".repeat(64), tests: [], deletedTests: [], sources: [], config: [], other: 0 },
      check: { label: "npm test", script: "vitest run", dir: "", runner: "vitest", version: "4.0.0", wrapped: false, asWritten: "vitest run" },
      run: { exit: 0, passed: 3, failed: 0, skipped: 0, files: 1, ms: 900, failedStep: null, timedOut: false, tail: null },
      inventory: null,
      canary: null,
      cause: null,
      reverse: null,
      mutate: null,
      reach: null,
      verdict: { status: "solid", code: "G3", rule: "g3-rev-assert@1", level: 3, reason: "the change's tests fail on the base" },
      gaps: [],
      replay: "d".repeat(64),
      witness: { runs: 1, ok: 1, failed: 0, masked: 0, last: { at: "2026-12-07T04:00:00.000Z", cmd: "npm test", ok: true } },
      cache: null,
      ms: 1234,
      ...over,
    }) as GreenReport;

  it("annotates each changed test file that never ran, escaping what a workflow command would read as syntax", () => {
    const r = report({
      verdict: { status: "hollow", code: "H1", rule: "h1-empty@1", level: 2, reason: "100% green, 0 run" },
      inventory: { changed: ["apps/b,1:x.test.ts"], missing: [{ file: "apps/b,1:x.test.ts", tests: 2 }], skippedOnly: [] },
    });
    expect(githubAnnotations(r)).toEqual([
      "::error title=green%3A hollow::100%25 green, 0 run",
      "::error file=apps/b%2C1%3Ax.test.ts,title=green%3A never ran::apps/b,1:x.test.ts changed, and npm test never ran its 2 tests",
    ]);
  });

  it("puts a warning on each changed line whose mutant survived, and a notice on a solid green", () => {
    const open = report({
      verdict: { status: "unproven", code: "G2", rule: null, level: 2, reason: "nothing made it fail" },
      mutate: {
        engine: { name: "built-in", version: null, inferred: false },
        eligible: 3,
        generated: 3,
        cacheHits: 1,
        // the third survived when green ran it in an earlier judgment, and this one did not run it
        ran: [{ at: "src/a.ts:12", op: "int", result: "survived" }, { at: "src/b.ts:3", op: "bool", result: "load_error" }, { at: "src/c.ts:5", op: "int", result: "survived", cached: true }],
        skipped: {},
        sane: true,
        ms: 10,
      },
    });
    expect(githubAnnotations(open)).toEqual([
      "::warning title=green%3A unproven::nothing made it fail",
      "::warning file=src/a.ts,line=12,title=green%3A mutant survived::changing this line (int) left npm test green",
    ]);
    expect(predicate(open).probes.mutants).toMatchObject({ placed: 3, ran: 2, killed: 0, survived: 1, cached: 1 });
    expect(denominators(open)).toEqual(["denominator: green run tests n=3", "denominator: green mutants generated n=3", "denominator: green mutants ran n=2", "denominator: green mutants compile error n=1", "denominator: green mutants cache hit n=1"]);
    // a probe that did not run prints no line, so a zero is a probe that ran and examined nothing
    expect(denominators(report({}))).toEqual(["denominator: green run tests n=3"]);
    expect(denominators(report({ run: null }))).toEqual([]);
    expect(denominators(report({ inventory: { changed: [], missing: [], skippedOnly: [] }, reverse: { files: 2, cls: "assert", stable: true, first: null, ms: 1 } }))).toEqual(["denominator: green run tests n=3", "denominator: green inventory changed test files n=0", "denominator: green reverse test files n=2"]);
    expect(githubAnnotations(report({}))).toEqual(["::notice title=green%3A solid::the change's tests fail on the base"]);
    expect(githubSummary(report({}))).toMatch(/^### efaimo green: solid\n/);
  });

  it("puts a warning on each changed line whose tripwire stayed silent, and the predicate counts only what green ran", () => {
    const row = (at: string, reported: "unreached" | "other", result?: string) => ({ at, op: "EqualityOperator", reported, ...(result ? { result } : {}) });
    const r = report({
      verdict: { status: "hollow", code: "H3", rule: "h3-unreached@2", level: 2, reason: "no test was seen running the changed lines src/label.ts:2-4" },
      mutate: {
        engine: { name: "StrykerJS", version: "10.1.1", inferred: false },
        eligible: 3,
        generated: 5,
        cacheHits: 0,
        ran: [row("src/label.ts:2", "unreached", "survived"), row("src/label.ts:2", "unreached"), row("src/label.ts:3", "unreached", "survived"), row("src/label.ts:4", "unreached", "survived"), row("src/label.ts:4", "other")],
        skipped: {},
        sane: true,
        ms: 10,
      },
      reach: { tripped: ["src/label.ts:2", "src/label.ts:3", "src/label.ts:4"], marked: [], refused: 1, pass: true, control: true, confirmed: true, ms: 900 },
    });
    const warn = (line: number) => `::warning file=src/label.ts,line=${line},title=green%3A no test was seen running this line::green's tripwire on this changed line did not go off in a full run of npm test`;
    expect(githubAnnotations(r)).toEqual(["::error title=green%3A hollow::no test was seen running the changed lines src/label.ts:2-4", warn(2), warn(3), warn(4)]);
    expect(predicate(r).probes.mutants).toEqual({ engine: { name: "StrykerJS", version: "10.1.1", inferred: false }, eligible: 3, placed: 5, ran: 3, killed: 0, survived: 3, sane: true });
    expect(denominators(r)).toEqual(["denominator: green run tests n=3", "denominator: green reach tripwires n=3", "denominator: green mutants generated n=5", "denominator: green mutants ran n=3", "denominator: green mutants uncovered n=4"]);
    expect(predicate(r).probes.reach).toEqual({ tripped: 3, marked: 0, refused: 1, pass: true, control: true, confirmed: true });
  });

  it("writes a predicate with no clock in it, so the same inputs give the same bytes", () => {
    const p = JSON.stringify(predicate(report({})));
    expect(p).toBe(JSON.stringify(predicate(report({ ms: 99 }))));
    expect(p).not.toMatch(/\d{4}-\d\d-\d\dT\d\d:/);
    expect(JSON.parse(p)).toMatchObject({ verdict: { code: "G3", level: 3 }, witness: { runs: 1, ok: 1, failed: 0, masked: 0 }, fromCache: false, replay: "d".repeat(64) });
  });
});
