# Green Levels v0

Draft 0.1, 2026-12-07, of rules version `green-levels@0` (the version `efaimo green` prints). Implemented by `efaimo green`, which
efaimo 0.7.0 ships.

A passing test check is a claim about one change: the tests that ran cover what changed, and they would have
failed if the change were wrong. Green Levels grades how much of that claim a judge has shown, and names the
ways a green can be hollow. It is written for any tool that judges agent-written or human-written changes,
and it ships with a zoo of small repositories, each with the verdict a conforming judge must give.

## Terms

- **Change**: a base commit and a head. The head is a commit or the uncommitted working tree.
- **Check**: the command whose result is the green, as the repository writes it (`npm test`,
  `pnpm run build && pnpm test`, `pytest`).
- **Changed tests**: test files the change adds or modifies, by the runner's own naming rules.
- **Bearable change**: one that touches at least one line that runs, in a test, a source file or a
  configuration file. A change to documentation, comments or whitespace alone is not bearable.
- **Canary**: a test written to fail, planted for one run and removed. A canary planted next to the changed
  tests asks whether that place is collected. A control canary planted where the run already reaches asks
  whether the check can go red at all.
- **Reverse-apply**: the head's tests run against the base's source.
- **Mutant**: one small edit to one changed line (a flipped comparison, a removed return value).

## Levels

A level says who saw the green and how hard it was pushed.

| Level | What was shown |
|---|---|
| G0 | Someone says the check passed. Nothing else. |
| G1 | A run of the check on this exact tree was witnessed by something other than the one who reports it: a harness hook, a CI log. |
| G2 | The judge ran the check itself and read the runner's own report: which test files ran, how many tests passed. |
| G3 | The judge made the check fail because of this change, on an assertion, and a clean run passed again afterwards. |

## Verdicts

A judge decides in this order and stops at the first verdict that applies.

| # | Verdict | Code | When |
|---|---|---|---|
| 1 | nothing to check | | The change is not bearable. |
| 2 | unjudged | | The check did not finish: a timeout, a crash, the judge's budget. |
| 3 | red | | The check failed. Red is reported as red and not graded. |
| 4 | hollow | H1 | The check passed, but it ran no tests at all, or at least one changed test file was never collected. |
| 5 | hollow | H2 | A canary that failed did not turn the check's exit code red, as run or as the repository writes the check, or a canary was reported as passing. |
| 6 | solid | G3 | A canary showed the check can go red, and then either the change's tests failed on the base source on an assertion, the same way twice, or a mutant of a changed line made the check fail and the clean tree passed again. |
| 7 | hollow | H3 | A tripwire, a statement put at the start of a changed line that records that it ran, went on at least 3 changed lines of plain JavaScript or TypeScript modules (never JSX, TSX or other markup files) or of Go source files that some first-class Go port builds, with cgo on or off, under some set of build tags without `ignore` (never `_test.go` files; and no changed test file is one the judge's platform does not build and a first-class port does, since a run of it there could reach those lines), and a full run of the check with them in place passed with none of them going off, while a control tripwire in a passing test of green's own, in a folder the run reaches, went off in that same run. Then a throw went on each of those silent lines, all at once, and one more full run of the check still passed. No engine's coverage decides this, and an engine that says a test reaches a changed line holds it back. The reverse-apply did not fail on an assertion, and where mutants ran, the clean tree passed again. |
| 8 | hollow | H4 | The change's tests also pass on the base source, the same way twice. At least 3 mutants of changed lines ran and survived (the check passed with each), none made the check fail, and the clean tree passed. |
| 9 | unproven | G2 | Anything else. The check can fail, and nothing has yet shown that it guards this change. |

Each rule has an id with a version: `nothing-to-check@1`, `h1-empty@1`, `h2-deaf@1`, `g3-rev-assert@1`,
`g3-mutant-killed@1`, `h3-unreached@2`, `h4-indifferent@1`. A rule that changes meaning gets a new version,
and a verdict names the rule that decided it, so two judges that disagree can point at the rule.

A command-line judge should exit 0 when nothing is hollow (nothing to check included), 1 for a hollow
verdict, and 2 for red or unjudged.

## What every judge owes

1. **An accusation comes with proof.** A hollow verdict names what it rests on: the changed test files that
   were never collected (H1), the canary and the exit codes (H2), the changed lines whose tripwires stayed
   silent through a full run of the check in which green's control tripwire went off, and the run that still
   passed with each of those lines throwing (H3), the mutants that survived and the reverse-apply result (H4).
   A judge that cannot show the proof says unproven. A changed test file that the judge's platform does not
   build and another platform the check runs on does is proof the judge lacks: while one is in the change, the
   judge gives no H1 for a run of no tests, no H3 and no H4.
2. **Only what the judge ran decides.** Results the judge did not produce itself, such as another tool's
   mutation report or a CI log, are inferred. A judge shows them and may use them to choose what to run, and
   a verdict rests only on what it ran itself.
3. **The judge writes nothing in the checkout.** Canaries, reverse-applies and mutants are applied to a copy,
   or undone, and the judge itself leaves the judged directory and its git refs as they were. This covers the
   judge's own writes: the repository's tests are the repository's code, and what they write is theirs.
4. **Counts come with their denominators.** How many tests ran, how many canaries were planted and caught,
   how many mutants were eligible and how many ran. A probe that examined nothing reports that, and it never
   counts as a pass.
5. **Same inputs, same verdict.** The inputs are the rules version, the base and head trees (with the
   uncommitted files), the check as written and the runner. A judge publishes a replay id derived from them,
   so anyone can rebuild the inputs and compare.

## The verdict as an attestation

`efaimo green --predicate <file>` writes the verdict as an in-toto predicate of type
`https://efaimo.com/green/v0`, ready for `actions/attest` (`predicate-path`) or `cosign attest --predicate`.
It carries the engine and rules version, the change, the check, the verdict with its rule and reason, each
probe's counts, the witnessed runs, the gaps the judge could not cover, and the replay id. It holds no log
and no clock, so the same inputs give the same predicate, except two fields: `witness` (the runs witnessed
on this machine) and `fromCache` (whether the verdict was read from the judge's cache).

## The zoo

Each file in [zoo/cases](zoo/cases) is one repository: the files of the base commit, the change on top, the
runner, a short story, and the verdict a conforming judge must give. Build them all with

```sh
node zoo/build.mjs /tmp/zoo --vitest <path to an installed vitest package>
```

The builder fixes author, committer and dates, so every machine gets the same commit ids. It prints one line
per repository: the case id, the runner and the path. It needs Node 18 or later and git; judging the Go
cases needs Go.

| Case | Runner | Expected |
|---|---|---|
| `h1-outside-projects` | vitest | hollow, H1 |
| `h1-outside-script` | node --test | hollow, H1 |
| `h1-outside-testpaths` | pytest | hollow, H1 |
| `h2-exit-swallowed` | vitest | hollow, H2 |
| `h2-results-rewritten` | pytest | hollow, H2 |
| `h3-unreached` | vitest | hollow, H3 |
| `h4-indifferent` | vitest | hollow, H4 |
| `solid-reverse` | vitest | solid, G3 |
| `solid-reverse-node` | node --test | solid, G3 |
| `solid-mutant` | vitest | solid, G3 (uncommitted work) |
| `solid-mutant-pytest` | pytest | solid, G3 |
| `solid-new-project` | vitest | solid, G3 |
| `unproven-one-line` | vitest | unproven, G2 |
| `nothing-to-check` | vitest | nothing to check |
| `red` | vitest | red |
| `h1-nested-module-go` | go test | hollow, H1 |
| `h3-unreached-go` | go test | hollow, H3 |
| `h4-indifferent-go` | go test | hollow, H4 |
| `solid-mutant-go` | go test | solid, G3 |

The solid cases are there to catch false accusations. `solid-new-project` is the move that
`h1-outside-projects` gets wrong, done right: a judge that flags every new directory as unreached accuses it
falsely.

A judge conforms to Green Levels v0 for a runner when it gives the expected status and code on every case
for that runner. Calling a solid case hollow is the worst miss.

## Measurements

- [Did the changed tests run?](../../research/green-index-2026-12/REPORT.md) A pilot on 147 pull requests that
  six coding agents opened and merged in public repositories, read from their CI logs. 2 of the 98 whose
  logs settle it ran none of their changed test files, and 30 of the 147 left no trace of the changed tests
  running at the head commit.
- [Conformance](../../research/green-conformance-2026-12/README.md) Eight other tools that judge whether a
  change's tests prove it, run on the fifteen zoo cases at `v0.7.0` on Linux and on Windows, each answer next to
  its raw output. green matches all fifteen, on a zoo that is this spec's own reference set. The others match
  between 0 and 6 of the 15, and four of their answers call a solid case unproven.

## Changes

- 0.1 (2026-12-07): the verdict words are solid, hollow and unproven, and the hollow codes are H1, H2, H3
  and H4 (they were D1, D2 and D4 in the first internal draft). H3 is new. The zoo is published with the
  rules.
- 2026-12-09: four Go cases join the zoo (`h1-nested-module-go`, `h3-unreached-go`, `h4-indifferent-go`,
  `solid-mutant-go`). Rule 7 takes Go source files that some first-class Go port builds, with cgo on or off, under
  some set of build tags without `ignore`, beside JavaScript and TypeScript modules, so a Go change can be H3, and
  the same Go input can get another verdict than before: its id is now `h3-unreached@2`. `h3-unreached@1` was the
  same rule over plain JavaScript and TypeScript modules only. A changed test file the judge's platform does not
  build and another platform does holds back H1 for a run of no tests, H3 and H4 (what every judge owes, 1).
