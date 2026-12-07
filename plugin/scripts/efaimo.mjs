#!/usr/bin/env node
// The efaimo CLI for this plugin, in this order: EFAIMO_CLI (a path to cli.js)
// when set; the CLI this plugin sits in, when it is loaded from a checkout of the
// efaimo repository (plugin/ beside a built dist/); else the published package at
// the plugin's own version, which test/green.plugin.test.ts keeps equal to the CLI's.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const local = path.join(root, "..", "dist", "cli.js");
const version = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8")).version;
// npx is a .cmd on Windows, which Node no longer starts without a shell; npm's own script runs under this node instead
const npxCli = [
  path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js"),
  path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"),
].find((p) => fs.existsSync(p));

let cmd;
let args;
if (process.env.EFAIMO_CLI) [cmd, args] = [process.execPath, [process.env.EFAIMO_CLI]];
else if (fs.existsSync(local)) [cmd, args] = [process.execPath, [local]];
else if (npxCli) [cmd, args] = [process.execPath, [npxCli, "-y", `efaimo@${version}`]];
else if (process.platform !== "win32") [cmd, args] = ["npx", ["-y", `efaimo@${version}`]];
else {
  console.error(`efaimo-green: npx was not found next to ${process.execPath}; install efaimo@${version} and set EFAIMO_CLI to its dist/cli.js`);
  process.exit(2);
}
const child = spawn(cmd, [...args, ...process.argv.slice(2)], { stdio: "inherit", windowsHide: true });
child.on("error", (e) => {
  console.error(`efaimo-green: ${e.message}`);
  process.exit(2);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
