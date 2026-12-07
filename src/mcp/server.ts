import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { checkSkillSet } from "../check/check.js";
import { weighSkills } from "../weigh/weigh.js";
import { findSkills } from "../skills/parse.js";
import { renderCheckMarkdown, renderSkillSetMarkdown, renderWeighMarkdown } from "../reporters/markdown.js";
import { VERSION } from "../version.js";

/**
 * `efaimo mcp`: a small MCP server, read-only without --green, that exposes the skill checks to an
 * agent, so it can lint or weigh a skill mid-session before committing it to
 * context. Deliberately narrow: the tools only read files. They spawn no process
 * and open no socket (unlike `check --mcp`, which connects to a live server), and
 * `test` is not exposed at all because it spends tokens. That keeps the surface
 * safe for an agent to call unattended.
 *
 * Built on the 2.x SDK line since 0.5.0. The 1.x line speaks 2025-11-25 and
 * cannot answer `server/discover` or carry the SEP-2549 cache fields, so this
 * server failed two MUST-level items of the specification the rest of this tool
 * audits other servers against, and the skill this project publishes about that
 * migration opens with "upgrade the SDK first". It was the only server we ship
 * and the only one we had not migrated.
 *
 * `serveStdio` owns the era decision rather than this file: the opening exchange
 * selects it, one instance is pinned for the connection, and a 2025-era client
 * that opens with `initialize` is still served. Registering the tools once, on a
 * factory that serves both eras, is the whole reason to use it instead of
 * wiring a transport by hand.
 */

// Both tools only read local files, so the same hints apply: safe to call without
// a confirmation, safe to repeat, and not reaching out to any external service.
const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

// One shared shape. `.min(1)` is the schema saying what `requireString` used to
// say at runtime: an empty path is not a path. Under the 2.x registration the
// SDK validates against this before the handler runs, so the check moved from
// our code into the contract, which is where a client can also see it.
const pathInput = (what: string) => z.object({ path: z.string().min(1).describe(what) });

const CHECK_DESCRIPTION =
  "Lint an Agent Skill, or a folder of skills, for spec compliance, trigger quality, " +
  "context-window cost, reference integrity, and injection hygiene. Returns a grade from " +
  "A to F and the findings. Read-only: reads files only.";

const WEIGH_DESCRIPTION =
  "Measure the context-window token cost of an Agent Skill: the metadata loaded into every " +
  "session and the body loaded when the skill triggers. Returns token counts per skill. " +
  "Read-only: reads files only.";

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const failure = (e: unknown) => ({
  content: [{ type: "text" as const, text: `error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true,
});

const GREEN_DESCRIPTION =
  "Judge whether the tests that pass on a code change bear load: runs the repository's own test check on the " +
  "change, then tries to make it fail on purpose (a planted failing test, the change's tests on the base's code, " +
  "mutants on changed lines, from StrykerJS or mutmut when the repository has it). Returns solid (the check failed because of the " +
  "change), hollow (the changed tests never ran, the check cannot fail, no test reaches the changed lines, or nothing " +
  "notices the change), unproven, nothing to check (only documentation, pictures or comments changed), red or " +
  "unjudged, with the reason and a replay id. " +
  "Call it before reporting that work is done because tests pass. It EXECUTES the repository's tests, in a " +
  "temporary git worktree. Variables whose names look like credentials are removed from the environment, and the HTTP " +
  "proxy variables point at a closed port, so clients that honor them cannot go out; raw sockets and DNS are not " +
  "blocked, and this is not a firewall. green writes nothing in the checkout; the worktree shares its .git and links " +
  "its node_modules, so a test that runs git or writes into node_modules reaches them. " +
  "Takes from seconds to a few minutes; the same tree is answered from a cache.";

// Not read-only: it runs the judged repository's code, which can reach the network. green writes nothing in the
// checkout, and it is repeatable.
const RUNS_CODE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const greenInput = z.object({
  path: z.string().min(1).describe("The repository, or a package inside it, whose change is judged."),
  base: z.string().min(1).optional().describe("Judge the change since this commit. Default: the merge base with the default branch, else HEAD when the tree has uncommitted changes, else HEAD^."),
  head: z.string().min(1).optional().describe("Judge this commit instead of the working tree."),
  cmd: z.string().min(1).optional().describe("The test check as CI runs it, run through a shell in the worktree. Default: the package's test script, else pytest, else for a Go module its `make test` recipe, the `go test` step in CI, or `go test ./...`."),
  budget_seconds: z.number().int().min(10).max(1800).optional().describe("Time budget for every probe together. Default 300."),
});

export interface McpOptions {
  /** also expose efaimo_green_check, which runs the judged repository's tests */
  green?: boolean;
}

export function buildMcpServer(opts: McpOptions = {}): McpServer {
  const server = new McpServer({ name: "efaimo", version: VERSION }, { capabilities: { tools: {} } });

  if (opts.green) {
    server.registerTool(
      "efaimo_green_check",
      { description: GREEN_DESCRIPTION, inputSchema: greenInput, annotations: RUNS_CODE },
      async ({ path, base, head, cmd, budget_seconds }) => {
        try {
          const { runGreen, exitCode } = await import("../green/green.js");
          const { PrettyUi } = await import("../green/render.js");
          let out = "";
          const ui = new PrettyUi((s) => (out += s), 80, false);
          const report = await runGreen({ cwd: path, base, head, cmd, budgetMs: (budget_seconds ?? 300) * 1000, network: false, mutants: 10, ui });
          ui.verdict(report);
          return text(`${out.trimEnd()}\nexit ${exitCode(report.verdict)} · replay ${report.replay}`);
        } catch (e) {
          return failure(e);
        }
      },
    );
  }

  server.registerTool(
    "efaimo_check_skill",
    {
      description: CHECK_DESCRIPTION,
      inputSchema: pathInput("Path to a SKILL.md file or a directory that contains skills."),
      annotations: READ_ONLY,
    },
    async ({ path }) => {
      try {
        const res = await checkSkillSet(path, path);
        if (res.perSkill.length === 1 && res.setFindings.length === 0) {
          return text(renderCheckMarkdown(res.perSkill[0]!.report));
        }
        return text(renderSkillSetMarkdown(res));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "efaimo_weigh_skill",
    {
      description: WEIGH_DESCRIPTION,
      inputSchema: pathInput("Path to a SKILL.md file or a directory that contains skills."),
      annotations: READ_ONLY,
    },
    async ({ path }) => {
      try {
        const set = findSkills(path);
        if (!set.skills.length) throw new Error(`no SKILL.md found under "${path}"`);
        return text(renderWeighMarkdown(await weighSkills(set)));
      } catch (e) {
        return failure(e);
      }
    },
  );

  return server;
}

export async function runMcpServer(opts: McpOptions = {}): Promise<void> {
  // A factory, not an instance: `serveStdio` pins one per connection after the
  // opening exchange tells it which era it is talking to.
  serveStdio(() => buildMcpServer(opts), {
    onerror: (e) => console.error(`efaimo mcp: ${e.message}`),
  });
  console.error(`efaimo mcp v${VERSION}: read-only skill tools${opts.green ? " and efaimo_green_check, which runs tests," : ""} ready on stdio`);
  // stdin holds the process open; there is nothing to await. Returning a promise
  // that never settles would only make the shutdown path harder to read.
  await new Promise<void>(() => {});
}
