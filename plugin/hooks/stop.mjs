// Stop: when this session ran tests in the repository, tell the user once per
// tree what green knows about the tree as it stands: the last verdict, or that
// the tests passed and nothing has tried to make them fail. It speaks to the user
// through systemMessage and never blocks the stop or starts a judgment; that is
// /efaimo-green:green. Any error ends it quietly with 0.
import fs from "node:fs";
import path from "node:path";
import { readRows, repoRoot, storeDir, treeKey } from "./lib.mjs";

const tagOf = (v) => (v.code && v.code !== "G2" ? `${v.code} ${v.status}` : v.status === "open" ? "G2 open" : v.status);

try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  const session = String(input.session_id ?? "");
  const root = !input.stop_hook_active && session ? repoRoot(input.cwd || process.cwd()) : null;
  const dir = root && storeDir(root);
  const mine = dir ? readRows(path.join(dir, "witness.jsonl")).filter((w) => w.session === session) : [];
  if (mine.length) {
    const tree = treeKey(root);
    const verdict = readRows(path.join(dir, "verdicts.jsonl")).filter((v) => v.tree === tree).at(-1);
    const passed = mine.filter((w) => w.tree === tree && w.ok).at(-1);
    let key = null;
    let message = null;
    if (verdict) {
      key = `v ${tree} ${verdict.replay} ${verdict.status}`;
      message = `green: ${tagOf(verdict)} for this tree, judged ${verdict.at.slice(11, 16)} UTC. ${verdict.reason}`;
    } else if (passed) {
      key = `u ${tree}`;
      message = `green: tests passed on this tree (${passed.cmd.slice(0, 60)}), and nothing has tried to make them fail yet. /efaimo-green:green judges it.`;
    }
    if (message) {
      const seenFile = path.join(dir, "stop-seen.json");
      let seen = {};
      try {
        seen = JSON.parse(fs.readFileSync(seenFile, "utf8"));
      } catch {
        /* first stop */
      }
      if (seen[session] !== key) {
        // the newest 50 sessions are enough to keep a message from repeating
        const kept = Object.entries(seen).slice(-49);
        fs.writeFileSync(seenFile, JSON.stringify(Object.fromEntries([...kept, [session, key]])));
        process.stdout.write(JSON.stringify({ systemMessage: message }));
      }
    }
  }
} catch {
  /* fail open */
}
process.exit(0);
