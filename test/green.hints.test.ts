/**
 * The deaf-check preview: each kind of hint on a small fixture, the two GitHub
 * shell cases, and a clean repository whose empty result is proven to have read
 * the files it had to.
 */
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCheck } from "../src/green/check.js";
import { deafCause, deafHints, stepShell } from "../src/green/hints.js";

const made: string[] = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>, cmd?: string) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "green-hints-"));
  made.push(d);
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, p)), { recursive: true });
    fs.writeFileSync(path.join(d, p), body);
  }
  return deafHints(d, resolveCheck(d, "", cmd));
}

const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "h", private: true, scripts }, null, 2) + "\n";
const wf = (steps: string, head = "") => `name: ci\non: push\n${head}jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${steps}`;
const brief = (h: ReturnType<typeof repo>) => h.found.map((x) => `${x.kind} ${x.file}:${x.line}`);

describe("green hints: package scripts and the check command", () => {
  it("|| true, || exit 0 and || echo after the runner", () => {
    expect(brief(repo({ "package.json": pkg({ test: "vitest run || true" }) }))).toEqual(["exit-swallowed package.json:5"]);
    expect(brief(repo({ "package.json": pkg({ test: "vitest run || exit 0" }) }))).toEqual(["exit-swallowed package.json:5"]);
    expect(brief(repo({ "package.json": pkg({ test: 'jest || echo "tests failed"' }) }))).toEqual(["exit-swallowed package.json:5"]);
    // || exit 1 keeps the failure
    expect(brief(repo({ "package.json": pkg({ test: "vitest run || exit 1" }) }))).toEqual([]);
  });

  it("; and & after the runner in a script, which runs without errexit", () => {
    expect(brief(repo({ "package.json": pkg({ test: "vitest run; true" }) }))).toEqual(["exit-swallowed package.json:5"]);
    expect(brief(repo({ "package.json": pkg({ test: "vitest run & echo started" }) }))).toEqual(["exit-swallowed package.json:5"]);
  });

  it("a pipe after the runner, through a script the check calls, at that script's line", () => {
    const h = repo({ "package.json": pkg({ build: "tsc | tee build.log", test: "npm run build && npm run unit", unit: "vitest run 2>&1 | tail -n 40" }) });
    // the build's pipe runs no test and is not a hint
    expect(brief(h)).toEqual(["pipe package.json:7"]);
    expect(h.found[0]!.why).toMatch(/pipe into tail .*pipefail is off \(a package script runs in sh -c\)/);
    expect(h.found[0]!.text).toBe('"unit": "vitest run 2>&1 | tail -n 40"');
  });

  it("--passWithNoTests on the command, and passWithNoTests and retry in the runner config", () => {
    expect(brief(repo({ "package.json": pkg({ test: "jest --passWithNoTests" }) }))).toEqual(["pass-with-no-tests package.json:5"]);
    const h = repo({ "package.json": pkg({ test: "vitest run" }), "vitest.config.ts": "export default {\n  test: {\n    passWithNoTests: true,\n    retry: 2,\n  },\n};\n" });
    expect(brief(h)).toEqual(["pass-with-no-tests vitest.config.ts:3", "retry vitest.config.ts:4"]);
  });

  it("the --cmd text itself, with no file", () => {
    const h = repo({ "package.json": pkg({ test: "vitest run" }) }, "vitest run --retry 2 | tail -n 40");
    expect(h.found.map((x) => [x.kind, x.file, x.line])).toEqual([
      ["retry", "", null],
      ["pipe", "", null],
    ]);
  });
});

describe("green hints: GitHub workflows", () => {
  it("a pipe in a run step with no shell (bash -e, no pipefail), and none with shell: bash", () => {
    const steps = "      - run: npm ci\n      - run: npm test | tee test.log\n";
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(steps) }))).toEqual(["pipe .github/workflows/ci.yml:9"]);
    expect(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(steps) }).found[0]!.why).toMatch(/runs bash -e/);
    const bash = "      - run: npm ci\n      - shell: bash\n        run: npm test | tee test.log\n";
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(bash) }))).toEqual([]);
    // the workflow's default shell counts too, and set -o pipefail in the block
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(steps, "defaults:\n  run:\n    shell: bash\n") }))).toEqual([]);
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - run: |\n          set -o pipefail\n          npm test | tee test.log\n") }))).toEqual([]);
    // PIPESTATUS reads the test's own exit code
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - run: |\n          npm test | tee test.log\n          exit ${PIPESTATUS[0]}\n") }))).toEqual([]);
  });

  it("maps a line inside a block scalar, and reads the shell table", () => {
    const h = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - name: test\n        run: |\n          echo start\n          npx vitest run | tail -n 40\n") });
    expect(brief(h)).toEqual(["pipe .github/workflows/ci.yml:11"]);
    expect(h.found[0]!.text).toBe("npx vitest run | tail -n 40");
    expect([stepShell(undefined, false), stepShell("bash", false), stepShell("sh", false)].map((s) => [s.errexit, s.pipefail])).toEqual([
      [true, false],
      [true, true],
      [true, false],
    ]);
    expect(stepShell(undefined, true).kind).toBe("other");
  });

  it("errexit is on in a run step, so ; true is not a hint there, and || true is", () => {
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - run: npm test; true\n") }))).toEqual([]);
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - run: npm test || true\n") }))).toEqual(["exit-swallowed .github/workflows/ci.yml:8"]);
  });

  it("set +e before the test command, at the set +e line", () => {
    const h = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - run: |\n          set +e\n          npm test\n          echo done\n") });
    expect(brief(h)).toEqual(["set-e-off .github/workflows/ci.yml:9"]);
  });

  it("continue-on-error on a step or a job that runs the tests, and not on one that does not", () => {
    const step = "      - run: npm run lint\n        continue-on-error: true\n      - run: npm test\n        continue-on-error: true\n";
    expect(brief(repo({ "package.json": pkg({ test: "vitest run", lint: "eslint ." }), ".github/workflows/ci.yml": wf(step) }))).toEqual(["continue-on-error .github/workflows/ci.yml:11"]);
    const job = "name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    continue-on-error: ${{ matrix.experimental }}\n    steps:\n      - run: pnpm test\n";
    const h = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/test.yaml": job });
    expect(brief(h)).toEqual(["continue-on-error .github/workflows/test.yaml:6"]);
    expect(h.found[0]!.why).toMatch(/expression/);
  });

  it("pytest's exit code 5 let through, on one line or the next", () => {
    expect(brief(repo({ "pytest.ini": "[pytest]\n", ".github/workflows/ci.yml": wf("      - run: pytest -q || [ $? -eq 5 ]\n") }))).toEqual(["pytest-exit-5 .github/workflows/ci.yml:8"]);
    const h = repo({ "pytest.ini": "[pytest]\n", ".github/workflows/ci.yml": wf('      - run: |\n          set +e\n          python -m pytest\n          if [ "$?" -eq 5 ]; then exit 0; fi\n') });
    expect(brief(h)).toEqual(["set-e-off .github/workflows/ci.yml:9", "pytest-exit-5 .github/workflows/ci.yml:11"]);
  });

  it("a retry action around the test command", () => {
    const steps = "      - uses: nick-fields/retry@v3\n        with:\n          max_attempts: 3\n          command: npm test\n";
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(steps) }))).toEqual(["retry .github/workflows/ci.yml:8"]);
    const wretry = "      - uses: Wandalen/wretry.action@v3\n        with:\n          attempt_limit: 3\n          command: npm test\n";
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(wretry) }))).toEqual(["retry .github/workflows/ci.yml:8"]);
  });

  it("pytest's --reruns and --suppress-no-test-exit-code, on the command and in addopts", () => {
    const run = "      - run: pytest --reruns 2\n      - run: python -m pytest --suppress-no-test-exit-code\n";
    expect(brief(repo({ "pytest.ini": "[pytest]\n", ".github/workflows/ci.yml": wf(run) }))).toEqual(["retry .github/workflows/ci.yml:8", "pytest-exit-5 .github/workflows/ci.yml:9"]);
    const ini = "[pytest]\naddopts = -q --reruns=3\n    --suppress-no-test-exit-code\n";
    expect(brief(repo({ "pytest.ini": ini }))).toEqual(["retry pytest.ini:2", "pytest-exit-5 pytest.ini:3"]);
  });
});

describe("green hints: lines that run no test", () => {
  it("cleanup after || true is not a hint: a runner as an argument, a runner asked for something else, a filter value", () => {
    const cleanup = [
      "npx jest --clearCache || true",
      "pkill -f vitest || true",
      "rm -rf /tmp/jest || true",
      "echo running vitest || true",
      "npx turbo run lint --filter=!@x/test-utils || true",
      "npx vitest --version || true",
    ];
    const h = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(cleanup.map((c) => `      - run: ${c}\n`).join("")) });
    expect([h.found, h.read]).toEqual([[], ["package.json", ".github/workflows/ci.yml"]]);
    // the same shapes that do run tests are still hints
    const runs = ["npx jest --ci || true", "npx turbo run lint test || true", "npx nx affected --target=test || true", "timeout 600 npx vitest run || true"];
    expect(brief(repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(runs.map((c) => `      - run: ${c}\n`).join("")) }))).toEqual([8, 9, 10, 11].map((n) => `exit-swallowed .github/workflows/ci.yml:${n}`));
  });

  it("a test command used as a condition keeps its failure: if ! vitest run; then ...; exit 1; fi", () => {
    const h = repo({ "package.json": pkg({ test: 'if ! vitest run; then echo "tests failed"; exit 1; fi' }) });
    expect([h.found, h.read]).toEqual([[], ["package.json"]]);
    expect(deafCause(h)).toBeNull();
    // a pipe gives the condition tee's status, so ! tee skips the exit 1
    const piped = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - run: |\n          if ! npm test 2>&1 | tee test.log; then exit 1; fi\n") });
    expect(brief(piped)).toEqual(["pipe .github/workflows/ci.yml:9"]);
  });
});

describe("green hints: test commands behind a prefix or a wrapper", () => {
  it("assignments, env, cross-env, dotenv, xvfb-run, nice, sudo, timeout and docker run the command they are given", () => {
    const runs = [
      "CI=true npm test || true",
      "env CI=1 npm test || true",
      "cross-env CI=1 npm test || true",
      "dotenv -e .env.test -- npm test || true",
      "xvfb-run -a npm test || true",
      "nice -n 10 npm test || true",
      "sudo -u ci npm test || true",
      "timeout --signal KILL 600 npm test || true",
      "docker compose run --rm app npm test || true",
      "docker run --rm -e CI=1 -v $PWD:/app node:22 npm test || true",
    ];
    const h = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(runs.map((c) => `      - run: ${c}\n`).join("")) });
    expect(brief(h)).toEqual(runs.map((_, i) => `exit-swallowed .github/workflows/ci.yml:${8 + i}`));
    // wrappers around something that is not a test run stay quiet
    const quiet = ["env | sort || true", "docker compose up -d || true", "docker compose run --rm app npm run lint || true", "CI=true npm ci || true"];
    expect(repo({ "package.json": pkg({ test: "vitest run", lint: "eslint ." }), ".github/workflows/ci.yml": wf(quiet.map((c) => `      - run: ${c}\n`).join("")) }).found).toEqual([]);
  });

  it("docker exec, a docker flag that takes a value, and npx, pnpm exec or yarn in front of a wrapper", () => {
    const runs = [
      "docker compose exec -T app npm test || true",
      "docker run --rm --cpus 2 node:22 npm test || true",
      "npx cross-env CI=1 npm test || true",
      "npx dotenv -e .env.test -- npm test || true",
      "docker compose -f ci.yml exec app npm test || true",
      "docker exec -it web npm test || true",
      "pnpm exec cross-env CI=1 npm test || true",
      "yarn dotenv -e .env -- npm test || true",
    ];
    const h = repo({ "package.json": pkg({ test: "vitest run", lint: "eslint ." }), ".github/workflows/ci.yml": wf(runs.map((c) => `      - run: ${c}\n`).join("")) });
    expect(brief(h)).toEqual(runs.map((_, i) => `exit-swallowed .github/workflows/ci.yml:${8 + i}`));
    const quiet = ["docker run --cpus 2 node:22 npm run lint || true", "npx cross-env CI=1 npm run lint || true", "docker compose exec -T db psql -c 'select 1' || true", "docker build -t app . || true"];
    expect(repo({ "package.json": pkg({ test: "vitest run", lint: "eslint ." }), ".github/workflows/ci.yml": wf(quiet.map((c) => `      - run: ${c}\n`).join("")) }).found).toEqual([]);
  });

  it("a turbo or nx task named test, test:unit or proj:test", () => {
    const runs = ["turbo run test:unit || true", "npx turbo run test:unit --filter=web || true", "npx nx run web:test:ci || true", "npx turbo run web#test || true"];
    const h = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf(runs.map((c) => `      - run: ${c}\n`).join("")) });
    expect(brief(h)).toEqual(runs.map((_, i) => `exit-swallowed .github/workflows/ci.yml:${8 + i}`));
  });

  it("a package script counts by its body: test:report running allure is quiet, check reaching vitest through unit is a hint", () => {
    const scripts = { test: "vitest run", "test:unit": "vitest run --project unit", "test:report": "allure generate allure-results", "test:ci": "turbo run test", check: "npm run unit", unit: "vitest run" };
    const runs = [
      "npm run test:unit || true",
      "pnpm test:ci || true",
      "npm run check || true",
      // no package.json here declares it, so it is judged by its name
      "yarn test:e2e || true",
      "bun test || true",
    ];
    const h = repo({ "package.json": pkg(scripts), ".github/workflows/ci.yml": wf(runs.map((c) => `      - run: ${c}\n`).join("")) });
    expect(brief(h)).toEqual(runs.map((_, i) => `exit-swallowed .github/workflows/ci.yml:${8 + i}`));
    const quiet = ["npm run test:report || true", "pnpm test:report || true", "npx nx g @nx/js:library test || true", "npm run unit:watch || true"];
    expect(repo({ "package.json": pkg(scripts), ".github/workflows/ci.yml": wf(quiet.map((c) => `      - run: ${c}\n`).join("")) }).found).toEqual([]);
  });
});

describe("green hints: none", () => {
  it("a clean repository gives no hint, after reading its scripts, its runner config and every workflow", () => {
    const h = repo({
      "package.json": pkg({ test: "vitest run", lint: "eslint . || true" }),
      "vitest.config.ts": "export default { test: { include: ['src/**/*.test.ts'] } };\n",
      ".github/workflows/ci.yml": wf("      - run: npm ci\n      - run: npm run lint | tee lint.log\n      - run: npm test\n"),
      ".github/workflows/release.yaml": "on: push\njobs:\n  r:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n    steps:\n      - run: npm publish\n",
    });
    expect(h.found).toEqual([]);
    expect(h.read.sort()).toEqual([".github/workflows/ci.yml", ".github/workflows/release.yaml", "package.json", "vitest.config.ts"]);
    expect(deafCause(h)).toBeNull();
  });

  it("the H2 cause takes a script hint, never a workflow one", () => {
    // a pipe is a kind that can explain H2, so only the file decides here: the canary ran the check locally, not in CI
    const ci = repo({ "package.json": pkg({ test: "vitest run" }), ".github/workflows/ci.yml": wf("      - run: npm test | tee test.log\n") });
    expect(brief(ci)).toEqual(["pipe .github/workflows/ci.yml:8"]);
    expect(deafCause(ci)).toBeNull();
    const h = repo({ "package.json": pkg({ test: "vitest run || true" }), ".github/workflows/ci.yml": wf("      - run: npm test\n        continue-on-error: true\n") });
    expect(brief(h)).toEqual(["exit-swallowed package.json:5", "continue-on-error .github/workflows/ci.yml:9"]);
    expect(deafCause(h)).toEqual({ step: { what: "package.json:5", result: '"test": "vitest run || true"' }, notes: ["package.json:5: || true replaces a failing exit code with that of true"], via: "hint" });
  });
});
