# Did the changed tests run? A pilot on 147 agent pull requests

Measured 2026-12-07 with [index.mjs](index.mjs), read-only through the GitHub REST API.

An agent reports a change as done because the tests pass. Before asking whether those tests could have failed, there is a plainer question: when the change added or edited a test file, did that file run in CI at all? This pilot answers it for merged pull requests that six coding agents opened in public repositories. It uses only what GitHub shows anyone: the PR's file list, the repository's config at the PR's base commit, and the CI job logs of the PR's head commit. Nothing from a sampled repository was cloned or run.

## Headline

- Of the 98 pull requests whose logs settle the question, **2 ran none of their changed test files** (2.0%). 86 ran all of them and 10 ran some.
- Across all 147, **30 left no trace of the changed tests running in CI at the head commit** (20.4%). That is the 2 above plus 28 where no CI job at the head commit invoked a test runner.
- 21 more could not be decided from the logs, mostly because the runner did not print file names.
- 6 of the 147 were merged with a failing test job.

## The frame

Pull requests merged in 30 UTC days, 2026-11-07 00:00 to 2026-12-06 23:59, in public repositories.

| agent | GitHub search that found candidates | how a PR was attributed to it | kept |
|---|---|---|---:|
| GitHub Copilot coding agent | `author:app/copilot-swe-agent` | author `Copilot` | 23 |
| Devin | `author:app/devin-ai-integration` | author `devin-ai-integration[bot]` | 25 |
| Google Jules | `author:app/google-labs-jules` | author `google-labs-jules[bot]` | 25 |
| Cursor background agent | `author:app/cursor`, `"cursor.com/background-agent" in:body` | author `cursor[bot]`, or opened through the `cursor` app | 25 |
| OpenAI Codex (cloud) | `label:codex`, `"https://chatgpt.com/codex/tasks" in:body` | opened through the `chatgpt-codex-connector` app | 24 |
| Claude Code | `"Generated with Claude Code" in:body` | the CLI's footer, `Generated with [Claude Code](…)`, on a line of its own (author `claude[bot]` or the `claude` app would also count; none was kept) | 25 |

Search only gathers candidates. Attribution looks at the author login first, then at the GitHub App that opened the PR (`performed_via_github_app` on the issue). A body marker is used only for Claude Code, because the CLI opens PRs under the person's own account. A candidate that belongs to another agent, or to none, is dropped and the next candidate in the seeded order takes its place. 90 Codex candidates were dropped this way (85 not opened through the Codex app, 5 attributed to Claude Code), and the Codex pool ran out at 24.

The search API returns at most 1,000 results per query, so the window is cut into slots sized from each query's 30-day count: 1 hour for Claude Code and for Cursor's body search, 12 hours for Devin and 24 hours for the rest. A seeded random generator (seed `20261207`, mixed with the agent id) shuffles the slots and picks one page of 100 in each. One PR per repository is kept, up to about 400 candidates per agent. Those are shuffled again with the same seed and examined in order until 25 are kept or 220 have been examined. [frame.json](frame.json) records every slot, its result count and the page read.

A candidate is kept when it adds or modifies a file that matches its runner's default naming rule (vitest `*.{test,spec}.?(c|m)[jt]s?(x)`, jest the same plus files under `__tests__/`, pytest `test_*.py` and `*_test.py`). The runner comes from the nearest `package.json` or pytest config (`pytest.ini`, `pyproject.toml`, `setup.cfg`, `tox.ini`) in the tree at the PR's base commit.

| | Copilot | Devin | Jules | Cursor | Codex | Claude Code | all |
|---|---:|---:|---:|---:|---:|---:|---:|
| candidates drawn | 220 | 141 | 128 | 161 | 250 | 132 | 1,032 |
| another agent's PR, or no marker | 0 | 0 | 0 | 0 | 90 | 0 | 90 |
| no test file changed | 180 | 87 | 92 | 99 | 114 | 93 | 665 |
| no vitest, jest or pytest config | 17 | 29 | 11 | 37 | 22 | 14 | 130 |
| kept | 23 | 25 | 25 | 25 | 24 | 25 | 147 |

Copilot reached the 220-candidate cap with 23 kept.

## What counts as "ran"

For each kept PR, `index.mjs` reads the GitHub Actions runs for the head SHA, their jobs and the head commit's check runs, then downloads job logs. It reads up to 40 logs per PR and stops once every changed file has been found. A job is a test job when its log shows a runner's own output: vitest (`RUN v…`, `Test Files`), jest (`Test Suites:`, `PASS` and `FAIL` lines), pytest (`test session starts`, the `N passed in Ns` summary), Playwright (`Running N tests using N workers`) or unittest (`Ran N tests in Ns`). Runs with event `dynamic`, the agent's own session running inside Actions, are not counted as CI. Neither are checks from outside Actions unless they come from a CI service.

A changed file **ran** when its path appears on a runner result line, a coverage row or a stack frame. The path may be shortened by leading directories down to two components, because runners in a monorepo print paths relative to the package. A match on the file name alone does not count, and neither does a build step copying the file or a list of changed files. unittest `-v` lines are matched by the dotted module name.

A file whose tests were all skipped counts as **not run**, and the report shows these as their own sub-count, "collected, all skipped". That covers a pytest progress row of only `s`, `-v` rows that are all `SKIPPED`, vitest's `↓` and `(n tests | n skipped)`, and unittest's `... skipped`. A progress row that wraps is read together with its continuation rows. A file skipped in one job and run in another ran. pytest `--durations` rows and the node ids that head a warnings summary are not results, since a test skipped inside its body produces both. This is the reading we hold on the open question in [in-toto/attestation#639](https://github.com/in-toto/attestation/issues/639), about where skipped tests belong in a Test Result predicate: a skipped test did not run. A file that ran under Playwright or unittest, in any job of the PR, ran.

Each PR gets one outcome:

| outcome | meaning |
|---|---|
| all ran | every changed test file ran |
| some ran | at least one ran, and at least one is confirmed not run or all skipped |
| none ran | a test job ran, no changed file ran, and every one is confirmed not run or all skipped |
| ran, rest unknown | at least one ran, and every other file is quiet or unreadable |
| quiet log | a test runner ran, no changed file was seen, and the runner did not print file names |
| no test job found | no CI job at the head commit invoked a test runner |
| logs unavailable | a job log could not be downloaded (404 or 410) and no file was seen in the rest |

A file is confirmed not run when no job ran a runner for its language (vitest, jest or Playwright for JS and TS, pytest or unittest for Python), or when every such job printed the files it passed and this file was not among them. For Python the printed files must come from the same directory. Otherwise the file is quiet. The settled denominator is all ran plus some ran plus none ran.

## Results

| | Copilot | Devin | Jules | Cursor | Codex | Claude Code | all |
|---|---:|---:|---:|---:|---:|---:|---:|
| kept | 23 | 25 | 25 | 25 | 24 | 25 | 147 |
| all ran | 14 | 16 | 16 | 14 | 14 | 12 | 86 |
| some ran | 1 | 2 | 0 | 4 | 3 | 0 | 10 |
| none ran | 0 | 0 | 1 | 1 | 0 | 0 | 2 |
| ran, rest unknown | 1 | 0 | 0 | 1 | 0 | 1 | 3 |
| quiet log | 0 | 4 | 2 | 2 | 5 | 3 | 16 |
| no test job found | 6 | 3 | 6 | 3 | 2 | 8 | 28 |
| logs unavailable | 1 | 0 | 0 | 0 | 0 | 1 | 2 |
| none ran / settled | 0/15 | 0/18 | 1/17 | 1/19 | 0/17 | 0/12 | 2/98 |
| no trace (none ran + no test job) | 6/23 | 3/25 | 7/25 | 4/25 | 2/24 | 8/25 | 30/147 |

At about 25 pull requests per agent, one PR moves a column by four points. Differences between agents in this table say nothing about which agent is better.

The 28 pull requests with no test job break down like this:

| reason | PRs |
|---|---:|
| the repository has no workflow (as of 2026-12-07) | 8 |
| workflows exist, none ran at the head commit | 10 |
| runs exist, no job ran | 4 |
| jobs ran, none invoked a test runner | 6 |

By file, the 147 PRs changed 494 test files, and 420 of them are in PRs with a test job. Of those 420, 328 ran, 2 were collected with all tests skipped, 57 are quiet, 12 are in unreadable logs and 21 did not run. For 19 of the 328, the only evidence is a Playwright or unittest job. The two all-skipped files are in two different PRs, and both PRs count as some ran.

One PR in 147 had a run waiting for approval (`action_required`). 64 had checks from GitHub Apps other than Actions, most often code scanning (37), Vercel previews (15) and GitGuardian (7). None came from a CI service that runs tests, so none counted as CI.

## Reading the logs by hand

Matching paths alone overstates "none ran". An early version of the matcher, which only asked whether the path appeared in a log, called 15 pull requests "none ran", and reading their logs showed 1 was right. 12 were pytest runs with `-q` or `-n auto`, which never print file names. 1 had more job logs than the cap then allowed, and 12 of the 16 job logs of the last one could not be downloaded. The `quiet log` and `logs unavailable` outcomes and the same-directory rule come from that reading.

Both "none ran" PRs in this version were read by hand. In one, the CI test command runs two other workspaces and never the package that holds the changed file. In the other, the changed unit test files have no unit test job: the only test job runs end-to-end specs, and its log lists every spec it ran.

Of the 6 PRs whose jobs ran without invoking a test runner, 5 ran only type checks, lint, builds or pre-commit hooks. In the sixth, the coverage job failed while installing dependencies, before any test started.

In an earlier version of the sample, 12 evidence lines for "all ran" were drawn with the seed and read, and all 12 were runner result lines. In 9 of the 13 quiet logs read then, the test command covered the changed file's directory, so those files probably ran even though the logs cannot show it.

## What this pilot cannot say

- 21 of the 147 are undecided: 16 quiet logs, 3 where only some files could be decided, and 2 with unreadable logs (one with all six job logs returning 410, one with 12 of 16 returning 404). pytest with `-q` or xdist, vitest `--reporter=dot`, Playwright's default `dot` reporter on CI and JUnit-only setups print no file names. The JUnit XML artifacts that CI uploads would settle many of these, and this pilot did not read them.
- Playwright jobs count as a possible runner for any JS or TS test file, because default naming rules cannot tell an end-to-end spec from a unit test. One PR is a quiet log only because its sole test job was Playwright with the dot reporter, which is unlikely to have run the changed vitest file.
- Attribution: Claude Code PRs are found only when the CLI's footer was kept, and Codex PRs only when they were opened through the Codex connector app. Agent work that carries no marker is invisible here.
- Sampling: one month, and one PR per repository, so the sample is closer to a sample of repositories. The search API returns only the newest 1,000 results per slot. All five Claude Code slots and 3 of Devin's 12 had more than that, which leans those samples toward PRs created late in a slot. The 30-day body-search counts are inflated by word matching and are not population sizes.
- Only the head commit's CI was read, not the merge commit or the default branch afterwards. Only GitHub Actions logs were read. CI outside Actions shows up as check runs without logs (none appeared in this sample), and legacy commit statuses were not read.
- Default naming rules only. A repository that changes vitest `include` or Playwright's `testDir` can make a file look like it belongs to the wrong runner.
- "The repository has no workflow" is judged by the workflows the repository has on 2026-12-07, not on the day of the merge.

## Reproducing this

You need Node 22 or later and the GitHub CLI, logged in (`gh auth login`). GitHub serves Actions job logs only to an authenticated caller, even for public repositories. Every call is a GET through `gh api -X GET`:

- `search/issues` for candidates
- `repos/{owner}/{repo}/pulls/{n}` and `repos/{owner}/{repo}/pulls/{n}/files`
- `repos/{owner}/{repo}/issues/{n}` for the app that opened the PR and its body
- `repos/{owner}/{repo}/git/trees/{base}?recursive=1` and `repos/{owner}/{repo}/contents/{path}?ref={base}` for runner config
- `repos/{owner}/{repo}/actions/runs?head_sha={sha}`, `repos/{owner}/{repo}/actions/runs/{id}/jobs`, `repos/{owner}/{repo}/commits/{sha}/check-runs` and `repos/{owner}/{repo}/actions/workflows`
- `repos/{owner}/{repo}/actions/jobs/{id}/logs`

```bash
node index.mjs --self-test          # offline checks of the naming, matching, skip and outcome rules (30 cases)
node index.mjs --cached             # rebuild every table from data.jsonl and candidates.jsonl
node index.mjs --cache-dir <dir>    # draw, measure, and rewrite data.jsonl, candidates.jsonl and frame.json
```

The measurement caches every response and job log under `--cache-dir`. With the same cache a rerun makes no network calls and reproduces the files byte for byte. The cache (about 56 MB) is not published. A fresh run makes a few thousand GET requests (this run's cache holds about 3,800 responses and logs), which fits inside GitHub's hourly limit for an authenticated user. It will not reproduce these numbers exactly: repositories get deleted, PR bodies get edited, and Actions logs expire after 90 days by default, so most logs behind this sample will be gone by March 2027.

The self-test checks the outcome rules on synthetic PRs, and breaking any one of them on purpose makes it fail. It does not cover the attribution step inside a live run. For that, the tables print how each kept PR was attributed: 88 by author, 34 by the app that opened it, 25 by the Claude Code footer.

- [data.jsonl](data.jsonl): one row per kept PR. Repository, PR number, agent and how it was attributed, runners, head SHA, changed test files with their runner config, outcome, per-file status, a CI summary, and for each file its evidence line (job id, match kind, first 160 characters, with en and em dashes in test names replaced by hyphens).
- [candidates.jsonl](candidates.jsonl): every candidate drawn and why it was kept or dropped.
- [frame.json](frame.json): the search slots, their result counts and the page read in each.
- [index.mjs](index.mjs): drawing, measurement and tables in one file, with no dependencies beyond Node and `gh`.
