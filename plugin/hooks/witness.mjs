// PostToolUse and PostToolUseFailure on Bash and PowerShell: when the command ran
// tests, append one row to witness.jsonl in green's store saying on which
// tree, by which command, and whether the harness saw it pass. `efaimo green`
// reads these rows as the agent's own runs of the tree it judges (G2 evidence).
// Information only: it prints nothing, changes nothing the agent does, and any
// error ends it quietly with 0.
import fs from "node:fs";
import path from "node:path";
import { repoRoot, storeDir, testRun, treeKey } from "./lib.mjs";

try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  const cmd = input.tool_input?.command;
  // a background command has not finished when the hook fires
  if (typeof cmd === "string" && !input.tool_input?.run_in_background) {
    const run = testRun(cmd, input.cwd || process.cwd());
    const root = run && repoRoot(run.dir);
    const tree = root && treeKey(root);
    const dir = tree && storeDir(root);
    if (dir) {
      const failed = input.hook_event_name === "PostToolUseFailure";
      const code = failed ? /Exit code (\d+)/.exec(String(input.error ?? ""))?.[1] : "0";
      const row = {
        v: 1,
        at: new Date().toISOString(),
        session: String(input.session_id ?? ""),
        tool: String(input.tool_name ?? ""),
        cmd: cmd.slice(0, 300),
        // git names the root in its long form; the harness's cwd can be a Windows 8.3 short path
        dir: path.relative(root, fs.realpathSync.native(run.dir)).split(path.sep).join("/"),
        tree,
        ok: !failed,
        exit: code === undefined ? null : Number(code),
        masked: run.masked,
      };
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "witness.jsonl"), JSON.stringify(row) + "\n");
    }
  }
} catch {
  /* fail open */
}
process.exit(0);
