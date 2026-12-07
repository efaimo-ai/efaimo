/**
 * Tripwires: green's own proof that no test reaches a changed line (H3). At the
 * start of each changed JavaScript or TypeScript line where a statement can
 * start, green puts a statement that appends the line's name to a file, then runs
 * the whole check once. The file's path is written into the statement, so every
 * process of the check (a worker, a child process a test spawns) writes there
 * without inheriting anything. A line whose name never lands in the file was
 * reached by no process of the check. No engine's coverage stands in for this.
 */
import fs from "node:fs";
import { codeMask } from "./mutate.js";

// what an open bracket is: a block ("b"), a class body ("c"), a type ("t"), any other brace ("o"), a paren or a bracket
type Open = "b" | "c" | "t" | "o" | "(" | "[";

// what may stand before a "{" that opens a block: ")" with an optional return type, "=>", or a keyword
const BLOCK = /(?:\)(?:\s*:\s*[^;{}()=\s][^;{}()=]*)?|=>|\b(?:else|try|catch|finally|do|static)|\b(?:namespace|module)\s+[\w.]+)\s*$/;
// a line that starts like this continues something, or cannot follow a statement
const NO_START = /^(?:[.)\],?:+\-*\/%=<>&|^!~#}]|(?:else|catch|finally|case|default|in|instanceof|as|satisfies|extends|implements)\b)/;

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
    // shortcut: JSX text is read as code, so a line of JSX text after a ";" or a block's "}" can take a tripwire that renders as text; tell JSX apart when a .jsx or .tsx case needs it
    if (!x.inside && (x.top === undefined || x.top === "b") && after && mask[at] !== 2 && !NO_START.test(rest)) spots.push({ line: ln, at });
  }
  return { spots, refused: lines.length - spots.length };
}

/** `text` with a tripwire at each spot, each one appending `<file>:<line>` to `marks`. No line moves. */
export function plant(text: string, file: string, spots: Array<{ line: number; at: number }>, marks: string): string {
  let out = "";
  let from = 0;
  for (const s of [...spots].sort((x, y) => x.at - y.at)) {
    // shortcut: on Node older than 22.3 getBuiltinModule is missing and the tripwire throws, so a reached line fails its test unless the test swallows the error; check the check's own Node when that case comes up
    out += text.slice(from, s.at) + `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(`${file}:${s.line}\n`)}); `;
    from = s.at;
  }
  return out + text.slice(from);
}

/** The lines whose tripwire went off. */
export function readMarks(marks: string): Set<string> {
  try {
    return new Set(fs.readFileSync(marks, "utf8").split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}
