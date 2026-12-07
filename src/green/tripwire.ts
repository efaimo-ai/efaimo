/**
 * Tripwires: green's own proof that no test reaches a changed line (H3). At the
 * start of each changed JavaScript or TypeScript line where a statement can
 * start, green puts a statement that records the line's name two ways (a line
 * appended to a file, and a directory made in a folder beside it), then runs the
 * whole check once. The paths are written into the statement, so every process of
 * the check (a worker, a child process a test spawns) writes there without
 * inheriting anything. A line whose name lands in neither was reached by no
 * process of the check, provided the control mark, made in the same run by a
 * passing test of green's own, landed: that shows the channel worked. A test that
 * swaps methods on the real fs can still swallow a mark, so before H3 every silent
 * line throws (`throwAt`) and the check runs once more; only a check that still passes
 * shows no test runs them. No engine's coverage stands in for this.
 */
import fs from "node:fs";
import path from "node:path";
import { codeMask } from "./mutate.js";

// what an open bracket is: a block ("b"), a class body ("c"), a type ("t"), any other brace ("o"), a paren or a bracket
type Open = "b" | "c" | "t" | "o" | "(" | "[";

// what may stand before a "{" that opens a block: ")" with an optional return type, "=>", or a keyword
const BLOCK = /(?:\)(?:\s*:\s*[^;{}()=\s][^;{}()=]*)?|=>|\b(?:else|try|catch|finally|do|static)|\b(?:namespace|module)\s+[\w.]+)\s*$/;
// a line that starts like this continues something, or cannot follow a statement
const NO_START = /^(?:[.)\],?:+\-*\/%=<>&|^!~#}]|(?:else|catch|finally|case|default|in|instanceof|as|satisfies|extends|implements)\b)/;

/**
 * Whether a file can take tripwires: plain JavaScript and TypeScript modules.
 * shortcut: JSX, TSX, .vue, .svelte and .astro mix markup into code, and a line of markup after a ";" reads as a statement start, so those files take none; parse the markup when H3 is needed there
 */
export function trippable(file: string): boolean {
  return /\.[cm]?[jt]s$/.test(file) && !/\.d\.[cm]?ts$/.test(file);
}

function braceKind(head: string, outer: Open | undefined): Open {
  if (outer === "t" || /^\s*(?:export\s+)?(?:declare\b|(?:const\s+)?(?:type|interface|enum)\b)/.test(head)) return "t";
  if (/\bclass\b/.test(head)) return "c";
  return !head.trim() || BLOCK.test(head) ? "b" : "o";
}

/**
 * The changed lines that can take a tripwire, and at which offset: the line starts
 * outside any string or comment, directly inside a block or at the top level, the
 * code before it ends a statement or opens a block (`;`, `{`, or a block's `}`, with
 * comments and blank lines between), and the line itself does not begin by
 * continuing an expression or a statement (`.`, `)`, an operator, `else`, `case`...).
 * A file whose brackets do not balance once strings and comments are set aside
 * takes none.
 */
export function tripwireSpots(text: string, lines: number[]): { spots: Array<{ line: number; at: number }>; refused: number } {
  const mask = codeMask(text);
  const want = new Set(lines);
  const ctx = new Map<number, { top: Open | undefined; last: string; closed: Open | undefined; inside: boolean }>();
  if (want.has(1)) ctx.set(1, { top: undefined, last: "", closed: undefined, inside: false });
  const stack: Open[] = [];
  let last = "";
  let closed: Open | undefined;
  let headAt = 0;
  let line = 1;
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (c === "\n") {
      line++;
      if (want.has(line)) ctx.set(line, { top: stack.at(-1), last, closed, inside: mask[k] !== 0 });
      continue;
    }
    if (mask[k] === 3) {
      // a template's "${" opens an expression, where no statement starts, until its "}"
      if (c === "{") stack.push("o");
      else if (c === "}" && stack.pop() !== "o") return { spots: [], refused: lines.length };
      continue;
    }
    if (mask[k] !== 0 || /\s/.test(c)) continue;
    if (c === "{") {
      const from = Math.max(headAt, k - 400);
      const head = [...text.slice(from, k)].map((ch, i) => (mask[from + i] === 0 ? ch : " ")).join("");
      stack.push(braceKind(head, stack.at(-1)));
    } else if (c === "(" || c === "[") stack.push(c);
    else if (c === "}" || c === ")" || c === "]") {
      const open = stack.pop();
      const ok = c === "}" ? open !== undefined && open !== "(" && open !== "[" : open === (c === ")" ? "(" : "[");
      if (!ok) return { spots: [], refused: lines.length };
      if (c === "}") closed = open;
    }
    if (c === ";" || c === "{" || c === "}") headAt = k + 1;
    last = c;
  }
  // shortcut: a regular expression literal holding a bracket or a quote unbalances the count and costs the file its tripwires; tokenize regex literals when such a file needs H3
  if (stack.length) return { spots: [], refused: lines.length };
  const starts = [0];
  for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
  const spots: Array<{ line: number; at: number }> = [];
  for (const ln of lines) {
    const x = ctx.get(ln);
    let at = starts[ln - 1];
    if (!x || at === undefined) continue;
    while (text[at] === " " || text[at] === "\t") at++;
    const rest = text.slice(at, at + 40);
    const after = x.last === "" || x.last === ";" || x.last === "{" || (x.last === "}" && x.closed === "b" && !/^(?:[([`]|while\b)/.test(rest));
    if (!x.inside && (x.top === undefined || x.top === "b") && after && mask[at] !== 2 && !NO_START.test(rest)) spots.push({ line: ln, at });
  }
  return { spots, refused: lines.length - spots.length };
}

/**
 * One statement, on one line, that records `id` two ways: a line appended to `marks`
 * and a directory made in `<marks>.d`. A test that stubs one write does not silence
 * the other, and neither write can throw into the line it stands on.
 */
export function trip(marks: string, id: string): string {
  // shortcut: Node older than 22.3 has no getBuiltinModule, so no mark lands, the control's neither, and H3 never fires there; fall back to require or import when such a check needs H3
  const fsm = `process.getBuiltinModule("node:fs")`;
  return `try { ${fsm}.mkdirSync(${JSON.stringify(path.join(`${marks}.d`, encodeURIComponent(id)))}, { recursive: true }); } catch {} try { ${fsm}.appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(`${id}\n`)}); } catch {} `;
}

/** A statement that fails the line it stands on, naming it as `green tripwire [<id>]` for the runner to report. */
export function throwAt(id: string): string {
  return `throw new Error(${JSON.stringify(`green tripwire [${id}]`)}); `;
}

/** `text` with `put("<file>:<line>")` at each spot (`trip` to record, `throwAt` to fail). No line moves. */
export function plant(text: string, file: string, spots: Array<{ line: number; at: number }>, put: (id: string) => string): string {
  let out = "";
  let from = 0;
  for (const s of [...spots].sort((x, y) => x.at - y.at)) {
    out += text.slice(from, s.at) + put(`${file}:${s.line}`);
    from = s.at;
  }
  return out + text.slice(from);
}

/** The marks that landed, read from either channel. */
export function readMarks(marks: string): Set<string> {
  const read = (f: () => string[]): string[] => {
    try {
      return f();
    } catch {
      return [];
    }
  };
  return new Set([...read(() => fs.readFileSync(marks, "utf8").split("\n").filter(Boolean)), ...read(() => fs.readdirSync(`${marks}.d`).map(decodeURIComponent))]);
}
