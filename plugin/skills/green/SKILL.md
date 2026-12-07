---
name: green
description: Judge whether the tests that pass on a code change bear load before reporting the work as done. Runs efaimo green, which runs the change's test check and then tries to make it fail on purpose. Use when about to say tests pass or the work is done after changing code that has tests, when someone asks whether the tests prove the change, or when the user types /efaimo-green:green.
---

# green

A passing check proves the change only if it could have failed because of it.
`efaimo green` runs the repository's test check on the change the way CI does,
then tries to make it fail: a planted failing test in each changed test folder,
the change's tests on the base's code, and mutants on the changed lines.

## Run it

Use the `efaimo_green_check` tool from this plugin's MCP server, with `path` set
to the repository or the package that holds the change. Without the tool, run:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/efaimo.mjs" green
```

By default the change is the working tree against its merge base with the
default branch. Pass `--base <ref>` when the change starts somewhere else, and
`--cmd "<command>"` when CI runs a different check than the package's test
script. It takes from seconds to a few minutes; the same tree is answered from
a cache.

It executes the repository's tests, in a temporary git worktree. Variables
whose names look like credentials are removed from the environment, and the
HTTP proxy variables point at a closed port, so clients that honor them cannot
go out; raw sockets and DNS are not blocked, and this is not a firewall. The
worktree shares the checkout's `.git` and links its `node_modules`, so a test
that runs git or writes into `node_modules` reaches them. Run it only where you
would run the tests yourself.

## Read the verdict

| verdict | meaning | what to do |
|---|---|---|
| solid | the check failed because of the change, on purpose | report it with the reason and the replay id |
| hollow | changed test files never ran, or the check ran 0 tests | fix the config that leaves them out; do not say the tests pass |
| hollow | a planted failing test did not turn the check red | fix what swallows the failure (a pipe, `continue-on-error`, a retry) |
| hollow | no test was seen running the changed lines (tripwires green put on them stayed silent through a full run, and the check still passed with those lines throwing) | write a test that calls the changed code and checks its result; if a test already calls it, that test swallows the errors these lines throw |
| hollow | the tests also pass on the base and every mutant survived | write an assertion that fails without the change |
| unproven | the check ran and can fail, but nothing made it fail yet | say the change is untested by the check, or pin it with a test |
| red | the check fails | fix the failure first |
| nothing to check | only documentation, pictures or comments changed | nothing to judge |
| unjudged | green could not run or read the check | report the reason line as written |

Exit codes: 0 no hollow green, 1 a hollow green, 2 red or unjudged.

Quote the verdict line and its replay id when you report. Do not edit a test
or a check only to change the verdict: the verdict describes the tests, and the
work is to make them test the change.
