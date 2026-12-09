import type { GreenReport } from "./green.js";
import { VERSION } from "../version.js";

/** The predicate type an in-toto Statement carries for a green verdict. */
export const PREDICATE_TYPE = "https://efaimo.com/green/v0";

const tagOf = (r: GreenReport) => r.verdict.status;

/**
 * The predicate body alone, for a signer that writes the Statement around it
 * (`actions/attest` with `predicate-path`, `cosign attest --predicate`): what was
 * judged, by which rules, and what each probe found. No logs and no clock, so the
 * same inputs give the same predicate and its replay id says how to get it again.
 */
export function predicate(r: GreenReport) {
  const mut = r.mutate;
  const own = mut?.ran.filter((m) => !m.cached) ?? [];
  const spots = r.canary?.spots ?? [];
  return {
    engine: { name: "efaimo green", version: VERSION, rules: r.rules },
    change: { base: r.change.base, head: r.change.head, tree: r.change.tree, dirty: r.change.dirty },
    check: r.check ? { label: r.check.label, asWritten: r.check.asWritten, runner: r.check.runner, version: r.check.version } : null,
    verdict: { status: r.verdict.status, code: r.verdict.code, rule: r.verdict.rule, level: r.verdict.level, reason: r.verdict.reason },
    probes: {
      run: r.run ? { exit: r.run.exit, passed: r.run.passed, failed: r.run.failed, skipped: r.run.skipped, files: r.run.files } : null,
      inventory: r.inventory ? { changed: r.inventory.changed.length, missing: r.inventory.missing.map((m) => m.file) } : null,
      canary: r.canary
        ? { planted: spots.length, ...Object.fromEntries((["failed", "passed", "uncollected", "broken"] as const).map((k) => [k, spots.filter((s) => s.result === k).length])) }
        : null,
      reverse: r.reverse ? { cls: r.reverse.cls, stable: r.reverse.stable } : null,
      // `ran` counts what green ran alone here, the only results that decide; `placed` what the engine proposed
      mutants: mut
        ? {
            engine: mut.engine,
            eligible: mut.eligible,
            placed: mut.ran.length,
            ran: own.filter((m) => m.result !== undefined).length,
            killed: own.filter((m) => m.result === "killed").length,
            survived: own.filter((m) => m.result === "survived").length,
            sane: mut.sane,
            // mutants green's own mutator added after the engine's decided nothing; absent when there were none
            ...(mut.ran.some((m) => m.filled) ? { filled: mut.ran.filter((m) => m.filled).length } : {}),
            // rows whose result is read back from green's per-mutant cache, which decide nothing; absent when there were none
            ...(mut.ran.some((m) => m.cached) ? { cached: mut.ran.filter((m) => m.cached).length } : {}),
          }
        : null,
      // green's tripwires on changed lines: how many went off in one full run of the check, and whether it passed
      reach: r.reach ? { tripped: r.reach.tripped.length, marked: r.reach.marked.length, refused: r.reach.refused, pass: r.reach.pass, control: r.reach.control, confirmed: r.reach.confirmed } : null,
    },
    hints: r.hints ? { read: r.hints.read.length, found: r.hints.found.length } : null,
    witness: r.witness ? { runs: r.witness.runs, ok: r.witness.ok, failed: r.witness.failed, masked: r.witness.masked } : null,
    fromCache: r.cache?.hit === true,
    gaps: r.gaps,
    replay: r.replay,
  };
}

/**
 * `denominator: <label> n=<int>` lines, one for what each probe that ran examined (V3 7: tests the check ran, changed
 * test files, canaries, test files run on the base, tripwires), then the mutation probe's (V3 3-2), none when it
 * placed no mutant. Generated and ran are always there, so zero reads as nothing examined; uncovered (the engine says
 * no test runs it), compile error, timeout and cache hit print when there is one, so a ratchet sees each kind appear
 * and go.
 */
export function denominators(r: GreenReport): string[] {
  const probes: Array<[string, number | undefined]> = [
    ["run tests", r.run ? r.run.passed + r.run.failed + r.run.skipped : undefined],
    ["inventory changed test files", r.inventory?.changed.length],
    ["canary planted", r.canary?.spots.length],
    ["reverse test files", r.reverse?.files],
    ["reach tripwires", r.reach?.tripped.length],
  ];
  const ran = probes.filter(([, n]) => n !== undefined).map(([k, n]) => `denominator: green ${k} n=${n}`);
  const m = r.mutate;
  if (!m) return ran;
  const own = m.ran.filter((x) => x.result !== undefined && !x.cached);
  const kinds: Array<[string, number]> = [
    ["uncovered", m.ran.filter((x) => x.reported === "unreached").length],
    ["compile error", own.filter((x) => x.result === "load_error").length],
    ["timeout", own.filter((x) => x.result === "timeout").length],
    ["cache hit", m.cacheHits],
  ];
  return [...ran, ...[["generated", m.generated] as const, ["ran", own.length] as const, ...kinds.filter(([, n]) => n > 0)].map(([k, n]) => `denominator: green mutants ${k} n=${n}`)];
}

// GitHub workflow commands: the message escapes %, CR and LF; a property also escapes : and ,
const msg = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const prop = (s: string) => msg(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
const at = (spot: string) => {
  const i = spot.lastIndexOf(":");
  return { file: spot.slice(0, i), line: spot.slice(i + 1) };
};

/**
 * Check annotations for a GitHub Actions log: one for the verdict, and one on
 * each line it is about (a changed test file the check never ran, a changed line
 * no test reaches, a mutant on a changed line that the check did not catch).
 * Paths are relative to the repository root, which is where GitHub reads them from.
 */
export function githubAnnotations(r: GreenReport): string[] {
  const s = r.verdict.status;
  const level = s === "hollow" || s === "red" || s === "unjudged" ? "error" : s === "unproven" ? "warning" : "notice";
  const out = [`::${level} title=${prop("green: " + tagOf(r))}::${msg(r.verdict.reason)}`];
  if (r.verdict.code === "H1" && r.inventory) {
    for (const m of r.inventory.missing) out.push(`::error file=${prop(m.file)},title=${prop("green: never ran")}::${msg(`${m.file} changed, and ${r.check?.label ?? "the check"} never ran its ${m.tests} tests`)}`);
  }
  if (r.verdict.code === "H3" && r.reach) {
    for (const spot of r.reach.tripped) {
      const p = at(spot);
      out.push(`::warning file=${prop(p.file)},line=${p.line},title=${prop("green: no test was seen running this line")}::${msg(`green's tripwire on this changed line did not go off in a full run of ${r.check?.label ?? "the check"}`)}`);
    }
  } else if ((s === "hollow" || s === "unproven") && r.mutate) {
    for (const m of r.mutate.ran.filter((x) => x.result === "survived" && !x.cached)) {
      const p = at(m.at);
      out.push(`::warning file=${prop(p.file)},line=${p.line},title=${prop("green: mutant survived")}::${msg(`changing this line (${m.op.trim()}) left ${r.check?.label ?? "the check"} green`)}`);
    }
  }
  // hints are warnings at any verdict: they say where a failure can be hidden, and the canary says whether it was
  for (const h of r.hints?.found ?? []) {
    const loc = h.file ? `file=${prop(h.file)},${h.line ? `line=${h.line},` : ""}` : "";
    out.push(`::warning ${loc}title=${prop(`green: ${h.kind}`)}::${msg(h.why)}`);
  }
  return out;
}

/** A short Markdown block for $GITHUB_STEP_SUMMARY. */
export function githubSummary(r: GreenReport): string {
  const lines = [`### efaimo green: ${tagOf(r)}`, "", r.verdict.reason, ""];
  if (r.check) lines.push(`check \`${r.check.asWritten}\`${r.check.runner ? ` (${r.check.runner} ${r.check.version ?? ""})`.replace(" )", ")") : ""}`, "");
  for (const g of r.gaps.slice(0, 3)) lines.push(`- ${g}`);
  lines.push(`replay \`${r.replay.slice(0, 12)}\` · ${(r.ms / 1000).toFixed(1)}s${r.cache?.hit ? " · from the cache" : ""}`, "");
  return lines.join("\n");
}
