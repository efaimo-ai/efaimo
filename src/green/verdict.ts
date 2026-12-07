/**
 * Green Levels v0, the verdict half. Pure: evidence in, verdict out, so every
 * rule can be tested on its own and a replay reaches the same answer.
 *
 * solid     the check went red because of the change, on purpose (G3)
 * hollow    green that cannot fail for this change: the changed tests never ran
 *           (H1), the check cannot go red (H2), or nothing notices the change (H4)
 * unproven  the check can fail, but nothing yet showed it guards this change (G2)
 */

export const RULES = "green-levels@0";

export type Status = "solid" | "hollow" | "unproven" | "nothing to check" | "red" | "unjudged";
export type Code = "G2" | "G3" | "H1" | "H2" | "H4" | null;

export interface CanaryEvidence {
  planted: number;
  /** collected, failed on its own assertion */
  failed: number;
  /** collected and reported as passing: something rewrote the result */
  passed: number;
  uncollected: number;
  /** collected, failed without reaching its assertion: our template did not load there */
  broken: number;
  /** the canary run's exit code, and the check's as written when it wraps the runner */
  exit: number | null;
  asWrittenExit: number | null;
}

export type RevClass = "assert" | "load" | "pass" | "runtime" | "no_tests" | "timeout";

export interface Evidence {
  /** false when the change touches no test, source or configuration that could bear load */
  bearable: boolean;
  run: { exit: number | null; passed: number; failed: number; timedOut: boolean; failedStep: string | null } | null;
  changedTests: number;
  /** changed test files the run never collected */
  missing: string[];
  canary: CanaryEvidence | null;
  /** reverse-apply: the change's tests on the base's code, and whether a second run agreed */
  reverse: { cls: RevClass; stable: boolean } | null;
  mutants: { killed: number; survived: number; other: number; sane: boolean } | null;
}

export interface Verdict {
  status: Status;
  code: Code;
  /** the rule that decided, with its version */
  rule: string | null;
  /** G level reached: 2 when this tool ran and read the check itself, 3 when something made it fail on purpose */
  level: 0 | 2 | 3;
}

export function decide(e: Evidence): Verdict {
  if (!e.bearable) return { status: "nothing to check", code: null, rule: "nothing-to-check@1", level: 0 };
  if (!e.run || e.run.timedOut || e.run.exit === null) return { status: "unjudged", code: null, rule: null, level: 0 };
  if (e.run.failedStep !== null || e.run.exit !== 0 || e.run.failed > 0) return { status: "red", code: null, rule: null, level: 0 };
  if (e.run.passed === 0 || e.missing.length > 0) return { status: "hollow", code: "H1", rule: "h1-empty@1", level: 2 };
  const c = e.canary;
  if (c) {
    const deafExit = c.failed > 0 && (c.exit === 0 || c.asWrittenExit === 0);
    if (deafExit || c.passed > 0) return { status: "hollow", code: "H2", rule: "h2-deaf@1", level: 2 };
  }
  // solid needs proof that the check can go red at all (a caught canary) and a red caused by this change
  const canFail = !!c && c.failed > 0;
  if (canFail && e.reverse?.cls === "assert" && e.reverse.stable) return { status: "solid", code: "G3", rule: "g3-rev-assert@1", level: 3 };
  if (canFail && e.mutants?.sane && e.mutants.killed > 0) return { status: "solid", code: "G3", rule: "g3-mutant-killed@1", level: 3 };
  if (e.reverse?.cls === "pass" && e.reverse.stable && e.mutants?.sane && e.mutants.killed === 0 && e.mutants.survived >= 3) {
    return { status: "hollow", code: "H4", rule: "h4-indifferent@1", level: 2 };
  }
  return { status: "unproven", code: "G2", rule: null, level: 2 };
}

/** 0: nothing hollow (nothing to check included). 1: a hollow green. 2: the check is red, or it could not be judged. */
export function exitCode(v: Verdict): 0 | 1 | 2 {
  if (v.status === "hollow") return 1;
  if (v.status === "red" || v.status === "unjudged") return 2;
  return 0;
}
