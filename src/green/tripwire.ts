/**
 * Tripwires: green's own proof that no test reaches a changed line (H3). At the
 * start of each changed JavaScript, TypeScript or Go line where a statement can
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
import { codeMask, type Lang } from "./mutate.js";

// the name a Go file imports "os" under for its tripwires, on the package clause's own line
const GO_OS = "efaimoGreenOS";

// what an open bracket is: a block ("b"), a class body ("c"), a type ("t"), any other brace ("o"), a paren or a bracket
type Open = "b" | "c" | "t" | "o" | "(" | "[";

// what may stand before a "{" that opens a block: ")" with an optional return type, "=>", or a keyword
const BLOCK = /(?:\)(?:\s*:\s*[^;{}()=\s][^;{}()=]*)?|=>|\b(?:else|try|catch|finally|do|static)|\b(?:namespace|module)\s+[\w.]+)\s*$/;
// a line that starts like this continues something, or cannot follow a statement
const NO_START = /^(?:[.)\],?:+\-*\/%=<>&|^!~#}]|(?:else|catch|finally|case|default|in|instanceof|as|satisfies|extends|implements)\b)/;

/**
 * Whether a file can take tripwires: plain JavaScript and TypeScript modules, and Go source files.
 * shortcut: JSX, TSX, .vue, .svelte and .astro mix markup into code, and a line of markup after a ";" reads as a statement start, so those files take none; parse the markup when H3 is needed there
 */
export function trippable(file: string): boolean {
  return (/\.[cm]?[jt]s$/.test(file) && !/\.d\.[cm]?ts$/.test(file)) || (file.endsWith(".go") && !file.endsWith("_test.go"));
}

// a Go line that starts like this continues a statement or cannot follow one (`else` never starts a line in Go that compiles)
const GO_NO_START = /^(?:[.)\],:;}=]|(?:case|default)\b)/;

// the keywords after which a line break does not end a Go statement (all but break, continue, fallthrough and return)
const GO_GOES_ON = /^(?:case|chan|const|default|defer|else|for|func|go|goto|if|import|interface|map|package|range|select|struct|switch|type|var)$/;

/** Go ends a statement at a line break after these tokens: an identifier, a keyword such as return, a literal, `)`, `]`, `}`, `++` or `--`; `word` is the last token when it is a word. */
function goEnds(last: string, prev: string, word: string): boolean {
  return (/[\w"')\]}]/.test(last) && !GO_GOES_ON.test(word)) || ((last === "+" || last === "-") && prev === last);
}

/**
 * What a Go "{" opens, from the statement before it: a struct or interface type, a function body (a func literal's
 * too, unless the func is the element type of a slice or map literal), the block of if, for, switch, select or else,
 * a bare block, or else a composite literal.
 */
function goBraceKind(head: string, outer: Open | undefined, afterType = false): Open {
  if (outer === "t") return "t";
  const h = head.trim();
  if (/\b(?:struct|interface)$/.test(h)) return "t";
  const f = h.search(/\bfunc\b(?![\s\S]*\bfunc\b)/);
  if (f >= 0) return /\]\s*$/.test(h.slice(0, f)) ? "o" : "b";
  // `range []struct{ a int }{...} {`: a brace right after a struct or interface type opens a literal of it
  if (afterType) return "o";
  if (outer !== undefined && outer !== "b") return "o";
  if (!h) return "b";
  // `range []int{1, 2} {`: a literal of a slice, array or map type may stand in a header without parentheses
  return /^(?:if|for|switch|select|else)\b/.test(h) && !/\]\s*\*?[\w.]+$/.test(h) ? "b" : "o";
}

/** Where the package clause's name ends, outside comments and strings; -1 when the file has none. */
function goPackageEnd(text: string, mask: Uint8Array): number {
  for (const m of text.matchAll(/(?:^|\n)[ \t]*package[ \t]+\w+/g)) if (mask[m.index! + m[0].indexOf("package")] === 0) return m.index! + m[0].length;
  return -1;
}

/**
 * The changed Go lines that can take a tripwire: the line starts inside a function's block (not a type, a literal,
 * parentheses or brackets), outside any string or comment, after a statement ended (`;`, a block's `{`, a case's
 * or label's `:`, or a line break where Go puts a semicolon), and does not begin with case, default, else or a
 * closing bracket. A file whose brackets do not balance, or that has no package clause, takes none. A line read
 * wrongly here fails to compile with the tripwire in it, and that run is a gap, never H3.
 */
function goSpots(text: string, lines: number[]): { spots: Array<{ line: number; at: number }>; refused: number } {
  const none = { spots: [], refused: lines.length };
  const mask = codeMask(text, "go");
  if (goPackageEnd(text, mask) < 0) return none;
  const want = new Set(lines);
  const ctx = new Map<number, { top: Open | undefined; last: string; prev: string; word: string; inside: boolean }>();
  // each open bracket, and where the statement it stands in began: a type, a literal or an expression's func body
  // closes back into that statement
  const stack: Array<{ kind: Open; head: number }> = [];
  // the code between two offsets, comments and literals blanked
  const codeIn = (a: number, b: number) => [...text.slice(a, b)].map((ch, i) => (mask[a + i] === 0 ? ch : " ")).join("");
  let last = "";
  let prev = "";
  let word = "";
  let wordEnd = -1;
  let typeClosed = false;
  let headAt = 0;
  let line = 1;
  const top = () => stack.at(-1)?.kind;
  const atStmt = () => top() === undefined || top() === "b";
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (c === "\n") {
      line++;
      if (want.has(line)) ctx.set(line, { top: top(), last, prev, word, inside: mask[k] !== 0 });
      // a line that ends with a colon here is a label, a case or default: the next statement starts after it
      if (mask[k] === 0 && atStmt() && (goEnds(last, prev, word) || last === ":")) headAt = k + 1;
      continue;
    }
    if (mask[k] === 1) {
      // a string or rune literal ends a statement like an identifier does
      prev = last;
      last = '"';
      word = "";
      continue;
    }
    if (mask[k] !== 0 || /\s/.test(c)) continue;
    word = /\w/.test(c) ? (wordEnd === k - 1 ? word + c : c) : "";
    wordEnd = k;
    if (c === "{") {
      stack.push({ kind: goBraceKind(codeIn(headAt, k), top(), last === "}" && typeClosed), head: headAt });
      headAt = k + 1;
    } else if (c === "(" || c === "[") stack.push({ kind: c, head: headAt });
    else if (c === "}" || c === ")" || c === "]") {
      const open = stack.pop();
      const ok = c === "}" ? open !== undefined && open.kind !== "(" && open.kind !== "[" : open?.kind === (c === ")" ? "(" : "[");
      if (!ok) return none;
      if (c === "}") headAt = open!.kind === "b" && atStmt() ? k + 1 : open!.head;
      typeClosed = open!.kind === "t";
    } else if (c === ";" && !/^\s*(?:if|for|switch|else\s+if)\b/.test(codeIn(headAt, k))) headAt = k + 1;
    prev = last;
    last = c;
  }
  if (stack.length) return none;
  const starts = [0];
  for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
  const code = (ln: number) => codeIn(starts[ln - 1]!, (starts[ln] ?? text.length + 1) - 1).trim();
  // the statement after a lone label: a tripwire there would take the label, and `continue <label>` would not compile
  const labeled = (ln: number) => {
    for (let p = ln - 1; p >= 1; p--) if (code(p)) return /^(?!default\b)[A-Za-z_]\w*\s*:$/.test(code(p));
    return false;
  };
  const spots: Array<{ line: number; at: number }> = [];
  for (const ln of lines) {
    const x = ctx.get(ln);
    let at = starts[ln - 1];
    if (!x || at === undefined) continue;
    while (text[at] === " " || text[at] === "\t") at++;
    const ended = x.last === ";" || x.last === "{" || x.last === ":" || goEnds(x.last, x.prev, x.word);
    if (!x.inside && x.top === "b" && ended && mask[at] === 0 && at < text.length && text[at] !== "\n" && !GO_NO_START.test(text.slice(at, at + 40)) && !labeled(ln)) spots.push({ line: ln, at });
  }
  return { spots, refused: lines.length - spots.length };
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
export function tripwireSpots(text: string, lines: number[], lang: Lang = "js"): { spots: Array<{ line: number; at: number }>; refused: number } {
  if (lang === "go") return goSpots(text, lines);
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
export function trip(marks: string, id: string, lang: Lang = "js"): string {
  const dir = JSON.stringify(path.join(`${marks}.d`, encodeURIComponent(id)));
  // JSON's string escapes are Go's too; a func literal declares nothing in the block, so a goto past it still compiles
  if (lang === "go") return `func() { _ = ${GO_OS}.MkdirAll(${dir}, 0777); if f, err := ${GO_OS}.OpenFile(${JSON.stringify(marks)}, ${GO_OS}.O_APPEND|${GO_OS}.O_CREATE|${GO_OS}.O_WRONLY, 0666); err == nil { _, _ = f.WriteString(${JSON.stringify(`${id}\n`)}); _ = f.Close() } }(); `;
  // shortcut: Node older than 22.3 has no getBuiltinModule, so no mark lands, the control's neither, and H3 never fires there; fall back to require or import when such a check needs H3
  const fsm = `process.getBuiltinModule("node:fs")`;
  return `try { ${fsm}.mkdirSync(${dir}, { recursive: true }); } catch {} try { ${fsm}.appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(`${id}\n`)}); } catch {} `;
}

/** A statement that fails the line it stands on, naming it as `green tripwire [<id>]` for the runner to report. */
export function throwAt(id: string, lang: Lang = "js"): string {
  const say = JSON.stringify(`green tripwire [${id}]`);
  return lang === "go" ? `panic(${say}); ` : `throw new Error(${say}); `;
}

/**
 * `text` with `put("<file>:<line>")` at each spot (`trip` to record, `throwAt` to fail). No line moves: a Go file
 * whose statements use the marks' import gets it on its package clause's line (`package x; import ... "os"`).
 */
export function plant(text: string, file: string, spots: Array<{ line: number; at: number }>, put: (id: string) => string): string {
  const ins = [...spots].sort((x, y) => x.at - y.at).map((s) => ({ at: s.at, put: put(`${file}:${s.line}`) }));
  if (file.endsWith(".go") && ins.some((x) => x.put.includes(`${GO_OS}.`))) ins.unshift({ at: goPackageEnd(text, codeMask(text, "go")), put: `; import ${GO_OS} "os"` });
  let out = "";
  let from = 0;
  for (const s of ins) {
    out += text.slice(from, s.at) + s.put;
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
