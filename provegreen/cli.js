#!/usr/bin/env node
// provegreen is `efaimo green` under a short name: the same flags, output and exit codes.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const cli = path.join(path.dirname(require.resolve("efaimo/package.json")), "dist", "cli.js");
const r = spawnSync(process.execPath, [cli, "green", ...process.argv.slice(2)], { stdio: "inherit" });
if (r.error) {
  console.error(`provegreen: could not start efaimo: ${r.error.message}`);
  process.exit(2);
}
process.exit(r.status ?? 2);
