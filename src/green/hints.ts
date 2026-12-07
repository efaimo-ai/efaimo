import fs from "node:fs";
import path from "node:path";
import { isAlias, isCollection, isMap, isScalar, isSeq, LineCounter, parseDocument, type Node, type YAMLMap } from "yaml";
import type { Cause } from "./cause.js";
import { detectRunner, pmCall, scriptTargets, splitScript, words, type Check, type RunnerId } from "./check.js";

/**
 * The deaf-check preview: places in CI and in the scripts a check goes through
 * that can keep a failing test from turning it red. Read, never run. These are
 * hints and never decide a verdict; the canary does (H2). They say where to look.
 */

export type HintKind = "continue-on-error" | "exit-swallowed" | "set-e-off" | "pass-with-no-tests" | "pytest-exit-5" | "pipe" | "retry";

export interface Hint {
  kind: HintKind;
  /** posix, relative to the repository root; "" for the check command itself (--cmd) */
  file: string;
  line: number | null;
  /** the line as written, trimmed */
  text: string;
  /** how it can hide a failing test, in one sentence */
  why: string;
}

export interface Hints {
  /** every file read, so an empty `found` can be told apart from nothing examined */
  read: string[];
  found: Hint[];
  /** a gap line for each file that could not be read through; hints never stop a verdict */
  unread: string[];
}

/** How a shell runs the text: `sh` for bash, sh and npm's script shell; `other` for pwsh, cmd and python, where only flags are read. */
interface Shell {
  kind: "sh" | "other";
  errexit: boolean;
  pipefail: boolean;
  /** how the text gets its shell, for the hint's sentence */
  how: string;
}

// npm, pnpm and yarn run a script with `sh -c` on POSIX and cmd.exe on Windows: no errexit, no pipefail.
const SCRIPT_SHELL: Shell = { kind: "sh", errexit: false, pipefail: false, how: "a package script runs in sh -c" };

/**
 * A `run:` step's shell, from GitHub's table (docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax,
 * "jobs.<job_id>.steps[*].shell" and "Exit codes and error action preference", read 2026-12-07): with no `shell:` a
 * Linux or macOS step runs `bash -e {0}`, so errexit is on and pipefail is off; `shell: bash` runs
 * `bash --noprofile --norc -eo pipefail {0}`; `shell: sh` runs `sh -e {0}`; on Windows the default is pwsh.
 */
export function stepShell(shell: unknown, windows: boolean): Shell {
  if (shell === undefined || shell === null) return windows ? { kind: "other", errexit: false, pipefail: false, how: "pwsh" } : { kind: "sh", errexit: true, pipefail: false, how: "a run step with no shell: runs bash -e" };
  // a workflow file can say anything here (`shell: 1`); what is not a shell command line is read as some other shell
  const s = typeof shell === "string" ? shell.trim() : String(shell);
  if (s === "bash") return { kind: "sh", errexit: true, pipefail: true, how: "shell: bash" };
  if (s === "sh") return { kind: "sh", errexit: true, pipefail: false, how: "shell: sh runs sh -e" };
  if (/^(ba|z|da)?sh\b/.test(s)) return { kind: "sh", errexit: /(^|\s)-[a-z]*e|errexit/.test(s), pipefail: /pipefail/.test(s), how: `shell: ${s}` };
  return { kind: "other", errexit: false, pipefail: false, how: `shell: ${s}` };
}

const RETRY_ACTION = /^(nick-fields\/retry|Wandalen\/wretry\.action)@/i;

// words in front of the command itself; the first five make the segment a condition, whose exit code the script tests on purpose
const LEAD = new Set(["if", "elif", "while", "until", "!", "then", "do", "else", "time", "exec", "command", "nohup"]);
const CONDITION = new Set(["if", "elif", "while", "until", "!"]);
// commands that run their argument: the flags that take a value, and how many positionals come before the command
// (timeout's duration). A small table, not a shell parser.
const WRAP: Record<string, { values: string[]; positional: number }> = {
  env: { values: ["-u", "--unset", "-C", "--chdir"], positional: 0 },
  "cross-env": { values: [], positional: 0 },
  dotenv: { values: ["-e", "-c", "-v"], positional: 0 },
  "xvfb-run": { values: ["-s", "--server-args", "-n", "--server-num", "-e", "--error-file", "-f", "--auth-file", "-p", "--xauth-protocol", "-w", "--wait"], positional: 0 },
  nice: { values: ["-n", "--adjustment"], positional: 0 },
  sudo: { values: ["-u", "--user", "-g", "--group"], positional: 0 },
  timeout: { values: ["-s", "--signal", "-k", "--kill-after"], positional: 1 },
};
// the wrappers above that come from npm, so npx, pnpm exec or yarn may stand in front of them
const NPM_WRAP = new Set(["cross-env", "dotenv"]);
// docker's flags that take no value (docker, compose, run and exec); any other flag written without "=" takes the next word
const DOCKER_BOOL = /^(-[dit]+|-[DPTq]|--(rm|detach|interactive|tty|init|privileged|read-only|no-healthcheck|oom-kill-disable|publish-all|quiet|sig-proxy|disable-content-trust|no-TTY|no-deps|build|service-ports|use-aliases|quiet-pull|remove-orphans|dry-run|compatibility|all-resources|debug|tls|tlsverify))$/;
// a turbo or nx task that runs tests: test, test:unit, web#test, proj:test, proj:test:ci
const TEST_TASK = /(^|[:#])test(:|$)/;
// a runner called for something other than running tests
const NO_RUN: Record<RunnerId, RegExp> = {
  jest: /^(--clearCache|--clear-cache|--version|-v|--showConfig|--listTests|--help|-h|--init)$/,
  vitest: /^(--version|-v|--help|-h)$/,
  pytest: /^(--version|-V|--help|-h|--collect-only|--co|--fixtures|--markers)$/,
  node: /^(--version|-v|--help|-h)$/,
  // -c compiles the test binary and -list names the tests; neither runs one
  go: /^--?(c|list|h|help)(=.*)?$/,
};

/**
 * The words of the command a segment runs, past `if`, `!`, `CI=1`, `env`, `npx cross-env`, `xvfb-run -a`,
 * `timeout 600` or `docker compose exec -T app`, and whether it is a condition.
 */
function command(seg: string): { w: string[]; condition: boolean } {
  let w = words(seg);
  let condition = false;
  for (;;) {
    const h = w[0] ?? "";
    if (LEAD.has(h)) {
      if (CONDITION.has(h)) condition = true;
      w = w.slice(1);
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(h)) {
      w = w.slice(1);
      continue;
    }
    // npx cross-env, pnpm exec dotenv, yarn cross-env: a package runner in front of a wrapper
    const pm = h === "npx" || h === "bunx" ? 1 : ["npm", "pnpm", "yarn", "bun"].includes(h) && (w[1] === "exec" || w[1] === "dlx") ? 2 : h === "yarn" || h === "pnpm" ? 1 : 0;
    if (pm) {
      let i = pm;
      while (w[i]?.startsWith("-")) i += w[i] === "-p" || w[i] === "--package" ? 2 : 1;
      if (NPM_WRAP.has(w[i] ?? "")) {
        w = w.slice(i);
        continue;
      }
    }
    // docker run or exec and docker compose run or exec, past their flags to the image, container or service
    if (h === "docker" || h === "docker-compose") {
      let i = h === "docker" && w[1] === "compose" ? 2 : 1;
      const flags = () => {
        while (w[i]?.startsWith("-") && w[i] !== "--") i += w[i]!.includes("=") || DOCKER_BOOL.test(w[i]!) ? 1 : 2;
      };
      flags();
      if (w[i] !== "run" && w[i] !== "exec") break;
      i++;
      flags();
      w = w.slice(i + 1);
      continue;
    }
    const wrap = WRAP[h];
    if (!wrap) break;
    w = w.slice(1);
    while (w[0]?.startsWith("-") && w[0] !== "--") {
      const f = w[0];
      w = w.slice(wrap.values.includes(f) ? 2 : 1);
    }
    if (w[0] === "--") w = w.slice(1);
    w = w.slice(wrap.positional);
  }
  return { w, condition };
}

/**
 * Whether a command segment runs the tests: a runner in command position (not
 * `pkill -f vitest`, not `jest --clearCache`), a package manager calling a script
 * whose body reaches one, or turbo or nx with a task named test. Called with the
 * directory the line runs in, where `npm run x` looks for x.
 */
function tester(root: string): (dir: string) => (seg: string) => boolean {
  const runs = (seg: string, dir: string, depth: number): boolean => {
    const { w } = command(seg);
    if (!w.length) return false;
    const r = detectRunner(w);
    if (r) return !r.args.some((a) => NO_RUN[r.runner].test(a)) && !(r.runner === "vitest" && (r.args[0] === "list" || r.args[0] === "init"));
    // `bun test` is bun's own runner; `bun run test` is the script
    if (w[0] === "bun" && w[1] === "test") return true;
    // turbo and nx run tasks by name, with bodies in other packages; a --filter value is a package and a generator's argument a name, never a task
    const t = w.slice(0, 3).findIndex((x) => x === "turbo" || x === "nx");
    if (t >= 0) {
      if (/^(g|gen|generate)$/.test(w[t + 1] ?? "")) return false;
      const tasks = w.slice(t + 1).flatMap((x) => (x.startsWith("-") ? (/^--?(t|target|targets)=/.test(x) ? x.slice(x.indexOf("=") + 1).split(",") : []) : x.split(",")));
      return tasks.some((x) => TEST_TASK.test(x));
    }
    const call = pmCall(w, dir);
    if (!call) return false;
    const targets = depth < 6 ? scriptTargets(root, call) : null;
    // a script no package.json here declares (a step that runs in another directory) is judged by its name, as a turbo task is
    if (!targets) return /^(t|test)(:|$)/.test(call.name);
    return targets.some(({ dir: d, scripts }) => splitScript(scripts[call.name]!).some((s) => runs(s.text, d, depth + 1)));
  };
  return (dir) => (seg) => runs(seg, dir, 0);
}

/**
 * Reads lines of shell for the ways a test command's failure can be lost: what
 * follows it after ||, ; or &, a pipe with pipefail off, set +e before it, and
 * flags that pass with nothing run or retry a failure.
 */
export function scanShell(text: string, firstLine: number | null, file: string, sh: Shell, isTest: (seg: string) => boolean): Hint[] {
  const out: Hint[] = [];
  const add = (kind: HintKind, i: number, line: string, why: string) => {
    if (!out.some((h) => h.kind === kind && h.line === (firstLine === null ? null : firstLine + i) && h.text === line.trim())) out.push({ kind, file, line: firstLine === null ? null : firstLine + i, text: line.trim(), why });
  };
  const raw = text.split("\n");
  // PIPESTATUS reads a pipe's first exit code on purpose
  const pipestatus = /PIPESTATUS/.test(text);
  let errexit = sh.errexit;
  let pipefail = sh.pipefail;
  let setOff: number | null = null;
  let pytestSeen = false;
  for (let i = 0; i < raw.length; i++) {
    const start = i;
    let line = raw[i]!;
    while (/\\\s*$/.test(line) && i + 1 < raw.length) line = line.replace(/\\\s*$/, " ") + raw[++i]!;
    if (/^\s*#/.test(line)) continue;
    const segs = splitScript(line);
    for (let k = 0; k < segs.length; k++) {
      const seg = segs[k]!.text;
      const w = words(seg);
      if (sh.kind === "sh" && w[0] === "set") {
        for (let a = 1; a < w.length; a++) {
          const m = /^([-+])([a-zA-Z]*)$/.exec(w[a]!);
          if (!m) continue;
          const on = m[1] === "-";
          if (m[2]!.includes("e")) {
            errexit = on;
            if (!on) setOff = start;
          }
          if (m[2]!.includes("o") && (w[a + 1] === "pipefail" || w[a + 1] === "errexit")) {
            if (w[a + 1] === "pipefail") pipefail = on;
            else errexit = on;
            a++;
          }
        }
        continue;
      }
      if (sh.kind === "sh" && pytestSeen && /\$\?/.test(seg) && /(^|[^\d])5([^\d]|$)/.test(seg)) add("pytest-exit-5", start, line, "exit code 5, pytest's code for no tests collected, is let through");
      if (!isTest(seg)) continue;
      if (/\bpy(\.)?test\b/.test(seg)) pytestSeen = true;
      if (/(^|\s)--pass(WithNoTests|-with-no-tests)(=true)?(\s|$)/.test(seg)) add("pass-with-no-tests", start, line, "--passWithNoTests exits 0 when no test file is collected");
      if (/(^|\s)--suppress-no-test-exit-code(\s|$)/.test(seg)) add("pytest-exit-5", start, line, "--suppress-no-test-exit-code turns pytest's exit code 5 (no tests collected) into 0");
      const retry = /(^|\s)(--retry|--reruns)(=|\s+)(\d+)/.exec(seg);
      if (retry && Number(retry[4]) > 0) add("retry", start, line, `${retry[2]} ${retry[4]} runs a failing test again, so one that fails and then passes reports green`);
      if (sh.kind !== "sh") continue;
      // `if ! vitest run; then exit 1; fi` tests the exit code on purpose, unless a pipe gives the condition another command's status
      // shortcut: past the pipe check a condition is not judged, so `if vitest run; then echo ok; fi` (no else) is missed; read the branches when one shows up
      const cond = command(seg).condition;
      if (setOff !== null && !errexit && !cond) add("set-e-off", setOff, raw[setOff]!, `set +e lets the step go on past a failing test command, so its exit code comes from what runs last`);
      // follow what joins this command to the rest of the line
      for (let j = k; j < segs.length; j++) {
        const op = segs[j]!.op;
        const next = segs[j + 1]?.text ?? "";
        if (op === "&&") continue;
        if (op === "|") {
          if (!pipefail && !pipestatus) add("pipe", start, line, `the pipe into ${words(next)[0] ?? "the next command"} reports that command's exit code, because pipefail is off (${sh.how})`);
          continue;
        }
        if (cond) break;
        if (op === "||") {
          if (/\$\?/.test(next) && /(^|[^\d])5([^\d]|$)/.test(next)) add("pytest-exit-5", start, line, "exit code 5, pytest's code for no tests collected, is let through");
          else if (/^(true|:|exit\s+0|echo\b|printf\b)/.test(next)) add("exit-swallowed", start, line, `|| ${words(next)[0]} replaces a failing exit code with ${words(next)[0] === "exit" ? "0" : `that of ${words(next)[0]}`}`);
        } else if (op === "&") add("exit-swallowed", start, line, "& runs the tests in the background, so their exit code is not the step's");
        else if (op === ";" && !errexit && next) add("exit-swallowed", start, line, `with errexit off (${sh.how}), the exit code after ; is that of ${words(next)[0]}`);
        break;
      }
    }
  }
  return out;
}

/** The first line at or after `from` that names `key` as a key (JSON or JS object), 1-based; null when none does. */
export function keyLine(text: string, key: string, from = 0): number | null {
  const re = new RegExp(`(^|[\\s{,])["']?${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*:`);
  const lines = text.split("\n");
  for (let i = from; i < lines.length; i++) if (re.test(lines[i]!)) return i + 1;
  return null;
}

const posix = (p: string) => p.split(path.sep).join("/");

function readText(root: string, rel: string, read: string[]): string | null {
  try {
    const t = fs.readFileSync(path.join(root, rel), "utf8");
    if (!read.includes(rel)) read.push(rel);
    return t;
  } catch {
    return null;
  }
}

/** Every hint for this check: the workflows of the judged tree, the scripts the check goes through, the command itself, and the runner config. */
export function deafHints(root: string, check: Check): Hints {
  const read: string[] = [];
  const found: Hint[] = [];
  const testIn = tester(root);

  // the check command, when it came from --cmd; `npm test` is read through the scripts below
  if (check.scripts.length === 0 || check.label !== `${check.pm} test`) found.push(...scanShell(check.label, null, "", SCRIPT_SHELL, testIn(check.dir)));

  for (const s of check.scripts) {
    const rel = posix(path.join(s.dir, "package.json"));
    const text = readText(root, rel, read);
    if (text === null) continue;
    let body: string | undefined;
    try {
      body = (JSON.parse(text) as { scripts?: Record<string, string> }).scripts?.[s.name];
    } catch {
      continue;
    }
    if (body === undefined) continue;
    const line = keyLine(text, s.name, (keyLine(text, "scripts") ?? 1) - 1);
    found.push(...scanShell(body, line, rel, SCRIPT_SHELL, testIn(s.dir)).map((h) => ({ ...h, text: `"${s.name}": ${JSON.stringify(body)}` })));
  }

  // runner configuration: passWithNoTests and retry set in a config file, rerun or exit-code flags in pytest's addopts
  let dirents: string[] = [];
  try {
    dirents = fs.readdirSync(path.join(root, check.runnerDir)).sort();
  } catch {
    /* no runner directory */
  }
  for (const f of dirents.filter((x) => /^(vitest|vite|jest)\.config\.[cm]?[jt]s(on)?$|^vitest\.workspace\.|^(pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini)$/.test(x))) {
    const rel = posix(path.join(check.runnerDir, f));
    const text = readText(root, rel, read);
    if (text === null) continue;
    text.split("\n").forEach((l, i) => {
      const at = { file: rel, line: i + 1, text: l.trim() };
      if (/(^|[\s{,])["']?passWithNoTests["']?\s*:\s*true\b/.test(l)) found.push({ kind: "pass-with-no-tests", ...at, why: "passWithNoTests exits 0 when no test file is collected" });
      if (/(^|[\s{,])["']?retry["']?\s*:\s*[1-9]/.test(l)) found.push({ kind: "retry", ...at, why: "retry runs a failing test again, so one that fails and then passes reports green" });
      // shortcut: one line at a time, so an addopts list split over lines is read item by item whatever section holds it; parse the section when a false hint shows up
      if (/--reruns(=|\s+)[1-9]/.test(l)) found.push({ kind: "retry", ...at, why: "--reruns runs a failing test again, so one that fails and then passes reports green" });
      if (/--suppress-no-test-exit-code/.test(l)) found.push({ kind: "pytest-exit-5", ...at, why: "--suppress-no-test-exit-code turns pytest's exit code 5 (no tests collected) into 0" });
    });
  }

  const unread: string[] = [];
  // shortcut: a step's working-directory is not read, so its scripts are looked up at the root and judged by name when absent there; read it when a miss shows up
  found.push(...workflowHints(root, read, unread, testIn("")));
  return { read, found, unread };
}

/** `file:line`, or the check command when the hint is about --cmd */
export const hintAt = (h: Hint) => (h.file ? `${h.file}${h.line ? `:${h.line}` : ""}` : "the check command");

/**
 * The cause line for H2 when the check as written exited 0 with a caught canary:
 * a hint in the check's own scripts or command that loses the exit code. A
 * workflow hint is left out, because the canary ran the check here, not in CI.
 */
export function deafCause(h: Hints | null): Cause | null {
  const hit = h?.found.find((x) => !x.file.startsWith(".github/") && (x.kind === "exit-swallowed" || x.kind === "pipe" || x.kind === "set-e-off"));
  if (!hit) return null;
  return { step: { what: hintAt(hit), result: hit.text }, notes: [`${hintAt(hit)}: ${hit.why}`], via: "hint" };
}

const lineAt = (lc: LineCounter, n: Node | null | undefined) => (n?.range ? lc.linePos(n.range[0]).line : null);

/** `continue-on-error`, a retry action and the shell lines of every workflow step that runs the tests. */
function workflowHints(root: string, read: string[], unread: string[], isTest: (seg: string) => boolean): Hint[] {
  const out: Hint[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(path.join(root, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).sort();
  } catch {
    return out;
  }
  for (const f of files) {
    const rel = `.github/workflows/${f}`;
    const text = readText(root, rel, read);
    if (text === null) continue;
    try {
      workflowFile(rel, text, out, isTest);
    } catch (e) {
      unread.push(`hints: could not read ${rel}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

function workflowFile(rel: string, text: string, out: Hint[], isTest: (seg: string) => boolean): void {
  {
    const lc = new LineCounter();
    const doc = parseDocument(text, { lineCounter: lc });
    const src = text.split("\n");
    const lineText = (n: number | null) => (n ? (src[n - 1] ?? "").trim() : "");
    // a value as written, with an alias (`shell: *sh`) followed to its anchor
    const plain = (n: unknown): unknown => {
      const r = isAlias(n) ? n.resolve(doc) : n;
      return isScalar(r) ? r.value : isCollection(r) ? r.toJSON() : r;
    };
    const shellOf = (m: unknown) => (isMap(m) ? plain(m.getIn(["defaults", "run", "shell"], true)) : undefined);
    const wfShell = shellOf(doc.contents);
    const coe = (m: YAMLMap, effect: string) => {
      const v = m.get("continue-on-error", true);
      if (!isScalar(v)) return;
      const val = v.value;
      const expr = typeof val === "string" && /\$\{\{/.test(val);
      if (val !== true && val !== "true" && !expr) return;
      const line = lineAt(lc, v);
      out.push({ kind: "continue-on-error", file: rel, line, text: lineText(line), why: expr ? `continue-on-error is an expression here, and when it is true ${effect}` : `continue-on-error: true means ${effect}` });
    };
    const jobs = doc.get("jobs");
    if (!isMap(jobs)) return;
    for (const pair of jobs.items) {
      const job = pair.value;
      if (!isMap(job)) continue;
      const windows = /windows/i.test(JSON.stringify(plain(job.get("runs-on", true)) ?? ""));
      const jobShell = shellOf(job) ?? wfShell;
      const steps = job.get("steps");
      let runsTests = false;
      for (const step of isSeq(steps) ? steps.items : []) {
        if (!isMap(step)) continue;
        const uses = step.get("uses", true);
        const retry = isScalar(uses) && RETRY_ACTION.test(String(uses.value));
        const cmd = (step.get("run", true) ?? (retry ? (step.getIn(["with", "command"], true) as Node | undefined) : undefined)) as Node | undefined;
        if (!isScalar(cmd)) continue;
        const body = String(cmd.value);
        if (!body.split("\n").some((l) => splitScript(l).some((s) => isTest(s.text)))) continue;
        runsTests = true;
        // a block scalar's text starts on the line after its | or > header
        // shortcut: a folded (>) block joins lines, so its line numbers are approximate; read exactly when one shows up in a real workflow
        const first = lineAt(lc, cmd)! + (cmd.type === "BLOCK_LITERAL" || cmd.type === "BLOCK_FOLDED" ? 1 : 0);
        out.push(...scanShell(body, first, rel, stepShell(plain(step.get("shell", true)) ?? jobShell, windows), isTest));
        coe(step, "the job passes when this step fails");
        if (retry) out.push({ kind: "retry", file: rel, line: lineAt(lc, uses), text: lineText(lineAt(lc, uses)), why: `${String(uses.value).split("@")[0]} runs the tests again after a failure, so one that fails and then passes reports green` });
      }
      if (runsTests) coe(job, "the workflow passes when this job fails");
    }
  }
}
