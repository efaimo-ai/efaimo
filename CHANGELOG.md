# Changelog

All notable changes to efaimo are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this project uses
[Semantic Versioning](https://semver.org/).

## [0.8.3] - 2026-12-13

### Fixed

- `efaimo green` on Windows with Node 24 before 24.13.1 or Node 25 before
  25.4.0. That Node's `fs.rmSync` fails on a path with a character outside
  ASCII (nodejs/node#61067): a change that deleted `café/data.txt` was judged
  with the file still in place and could come out `solid`, and a path in
  Hangul, which every temp folder has under a Korean user name, ended the
  process with no output and left the judging worktree registered in the
  repository. green now removes such paths one entry at a time; ASCII paths go
  through `fs.rmSync` as before.

## [0.8.2] - 2026-12-13

### Fixed

- `efaimo green` judges a checkout that holds another git repository. An
  untracked folder with its own `.git` (a second clone, an agent's worktree
  under `.claude/worktrees/`) comes back from `git ls-files --others` as
  one entry ending in `/`, and green copied it into the judged tree as a
  file. Beside a changed test, source or config file that ended the run
  with exit 2 (`EPERM: operation not permitted, copyfile` on Windows);
  with nothing else changed, green answered `nothing to check`. The
  folder is now in neither the judged tree nor the changed files, and a
  gap line names it and says CI does not see it either. A file the last
  commit tracked inside such a folder is deleted from the judged tree,
  as a commit of the checkout would delete it. A checkout whose
  only difference from its last commit is such a folder is judged as a
  clean checkout is, by its commits, where 0.8.1 took the folder for an
  uncommitted change.
- A submodule is left out the same way. One whose checked-out commit
  differs from the recorded one, or with an uncommitted edit inside,
  ended in the same `copyfile` error, and a judged range that commits a
  move of a submodule's pointer ended at the reverse step in
  `Path is a directory: rm returned EISDIR`, with `--head` or without
  (exit 2 each time). A submodule the change adds, moves or removes is
  now in neither the judged tree nor the changed files, and its gap line
  says CI has a submodule's files only when it checks out submodules.
  One limit stays as it was: the judged tree never checks a submodule
  out, so a test that reads a file inside one fails there and the
  verdict is `red`.
- Those gap lines come first, so the three gaps the terminal and the
  GitHub step summary show always include them.
- The plugin's hooks compute the engine's tree id in such a checkout.
  `git hash-object` refuses a folder, and with one in its list the hooks'
  id stopped following what the files held: two different edits of one
  file gave the same id, so the Stop hook could report a test run from
  before an edit as a run of the tree after it.

## [0.8.1] - 2026-12-09

### Fixed

- `efaimo green` no longer changes what Node prints. With the network off
  it set `NODE_USE_ENV_PROXY`, so that Node's own fetch would honor the
  closed proxy, and Node 22 answers that variable with a warning on stderr
  at every start: a test comparing a child process's stderr passed in CI
  and failed under green. 0.8.0's own signed release verdict came out red
  that way. green now sets it only where the node on the check's PATH
  starts without a word with it (Node 24 and later), so under Node 22 the
  built-in fetch is not held by the proxy, like any other client that
  ignores the proxy variables.
- A Go change whose only test this machine does not build, in a module with
  no other test it builds, says so: the gap reads "the clean tree ran no
  tests" where 0.8.0 said it failed, and the reason no longer counts
  mutants that ran no test as survivors. The verdict (G2, exit 0) is the
  same.
- A Go file imports "C" in the rarer forms too: with a comment after it,
  in a one-line group, or after a cgo preamble that starts a line with
  `const`. A `"C"` in a comment or in a string after the imports is no
  longer read as one.
- The release workflow that signs the green verdict installs the same Go as
  CI, so the green zoo's go test cases run there under the Go they are
  tested with.
- `pnpm preflight` in a checkout whose folder is not named `efaimo` (a
  worktree) runs CI's steps through a link with that name. The dogfood
  step holds SKILL.md's name to its folder, and failed there with a
  message that CI would fail the same way.

## [0.8.0] - 2026-12-09

### Added

- `efaimo green` judges Go: `go test`, read from its `-json` report. In a
  Go module with no package.json test script and no pytest configuration,
  the check is the Makefile's `test` recipe, else the first `go test` step
  in `.github/workflows`, else `go test ./...` when the module has test
  files. A changed `_test.go` file counts as run when a test it declares
  ran (a suite's methods count for the file that declares them), and one
  that declares no test go runs (helpers, `TestMain`, a suite's type, an
  Example with no output comment) counts as run when its package's tests
  did. A `_test.go` under `testdata/` is a fixture, as go test sees it. The canary
  is a failing `Test` in the changed test's package, reverse-apply and
  mutants run the changed files' packages with `-run` built from the tests
  they declare, and green's own mutator has Go operators: comparisons,
  `&&` and `||`, `true` and `false`, `+` and `-`, integers, and a return of
  the function's zero values. go test runs with `-count=1`, because go
  replays a passing package's cached result while its test binary is
  unchanged, and a test that runs another package through `go run` keeps
  its binary when only that package changes; a `-count` in the check comes
  later and wins. Go lines take tripwires, so a Go change can come out H3: a
  tripwire is a function literal that appends a line to green's mark file,
  put before each changed statement, with `os` imported under its own name
  on the package clause's line so that no line moves, and the throw run
  makes it a `panic`. Python lines still take none, so a Python change never
  gets H3. When a changed test file never ran, the cause names the
  nested module it is in, the package patterns it is outside, or asks
  `go test -list .` and names the build constraint that left it out. A
  changed Go file that this machine's build leaves out and the build for one
  of Go's eight first-class ports takes in (`_linux.go`, `_386.go`,
  `//go:build darwin`, a file that imports `"C"` where cgo is off here), as
  `go list` says with the check's tags and with cgo on and off, counts
  toward no verdict: its tests are not missing, it takes no mutant, and a
  gap line says to judge it again where CI builds it. While a changed test
  file is one of them, green calls nothing hollow that a run of it there
  could change (a run of no tests, H3, H4) and says unproven instead; a deaf
  check (H2) and a changed test never collected here (H1) still count, and
  solid stays solid. When `go list` gives
  no answer here, a gap line says green could not tell. Only those eight
  ports are asked. A file none of them builds with the check's tags is read
  on each port with cgo on or off, `ignore` off and every other tag free:
  its `//go:build` line (else its `// +build` lines) and its `_GOOS`,
  `_GOARCH` or `_GOOS_GOARCH` name. A file no port builds that way
  (`_plan9.go`, a `//go:build ignore` generator, `linux && windows`) reads
  as built nowhere. A changed test file there counts as never run (H1); a
  changed source file there takes no mutant and no tripwire and counts
  toward no verdict, and a gap line names it, so a generator that a test
  runs with `go run gen.go` stays unproven when only its mutants could
  prove that test, though a changed test that fails on the base still
  makes the change G3. Any other such file (`//go:build integration`,
  `!integration` under `-tags integration`, `e2e && !(integration || slow)`,
  `ignore || tools`) is one the check never runs: a changed source file
  there takes mutants and tripwires and can make the change H3 or H4, and a
  gap line names the tags to turn on that the check does not set and the
  ones to turn off that it sets. A file that only this machine's port
  builds, with cgo the other way, counts as a file CI builds, as above. A
  file that imports `"C"` is read with cgo on only. Of a Makefile's `test`
  target green reads the recipe and the
  Makefile's simple variables, not its prerequisites (`test: build`); a
  recipe that needs a make function such as
  `$(shell ...)` is left for the CI step, then `go test ./...`.
- The sandbox points `GOPATH`, `GOMODCACHE` and `GOCACHE` at their real
  folders, so a Go check finds the modules it downloaded with the network
  off. Values saved with `go env -w` are not read, because the folder that
  holds them moves with HOME, so a `GOFLAGS` or `GOPRIVATE` kept there does
  not reach the check.

- `efaimo green` borrows mutmut for Python lines when the check runs pytest
  and the judged repository's interpreter has mutmut 3.9 or later (the first
  release that records where each mutant is). green does not install it. It
  runs mutmut in its sandbox on only the functions and methods that hold a
  changed line, reads each mutant back as a swap on the source, and runs it
  alone with the check before it counts, as with StrykerJS. The order is
  `--mutation-report`, then StrykerJS for JavaScript and TypeScript lines and
  mutmut for Python lines, then green's own, which still fill in when a
  borrowed engine decides nothing. With an older mutmut, or none, a gap line
  says so, as it does for changed Python lines mutmut does not take: in a
  decorated function (mutmut leaves those alone, but for a lone
  `@staticmethod` or `@classmethod`), outside the folder where mutmut is set
  up, or in a change whose mutants a report or StrykerJS already placed.
  mutmut runs in a copy that holds the code it mutates, `tests/`, `test/`,
  `test*.py`, `pyproject.toml`, `setup.cfg`, the lockfiles and what its
  `also_copy` setting adds (a `pytest.ini` is not among them), so a
  repository whose tests need another file can make it fail; a gap line then
  says `mutmut failed` and green's own mutator places the mutants. A
  `mutants_dir` set in mutmut's config is not read, so there too green's own
  mutator places them. mutmut 3.10.0 was run on Windows 11 with Python 3.14,
  and on Linux with Python 3.13 in CI.
- A per-mutant cache in green's store (`mutants.json`). The key is the
  function or block the mutant is in, the mutation itself, the test files
  that ran, the lockfiles and `requirements*.txt` files, the check and the
  runner with its version. A later
  judgment runs a mutant it saw caught first and a survivor last. A result
  read back is marked `cached: true` in its row and as `cached` in the
  predicate's `probes.mutants`, and counts toward no verdict: the key leaves
  out the code the function calls, so it cannot make a green solid (G3) or
  hollow (H4). `--no-cache` reads none of it.
- `denominator:` lines on stderr, one for what each probe that ran examined
  (`green run tests`, `green inventory changed test files`, `green canary
  planted`, `green reverse test files`, `green reach tripwires`), and
  `green mutants <kind>` for what the mutation probe generated and ran, and
  for uncovered, compile error, timeout and cache hit when there are any.
- Four Go cases in the Green Levels zoo (`spec/green-levels`): H1 for a test
  in a nested module, H3, H4, and G3 by a mutant.
- `efaimo green --help` names the runners it reads and wraps its notes to
  the terminal, 80 columns when the output is not one.

### Changed

- Green Levels rule 7 (H3) takes Go source files that some first-class Go
  port builds, with cgo on or off and whatever build tags but `ignore`,
  beside JavaScript and TypeScript modules, so the same Go change can get
  another verdict than under 0.7.1,
  and the rule's id is now `h3-unreached@2`. `h3-unreached@1` was the same
  rule over JavaScript and TypeScript modules only.
- The MCP Registry listing has a title, `efaimo`, and its description says
  what `efaimo mcp --green` adds. The npm package's homepage is
  https://efaimo.com.
- `SECURITY.md` takes vulnerability reports at security@efaimo.ai, the
  address efaimo.com's `security.txt` gives, or through GitHub's private
  vulnerability reporting on the repository.

### Fixed

- `efaimo green`: a mutant whose test fails on a file that is not there
  (`ENOENT`, `no such file or directory`, `cannot find the file specified`)
  counts as killed. A mutant deletes no file, so the mutated code named a
  wrong path and a test caught it. Such a mutant was counted with the ones
  that do not compile, and a change whose only kill it was could come out
  hollow (H4). On the base the same failure still means the test did not
  load, because the change added the file.
- `efaimo green`: a changed line whose code the base already had, where only a
  trailing comment or the spacing changed, takes no mutant. A test that reached
  such a line could make the change solid (G3) for code it did not touch, as on
  google/uuid `d55c313` while the Go runner was tried. When no mutant is left,
  a gap line says how many lines changed only a comment or spacing.
- `efaimo green`: a canary planted beside a test file at the repository
  root was read as never collected, because its path kept a leading `./`
  that the runner's report does not have.
- An error written to a pipe or a file carries no colour codes. On Windows
  every `error:` line was coloured, a redirected one included.
- `efaimo green`: when green could not judge, its reason is said once, not
  again as a gap line under the verdict.
- `efaimo green`: the operator a caught or surviving mutant changed is
  quoted without the spaces around it, `(a.mjs:2, >)` rather than
  `(a.mjs:2,  > )`, in the reason and in the annotations.
- `efaimo green` in a shallow clone, such as `actions/checkout` makes by
  default, says to fetch the history (`fetch-depth: 0`) or pass `--base`,
  where it said the commit had no parent here; on a repository's first
  commit it says that.

## [0.7.1] - 2026-12-08

### Fixed

- `efaimo green`: when the mutants from `--mutation-report` or StrykerJS
  decide nothing (none caught, fewer than the three survivors H4 needs),
  green's own mutator now fills in on the changed lines they did not run on,
  up to `--mutants` in all. In 0.7.0 a report with one or two mutants on the
  changed lines turned a hollow H4 (exit 1) into unproven (exit 0). The rows
  green added carry `filled: true`, and the predicate's `probes.mutants`
  counts them as `filled` when there are any.
- `efaimo green --help` says where the mutants come from. The 0.7.0 entry
  below is corrected to what 0.7.0 did.

## [0.7.0] - 2026-12-07

### Added

- **`efaimo green`: does the green bear load?** Judges whether a passing test
  check could have failed for one change. It runs the check itself and reads
  the runner's report, compares the changed test files with the files that
  ran, plants a failing canary where the changed tests live (and, when no
  test in their folders ran, a control beside a test the run did reach), runs
  the change's tests against the base's source, and mutates changed lines
  until a probe decides. Verdicts are solid, hollow (H1 the changed tests
  never ran, H2 the check cannot go red, H3 no process of the check reaches
  the changed lines, H4 nothing notices the change) and unproven; solid and
  hollow verdicts name the rule that decided them. Exit 1 on a hollow green.
  vitest, jest, pytest and `node --test`.
  green writes nothing in the judged checkout: every probe runs in a separate
  git worktree, which shares the checkout's `.git` and links its
  `node_modules`, so a test that runs git or writes into `node_modules`
  reaches them.
- **Green Levels v0 and its zoo** in `spec/green-levels`: the rules any judge
  can implement, the proof a hollow verdict has to carry, and fifteen small
  repositories with the verdict each must get. The builder fixes every commit
  id, so a judge's replay id can be compared across machines.
- **Borrowed mutation engines.** When the judged repository has StrykerJS
  installed, green runs it in its sandbox on the changed lines; otherwise it
  uses its own mutator. `--mutation-report <file>` takes the mutants from a
  mutation-testing-report-schema JSON made elsewhere (StrykerJS, Stryker.NET,
  Stryker4s) in place of both. A mutant decides only after green ran it alone
  with the check, so a report that claims a kill cannot make a green solid.
  Hollow by mutants (H4) needs three survivors, so a report with fewer on the
  changed lines can end in unproven where green's own mutator would not. H3 rests on
  green's own proof: a mark at the start of each changed line of a plain
  JavaScript or TypeScript module where a statement can start (JSX and TSX
  files are left out) that no process of the check writes, a control mark that shows the marks could be written,
  and a run in which every silent line throws and the check still passes.
- **Hints for a deafened check.** green reads the workflows, the package
  scripts the check goes through and the runner config, and points at the
  line that can hide a failure: `|| true` and its kin, `continue-on-error`,
  `set +e`, a pipe without `pipefail`, `--passWithNoTests`, pytest's exit code 5
  let through, a retry setting. When a changed test never ran, it asks vitest
  or jest which files the check would collect, and falls back to reading the
  config text.
- **`--predicate <file>`** writes the verdict as an in-toto predicate
  (`https://efaimo.com/green/v0`) for `actions/attest` or `cosign attest`.
  Inside GitHub Actions it also writes check annotations that put the evidence
  on the pull request's lines, and a step summary.
- **`efaimo mcp --green`** exposes `efaimo_green_check`, the only MCP tool that
  runs the judged repository's code; it stays off unless the flag is given.
- **A Claude Code plugin**, `efaimo-green`, in `plugin/`: a `green` skill
  (`/efaimo-green:green`), the MCP tool, and hooks that record the agent's own test runs on each tree so a
  verdict can say whether the agent ever saw this tree pass.
  Install it with `/plugin marketplace add efaimo-ai/efaimo`, then
  `/plugin install efaimo-green@efaimo`.

### Security

- **cross-spawn 7.1.2.** Three advisories cover cross-spawn below 7.1.0 or
  7.1.1 (GHSA-ghv9-86vm-4v8m, critical; GHSA-m6qr-m48x-3xhh and
  GHSA-w3gc-668g-rf8f, high): command and argument injection on Windows. efaimo
  uses it, directly and through the MCP client, to start MCP servers and `npx`.
  The floor is now `^7.1.2` and the lockfile holds one copy.

## [0.6.2] - 2026-11-16

### Fixed

- **A failed server's `server stderr:` keeps the end of what it wrote**.
  The hint kept the first 400 characters of the first 2 KB,
  and a Python traceback prints the line that says what went wrong last, so a
  long one lost exactly that line. The hint now shows the start and the end
  with ` ... ` between them, because Node prints its reason first.

- **A run that fails on every `--client` server leaves none of them running**.
  The probe session that tries a server without a handshake
  closed its stdin and left the hard kill to a timer 200ms later. When every
  target failed, the CLI printed its error and exited at once, the timer never
  fired, and on Windows the last server, a `.cmd` wrapper's child, kept
  running after efaimo had exited. Every server still running when the process
  exits is now killed on the way out, its whole tree on Windows.

- **A baseline `--diff` refuses is still there afterwards**.
  `weigh` read the `--diff` file before writing `--out` but parsed it after,
  so `weigh --diff base.json --out base.json` with a broken `base.json` printed
  the results, overwrote the file with this run and only then exited 2.
  `check` compared after writing too, so a baseline it refused (another kind
  of report, another ruleset) was already gone. Both commands now read, parse
  and compare the baseline before they write or print anything, and a refusal
  leaves the file as it was. In `weigh` that includes `--diff` on more than one
  target or on a skill, which used to print the results first. A baseline file
  holding `null` stopped either command with a raw `TypeError`; it is now
  refused in words.

- **The Action's `command` is split into words and nothing more**.
  It is expanded unquoted so that a subcommand and its flags
  split, and that also ran pathname expansion, so a `*` in it turned into
  whatever files the runner's working directory held. The step now turns
  globbing off first, and a `*` reaches efaimo as typed.

- **`check --repo` reads `package.json` the way it reads the Python
  manifests**. `pyproject.toml` and the requirements files were
  read through the 64 KB cap that also refuses anything but a regular file,
  and `package.json` went through a plain read with neither. It takes the same
  path now, so a `package.json` over 64 KB no longer names an SDK.

### Security

- **A server that connected keeps its stderr out of the report**.
  0.6.1 attached the stderr listener before the handshake so
  that a failed one could say why, and the success path went on adding the
  first 300 characters of what the server wrote to the report's notes. A key,
  token or URL a server logs at startup then went out in the terminal, `--out`,
  `--md` and `--json`, and its newlines let it print lines of its own, a second
  `grade A (100)` among them. A server that connects is no longer quoted at
  all. A failed handshake still carries `server stderr:`, now on one line, with
  its URLs redacted and its control characters removed. Notes print on one line
  in the terminal and as escaped text in `--md`, where links and inline HTML in
  a note used to render.

- **The masking of secrets in what efaimo prints has fewer gaps**.
  A query key with no value (`?sk_live_x`) printed as
  `?sk_live_x=`, so the key itself, often the secret, went out; it is now
  `?***`. A fragment (`#access_token=...`) passed as typed; it is now dropped.
  A stdio target's label was its command line as typed, and `mcp-remote` and
  servers like it take the URL and an `Authorization: Bearer` header as
  arguments, so both went into the report, `--out` and diffs; the label now
  masks the URLs in it and the bearer token, and so do the `--client` listing
  of a stdio entry and a failed server's `server stderr:`. A label with nothing
  to mask is unchanged. A `check --diff` or `weigh --diff` baseline written
  for a target whose label now changes (a URL with a bare key or a fragment, a
  command with a URL secret or a bearer token in it) names it the old way and
  will not pair with a new run; write it again. Still not masked: a secret in
  a URL's path (`/mcp/<key>`), which cannot be told from a route, and any
  other secret passed as an argument, such as `--api-key abc` or an
  `X-API-Key` header.

- **A `check --diff` baseline cannot write lines of its own into the diff**.
  The `version` and `rulesVersion` in the baseline file went
  into the diff's header line and its notes as written, and the baseline is
  a file anyone can edit, a pull request in CI among them. Those lines now
  lose their control characters and newlines like every table cell.

- **A link out of a skill is caught when the skill is named by a `\\?\` path**.
  0.6.1 decided containment on real paths, but Node's
  `realpathSync` throws on a Windows extended-length path, a reference with no
  real path counted as inside, and the link out was read. Real paths now come
  from the native call, and a reference that is there but has no real path
  (a dangling link among them) is treated as leading out. `weigh` asks where a
  reference leads before whether it exists, so a link out to nothing gets the
  same `not read:` note as a link out to something.

- **A `SKILL.md` that is itself a link out of the skill is not read**.
  Naming a skill directory read its `SKILL.md` wherever a
  symbolic link put it. It now has to resolve inside the skill like any
  reference; one that does not fails S101 with a parse error that says so. A
  skill whose whole directory is reached through a link still reads, because
  the file and the directory resolve together.

## [0.6.1] - 2026-11-16

### Added

- **`efaimo mcp` goes into the official MCP Registry with this release**.
  `server.json` describes it as the npm package `efaimo` over stdio with `mcp`
  as its argument, and `package.json` now carries the `mcpName` the registry
  checks against, `io.github.efaimo-ai/efaimo`. The release workflow publishes
  the listing in a job of its own that runs only after the npm publish
  succeeded, so a registry failure leaves the npm release as it is.

### Fixed

- **A stdio server whose handshake fails is killed with its whole process
  tree**. On Windows an npx or `.cmd` server runs under a
  cmd.exe wrapper, and the SDK's `close()` ends the wrapper alone. The success
  path already killed the tree with `taskkill /T`; the failure path only
  closed, so the real server outlived the audit holding efaimo's stdio pipes,
  and the CLI printed its error and never exited. Every close now goes through
  the tree kill. A `.cmd` fixture that never answers shows it: its server was
  still running after the error, and now it is not.

- **A server that dies during the handshake keeps its stderr in the error**.
  The listener on the child's stderr was attached only after
  `connect()` succeeded, so a server that exited before answering `initialize`
  (a missing module, a missing key, a bad flag) failed with `Connection closed`
  and the line saying why was dropped. It is attached before connecting now,
  and the error carries `server stderr:` with what the server wrote.

- **`--out` and `--diff` naming the same file compare with the old run**.
  `weigh` and `check` both wrote `--out` before reading
  `--diff`, so `--diff base.json --out base.json`, the one-command ratchet,
  read back the run it had just written and reported no change whatever had
  changed. The baseline is read first now, and the new run is saved after. In
  `weigh` a baseline that cannot be read now stops the run before the results
  print, as it already did in `check`.

- **The Action takes the server as its own input**. `command`
  is expanded unquoted so a subcommand and its flags split into words, and
  bash does not re-read quotes inside a value, so the example the input's own
  description gave, `weigh "npx -y my-server"`, reached efaimo as `"npx`, `-y`
  and `my-server"`. A new `target` input is passed after `command` as one
  quoted argument, and as nothing when it is empty, so `command: check --mcp`
  with `target: npx -y my-server` works. A workflow that sets `command` alone
  runs exactly as before.

### Security

- **The CLI's own lines strip terminal control characters too**.
  The reports already passed text from the audited side
  through `safeText`; the lines the CLI prints around them did not. The
  `--client` listing of what is about to run and the skip lines print a config
  entry's name and command, so an entry named `ESC[2K...` could erase the line
  that exists so you can see what will execute, and the final `error:` line
  printed whatever a dying server wrote to stderr. The `weigh --diff` and
  `check --diff` tables printed tool and skill names raw as well. All of them
  are filtered now.

- **A key in a URL stays out of the output**. An http target's
  label was the URL as typed, and the label is what the report, an `--out` file
  and a diff all print, so a key passed as `?api_key=`, or a token some hosts
  take as the username (`https://<token>@host/`), was published by each of
  them. The label now shows the username, the password and every query value
  as `***`; a URL with none of them is left exactly as typed, so existing
  baselines still pair. The
  `--client` listing, the conformance command line and connection errors are
  redacted the same way, the last because fetch refuses a URL with credentials
  and quotes the whole URL in its message. A `check --diff` baseline written
  by 0.6.0 for such a URL names the server by its full URL and will not pair
  with a new run; write it again.

- **A link inside a skill is not followed out of it**. Whether
  a referenced file stays inside the skill was decided on its path as written,
  so `references/notes.md` passed while the read went through a symbolic link
  (a junction on Windows) to anywhere on the disk, and `weigh` published the
  size of what it found. Containment is now decided on real paths: a reference
  that leads out is not read, and `weigh` says so in a note. Only regular files
  are read at all, so a reference that resolves to a device cannot hold the run
  reading `/dev/zero`. S106 still judges the path as written, so the only
  number that moves is the referenced-file count of a skill whose references
  lead out, which now holds only what the skill itself ships. Discovery never
  followed links: `readdir` reports one as neither a file nor a directory, and
  the walk skips it.

## [0.6.0] - 2026-11-02

### Added

- **S108: a reference file nothing points at**. A file under
  `references/` that no markdown link or backticked path resolves to, whose
  path never appears in `SKILL.md`, whose directory is never named there, and
  that no reference file which IS reached mentions either. It ships in the
  package, installs byte-perfect, and an agent has no route to it.

  Found in this project's own skills on 2026-09-04: `read-back` had shipped a
  4.6 KB failure gallery that grew for a month with nothing linking to it, and
  `unreleased-guard` had shipped `the-gap.md` the same way. The installer
  tests, the house style guard and an A(100) were all green, because none of
  them is about whether a shipped file is reachable. The workspace that
  publishes those skills got a checker the same day; this is the rule for
  everyone else's `references/`.

  Reported and **not scored**, the way S105 is. Measured before it was
  written, on the public corpus at the commits `research/skills-index/manifest.json`
  pins: 2 of 36 skills carry a `references/` directory at all, 4 files between
  them, no orphan, so there is no population to calibrate a penalty on and no
  published grade moves. Scoring it is a separate decision. It fires under
  `--strict`, which is where our own seven repositories run it.

  Transitive on purpose: a reader who opens `references/api.md` can follow a
  link inside it, so a file reached that way is not an orphan. Scoped to
  `references/` on purpose: `scripts/` is executed rather than read and
  `assets/` is consumed by scripts, so an unmentioned file there is a
  different claim.

### Changed

- **`rulesVersion` is `3`**. No grade moves with S108, but a
  report from this ruleset carries a rule id that ruleset `2` could not have
  produced, and `check --diff` across the two would attribute that to the
  subject rather than to the ruler.

### Security

- **Seven advisories against the MCP SDK and zod, fixed by upgrading**.
  `@modelcontextprotocol/client` and
  `@modelcontextprotocol/server` move from 2.0.0 to 2.3.1, the first release
  that carries every patch, and still pinned exactly. zod's floor moves from
  `^4.5.4` to `^4.6.6`. `pnpm audit --prod` went from 7 findings (5 high, 2
  moderate) to none.

  What they reach in this tool, read from the call sites: `efaimo mcp` serves
  over stdio only, so the four server advisories about the HTTP transport
  (GHSA-f897-62hf-6gxq body size, GHSA-jm63-cq47-j5jp shared transport,
  GHSA-46jr-4wx8-v453 memory, GHSA-rvq5-wwqv-78pq bearer auth) describe code it
  never runs. The OAuth advisory on the client (GHSA-6qxp-vccf-f47h) needs an
  auth provider, and efaimo passes none. The one with a plausible path is
  GHSA-6prh-2h8m-c8cw, headers re-sent across an origin redirect: `--header`
  values go to Streamable HTTP and legacy SSE targets, and `requestInit` sets
  `redirect: "error"`, but nobody has shown that every request the SSE
  fallback makes inherits it. zod (GHSA-mrhx-c7xc-m3w5) has no known path here.

  Who gets it when: zod's range floats, so a fresh `npx efaimo@0.5.0` already
  resolves a patched zod. The SDK pins are exact, so that half reaches users
  with this release and not before.

  Measured after the upgrade with the same command as 0.5.0's entry: `check
  --mcp "node dist/cli.js mcp"` still reports `grade A (100)` and `clean,
  nothing to migrate`.

- **Ten dev-only advisories, fixed by moving vitest from 4.1.10 to 4.1.12**,
  which re-resolves vite from 8.2.0 to 8.3.5 and source-map-js
  to 1.2.2. None of them ships in the package; `pnpm audit` over every
  dependency now finds nothing.

## [0.5.0] - 2026-09-04

### Changed

- **`efaimo mcp` is built on the 2.x SDK line and now satisfies the
  specification this tool audits other servers against.** The 1.x line speaks
  2025-11-25; it cannot answer `server/discover` and cannot carry the SEP-2549
  cache fields, so the one MCP server this project ships failed two MUST-level
  items of the 2026-07-28 revision, and `check --mcp` said so about it on every
  run. The skill this project publishes about that migration opens with "upgrade
  the SDK first". This is that.

  Measured against the built server, before and after, with the same command:

  ```
  before   2026-07-28 readiness  3 items to migrate   E106, E118, E107
  after    2026-07-28 readiness  clean, nothing to migrate
  ```

  Read off the wire rather than from our own tool as well: a modern opening now
  answers `server/discover` with `supportedVersions`, `capabilities`,
  `resultType: "complete"`, `ttlMs` and `cacheScope`, and `tools/list` carries
  the same three fields. A 2025-era client that opens with `initialize` is still
  served, unchanged, because `serveStdio` pins the era per connection rather
  than making the server pick one.

- **The client half moved with it**, from `@modelcontextprotocol/sdk` to
  `@modelcontextprotocol/client`. Doing only the server half would have left
  both generations installed, and E101 stops firing the moment any 2.x package
  is present, so the half-migration would have silenced the rule that was
  telling the truth.

### Fixed

- **Two moderate advisories, by subtraction.** `qs` arrived through
  `body-parser` through `express` through the 1.x SDK, which pulls a whole HTTP
  and OAuth stack that a stdio server never speaks. `pnpm audit --prod` now
  reports no known vulnerabilities, and production dependencies went from 30 to
  13.

### Notes

- No rule changed, so no grade moved. `rulesVersion` is untouched and the
  published skills index does not need regenerating.
- `check --skill`, `weigh`, `find` and `test` are byte-identical in behaviour;
  the only thing that moved is what `efaimo mcp` puts on the wire.

## [0.4.0] - 2026-09-03

### Fixed

- **`check --skill <dir>` finds skills it used to walk past**.
  Two causes, both silent. The walk never entered a directory whose name starts
  with a dot, so `.claude/skills/<name>/`, which is where a project keeps its
  own skills, was invisible; and its depth bound of 3 missed layouts one level
  deeper such as `skills/custom_skills/<name>/`. On the public corpus this
  found 34 skills where `scripts/skills-index.mjs` found 38, and both numbers
  were reported with confidence.

  Dot directories are now entered for skill discovery and nowhere else, with
  `.git` still excluded. The depth bound is 6 and is measured rather than
  picked: the deepest real skill in that corpus sits 4 directories below a
  directory of repositories and 3 below a repository root, so six leaves two
  levels of headroom while still keeping an accidental `check --skill /` from
  walking a disk.

  **And when the bound does bite, it says so.** `SkillSet.truncatedAt` lists
  the directories the walk refused to enter, because a bound that truncates in
  silence is the same failure as a check that examines nothing. On the public
  corpus it fires 16 times, all of them XML schema trees inside the `xlsx` and
  `pptx` skills, which is the bound doing its job audibly.

- **One walker instead of two**. `scripts/skills-index.mjs`
  carried its own copy with different rules, which is why the two disagreed.
  It now calls the CLI's discovery, so they cannot drift apart again, and it
  passes the truncation warning through. The published July index regenerates
  byte-identically under the shared walk, which is how this was checked.

### Added

- **S107: a filename one capitalisation away from a skill**.
  Set-level and warn-level, so it moves no grade, in the same way S103 treats
  a collision that belongs to a pair rather than to either member.

  The spec names `SKILL.md` exactly and discovery matches it exactly, so
  `skill.md` is not a skill here on any platform. It is not nothing anywhere:
  a case-insensitive filesystem, the default on macOS and Windows, may hand it
  to a host that opens it by name, so the same repository can carry a working
  skill on the author's laptop and no skill at all in Linux CI. Nothing in
  this tool would previously have mentioned such a file, which is the worst
  property a near miss can have. Five exist in the public corpus.

## [0.3.0] - 2026-09-03

### Added

- **`check --out` and `check --diff`**: what moved between two
  audits of the same subject. Same grammar as `weigh --out` / `weigh --diff`,
  which is why it is a flag rather than a sixth subcommand. Nothing published
  says whether skills and MCP servers are getting heavier or whether their
  quality holds, because that needs the same thing measured twice and nothing
  made the comparison cheap.

  A delta is exactly the shape a broken measurement takes, so the controls a
  careful person would run by hand are enforced instead of documented:

  - **Rules drift is a hard stop.** Different `rulesVersion` between the two
    runs means a moved grade cannot be attributed to the subject, because the
    ruler moved too. `--allow-rules-drift` proceeds and marks
    every grade line unattributable.
  - **An empty pairing fails.** Nothing in common is two reports about
    different subjects, not "no change".
  - **The three token costs are never summed.** Metadata is carried
    permanently, the body loads on trigger, referenced files load on demand;
    one combined percentage would describe none of them.
  - **A dominant mover is named beside its total**, because when one subject is
    most of a change, the total is about that subject and not the population.

  `--fail-on-regression` exits 1 when any subject present in
  both runs scored lower.

  Measured on the public skills corpus, 2026-07-17 pinned against 2026-09-03
  HEAD, same ruleset both sides, over the **32 skills `check --skill` pairs**:
  metadata -0.8%, body +7.5%, referenced files +61.4% with one skill at 96.5%
  of that movement; grades 0 improved and 4 worsened.

  The population matters and is worth stating, because
  `research/skills-delta-2026-09-03/REPORT.md` reports body **+7.0%** over
  **36** paired skills for the same corpus on the same dates. Both are true.
  `scripts/skills-index.mjs` finds four skills that `check --skill` does not,
  for the walker reason in Known below, so the two are measuring slightly
  different populations. Every other figure is identical between them; the
  body percentage is the one the four missing skills move.

- **`efaimo find` takes several servers**. Pass more than one
  and their catalogs are merged into one and measured together, each tool
  labelled with where it came from. A flag-shaped change rather than a new
  subcommand, because the engine already took a flat tool array and only the
  CLI surface was single-target.

  The reason it is worth having: a server's author keeps their own tool names
  apart as a matter of course, nobody coordinates across the several servers a
  person actually installs, and the model sees one flat list with no
  indication of origin. A single-server run is structurally unable to see the
  collision that actually bites.

  The origin is carried for the report and deliberately kept out of the index.
  Prefixing names with their server would hand every tool a term no other tool
  has, and a catalog of indistinguishable tools would score a perfect 100.
  There is a test for exactly that, and it had to be rewritten once: its first
  origin labels were "server-one" and "server-two", whose only surviving token
  is "server" for both, so the sabotage it existed to catch passed.

  Measured live on `server-everything@2026.7.4` plus `@playwright/mcp@0.0.78`:
  37 tools merged, 35 distinct (94.6%). No cross-server collision between
  those two, which is the right answer for a filesystem server and a browser
  server, and the two tools owning nothing are playwright's own already
  documented `browser_close` and `browser_navigate`.

### Fixed

- **S102 no longer passes filler**. The rule read
  `description.length < 20` and then asked only whether one of four trigger
  words appeared anywhere, so `Useful for various tasks.` scored a clean
  A (100) in silence because "for" sits inside "for various tasks". It was
  testing for the presence of a trigger WORD rather than for the presence of a
  trigger. A skill whose whole body was one sentence also scored 100.

  Two floors replace it, both grounded on the 38 public skills in
  `research/skills-index/manifest.json` measured 2026-09-03, where the shortest
  real description is 68 characters and the thinnest carries 4 distinct content
  terms: under 40 characters, or fewer than 4 distinct terms surviving the
  stopword list, is a warning. The second is the same measurement `find` makes
  on tool catalogs, since a description with no distinguishing content cannot
  be matched to a task whatever words it contains.

  Impact on the corpus: none. The 38 skills produce zero S102 findings before
  and after, and the grade distribution is unchanged. This was found by
  sabotaging the grader while reviewing two new skills, not by a report.

  Note that this changes grades in principle, so it is deliberately sequenced
  after the 2026-09-03 delta measurement, whose reproduction is pinned to
  `v0.2.0`.

### Known

- **`check --skill <dir>` does not find every skill under a tree**
  _(present in 0.2.0 as well)_. It walks
  `<root>/<name>/SKILL.md` and `<root>/skills/<name>/SKILL.md` but misses skills
  inside a dot directory (`.claude/skills/<name>/`) and skills one level deeper
  (`skills/custom_skills/<name>/`). On the corpus above it found 34 where
  `scripts/skills-index.mjs` found 38, all four in the same repository. Two of
  this tool's own walkers disagreeing about the same tree is a defect whichever
  is right; a `--diff` built on the narrower walk silently compares an
  incomplete population. Not fixed here because the fix is a design decision
  about depth and dot directories, separate from this change.

## [0.2.0] - 2026-09-02

### Added

- **`efaimo find`**: does anything actually surface these tools? A host can
  mark tools `defer_loading: true`, which keeps their definitions out of the
  context window until a search returns them, and Anthropic recommends that
  once definitions pass ~10k tokens. Under deferral a tool nothing surfaces
  costs no context and provides no capability. Two numbers, offline and
  deterministic, no API key:
  - `distinct`, the headline: how many tools own a term no other tool in the
    catalog has. A tool with none cannot be matched by any query that does not
    also match a competitor, which follows from the index rather than from a
    model of how anyone searches. Measured on `@playwright/mcp` 0.0.78: 22 of
    24, with `browser_close` and `browser_navigate` owning nothing.
  - `probe`, secondary and labelled: a simulated BM25 search over the four
    fields the tool search documentation names as searchable. It reads 100% on
    both the official reference server and playwright, so the output says on
    the page that it is a floor test and not a ranking.
  - New ungraded rule family E141-E145, `--min-distinct` as the CI gate,
    `--top` to change the simulated result window, `--json` / `--md`.
    Reasoning in ADR-030; method and its limits in docs/METHODOLOGY.md.
- `rulesVersion` in every JSON envelope, because the tool version does not
  identify a ruleset: a patch release can change what a rule fires on, and a
  published grade is only reproducible next to the rules that produced it. The
  rule inventory is pinned by a test (ADR-032).
- `--judge-model` and scenario key `judge_model` for `efaimo test`, so the
  model under test no longer has to grade its own answers. Subject and judge
  are routed independently and may be different providers.
- `--no-timestamp` on `weigh`, `check` and `find`.

### Fixed

- **`efaimo test --live` could not run on its own default model.** The runner
  sent `temperature` on every request, and Claude removed sampling parameters
  from the 4.7 line onward, so `claude-sonnet-5` rejected the first call with a
  400 that is correctly not retried. Sampling parameters now go only to models
  that still accept them, the request body is a pure function with a test
  against it, and where the judge cannot be pinned the report says so instead
  of implying a determinism it does not have. ADR-031.
- `efaimo test` reports a Fisher exact p on the **unparseable** counts as well
  as on the passes, and calls a run `inconclusive` when the excluded trials are
  skewed across the arms: two pass rates computed over different populations
  cannot be subtracted.
- `--anthropic` names the model it measured against, in the output and in the
  JSON. Claude model lines do not share a tokenizer, so a count without its
  model cannot be reproduced. This is the rule `--window` already followed for
  the context-window denominator.
- `weigh --out` no longer writes `generatedAt` into the baseline. A baseline
  exists to be compared against, and a field that differs on every write is the
  one field a comparison must ignore.

### Changed

- docs/RULES.md now cites Anthropic's tool search documentation for E125's
  lower threshold, which previously carried no source at all (the MCP quality
  table has never had a source column). The thresholds themselves are
  unchanged, and the citation covers the 30 boundary only: Anthropic writes
  that tool selection "degrades once you exceed 30-50 available tools", which
  says nothing about the 60 boundary, and the table says so.

## [0.1.2] - 2026-08-03

The 0.1.2 code backlog: edge-case fixes surfaced by the five-agent review, none
of which changes a published number or the documented command surface, plus the
security and CI hardening already staged.

### Fixed

- `check --mcp <directory>` with no source files and no MCP SDK dependency now
  fails instead of returning a clean A(100): an empty scan is a failure, never a
  pass.
- S101: a skill with no frontmatter reports its missing `name` and `description`
  as errors, so a total absence no longer grades higher than a broken one.
- E105: a server that exits on a bare stateless `tools/list` is flagged. The
  crash outcome was unhandled, so a crashing server looked more migrated than
  one that answers with a not-initialized error.
- E124: the "N of M parameters lack descriptions" summary is no longer dropped
  by the display cap on schemas with five or more oversized enums.
- S106: the escape check is lexical (the resolved path), not a `..` substring,
  so a file merely named `notes..md` is not flagged as escaping.
- A Poetry `mcp = "^2.0"` constraint in `pyproject.toml` is read as the 2.x
  line, not legacy; the version regex had captured the `=` assignment.
- `weigh --diff` with a skill baseline fails with a clear message instead of a
  raw TypeError; a server baseline is required.
- `--max-tokens` and `--allow-increase` reject non-positive / negative values
  instead of turning the gate into an always-fail with a nonsense message.
- `efaimo test --live` against an OpenAI o-series reasoning model no longer
  sends an unsupported `temperature` (a 400) and gives it token headroom.
- The live test harness retries a transient 429 or 5xx with backoff instead of
  discarding every already-paid trial on the first blip.
- The test report prints a clean note instead of "95% interval NaN to NaN" when
  an arm produces no scoreable trial.
- A dead stdio target fails in about one `--timeout`, not two: the legacy
  handshake and the stateless fallback now share the budget.
- Internal: dropped a dead exported constant and the unused per-pattern
  `severity` on the injection heuristics (every hit is info + ungraded by
  design).

### Security

- The lockfile was re-resolved so the dev/CI tree carries
  `@hono/node-server` 2.0.12 instead of the 1.19.x line that
  GHSA-frvp-7c67-39w9 covers (moderate, path traversal in `serve-static`, in
  the half of the MCP SDK this CLI never executes). A fresh `npx efaimo`
  install already resolved the patched line; this aligns the committed tree
  with what users actually get, and `pnpm audit --prod` is clean again.

### Changed

- `@modelcontextprotocol/sdk` floor moved within-range from ^1.29.0 to ^1.30.0
  (what a fresh install resolves anyway). The full suite (136 tests) is green.
- CI: the reference-server smoke is pinned to
  `@modelcontextprotocol/server-everything@2026.7.4`. Per-commit CI should be
  deterministic; news about the reference server's latest belongs to a
  scheduled run, not to a push.
- CI: `spec-drift.yml` and the example workflow now pin actions by commit SHA
  like the other workflows, and the example declares least-privilege
  `permissions`.

## [0.1.1] - 2026-08-02

Everything below was on `main` and unpublished. That gap was itself the
problem: `efaimo@0.1.0` still tells every user "the spec finalizes
2026-07-28" (a future tense about a date that has passed), the README
documents `--strict-readiness` and `--window`, and neither flag exists in
0.1.0. Cutting this release is what makes the documentation true.

The MCP specification published on 2026-07-28. The readiness rules here had
been written against the Release Candidate locked 2026-05-21, and the two are
not the same document: `DiscoverResult.serverInfo` was deleted,
`DiscoverResult` became cacheable, and three error codes were renumbered. The
entries below that name the published spec are the repairs, plus the tooling
that notices the next revision by itself.

### Security

- `--client` now prints the actual command of every server it is about to
  spawn, and warns by name when a config came from the CURRENT DIRECTORY
  rather than your user config. It reads `.mcp.json`, `.cursor/mcp.json` and
  `.vscode/mcp.json` from the working directory and executes what it finds, so
  running the audit inside a repository you cloned was arbitrary code
  execution, announced only by a friendly config key.
- Terminal control characters are stripped from anything the audited target
  supplied, at the render boundary of the pretty and markdown reporters. A
  hostile server could put ESC[1A ESC[2K in a tool name and rewrite the grade
  line printed above its own finding, so the reader saw "grade A (100), 0
  errors" while the contradiction was erased. `--no-color` did not help; that
  only suppresses colors efaimo adds.
- `.env` loading is restricted to `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`.
  It previously set ANY key from a working-directory `.env`, so a cloned
  repository could set `NODE_TLS_REJECT_UNAUTHORIZED=0` and silently disable
  certificate verification for later HTTPS calls, including ones carrying your
  key.
- Skill references that resolve outside the skill directory are no longer read
  by `weigh`. S106 already warned about them, but only after the read.
- `SKILL.md` is read through a capped read (2MB) on the same guarded path that
  caps referenced files at 512KB, instead of an uncapped read.
- The published composite Action no longer interpolates its inputs into a bash
  `run:` body, which was script injection in the consumer's runner.

### Added

- `check --strict-readiness`: exit non-zero when the 2026-07-28 migration diff
  is not clean. Readiness still never touches the grade or the badge, and the
  default exit code is unchanged. It exists because a team that had finished
  migrating had no way to stay migrated: `--strict` covers quality only, so
  nothing in CI could catch a regression back onto the legacy handshake.
- `--window <tokens>` on `weigh` and `check`: report the context-window share
  against a window you name instead of the 1,000,000-token default. Absolute
  token counts do not change; only the denominator does.
- `npm run spec:drift`, plus a daily `spec-drift` workflow: fails when an MCP
  revision newer than the one efaimo targets publishes, or when the targeted
  revision changes under its own tag. The 2026-07-28 publication went unnoticed
  in this repo for four days because nothing watched the spec itself.

### Changed

- `check --conformance` pins `@modelcontextprotocol/conformance@0.2.0-alpha.10`
  rather than the floating `alpha` tag, which had moved off `alpha.9` on
  2026-07-27. A dist-tag is not a pin, and the old one meant reporting "the
  official conformance suite" for a build nobody here had run.
- Readiness output no longer claims the spec "finalizes 2026-07-28". It has
  published; the diff still prints ungraded.
- Rule detail lines name the revision by its date instead of calling it "the
  RC", which it no longer is.

### Fixed

- `efaimo test` reports a two-sided Fisher exact p and a 95% interval, and
  `helps`/`hurts` require p < 0.05. The old rule was a +-15 point threshold at
  a default of 5 trials per arm, where 5/5 against 4/5 is +20 points and
  p = 1.0000. Judge now runs at temperature 0; an unparseable judge verdict is
  excluded rather than scored FAIL; default trials 5 -> 20.
- E123 fires. The matcher was `(delete|...)` and `_` is a word character,
  so `delete_file`, `deleteFile` and `drop_table` never matched: the rule was
  dead for every conventionally named tool.
- A rule that throws is reported as an ungraded E000 instead of being silently
  swallowed, which used to RAISE the grade.
- `weigh`'s heaviest-tools column derives its width from the rows printed, so
  a 30-character tool name no longer shifts the number column.
- The median in `scripts/skills-index.mjs` is the true median.
- `check --mcp` could hang forever on a stdio server. The readiness probes
  cleaned up their spawned servers only on the happy path, so a probe that threw
  left the child's stdin open; the child never saw EOF, never exited, and its
  stdio handles kept the CLI's event loop alive. The report printed and then the
  process simply never returned. Cleanup now runs in a `finally`, matching the
  stateless introspection path next door, which already did.
- `check --mcp` and `weigh` lost server identity on servers that had finished
  migrating. The published spec deleted `DiscoverResult.serverInfo` and moved
  identity into `_meta["io.modelcontextprotocol/serverInfo"]`, and efaimo read
  only the Release Candidate's field. Both shapes are read now, newest first.
- E118 measured cache fields on `tools/list` only, while its own detail line
  already listed `server/discover`. The published spec made `DiscoverResult`
  extend `CacheableResult`, so that surface is required now, is measured now,
  and the message names whichever surface failed.

## [0.1.0] - 2026-07-18

First release.

### Added

- `efaimo weigh`: context-window cost of MCP tool definitions (stdio, remote, or a
  whole client config) and of Agent Skills, in three serializations, with an
  optional `--anthropic` exact Claude count. Per-tool numbers plus an explicit
  block-framing line reconcile exactly with the total. In a multi-server run a
  broken or auth-gated server is skipped with a reason, not fatal.
  `--out`/`--diff`/`--max-tokens`/`--allow-increase` for CI budget gates,
  `--badge` for a shields endpoint.
- `efaimo check --mcp`: a quality grade (E121-E128, E130: descriptions, schemas,
  annotations, cost) plus a separate, ungraded 2026-07-28 migration diff
  (E101-E118: what the stateless spec breaks and how to fix it, each item naming
  its SEP). Speaks both the legacy handshake and bare stateless requests, so
  2026-07-28 servers audit fine. Optional `--repo` source scan and
  `--conformance` passthrough to the official suite.
- `efaimo check --skill`: Agent Skills linter against the agentskills.io spec
  (S101-S106): frontmatter and trigger quality, trigger collisions, context budget,
  reference integrity, injection heuristics. Per-skill grading over a directory, and
  a reproducible Skills Quality Index (`scripts/skills-corpus.mjs` pins the corpus
  to exact commits; `scripts/skills-index.mjs` grades it).
- `efaimo test` (experimental): an A/B outcome harness that measures whether a skill
  actually improves task completion. Dry-run by default (validates the scenario, no
  API calls); `--live` runs against the Anthropic or OpenAI API, and it fails clearly
  on an unsupported model provider.
- `efaimo mcp`: a small, read-only MCP server exposing `efaimo_check_skill` and
  `efaimo_weigh_skill`, so an agent can lint or weigh a skill mid-session. Reads
  files only; `test` is not exposed; tools are annotated read-only.
- `.env` loading for the commands that need a key (`test --live`,
  `weigh --anthropic`); a real shell variable always wins. See `.env.example`.
- Reporters: pretty, JSON, Markdown, SVG badge. GitHub Action (`action.yml`).
  Documented rule set (`docs/RULES.md`), token methodology (`docs/METHODOLOGY.md`),
  and integration guide (`docs/INTEGRATIONS.md`).

[0.8.3]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.8.3
[0.8.2]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.8.2
[0.8.1]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.8.1
[0.8.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.8.0
[0.7.1]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.7.1
[0.7.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.7.0
[0.6.2]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.6.2
[0.6.1]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.6.1
[0.6.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.6.0
[0.5.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.5.0
[0.4.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.4.0
[0.3.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.3.0
[0.2.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.2.0
[0.1.2]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.1.2
[0.1.1]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.1.1
[0.1.0]: https://github.com/efaimo-ai/efaimo/releases/tag/v0.1.0
