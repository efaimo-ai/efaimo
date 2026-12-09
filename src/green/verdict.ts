/**
 * Green Levels v0, the verdict half. Pure: evidence in, verdict out, so every
 * rule can be tested on its own and a replay reaches the same answer.
 *
 * solid     the check went red because of the change, on purpose (G3)
 * hollow    green that cannot fail for this change: the changed tests never ran
 *           (H1), the check cannot go red (H2), no test reaches the changed lines
 *           (H3, shown by green's own tripwires), or nothing notices the change (H4)
 * unproven  the check can fail, but nothing yet showed it guards this change (G2)
 *
 * A mutant counts only once green has run it alone with the check, and a line
 * counts as unreached only once green's tripwire on it stayed silent while green's
 * control tripwire, in the same run, went off, and the check then still passed with
 * the line throwing. What an
 * engine (StrykerJS, a report made elsewhere) said is shown, and can only hold
 * back an accusation, never make one.
 */

export const RULES = "green-levels@0";

export type Status = "solid" | "hollow" | "unproven" | "nothing to check" | "red" | "unjudged";
export type Code = "G2" | "G3" | "H1" | "H2" | "H3" | "H4" | null;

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
  /**
   * Mutants green ran alone with the check; `sane`: the clean tree passed after them. `reached`: mutants an engine
   * said a test reaches (it killed them, or names a test that ran them), whether or not green ran them.
   */
  mutants: { killed: number; survived: number; other: number; sane: boolean; reached?: number } | null;
  /** green's tripwires on changed lines and one full run of the check with them in place: how many went off, whether the run passed, whether the control went off, and whether the check still passed with every silent line throwing */
  reach?: { tripped: number; marked: number; pass: boolean; control?: boolean; confirmed?: boolean } | null;
  /**
   * Changed test files this machine's build leaves out and a CI port's build takes in. A run of them there could turn
   * an empty run, H3 or H4 around, so none of those is given while one is in the change. A deaf check (H2) and a
   * changed test that was never collected here (H1) are not theirs to change.
   */
  elsewhere?: number;
}

/**
 * The mutant evidence from report rows. Only `result` from green's own run in this judgment counts toward a verdict:
 * a result read back from the per-mutant cache (`cached`) counts toward nothing, and an engine's word (`reported`,
 * `covered`) only holds back H3.
 */
export function mutantEvidence(rows: Array<{ result?: string; reported?: string; covered?: boolean; cached?: boolean }>, sane: boolean): NonNullable<Evidence["mutants"]> {
  const run = rows.filter((m) => m.result !== undefined && !m.cached);
  const n = (r: string) => run.filter((m) => m.result === r).length;
  return {
    killed: n("killed"),
    survived: n("survived"),
    other: run.length - n("killed") - n("survived"),
    sane,
    reached: rows.filter((m) => m.reported === "killed" || m.covered).length,
  };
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
  const away = (e.elsewhere ?? 0) > 0;
  if ((e.run.passed === 0 && !away) || e.missing.length > 0) return { status: "hollow", code: "H1", rule: "h1-empty@1", level: 2 };
  const c = e.canary;
  if (c) {
    const deafExit = c.failed > 0 && (c.exit === 0 || c.asWrittenExit === 0);
    if (deafExit || c.passed > 0) return { status: "hollow", code: "H2", rule: "h2-deaf@1", level: 2 };
  }
  // solid needs proof that the check can go red at all (a caught canary) and a red caused by this change
  const canFail = !!c && c.failed > 0;
  if (canFail && e.reverse?.cls === "assert" && e.reverse.stable) return { status: "solid", code: "G3", rule: "g3-rev-assert@1", level: 3 };
  if (canFail && e.mutants?.sane && e.mutants.killed > 0) return { status: "solid", code: "G3", rule: "g3-mutant-killed@1", level: 3 };
  // no test reaches the change: tripwires on 3 or more changed lines stayed silent through a full run that passed while
  // the control tripwire went off, the check still passed with each of those lines throwing, no engine says a test
  // reaches one, and the mutants that ran (if any) left the clean tree passing
  const w = e.reach;
  const m = e.mutants;
  if (!away && w?.pass && w.control && w.confirmed && w.tripped >= 3 && w.marked === 0 && !m?.killed && !m?.reached && m?.sane !== false && e.reverse?.cls !== "assert") {
    return { status: "hollow", code: "H3", rule: "h3-unreached@2", level: 2 };
  }
  if (!away && e.reverse?.cls === "pass" && e.reverse.stable && e.mutants?.sane && e.mutants.killed === 0 && e.mutants.survived >= 3) {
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
