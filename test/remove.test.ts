import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeSync, removeEach } from "../src/util/remove.js";

// Node 24 before 24.13.1 on Windows ends the process when fs.rmSync gets a path outside ASCII
// (nodejs/node#61067). On such a Node the "removeSync" cases below fail if the fallback is bypassed.
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tree(parentName: string): { root: string; top: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "efaimo-rm-"));
  made.push(root);
  const top = path.join(root, parentName);
  for (const f of ["a.txt", "café/b.txt", "작업/c.txt", "작업/deep/d.txt"]) {
    fs.mkdirSync(path.dirname(path.join(top, f)), { recursive: true });
    fs.writeFileSync(path.join(top, f), "x");
  }
  return { root, top };
}

function link(target: string, at: string): void {
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
}

describe.each([
  ["removeEach", (p: string, o: { recursive?: boolean } = {}) => removeEach(p, o.recursive === true, 0)],
  ["removeSync", (p: string, o: { recursive?: boolean } = {}) => removeSync(p, o)],
])("%s", (_name, rm) => {
  it("removes a file whose path is outside ASCII, and a missing one is not an error", () => {
    const { top } = tree("사용자");
    const f = path.join(top, "작업", "c.txt");
    rm(f);
    expect(fs.existsSync(f)).toBe(false);
    rm(f);
    rm(path.join(top, "없음", "x.txt"));
  });

  it("removes a folder outside ASCII with everything in it", () => {
    for (const parent of ["café", "사용자", "plain"]) {
      const { top } = tree(parent);
      rm(top, { recursive: true });
      expect(fs.existsSync(top)).toBe(false);
    }
  });

  it("refuses a folder unless recursive, as fs.rmSync does", () => {
    const { top } = tree("사용자");
    expect(() => rm(top)).toThrow(expect.objectContaining({ code: "ERR_FS_EISDIR" }));
    expect(fs.existsSync(path.join(top, "a.txt"))).toBe(true);
  });

  it("takes a link inside the folder and leaves its target alone", () => {
    const { root, top } = tree("사용자");
    const target = path.join(root, "대상");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "keep.txt"), "x");
    link(target, path.join(top, "연결"));
    rm(top, { recursive: true });
    expect(fs.existsSync(top)).toBe(false);
    expect(fs.readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("x");
  });

  it("removes a read-only file", () => {
    const { top } = tree("사용자");
    const f = path.join(top, "작업", "c.txt");
    fs.chmodSync(f, 0o444);
    rm(top, { recursive: true });
    expect(fs.existsSync(top)).toBe(false);
  });
});

describe("removeSync call sites", () => {
  it("no source file calls fs.rmSync except through removeSync", () => {
    const src = path.join(__dirname, "..", "src");
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(20);
    const callers = files.filter((f) => /\brmSync\s*\(/.test(fs.readFileSync(path.join(src, f), "utf8")));
    expect(callers.map((f) => f.split(path.sep).join("/"))).toEqual(["util/remove.ts"]);
  });
});
