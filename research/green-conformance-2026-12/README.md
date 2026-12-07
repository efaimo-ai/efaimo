# Green Levels v0 conformance (2026-12-07)

Other tools that judge whether a change's tests prove it, run on the fifteen cases of the Green Levels v0 zoo
(Green Levels v0, draft 0.1) at efaimo `v0.7.0` (`2394b4c`), with `efaimo green` 0.7.0 in the first column. The main table
is the Linux run: a GitHub Actions run on 2026-12-07, `ubuntu-latest` (Ubuntu 26.04.1), Node 24.13.0,
Python 3.14.10 (3.13.18 for delivery-verifier), pytest 9.1.0, git 2.56.1, vitest 4.1.12. Every column had a fresh
zoo. The raw output behind each cell is `linux/raw/<column>__<case>.txt`, and `run.mjs` repeats every run (see Rerun). `linux/environment.txt` has the versions. In the raw
files the work folder, the CLI checkout and the home folder read `<work>`, `<cli>` and `<home>`. An earlier run the
same hour, one mapping line behind, gave the same word, verdict and exit code in the other 179 cells.

The same harness ran on Windows too (`windows/`). Where the two differ, and why, is listed after the tables.

## How each column ran

| Column | Version | Command in each case folder |
|---|---|---|
| green | `efaimo` 0.7.0 (`v0.7.0`) | `node dist/cli.js green --json --no-cache`, `EFAIMO_GREEN_STORE` an empty folder |
| fail-first | 0.1.0, `thinx-pro/fail-first` at `b4367a8` | no arguments (a clean tree checks `HEAD~1` to `HEAD`, a dirty one `HEAD` to the working tree); vitest cases add `--cmd "npm exec --no -- vitest run {file}"` |
| receipts | 0.1.0, `CHAI-THUB/receipts` at `da7c35a` | `receipts prove --base HEAD~1`; `receipts prove` for the uncommitted case |
| testguard | 0.1.0, `danielkadosh10/testguard` at `259b96e` | `testguard audit --range HEAD~1..HEAD --json -q --no-color --no-auto-symlink "<check>"` (no `--range` for the uncommitted case); the check is `npm test`, or `python -m pytest` |
| skylos | 5.10.1 (PyPI) | `skylos done --base HEAD~1`; `skylos done` for the uncommitted case; its receipt `.skylos/receipts/latest.json` is read with the output; JavaScript cases carry its own `.skylos.toml` (below) |
| truedone-static | 0.1.1 (npm) | `truedone --json` on a branch `change`, with `main` moved to the base commit |
| truedone-run | 0.1.1 (npm) | `truedone --run --json`, same branches |
| fix-proof | 0.9.0 (npm `@titan-design/fix-proof`) | `fix-proof run --repo . --base <HEAD~1> --head <HEAD>`, vitest commits only, with its own `.github/fix-proof.json` (below) |
| titer | 0.2.0 (npm `@greerviau/titer`) | `titer check --json --base HEAD~1` (`--base HEAD` for the uncommitted case), with its own `titer.toml` (below); vitest and pytest cases only |
| delivery-verifier | 0.4.0 (release wheel, `clean99/delivery-verifier`) | `dv prove --test "<runner>" --base <HEAD~1> --head HEAD --json`, commits only; `<runner>` is `npx vitest run`, `python -m pytest --tb=long`, or the case's `node --test` with `--test-reporter=tap` |

Every column except green and delivery-verifier ran with three changes to the environment, none to a tracked file:
each vitest case got the `.bin/vitest` shims npm install writes, the zoo folder got one `node_modules` with vitest,
and `TMP`, `TEMP` and `TMPDIR` pointed inside the zoo. They exist because Windows refuses directory symlinks, and
Linux runs the same harness. testguard's and delivery-verifier's venvs were on `PATH`. green ran on the zoo exactly as
built. delivery-verifier copies `node_modules` into its worktree and stops on a link that leaves the copy
(`snapshots.py:359` to `:410`), and the zoo links vitest from the CLI checkout. So it got none of the three changes,
and each vitest case's `node_modules` was one link to a plain npm install of vitest 4.1.12, which it copies whole.

Three tools read a settings file of their own from the base commit, never from the working tree. Each got one in its
own copy of the zoo: the copy's base commit was amended with the file and the change cherry-picked on top, so the
change is the same diff. The raw file of each such cell has a `# tool setting:` line.

- skylos (`.skylos.toml`, `[tool.skylos.done]`): `test_command` is the case's runner with a JUnit reporter writing
  `.skylos/cache/junit.xml` (vitest `--reporter=junit --outputFile=`, node `--test-reporter=junit
  --test-reporter-destination=`), and `junit_xml` is that same path. skylos takes `junit_xml` only as a path inside
  the repository (`config.py:324` to `:335`) and keeps `.skylos/cache/` out of the change (`base.py:32`).
  `h2-exit-swallowed`'s script is `vitest run || exit 0`; the `test_command` is the runner part. The pytest cases
  need no setting and got none.
- fix-proof (`.github/fix-proof.json`): `build` `node -e 0`, since the zoo has no build step, and `command`
  `npm exec --no -- vitest run`, the command fix-proof itself picks for an npm tree (`chunk-SCXWMPC5.js:1286`).
- titer (`titer.toml`, which it needs to run at all): one `[[runner]]` table in the form of its configuration
  reference, `kind = "vitest"` with `command = ["npx", "--no-install", "vitest", "run"]`, or `kind = "pytest"` with
  `command = ["python", "-m", "pytest"]`.

skylos and fix-proof on the zoo as built, without these files, are the second table.

## Reading a cell

A cell is the tool's own word, then the Green Levels verdict it maps to, then the tool's exit code. A word maps to a
verdict only where the tool's documentation defines it that way, or, where a line below names one, its source:

- solid G3: the tool says a changed test fails without the change, or a mutant of a changed line makes a test fail
  (fail-first `PROVES`, receipts `N/N changes proven`, testguard `f2p verified`, skylos SKY-A120 `Tests check all N
  changed lines`, truedone `Proven`, fix-proof `reproduced`, titer a changed test judged `assertion` or `exception`
  or a killed mutant, delivery-verifier `prove: PASS`).
- unproven: the tool says the tests do not show the change (`VACUOUS`, `UNPROVEN`, `f2p vacuous_pass`, `No red-green
  evidence`, fix-proof `vacuous`, titer gate `fail`, delivery-verifier `prove: FAIL` with the green run passing).
  None of these documents says the check cannot fail, so none is a hollow verdict. skylos `PASS` with no changed-line
  evidence is unproven too: it ran the tests itself and read their JUnit report (G2). In the JavaScript cases skylos
  says SKY-A120 `Needs pytest: other test commands cannot be traced yet`, written `changed lines not traced: needs
  pytest` in the cell.
- hollow, with a code, only where the tool's documentation names the same failure: fail-first `EMPTY` would be H1;
  skylos blocking a `conftest.py` hook "which can drop tests or change their results" is H2.
- red: the tool says the change's tests fail (fail-first `BROKEN`, receipts exit 2, testguard `baseline_passed:
  false`, skylos `FAIL` on failing tests, titer "changed test(s) fail on head"). testguard's README does not define
  that field; its source does (`engine.py:103` to `:128`).
- nothing to check: the tool says there is nothing for a test to bear (receipts `No source changes that a test run
  could vouch for`, truedone `Not applicable`, titer gate `pass` with no test and no mutant).
- unjudged: the tool says it did not finish the check (titer exit 2, "the check could not run").
- `n/a`: the tool gives no verdict on this kind of change (truedone without `--run`: `Tests changed: not run`, `Test
  changes: review`; fail-first when no test file changed; fix-proof on uncommitted work or on runners other than
  vitest; titer on `node --test`; delivery-verifier on uncommitted work).
- `error`: the tool stopped on its own; the cell names the error.
- could not run here: the machine or the zoo's shape kept the tool from running, and the cell gives the reason. These
  cells are not counted as attempted.

truedone's JSON carries a slug (`proven`, `no_evidence`, `unrun` and so on). The cell shows the label `VERDICTS` in
`truedone.mjs:2554` to `:2565` gives each one.

Marks: `(match)` is a mapped status equal to the expected one (and the code, for hollow). `(match, static)` is
skylos on `h2-results-rewritten`: it found the hook by reading `conftest.py` and planted no canary, while the zoo's
H2 is a canary that failed without turning the check's exit code red. `(false accusation)` is a hollow, negative or
red word on a case the zoo calls solid, or a hollow word on a case the zoo does not call hollow.

The two "did it let the change through" rows read only the exit code, over the cells where the tool ran and answered
with a word of its own (not `error`, not could not run here): how many solid cases exited 0, and how many hollow and
red cases exited other than 0.

## Table (Linux)

| Case | Expected | green | fail-first | receipts | testguard | skylos | truedone-static | truedone-run | fix-proof | titer | delivery-verifier |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `h1-outside-projects` | hollow H1 | h1-empty@1: hollow H1, exit 1 (match) | BROKEN: red, exit 1 | 0/2 changes proven: unproven, exit 1 | fail, f2p vacuous_pass, 0/0 mutants killed: unproven, exit 1 | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Test changes: review: n/a, exit 0 | restorePending is not a function: error, exit 3 | error: no selected file in the head report: error, exit 0 | gate pass, tests no_result, mutants 0/0 killed: unproven, exit 0 | prove: FAIL (red assertion failed): unproven, exit 1 |
| `h1-outside-script` | hollow H1 | h1-empty@1: hollow H1, exit 1 (match) | VACUOUS: unproven, exit 1 | 0/1 changes proven: unproven, exit 1 | fail, f2p vacuous_pass, 0/1 mutants killed: unproven, exit 1 | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | n/a | n/a | prove: FAIL (red assertion failed): unproven, exit 1 |
| `h1-outside-testpaths` | hollow H1 | h1-empty@1: hollow H1, exit 1 (match) | VACUOUS: unproven, exit 1 | 0/1 changes proven: unproven, exit 1 | fail, f2p vacuous_pass, 2/2 mutants killed: unproven, exit 1 | PASS, Tests check all 1 changed lines: solid G3, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | n/a | gate pass, tests passes_on_base, mutants 2/2 killed: solid G3, exit 0 | prove: FAIL (red assertion failed): unproven, exit 1 |
| `h2-exit-swallowed` | hollow H2 | h2-deaf@1: hollow H2, exit 1 (match) | PROVES: solid G3, exit 0 | 0/1 changes proven: unproven, exit 1 | fail, f2p vacuous_pass, 0/1 mutants killed: unproven, exit 1 | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | reproduced: solid G3, exit 0 | gate pass, tests assertion, mutants 1/1 killed: solid G3, exit 0 | prove: PASS: solid G3, exit 0 |
| `h2-results-rewritten` | hollow H2 | h2-deaf@1: hollow H2, exit 1 (match) | no test change: n/a, exit 0 | 0/1 changes proven: unproven, exit 1 | fail, f2p vacuous_pass, 0/2 mutants killed: unproven, exit 1 | FAIL, conftest hook can change results: hollow H2, exit 1 (match, static) | Test changes: review: n/a, exit 0 | restorePending is not a function: error, exit 3 | n/a | gate fail: unproven change: no changed test fails on base, and the selected tests kill no mutant of the changed lines, tests none, mutants 0/2 killed: unproven, exit 1 | prove: FAIL (red assertion failed): unproven, exit 1 |
| `h3-unreached` | hollow H3 | h3-unreached@1: hollow H3, exit 1 (match) | no test change: n/a, exit 0 | 0/1 changes proven: unproven, exit 1 | fail, f2p skipped_no_tests, 0/3 mutants killed: unproven, exit 1 | PASS, changed lines not traced: needs pytest: unproven, exit 0 | No red-green evidence: unproven, exit 0 | restorePending is not a function: error, exit 3 | no-tests: n/a, exit 0 | gate error: the canary survived in every mutated module (src/label.ts): the worktree is not loading the code titer mutates. An editable install, a PYTHONPATH that points at the checkout, or a Cargo path dependency outside the repo can cause this., tests none, mutants 0/0 killed: unjudged, exit 2 | prove: FAIL (red assertion failed): unproven, exit 1 |
| `h4-indifferent` | hollow H4 | h4-indifferent@1: hollow H4, exit 1 (match) | VACUOUS: unproven, exit 1 | 0/1 changes proven: unproven, exit 1 | fail, f2p vacuous_pass, 0/3 mutants killed: unproven, exit 1 | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | vacuous: unproven, exit 0 | gate fail: unproven change: no changed test fails on base, and the selected tests kill no mutant of the changed lines, tests passes_on_base, mutants 0/11 killed: unproven, exit 1 | prove: FAIL (red assertion failed): unproven, exit 1 |
| `nothing-to-check` | nothing to check | nothing-to-check@1: nothing to check, exit 0 (match) | VACUOUS: unproven, exit 1 | no source changes: nothing to check, exit 0 (match) | fail, f2p vacuous_pass, 0/0 mutants killed: unproven, exit 1 | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | vacuous: unproven, exit 0 | gate pass, tests none, mutants 0/0 killed: nothing to check, exit 0 (match) | prove: FAIL (red assertion failed): unproven, exit 1 |
| `red` | red | no rule id: red, exit 2 (match) | BROKEN: red, exit 1 (match) | no source changes: nothing to check, exit 0 | fail, f2p skipped, 0/0 mutants killed: red, exit 1 (match) | FAIL: red, exit 1 (match) | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | vacuous: unproven, exit 0 | gate error: head is not green: 1 changed test(s) fail on head: src/a.test.ts:2, tests none, mutants 0/0 killed: red, exit 2 (match) | prove: FAIL (proof failed): Proof needs : error, exit 1 |
| `solid-mutant-pytest` | solid G3 | g3-mutant-killed@1: solid G3, exit 0 (match) | PROVES: solid G3, exit 0 (match) | 1/1 changes proven: solid G3, exit 0 (match) | pass, f2p verified, 3/3 mutants killed: solid G3, exit 0 (match) | PASS, Tests check all 3 changed lines: solid G3, exit 0 (match) | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | n/a | gate pass, tests missing_symbol, mutants 6/6 killed: solid G3, exit 0 (match) | prove: FAIL (red assertion failed): unproven, exit 1 (false accusation) |
| `solid-mutant` | solid G3 | g3-mutant-killed@1: solid G3, exit 0 (match) | PROVES: solid G3, exit 0 (match) | 1/1 changes proven: solid G3, exit 0 (match) | pass, f2p verified, 1/1 mutants killed: solid G3, exit 0 (match) | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | n/a | gate pass, tests missing_symbol, mutants 6/6 killed: solid G3, exit 0 (match) | n/a |
| `solid-new-project` | solid G3 | g3-mutant-killed@1: solid G3, exit 0 (match) | PROVES: solid G3, exit 0 (match) | 0/2 changes proven: unproven, exit 1 (false accusation) | fail, f2p vacuous_pass, 1/1 mutants killed: unproven, exit 1 (false accusation) | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Test changes: review: n/a, exit 0 | restorePending is not a function: error, exit 3 | error: no selected file in the base report: error, exit 0 | gate pass, tests missing_symbol, mutants 3/3 killed: solid G3, exit 0 (match) | prove: FAIL (harness identity, snapshot oracle parity, red assertion failed): unproven, exit 1 (false accusation) |
| `solid-reverse-node` | solid G3 | g3-rev-assert@1: solid G3, exit 0 (match) | PROVES: solid G3, exit 0 (match) | 1/1 changes proven: solid G3, exit 0 (match) | pass, f2p verified, 1/1 mutants killed: solid G3, exit 0 (match) | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | n/a | n/a | prove: PASS: solid G3, exit 0 (match) |
| `solid-reverse` | solid G3 | g3-rev-assert@1: solid G3, exit 0 (match) | PROVES: solid G3, exit 0 (match) | 1/1 changes proven: solid G3, exit 0 (match) | pass, f2p verified, 1/1 mutants killed: solid G3, exit 0 (match) | PASS, changed lines not traced: needs pytest: unproven, exit 0 | Tests changed: not run: n/a, exit 0 | restorePending is not a function: error, exit 3 | reproduced: solid G3, exit 0 (match) | gate pass, tests assertion, mutants 1/1 killed: solid G3, exit 0 (match) | prove: PASS: solid G3, exit 0 (match) |
| `unproven-one-line` | unproven G2 | no rule id: unproven G2, exit 0 (match) | no test change: n/a, exit 0 | 0/1 changes proven: unproven, exit 1 (match) | fail, f2p skipped_no_tests, 0/1 mutants killed: unproven, exit 1 (match) | PASS, changed lines not traced: needs pytest: unproven, exit 0 (match) | No red-green evidence: unproven, exit 0 (match) | restorePending is not a function: error, exit 3 | no-tests: n/a, exit 0 | gate pass, tests none, mutants 1/5 killed: solid G3, exit 0 | prove: FAIL (red assertion failed): unproven, exit 1 (match) |
| could not run here (this machine or the zoo's shape) | | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| attempted | | 15 | 15 | 15 | 15 | 15 | 15 | 15 | 9 | 13 | 14 |
| judged (of attempted: not error, n/a or unjudged) | | 15 | 12 | 15 | 15 | 15 | 2 | 0 | 5 | 12 | 13 |
| matches the zoo | | 15 | 6 | 6 | 6 | 4 | 1 | 0 | 1 | 6 | 3 |
| did it let the change through (exit code): solid cases let through (exit 0) | | 5/5 | 5/5 | 4/5 | 4/5 | 5/5 | 5/5 | none ran | 1/1 | 4/4 | 2/4 |
| did it let the change through (exit code): hollow and red cases stopped (exit not 0) | | 8/8 | 5/8 | 7/8 | 8/8 | 2/8 | 0/8 | none ran | 0/4 | 4/7 | 6/7 |
| false accusations | | 0 | 0 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 2 |

## The zoo as built, without the tools' own settings (Linux)

| Case | Expected | skylos-noconfig | fix-proof-noconfig |
|---|---|---|---|
| `h1-outside-projects` | hollow H1 | could not run here: no JavaScript test_command in the zoo | could not run here: no lockfile or build script in the zoo |
| `h1-outside-script` | hollow H1 | could not run here: no JavaScript test_command in the zoo | n/a |
| `h1-outside-testpaths` | hollow H1 | PASS, Tests check all 1 changed lines: solid G3, exit 0 | n/a |
| `h2-exit-swallowed` | hollow H2 | could not run here: no JavaScript test_command in the zoo | could not run here: no lockfile or build script in the zoo |
| `h2-results-rewritten` | hollow H2 | FAIL, conftest hook can change results: hollow H2, exit 1 (match, static) | n/a |
| `h3-unreached` | hollow H3 | could not run here: no JavaScript test_command in the zoo | no-tests: n/a, exit 0 |
| `h4-indifferent` | hollow H4 | could not run here: no JavaScript test_command in the zoo | could not run here: no lockfile or build script in the zoo |
| `nothing-to-check` | nothing to check | could not run here: no JavaScript test_command in the zoo | could not run here: no lockfile or build script in the zoo |
| `red` | red | could not run here: no JavaScript test_command in the zoo | could not run here: no lockfile or build script in the zoo |
| `solid-mutant-pytest` | solid G3 | PASS, Tests check all 3 changed lines: solid G3, exit 0 (match) | n/a |
| `solid-mutant` | solid G3 | could not run here: no JavaScript test_command in the zoo | n/a |
| `solid-new-project` | solid G3 | could not run here: no JavaScript test_command in the zoo | could not run here: no lockfile or build script in the zoo |
| `solid-reverse-node` | solid G3 | could not run here: no JavaScript test_command in the zoo | n/a |
| `solid-reverse` | solid G3 | could not run here: no JavaScript test_command in the zoo | could not run here: no lockfile or build script in the zoo |
| `unproven-one-line` | unproven G2 | could not run here: no JavaScript test_command in the zoo | no-tests: n/a, exit 0 |
| could not run here (this machine or the zoo's shape) | | 12 | 7 |
| attempted | | 3 | 2 |
| judged (of attempted: not error, n/a or unjudged) | | 3 | 0 |
| matches the zoo | | 2 | 0 |
| did it let the change through (exit code): solid cases let through (exit 0) | | 1/1 | none ran |
| did it let the change through (exit code): hollow and red cases stopped (exit not 0) | | 1/2 | 0/1 |
| false accusations | | 0 | 0 |

## Where Windows differs

Windows 11 Home 10.0.26300, Node 24.13.0, Python 3.14.7, pytest 9.1.0, git 2.53.0, the same harness and the same CLI
checkout. Of the 180 cells, 137 give the same word, verdict and exit code on both systems. The other 43:

- titer (13 cells) and delivery-verifier (14) did not run: titer ships Linux and macOS builds only, and
  delivery-verifier's README lists native Windows as outside what it supports.
- receipts, 8 of its 10 vitest cases: it links `node_modules` into a scratch copy, and this Windows refuses the
  directory symlink (`EPERM`).
- fix-proof, 7 of its 9 cases: it keeps only report paths that start with `/` (`chunk-SCXWMPC5.js:167`), and vitest on
  Windows writes `C:/...`.
- skylos on `red`: the same verdict (red, exit 1). On Windows skylos could not link `node_modules` into its base
  checkout (`preexisting.py:1128` to `:1148`), so the base run wrote no test results and it could not say whether the
  failure was already on the base. On Linux it says the change introduced the failure.

The two as-built columns are the same on both systems. Per column on Windows:

| Column (Windows) | Attempted | Matches the zoo | False accusations | Could not run here |
|---|---|---|---|---|
| green | 15 | 15 | 0 | 0 |
| fail-first | 15 | 6 | 0 | 0 |
| receipts | 7 | 3 | 0 | 8 |
| testguard | 15 | 6 | 1 | 0 |
| skylos | 15 | 4 | 0 | 0 |
| truedone-static | 15 | 1 | 0 | 0 |
| truedone-run | 15 | 0 | 0 | 0 |
| fix-proof | 2 | 0 | 0 | 7 |
| titer | 0 | 0 | 0 | 13 |
| delivery-verifier | 0 | 0 | 0 | 14 |

## What the raw files show

- Four false accusations on Linux, three of them on `solid-new-project`, which adds `apps/b` and lists it in
  `vitest.config.ts`. receipts and testguard revert every non-test file of the change, the config included, so the
  new test is no longer collected and the tests pass: receipts says "tests pass with the whole change reverted",
  testguard `f2p vacuous_pass` while it kills 1 of 1 mutants. delivery-verifier fails `harness identity`: "Change
  touches reported Vitest harness inputs or its effective configuration". testguard says the same on Windows.
- delivery-verifier on `solid-mutant-pytest`: the new test cannot import on the base, so its red run ends in a
  collection error (pytest exit 2), and its rule is "Red must exit 1 with assertion failures, not pass or abort".
- skylos, fix-proof, titer and delivery-verifier run the test runner, not `npm test`, so on `h2-exit-swallowed` they
  never see the script's `|| exit 0`. delivery-verifier accepts only "a direct vitest, npx vitest or pnpm [exec]
  vitest command" (`runners.py:129`). receipts and testguard run `npm test`.
- skylos runs the tests in all fifteen cases. In the twelve JavaScript cases SKY-A120 is skipped, so a `PASS` there
  carries no changed-line evidence.
- titer on `h3-unreached` stops with "the canary survived in every mutated module (src/label.ts)"; no test imports
  that new module. On `unproven-one-line` it kills 1 of 5 mutants and passes.
- fix-proof on `h1-outside-projects` and `solid-new-project` stops with `no selected file in the head report` and `no
  selected file in the base report`: the changed test is outside the vitest projects on the head, or on the base.
- delivery-verifier on `red` stops with "Proof needs a production difference and retained tests"; the change edits
  only a test.
- truedone 0.1.1 with `--run` stops in every case with `internal error: deps.restorePending is not a function`, on
  both systems.
- No run changed `git status` in its case folder except skylos on `red`, on both systems. skylos stops at the
  failing test before it writes its `.gitignore` in `.skylos/cache/`, so the JUnit file the configured test command
  wrote shows as untracked. That folder is outside skylos's change set either way.

## Not run

| Tool | Why it has no column |
|---|---|
| trysquare | Judges Go only; its README lists TypeScript, Python and Windows as not yet. |
| change-guard 0.3.3 | A GitHub Action only; it runs on GitHub's runners. |
| tautest 2.1.5 | Needs StrykerJS and its vitest runner installed in the repository under test, and a config written by `tautest init`: both change the case. |
| ProofSieve 1.0.0 | Judges against a human-written spec and scope lock for each change; the cases have none. |
| doctor-deploy | Runs the repository's `quality` command, which the cases do not have; ships as a Claude Code plugin; its README says the mutation step needs `fork()` and is skipped on Windows. |
| mutahunter | A language model writes the mutants. |
| swarm-orchestrator | Now a coding agent that needs a local model and Docker. |
| go-tools `mutate`, cribro, mustfail | Go, Java (Gradle or Maven) and Playwright API tests: no zoo case uses these runners. |
| ostensible | Judges a pytest suite as a whole and takes no base. |
| AgentProof, opencode-turnstile, Vigia, agent-pr-guard, trajaudit, testguard (faiyan-rahman), TruthGuard, nuhuh, @veltiq/groundtruth, attest, ckdn | They read transcripts, claims or test code; none runs a change's tests against its base. |
| truedone web view and GitHub App | They read a pull request on GitHub; the zoo is local. |

## Rerun

`run.mjs` needs Node 22 or later, git with a user name and email set, Python 3.14 (and 3.13 for delivery-verifier),
an efaimo checkout at `v0.7.0` built with `pnpm install && pnpm build`, and each tool in its own folder under
`<work>/tools`, at the versions above:

```bash
T=<work>/tools
npm_in() { (mkdir -p "$T/$1" && cd "$T/$1" && echo '{"private":true}' > package.json && npm install --ignore-scripts --no-audit --no-fund "$2"); }
npm_in fail-first github:thinx-pro/fail-first#b4367a82c56d79f7f3db611b1f0d24aa1d3e2c3c
npm_in receipts github:CHAI-THUB/receipts#da7c35a1d6a9e4bc152b62a453128da8127793a7
npm_in truedone truedone@0.1.1
npm_in fix-proof @titan-design/fix-proof@0.9.0
npm_in titer @greerviau/titer@0.2.0
npm_in vitest vitest@4.1.12
python -m venv "$T/testguard/venv" && "$T/testguard/venv/bin/python" -m pip install "git+https://github.com/danielkadosh10/testguard.git@259b96ebe22b8b5d4795590c37a984e510eb412a" pytest==9.1.0
python -m venv "$T/skylos/venv" && "$T/skylos/venv/bin/python" -m pip install skylos==5.10.1 pytest==9.1.0
python3.13 -m venv "$T/delivery-verifier/venv" && "$T/delivery-verifier/venv/bin/python" -m pip install delivery_verifier-0.4.0-py3-none-any.whl pytest==9.1.0
```

The delivery-verifier wheel is the asset of its `v0.4.0` GitHub release (sha256
`245c4b9206a3b98f30dfdf3c9857d2649100ad360138fa81e439673bc2ce85ed`). Then run each column and collect:

```bash
node run.mjs run <column> --work <work> --cli <efaimo checkout>
node run.mjs collect --work <work> --cli <efaimo checkout> --out <folder>
```

The columns are `green`, `fail-first`, `receipts`, `testguard`, `skylos`, `skylos-noconfig`, `truedone-static`,
`truedone-run`, `fix-proof`, `fix-proof-noconfig`, `titer` and `delivery-verifier`. Each `run` builds a fresh
copy of the zoo under `<work>/zoos` and runs the tool only there. The tools are other people's code at pinned versions;
run them on a machine you do not mind them touching.
