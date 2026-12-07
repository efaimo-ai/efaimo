# Integrating efaimo

efaimo is a plain CLI, so it drops into anything that can run a command. This is the
practical guide, from local dev to CI to calling it from an agent.

## Local: pre-commit

Stop a broken skill before it lands. `.pre-commit-config.yaml`:

```yaml
repos:
  - repo: local
    hooks:
      - id: efaimo-skills
        name: efaimo check --skill
        entry: npx efaimo check --skill ./skills --strict
        language: system
        pass_filenames: false
        files: ^skills/.*SKILL\.md$
```

## CI: GitHub Actions

Fail the build on skill regressions or a context-budget blowout.

```yaml
- uses: efaimo-ai/efaimo@v0
  with:
    command: check --skill ./skills --strict
```

An MCP server goes in `target`, which reaches efaimo as one argument with its
spaces intact; `command` is split on spaces and cannot carry a quoted server
command:

```yaml
- uses: efaimo-ai/efaimo@v0
  with:
    command: check --mcp
    target: npx -y your-server
```

Ratchet MCP tool-definition cost with the budget gate (commit `base.json` once with
`npx efaimo weigh "npx -y your-server" --out base.json`):

```yaml
- run: npx efaimo weigh "npx -y your-server" --diff base.json --allow-increase 10
```

Keep every tool findable once a host defers your catalog. `--min-distinct` fails the run
when a tool owns no word the other tools lack, which means no search can return
it without also returning a competitor:

```yaml
- run: npx efaimo find "npx -y your-server" --min-distinct 100
```

Start it at the number you have today rather than at 100 and raise it as you
fix tools; the command prints the line to copy. It refuses to run on a one-tool
catalog, where the figure is 100% by construction, rather than passing.

Post the grade on the PR with `--md` (pipe into any comment action):

```yaml
- run: npx efaimo check --skill ./skills --md >> "$GITHUB_STEP_SUMMARY"
```

### Judge a pull request's green

The check goes in `target` as one argument. Fetch the whole history, so green
can find the merge base with the default branch:

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- uses: efaimo-ai/efaimo@v0
  with:
    command: green --budget 1200 --predicate green-predicate.json --cmd
    target: npm test
```

A hollow green fails the step (exit 1); red or unjudged exits 2. Inside Actions
the verdict also lands as check annotations on the changed lines and as a step
summary. `green-predicate.json` is ready for `actions/attest` with
`predicate-type: https://efaimo.com/green/v0`. This repository's own
`.github/workflows/green-release.yml` does that for every release: it judges
the change since the previous release tag and signs the predicate onto the
tarball npm serves, since an `actions/attest` subject has to be a sha256 digest
and a git commit has none.

The same judge runs inside Claude Code as a plugin, which pins the CLI version
it ships with: `/plugin marketplace add efaimo-ai/efaimo`, then
`/plugin install efaimo-green@efaimo`. The agent runs `/efaimo-green:green`
before reporting a change as done.

## CI: GitLab

```yaml
efaimo:
  image: node:24
  script:
    - npx efaimo check --skill ./skills --strict
    - npx efaimo weigh "npx -y your-server" --diff base.json --allow-increase 10
```

## Audit what an editor already loads

efaimo reads the MCP config of the tools you already use and weighs everything they
load, so you can see the context tax before you open a chat:

```bash
npx efaimo weigh --client claude-code      # also: claude-desktop, cursor, vscode
```

## Use it as an Agent Skill

efaimo ships a `SKILL.md`, so an agent that supports Agent Skills can install it and
run the checks itself:

```bash
npx skills add efaimo-ai/efaimo
```

The skill is a thin trigger; the `npx efaimo` binary does the work. It pairs with
`skills validate` (metadata) as the deeper tier (quality, cost, collisions, and the
`test` A/B harness): `npx skills validate ./skill && npx efaimo check --skill ./skill`.

## Cursor / VS Code / Windsurf

Any editor that runs tasks can run efaimo. Add a task or a keybinding to
`npx efaimo check --skill ${workspaceFolder}/skills`, and use `weigh --client cursor`
(or `vscode`) to audit the MCP servers that editor loads.

## Calling efaimo from an agent (efaimo mcp)

`efaimo mcp` runs efaimo as a small MCP server over stdio, read-only without `--green`.
It exposes two tools, `efaimo_check_skill` and `efaimo_weigh_skill`, so an agent can lint
or weigh a skill mid-session, before it commits it to context. The tools read files only: they
spawn no process, open no socket, and `test` (which spends tokens) is not exposed, so
the server is safe to call unattended.

Add it to a client config (Claude Desktop, Claude Code, Cursor, ...):

```json
{
  "mcpServers": {
    "efaimo": { "command": "npx", "args": ["-y", "efaimo", "mcp"] }
  }
}
```

Both tools take a `path` to a SKILL.md or a folder of skills and return Markdown.

efaimo holds its own server to the same bar. `efaimo check --mcp "npx -y efaimo mcp"`
grades it a quality A with a three-item 2026-07-28 migration diff: a fully
stateless server wants the 2.x MCP SDK for `server/discover`, cache fields, and
`resultType`. That SDK upgrade is the roadmap item; the server is useful today on
the current SDK.

## Programmatic use

Every capability is also a typed function. `analyzeFind`, `runFindRules` and the
two `find` renderers are exported alongside the rest; the rule
tables themselves stay private, like the other two families.

```ts
import { weighServer, introspectServer, checkSkillSet } from "efaimo";

const intro = await introspectServer({ kind: "stdio", command: "npx", args: ["-y", "my-server"], label: "my-server" });
const cost = await weighServer(intro);
console.log(cost.totals.claudeStyle);
```
