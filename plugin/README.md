# efaimo green

An agent reports a change as done because the tests pass. This plugin checks whether those tests could have failed for that change. It runs `efaimo green`, which runs the change's test check, plants a failing canary where the changed tests live, runs the changed tests against the old code and mutates the changed lines, cheapest probe first, until one of them decides. The verdict is solid, hollow (with the reason, and the files or lines when the reason names them), unproven, nothing to check, red or unjudged. The rules are [Green Levels v0](https://github.com/efaimo-ai/efaimo/tree/main/spec/green-levels).

```text
/plugin marketplace add efaimo-ai/efaimo
/plugin install efaimo-green@efaimo
```

## What it adds

| part | what it does |
|---|---|
| skill `green` | `/efaimo-green:green` judges the current change before Claude reports it done, and Claude tells you the verdict and what it rests on |
| MCP server `efaimo` | `efaimo_green_check` runs the judge on a repository. `efaimo_check_skill` and `efaimo_weigh_skill` lint and weigh an Agent Skill and only read files |
| hooks | after a Bash or PowerShell command that ran tests, one row goes into a local witness file: the session id, the time, the tool name, the command, its folder, the git tree id, the exit code, and whether a later command decided that exit code. When the session stops, one message says what green knows about the tree as it stands, and the session id is kept so the message is not repeated. Neither hook blocks anything |

## What it runs, writes and fetches

- **The CLI.** The skill and the MCP server start `scripts/efaimo.mjs`, which runs the first of these it finds: the file the `EFAIMO_CLI` environment variable names (a local `dist/cli.js`), the CLI built beside this plugin when it is loaded from a checkout of the efaimo repository, or `npx -y efaimo@0.8.1`. With the last one, npm downloads efaimo at exactly that version, the one this plugin ships with, and its dependencies from registry.npmjs.org into npm's cache and runs it from there; a newer efaimo is never picked up. The hooks run `node` on the files in `hooks/`, which call git and download nothing.
- **Your tests.** The skill and `efaimo_green_check` run your repository's test check several times: its test script, or the command you pass, through a shell. They run in a temporary git worktree with your user's permissions. That worktree shares your `.git` and links your `node_modules`, so a test that runs git or writes into `node_modules` reaches them. It is not a sandbox, so judge only code you would run anyway.
- **What the tests see.** Variables whose names look like credentials are removed, HOME and the temp folders move into green's own temporary folder, and the HTTP proxy variables point at a closed port, so clients that honor them cannot go out. Node's own fetch honors them from Node 24 on, where green also sets `NODE_USE_ENV_PROXY`; Node 22 prints a warning about that variable into your tests' output at every start, so there it is left unset. Raw sockets and DNS are not blocked.
- **git**, to read the change and the tree id.
- **Files.** Verdicts, witness rows and the stop hook's list of sessions already told go under your user cache folder (`efaimo/green`, or `EFAIMO_GREEN_STORE`). The worktree is deleted afterwards. green writes nothing in your checkout.
- **Nothing is sent to efaimo ai.** The plugin has no server of its own.

It needs Claude Code open in the repository, Node 22 or later and git. It judges tests run by vitest, jest, pytest, `node --test` and `go test`.

## Try it

- "The tests pass. Before you call this done, run /efaimo-green:green on the change."
- "Did the test you just added fail on the code before your change?"
- "Judge whether the green on this branch bears load against main."

## Security and support

Report a vulnerability to security@efaimo.ai. For questions and bugs, open an issue at https://github.com/efaimo-ai/efaimo/issues or write to hello@efaimo.ai.

Apache-2.0. Built by [efaimo ai](https://efaimo.com).
