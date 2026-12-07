# provegreen

`npx provegreen` is [`efaimo green`](https://github.com/efaimo-ai/efaimo#does-the-green-bear-load)
under a short name. It takes the same flags, prints the same report and exits with
the same codes.

An agent reports a change as done because the tests pass. provegreen checks whether
that green could have gone red for this change: it runs the change's test check, plants
a failing canary where the changed tests live, runs the change's tests against the old
code, and mutates the changed lines, cheapest probe first, until one decides.

```bash
npx provegreen            # the change since the merge base with the default branch
npx provegreen --help
```

Exit 0 when no green is hollow, 1 on a hollow green, 2 when the check is red or green
cannot judge it. The rules and the verdicts are in
[Green Levels](https://github.com/efaimo-ai/efaimo/tree/main/spec/green-levels).
It runs the judged repository's tests with your user's permissions in a temporary git
worktree. green writes nothing in your checkout, but the worktree shares your `.git` and
links your `node_modules`, so a test that runs git or writes into `node_modules` reaches
them; it is not a sandbox.

Apache-2.0. Built by [efaimo ai](https://efaimo.com).
