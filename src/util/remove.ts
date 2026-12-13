import fs from "node:fs";
import path from "node:path";

// On Windows, Node 24 before 24.13.1 and Node 25 before 25.4.0 leave the path in place, or end the
// process with 0xC0000409, when fs.rmSync is given a path with a character outside ASCII
// (nodejs/node#61067, fixed by #61108). A temp folder under a user name in Hangul is such a path,
// so those paths are removed one entry at a time with calls that do not have the fault.
const ASCII = /^[\x00-\x7f]*$/;

/** fs.rmSync(p, { force: true, ...opts }), safe on the Node versions above. */
export function removeSync(p: string, opts: { recursive?: boolean; maxRetries?: number } = {}): void {
  if (process.platform !== "win32" || ASCII.test(p)) fs.rmSync(p, { ...opts, force: true });
  else removeEach(p, opts.recursive === true, opts.maxRetries ?? 0);
}

/** The path removeSync takes outside ASCII on Windows; exported so the tests run it on every platform. */
export function removeEach(p: string, recursive: boolean, retries: number): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  // lstat reports a symlink or a junction as a link, so unlink takes the link and leaves its target alone
  if (!st.isDirectory()) return retry(() => fs.unlinkSync(p), retries);
  if (!recursive) throw Object.assign(new Error(`Path is a directory: ${p}`), { code: "ERR_FS_EISDIR" });
  for (const name of fs.readdirSync(p)) removeEach(path.join(p, name), true, retries);
  retry(() => fs.rmdirSync(p), retries);
}

// the codes fs.rmSync retries on, with its linear 100 ms backoff
const TRANSIENT = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

function retry(op: () => void, retries: number): void {
  for (let i = 1; ; i++) {
    try {
      return op();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") return;
      if (i > retries || !TRANSIENT.has(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * i);
    }
  }
}
