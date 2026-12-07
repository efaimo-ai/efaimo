/**
 * Line mutation for JavaScript and TypeScript, ported from the 2026-12-03 probe
 * harness, where it ran on 36 commits of five repositories, then Python and Go. One mutant per changed line, on the first
 * operator it finds; lines that cannot hold behaviour are skipped (the arid rule).
 */

export type Lang = "js" | "py" | "go";

/** The language green's own mutator reads a file as, by its name; null for one it does not read. */
export function langOf(file: string): Lang | null {
  if (file.endsWith(".py")) return "py";
  if (file.endsWith(".go")) return "go";
  return /\.[cm]?[jt]sx?$/.test(file) ? "js" : null;
}

/**
 * What each character is: 0 code, 1 inside a string or template literal, 2 inside a comment,
 * 3 the `${` and `}` around a template's expression. A template's expressions are code, and a
 * template inside one of them is followed to its own end, however deep. Go's backquoted strings are raw: no expressions.
 */
export function codeMask(src: string, lang: Lang = "js"): Uint8Array {
  const python = lang === "py";
  const m = new Uint8Array(src.length);
  const depth: number[] = []; // one entry per open `${`: how many braces are open inside it
  // template text from `from` (just past a backtick or an expression's `}`) to the closing backtick or the next `${`
  const text = (from: number): number => {
    let j = from;
    while (j < src.length && src[j] !== "`" && !(src[j] === "$" && src[j + 1] === "{")) j += src[j] === "\\" ? 2 : 1;
    if (j >= src.length || src[j] === "`") {
      const end = Math.min(src.length, j + 1);
      m.fill(1, from, end);
      return end;
    }
    m.fill(1, from, j).fill(3, j, j + 2);
    depth.push(0);
    return j + 2;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (python ? c === "#" : c === "/" && d === "/") {
      while (i < src.length && src[i] !== "\n") m[i++] = 2;
      continue;
    }
    if (!python && c === "/" && d === "*") {
      const e = src.indexOf("*/", i + 2);
      const end = e < 0 ? src.length : e + 2;
      m.fill(2, i, end);
      i = end;
      continue;
    }
    if (python && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      const e = src.indexOf(src.slice(i, i + 3), i + 3);
      const end = e < 0 ? src.length : e + 3;
      m.fill(1, i, end);
      i = end;
      continue;
    }
    if (lang === "go" && c === "`") {
      const e = src.indexOf("`", i + 1);
      const end = e < 0 ? src.length : e + 1;
      m.fill(1, i, end);
      i = end;
      continue;
    }
    if (!python && c === "`") {
      m[i] = 1;
      i = text(i + 1);
      continue;
    }
    if (depth.length && (c === "{" || c === "}")) {
      if (c === "{") depth[depth.length - 1]!++;
      else if (depth[depth.length - 1]!-- === 0) {
        depth.pop();
        m[i] = 3;
        i = text(i + 1);
        continue;
      }
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j++;
        else if (src[j] === "\n") break;
        j++;
      }
      const end = Math.min(src.length, j + 1);
      m.fill(1, i, end);
      i = end;
      continue;
    }
    i++;
  }
  return m;
}

export type Arid = "no_code" | "import" | "logging" | "type_only";

/** Why a line gets no mutant: blank or brackets only, all comment or string, an import, a log line, a type declaration. */
export function arid(line: string, mask: Uint8Array): Arid | null {
  const code = [...line].filter((_, k) => mask[k] === 0).join("");
  if (!/[A-Za-z0-9_$=<>!&|]/.test(code)) return "no_code";
  if (/^\s*(import\b|export\s+\*|export\s*\{[^}]*\}\s*from\b|from\s+\S+\s+import\b|package\s+\w+\s*$)|\brequire\s*\(/.test(line)) return "import";
  if (/\bconsole\.|\bprocess\.(stdout|stderr)\.write|\b(log|warn|debug|info)\s*\(|\bprint\s*\(|\blogging\.|\b(fmt|log)\.Print(f|ln)?\s*\(|\bslog\.(Debug|Info|Warn|Error)(Context)?\s*\(/.test(code)) return "logging";
  if (/^\s*(export\s+)?(declare\s+)?(type|interface)\s/.test(line)) return "type_only";
  return null;
}

type Op = [string, RegExp | null, ((s: string) => string) | null];

const OPS: Op[] = [
  ["===", /===/g, () => "!=="],
  ["!==", /!==/g, () => "==="],
  [" < ", / < /g, () => " <= "],
  [" > ", / > /g, () => " >= "],
  ["&&", /&&(?!=)/g, () => "||"],
  ["||", /\|\|(?!=)/g, () => "&&"],
  ["bool", /\b(true|false)\b/g, (s) => (s === "true" ? "false" : "true")],
  ["return", null, null],
  ["int", /(?<![\w$.])\d+(?![\w.])/g, (s) => String(Number(s) + 1)],
];

const PY_OPS: Op[] = [
  ["==", /(?<![=!<>])==(?!=)/g, () => "!="],
  ["!=", /!=/g, () => "=="],
  [" < ", / < /g, () => " <= "],
  [" > ", / > /g, () => " >= "],
  ["and", / and /g, () => " or "],
  ["or", / or /g, () => " and "],
  ["bool", /\b(True|False)\b/g, (s) => (s === "True" ? "False" : "True")],
  ["return", null, null],
  ["int", /(?<![\w.])\d+(?![\w.])/g, (s) => String(Number(s) + 1)],
];

// Go's binary operators stand between spaces as gofmt writes them; `<=` and `>=` come before `<` and `>`
const GO_OPS: Op[] = [
  ["==", /(?<![=!<>:])==(?!=)/g, () => "!="],
  ["!=", /!=/g, () => "=="],
  [" <= ", / <= /g, () => " < "],
  [" >= ", / >= /g, () => " > "],
  [" < ", / < /g, () => " <= "],
  [" > ", / > /g, () => " >= "],
  ["&&", /&&/g, () => "||"],
  ["||", /\|\|/g, () => "&&"],
  ["bool", /\b(true|false)\b/g, (s) => (s === "true" ? "false" : "true")],
  ["return", null, null],
  [" + ", / \+ /g, () => " - "],
  [" - ", / - /g, () => " + "],
  ["int", /(?<![\w.])\d+(?![\w.])/g, (s) => String(Number(s) + 1)],
];

/** Splits Go text at its top-level commas; `code` is the same text with strings and comments blanked, where the commas are looked for. */
function topLevel(s: string, code = s): string[] {
  const out: string[] = [];
  let d = 0;
  let from = 0;
  for (let k = 0; k < s.length; k++) {
    if ("([{".includes(code[k]!)) d++;
    else if (")]}".includes(code[k]!)) d--;
    else if (code[k] === "," && d === 0) {
      out.push(s.slice(from, k).trim());
      from = k + 1;
    }
  }
  out.push(s.slice(from).trim());
  return out.filter(Boolean);
}

/** The zero value of a Go type as written: a literal for the basic types and nil for the nil-able ones, else `*new(T)`. */
export function goZero(t: string): string {
  if (/^(u?int(8|16|32|64)?|uintptr|float(32|64)|complex(64|128)|byte|rune)$/.test(t)) return "0";
  if (t === "string") return '""';
  if (t === "bool") return "false";
  if (t === "error" || t === "any" || /^(\*|\[\]|map\[|chan\b|<-\s*chan\b|func\b|interface\s*\{)/.test(t)) return "nil";
  return `*new(${t})`;
}

/**
 * The zero values of the results of the Go function whose body holds offset `at`, read from its signature: the
 * innermost `{` around `at` on a line that holds `func`. Null when there are none, or the signature is not on that line.
 */
export function goZeros(text: string, mask: Uint8Array, at: number): string[] | null {
  let depth = 0;
  for (let k = at - 1; k >= 0; k--) {
    if (mask[k] !== 0 || (text[k] !== "{" && text[k] !== "}")) continue;
    if (text[k] === "}") {
      depth++;
      continue;
    }
    if (depth > 0) {
      depth--;
      continue;
    }
    const ls = text.lastIndexOf("\n", k - 1) + 1;
    const head = [...text.slice(ls, k)].map((ch, i) => (mask[ls + i] === 0 ? ch : " ")).join("");
    // the first func on the line: a declaration's, or the literal's whose body this is (a later one is a parameter or result type)
    const f = head.search(/\bfunc\b/);
    // an if, for, switch or composite literal: its function is further out
    if (f < 0) continue;
    let s = head.slice(f + 4).trim();
    const close = (): number => {
      let d = 0;
      for (let j = 0; j < s.length; j++) {
        if ("([{".includes(s[j]!)) d++;
        else if (")]}".includes(s[j]!) && --d === 0) return j + 1;
      }
      return -1;
    };
    // a method's receiver: a parenthesised group followed by a name (not a result type that is a func)
    if (s[0] === "(") {
      const j = close();
      if (j < 0) return null;
      if (/^\s*(?!func\b)[A-Za-z_]\w*\s*[[(]/.test(s.slice(j))) s = s.slice(j).trim();
    }
    s = s.replace(/^[A-Za-z_]\w*\s*/, "");
    if (s[0] === "[") {
      const j = close();
      if (j < 0) return null;
      s = s.slice(j).trim();
    }
    if (s[0] !== "(") return null;
    const j = close();
    if (j < 0) return null;
    const res = s.slice(j).trim();
    if (!res) return null;
    if (res[0] !== "(") return [goZero(res)];
    const items = topLevel(res.slice(1, -1));
    // named results (`(n int, err error)`, `(a, b int)`): a name alone takes the type of the next item that has one
    const named = items.some((x) => /^(?!(chan|func|map|struct|interface)\b)[A-Za-z_]\w*\s+\S/.test(x));
    const types = items.map((x) => (named ? x.replace(/^[A-Za-z_]\w*\s*/, "") : x));
    for (let i = types.length - 1; i >= 0; i--) if (!types[i]) types[i] = types[i + 1] ?? "";
    return types.some((t) => !t) ? null : types.map(goZero);
  }
  return null;
}

/** `zeros`: for Go, the zero values of the enclosing function's results, which a return mutant returns. */
export function mutateLine(line: string, mask: Uint8Array, lang: Lang = "js", zeros?: string[] | null): { op: string; text: string } | null {
  const python = lang === "py";
  const isCode = (a: number, b: number) => {
    for (let k = a; k < b; k++) if (mask[k] !== 0) return false;
    return true;
  };
  const none = python ? "None" : "undefined";
  for (const [op, re, rep] of python ? PY_OPS : lang === "go" ? GO_OPS : OPS) {
    if (op === "return") {
      // a trailing comment is not the value: it goes back after the mutant (inside it, Go's `; return 0` is commented out)
      let end = line.length;
      while (end > 0 && (mask[end - 1] === 2 || /\s/.test(line[end - 1]!))) end--;
      const tail = line.slice(end);
      const code = line.slice(0, end);
      const m = lang !== "js" ? /^(\s*)return\s+(.+?)(\s*)$/.exec(code) : /^(\s*)return\s+(.+?);?(\s*)$/.exec(code);
      if (!m || !isCode(m[1]!.length, m[1]!.length + 6) || m[2] === none) continue;
      // a Python return whose expression goes on past this line (a trailing backslash or an open bracket) is left alone below
      if (python && /\\$/.test(m[2]!)) continue;
      const at = line.indexOf(m[2]!);
      const exprCode = [...m[2]!].filter((_, k) => mask[at + k] === 0).join("");
      const bal = (a: string, b: string) => exprCode.split(a).length === exprCode.split(b).length;
      if (!bal("(", ")") || !bal("[", "]") || !bal("{", "}")) continue;
      // a template literal (or a Go raw string) that runs onto the next line
      if ((m[2]!.match(/(?<!\\)`/g) || []).length % 2) continue;
      if (lang === "go") {
        if (!zeros?.length || m[2] === zeros.join(", ")) continue;
        // the returned values are still evaluated and discarded, so a variable or import they alone use stays used
        // (Go refuses to compile one that is not); `_ = nil` does not compile, so a nil is left out
        const vals = topLevel(m[2]!, [...m[2]!].map((ch, k) => (mask[at + k] === 0 ? ch : " ")).join(""));
        if (vals.length !== 1 && vals.length !== zeros.length) continue;
        const kept = vals.length === 1 ? vals : vals.filter((v) => v !== "nil");
        const blanks = vals.length === 1 ? zeros.length : kept.length;
        const use = kept.length && kept[0] !== "nil" ? `${Array(blanks).fill("_").join(", ")} = ${kept.join(", ")}; ` : "";
        return { op, text: `${m[1]}${use}return ${zeros.join(", ")}${m[3]}${tail}` };
      }
      return { op, text: (python ? `${m[1]}return None${m[3]}` : `${m[1]}return undefined;${m[3]}`) + tail };
    }
    for (const x of line.matchAll(re!)) {
      if (!isCode(x.index!, x.index! + x[0].length)) continue;
      return { op, text: line.slice(0, x.index) + rep!(x[0]) + line.slice(x.index! + x[0].length) };
    }
  }
  return null;
}

/** Line numbers (1-based) that a unified -U0 diff adds (new side) and removes (old side), per file. */
export function diffLines(diff: string): { added: Map<string, number[]>; removed: Map<string, number[]> } {
  const added = new Map<string, number[]>();
  const removed = new Map<string, number[]>();
  const push = (m: Map<string, number[]>, f: string, n: number) => m.set(f, [...(m.get(f) ?? []), n]);
  let oldFile: string | null = null;
  let newFile: string | null = null;
  let o = 0;
  let n = 0;
  for (const raw of diff.split("\n")) {
    const l = raw.replace(/\r$/, "");
    if (l.startsWith("--- ")) {
      oldFile = l.startsWith("--- a/") ? l.slice(6) : null;
      continue;
    }
    if (l.startsWith("+++ ")) {
      newFile = l.startsWith("+++ b/") ? l.slice(6) : null;
      continue;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      continue;
    }
    if (l.startsWith("+") && newFile) push(added, newFile, n++);
    else if (l.startsWith("-") && oldFile) push(removed, oldFile, o++);
  }
  return { added, removed };
}

export interface Mutant {
  file: string;
  line: number;
  op: string;
  /** byte range of the line in the file, and its replacement */
  a: number;
  b: number;
  text: string;
  orig: string;
}

export interface LiveLine {
  file: string;
  line: number;
  a: number;
  b: number;
  text: string;
  mask: Uint8Array;
  lang: Lang;
  /** for Go, the zero values of the enclosing function's results (goZeros) */
  zeros?: string[] | null;
}

/** The changed lines of JavaScript, TypeScript, Python or Go that can hold behaviour, and why each other line was left out. */
export function liveLines(files: Map<string, { text: string; lines: number[] }>): { live: LiveLine[]; skipped: Record<string, number> } {
  const live: LiveLine[] = [];
  const skipped: Record<string, number> = {};
  for (const [file, { text, lines }] of files) {
    const lang = langOf(file);
    if (!lang) {
      skipped.other_language = (skipped.other_language ?? 0) + lines.length;
      continue;
    }
    const mask = codeMask(text, lang);
    const starts = [0];
    for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
    for (const ln of lines) {
      const a = starts[ln - 1];
      if (a === undefined) continue;
      let b = ln < starts.length ? starts[ln]! - 1 : text.length;
      if (text[b - 1] === "\r") b--;
      const line = text.slice(a, b);
      const lm = mask.subarray(a, b);
      const why = arid(line, lm);
      if (why) {
        skipped[why] = (skipped[why] ?? 0) + 1;
        continue;
      }
      live.push({ file, line: ln, a, b, text: line, mask: lm, lang, ...(lang === "go" ? { zeros: goZeros(text, mask, a) } : {}) });
    }
  }
  return { live, skipped };
}

/**
 * One candidate per changed line that can hold behaviour, then `cap` of them:
 * the files ranked first (lowest `rank`) fill the cap before the next rank gets
 * a slot, and within a rank the picks are spread evenly over the diff.
 */
export function mutantsFor(
  files: Map<string, { text: string; lines: number[] }>,
  cap: number,
  rank: (file: string) => number = () => 0,
): { pick: Mutant[]; eligible: number; skipped: Record<string, number> } {
  const cands: Mutant[] = [];
  const { live, skipped } = liveLines(files);
  for (const l of live) {
    const mu = mutateLine(l.text, l.mask, l.lang, l.zeros);
    if (!mu) {
      skipped.no_operator = (skipped.no_operator ?? 0) + 1;
      continue;
    }
    cands.push({ file: l.file, line: l.line, op: mu.op, a: l.a, b: l.b, text: mu.text, orig: l.text });
  }
  const spread = (xs: Mutant[], n: number) => (xs.length <= n ? xs : Array.from({ length: n }, (_, k) => xs[Math.floor((k * xs.length) / n)]!));
  const groups = new Map<number, Mutant[]>();
  for (const c of cands) groups.set(rank(c.file), [...(groups.get(rank(c.file)) ?? []), c]);
  const pick: Mutant[] = [];
  for (const r of [...groups.keys()].sort((a, b) => a - b)) pick.push(...spread(groups.get(r)!, cap - pick.length));
  return { pick, eligible: cands.length, skipped };
}

/**
 * True when every line the diff adds or removes in these sources is comment or
 * blank: nothing that can bear load. A changed string counts as behaviour; a
 * Python docstring counts as a comment.
 */
/**
 * The changed lines whose code, comments and spacing aside, a removed line of the same file already had, one removed
 * line for each: a trailing comment edited, or a line re-indented. A mutant there tests code the change did not touch,
 * and a test that catches it would credit the change with load it does not carry. Strings count as code.
 */
export function sameCode(head: string, added: number[], base: string, removed: number[], lang: Lang): Set<number> {
  const code = (text: string, lines: number[]) => {
    const mask = codeMask(text, lang);
    const starts = [0];
    for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
    return lines.map((ln) => {
      const a = starts[ln - 1];
      if (a === undefined) return "";
      const b = ln < starts.length ? starts[ln]! - 1 : text.length;
      let s = "";
      for (let k = a; k < b; k++) if (mask[k] !== 2) s += text[k];
      return s.replace(/\s+/g, " ").trim();
    });
  };
  const left = new Map<string, number>();
  for (const c of code(base, removed)) left.set(c, (left.get(c) ?? 0) + 1);
  const same = new Set<number>();
  code(head, added).forEach((c, i) => {
    const n = left.get(c);
    if (c && n) {
      left.set(c, n - 1);
      same.add(added[i]!);
    }
  });
  return same;
}

export function onlyInert(sides: Array<{ text: string; lines: number[]; lang: Lang }>): boolean {
  for (const { text, lines, lang } of sides) {
    const mask = codeMask(text, lang);
    if (lang === "py") {
      // a triple-quoted string that stands alone on its lines is a docstring
      for (const m of text.matchAll(/^[ \t]*[rRbBuU]?("""|''')[\s\S]*?\1[ \t]*$/gm)) mask.fill(2, m.index!, m.index! + m[0].length);
    }
    const starts = [0];
    for (let k = 0; k < text.length; k++) if (text[k] === "\n") starts.push(k + 1);
    for (const ln of lines) {
      const a = starts[ln - 1];
      if (a === undefined) continue;
      const b = ln < starts.length ? starts[ln]! - 1 : text.length;
      const live = [...text.slice(a, b)].filter((_, k) => mask[a + k] !== 2).join("");
      if (/\S/.test(live)) return false;
    }
  }
  return true;
}

export interface Header {
  line: number;
  indent: number;
  text: string;
}

/**
 * The lines that open the blocks around `line`, outermost first, read by indentation: each is the nearest code line
 * above with less indentation than everything after it, and `line` itself comes last. A line that starts inside a
 * string or a comment does not count.
 * shortcut: indentation stands in for syntax, so code written flush left inside a block (a closing bracket aside) ends
 * it early; parse the file when a real case needs that.
 */
export function outline(text: string, line: number, lang: Lang): Header[] {
  const mask = codeMask(text, lang);
  const lines = text.split("\n");
  const starts = [0];
  for (const l of lines) starts.push(starts.at(-1)! + l.length + 1);
  const out: Header[] = [];
  let min = Infinity;
  for (let i = Math.min(line, lines.length) - 1; i >= 0 && min > 0; i--) {
    const t = lines[i]!.replace(/\r$/, "");
    const indent = t.length - t.trimStart().length;
    if (indent === t.length || mask[starts[i]! + indent] !== 0) continue;
    if (indent < min) {
      out.unshift({ line: i + 1, indent, text: t });
      min = indent;
    }
  }
  return out;
}

/**
 * The code a mutant at `offset` belongs to, as [a, b) of the text: its top-level function or, in a class, its method;
 * at module level, the statement the line is in with the lines indented under it. Green's per-mutant cache keys on
 * this (store.ts), so a mutant keeps its key while the code around that block changes.
 */
export function blockAt(text: string, offset: number, lang: Lang): { a: number; b: number } {
  const line = text.slice(0, offset).split("\n").length;
  const hs = outline(text, line, lang);
  const cls = lang === "py" ? /^class\b/ : /^(export\s+)?(default\s+)?(abstract\s+)?class\b/;
  const h = hs.length > 1 && cls.test(hs[0]!.text) ? hs[1]! : hs[0];
  const lines = text.split("\n");
  const starts = [0];
  for (const l of lines) starts.push(starts.at(-1)! + l.length + 1);
  if (!h) return { a: starts[line - 1]!, b: Math.min(text.length, starts[line]! - 1) };
  const mask = codeMask(text, lang);
  let end = h.line;
  for (let i = h.line; i < lines.length; i++) {
    const t = lines[i]!.replace(/\r$/, "");
    const indent = t.length - t.trimStart().length;
    // a blank line or one inside a string or comment does not end the block; a deeper line or a closing bracket at the header's depth is in it
    if (indent === t.length || mask[starts[i]! + indent] !== 0) continue;
    if (indent > h.indent || (indent === h.indent && /^[)\]}]/.test(t.trimStart()))) end = i + 1;
    else break;
  }
  return { a: starts[h.line - 1]!, b: Math.min(text.length, starts[end]! - 1) };
}
