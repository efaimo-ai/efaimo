import pc from "picocolors";
import { spans, type GreenReport, type GreenUi } from "./green.js";
import { short } from "./change.js";
import { hintAt } from "./hints.js";

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const secs = (ms: number) => (ms / 1000).toFixed(1) + "s";
const pad = (s: string, n: number) => s + " ".repeat(Math.max(1, n - s.length));

export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const w of text.split(" ")) {
    if (cur && (cur + " " + w).length > width) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? cur + " " + w : w;
  }
  lines.push(cur);
  return lines;
}

/**
 * The terminal view: a header, one line per probe as it finishes, then the
 * verdict. It fits the terminal up to 80 columns; under 72 a probe line keeps
 * only its result and long lines wrap, so a phone-width recording stays whole.
 */
export class PrettyUi implements GreenUi {
  readonly narrow: boolean;
  constructor(
    readonly write: (s: string) => void,
    readonly cols: number,
    readonly color: boolean,
  ) {
    this.narrow = cols < 72;
  }

  private paint(fn: (s: string) => string, s: string): string {
    return this.color ? fn(s) : s;
  }
  dim = (s: string) => this.paint(pc.dim, s);
  bold = (s: string) => this.paint(pc.bold, s);

  /** `label` and `head`, then ` · tail` on the same line when it fits, else wrapped under it */
  private field(label: string, head: string, tail: string): void {
    const pad = " ".repeat(8);
    const heads = wrap(head, this.cols - 8);
    if (heads.length === 1 && (!tail || 8 + head.length + 3 + tail.length <= this.cols)) {
      this.write(this.dim(label.padEnd(8)) + head + (tail ? this.dim(" · " + tail) : "") + "\n");
      return;
    }
    heads.forEach((l, i) => this.write((i ? pad : this.dim(label.padEnd(8))) + l + "\n"));
    if (tail) for (const l of wrap(tail, this.cols - 8)) this.write(pad + this.dim(l) + "\n");
  }

  header(r: GreenReport): void {
    const c = r.change;
    const counts = [
      c.tests.length ? plural(c.tests.length, "test file") : "",
      c.sources.length ? plural(c.sources.length, "source file") : "",
      c.config.length ? plural(c.config.length, "config file") : "",
      c.deletedTests.length ? `${c.deletedTests.length} deleted test file${c.deletedTests.length === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    const what = counts.length ? counts.join(counts.length === 2 ? " and " : ", ") + " changed" : "no test or source file changed";
    const head = c.head === "working tree" ? "working tree" : short(c.head);
    this.write(this.bold("efaimo green") + this.dim(" · Green Levels v0") + "\n");
    this.field("change", `${short(c.base)}..${head}`, what);
    if (r.check) {
      const runner = r.check.runner ? `${r.check.runner === "node" ? "node --test" : r.check.runner === "go" ? "go test" : r.check.runner} ${r.check.version ?? ""}`.trim() : "";
      this.field("check", r.check.label, [r.check.asWritten !== r.check.label ? r.check.asWritten : "", runner].filter(Boolean).join(" · "));
      const h = r.hints?.found ?? [];
      if (h.length) this.field("", `${plural(h.length, "place")} that can hide a failure`, `${h[0]!.kind} at ${hintAt(h[0]!)}`);
    }
    this.write("\n");
  }

  step(name: string, what: string): void {
    this.write("  " + this.dim(pad(name, 11)) + (this.narrow ? "" : pad(what, 25)));
  }

  result(text: string, tone?: "red" | "amber" | "dim"): void {
    const [main, ...rest] = text.split(" · ");
    const t = tone === "red" ? this.paint(pc.red, main!) : tone === "amber" ? this.paint(pc.yellow, main!) : tone === "dim" ? this.dim(main!) : main!;
    const line = t + (rest.length ? this.dim(" · " + rest.join(" · ")) : "");
    // a narrow line that will not fit continues under the result column
    const room = this.cols - 13;
    if (this.narrow && text.length > room) {
      const ls = wrap(text, room);
      this.write(ls.map((l, i) => (i ? " ".repeat(13) : "") + (i ? this.dim(l) : l)).join("\n") + "\n");
    } else this.write(line + "\n");
  }

  verdict(r: GreenReport): void {
    const v = r.verdict;
    const tag = v.status;
    const tone = v.status === "solid" ? pc.green : v.status === "red" ? pc.red : v.status === "nothing to check" ? pc.dim : pc.yellow;
    const ind = this.narrow ? 2 : tag.length + 2;
    const width = this.cols - ind;
    const [first, ...more] = wrap(v.reason, this.narrow ? this.cols - tag.length - 2 : width);
    this.write("\n" + this.paint(tone, tag) + "  " + first + "\n");
    const lead = " ".repeat(ind);
    const restText = more.join(" ");
    if (restText) for (const l of wrap(restText, width)) this.write(lead + l + "\n");
    const detail: string[] = [];
    const notes: string[] = [];
    if (v.code === "H1" && r.inventory) {
      const w = Math.max(...r.inventory.missing.map((m) => m.file.length));
      for (const m of r.inventory.missing) {
        const line = pad(m.file, w + 2) + plural(m.tests, "test");
        detail.push(line.length <= width ? m.file + " ".repeat(w + 2 - m.file.length) + this.dim(plural(m.tests, "test")) : m.file);
      }
      notes.push(...(r.cause?.notes ?? []));
    } else if (v.code === "H2" && r.canary) {
      for (const s of r.canary.spots) notes.push(`${s.file}: ${s.result === "failed" ? "failed" : s.result === "passed" ? "reported as passing" : s.result}`);
      notes.push(`exit ${r.canary.asWrittenExit ?? r.canary.exit} with a failing test in the run`, ...(r.cause?.notes ?? []));
    } else if (v.code === "H3" && r.reach) {
      const there = r.reach.tripped;
      for (const sp of spans(there)) {
        const n = there.filter((at) => sp.startsWith(at.slice(0, at.lastIndexOf(":") + 1))).length;
        detail.push(sp.length + 2 + plural(n, "silent tripwire").length <= width ? sp + "  " + this.dim(plural(n, "silent tripwire")) : sp);
      }
    } else if (v.code === "G3" && v.rule?.startsWith("g3-rev") && r.reverse?.first) {
      notes.push(r.reverse.first);
    } else if (v.status === "red" && r.run?.tail) {
      notes.push(...r.run.tail.split("\n").slice(-3));
    }
    for (const d of detail) this.write(lead + d + "\n");
    // a gap that is the reason itself (green could not judge) is said once
    for (const n of [...notes, ...r.gaps.filter((g) => g !== v.reason).slice(0, 3)]) for (const l of wrap(n, width)) this.write(lead + this.dim(l) + "\n");
    const judged = v.status === "solid" || v.status === "hollow" || v.status === "unproven";
    const leadText = judged ? `${v.status === "solid" ? 1 : 0} of 1 greens bear load` : tag;
    const tail = [judged ? tag : "", `replay ${r.replay.slice(0, 6)}`, secs(r.ms)].filter(Boolean).join(" · ");
    const painted = v.status === "solid" ? this.paint(pc.green, leadText) : leadText;
    if (leadText.length + 3 + tail.length > this.cols) this.write("\n" + painted + "\n" + this.dim(tail) + "\n");
    else this.write("\n" + painted + this.dim(" · " + tail) + "\n");
  }
}
