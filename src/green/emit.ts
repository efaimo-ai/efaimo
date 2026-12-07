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
      mutants: mut
        ? { eligible: mut.eligible, ran: mut.ran.length, killed: mut.ran.filter((m) => m.result === "killed").length, survived: mut.ran.filter((m) => m.result === "survived").length, sane: mut.sane }
        : null,
    },
    hints: r.hints ? { read: r.hints.read.length, found: r.hints.found.length } : null,
    witness: r.witness ? { runs: r.witness.runs, ok: r.witness.ok, failed: r.witness.failed, masked: r.witness.masked } : null,
    fromCache: r.cache?.hit === true,
    gaps: r.gaps,
    replay: r.replay,
  };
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
 * each line it is about (a changed test file the check never ran, a mutant on a
 * changed line that the check did not catch). Paths are relative to the
 * repository root, which is where GitHub reads them from.
 */
export function githubAnnotations(r: GreenReport): string[] {
  const s = r.verdict.status;
  const level = s === "hollow" || s === "red" || s === "unjudged" ? "error" : s === "unproven" ? "warning" : "notice";
  const out = [`::${level} title=${prop("green: " + tagOf(r))}::${msg(r.verdict.reason)}`];
  if (r.verdict.code === "H1" && r.inventory) {
    for (const m of r.inventory.missing) out.push(`::error file=${prop(m.file)},title=${prop("green: never ran")}::${msg(`${m.file} changed, and ${r.check?.label ?? "the check"} never ran its ${m.tests} tests`)}`);
  }
  if ((s === "hollow" || s === "unproven") && r.mutate) {
    for (const m of r.mutate.ran.filter((x) => x.result === "survived")) {
      const p = at(m.at);
      out.push(`::warning file=${prop(p.file)},line=${p.line},title=${prop("green: mutant survived")}::${msg(`changing this line (${m.op}) left ${r.check?.label ?? "the check"} green`)}`);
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
