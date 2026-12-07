import { spawn, spawnSync } from "node:child_process";

/** A failure that means "cannot judge": the command exits 2 with this message. */
export class GreenError extends Error {}

export interface Proc {
  code: number | null;
  out: string;
  ms: number;
  timedOut: boolean;
}

const KEEP = 400_000;
// the processes runProc started that have not closed yet, so a signal to green can take them down with it
const running = new Set<number>();

/** Kills every process tree runProc started that is still running (Ctrl-C or SIGTERM to green). */
export function killRunning(): void {
  for (const pid of running) killTree(pid);
}

/**
 * Runs one process to completion and keeps the tail of its combined output.
 * The tests being judged are code from the change, so a timeout kills the
 * whole process tree, not only the child we started.
 */
export function runProc(
  cmd: string,
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; shell?: boolean; timeoutMs: number },
): Promise<Proc> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let out = "";
    let done = false;
    let timedOut = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid) running.delete(child.pid);
      resolve({ code, out, ms: performance.now() - t0, timedOut });
    };
    const child = spawn(cmd, args, {
      cwd: o.cwd,
      env: o.env,
      shell: o.shell ?? false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      // its own process group on POSIX, so a timeout can kill the whole tree
      detached: process.platform !== "win32",
    });
    if (child.pid) running.add(child.pid);
    const take = (d: Buffer) => {
      out += d.toString("utf8");
      if (out.length > KEEP * 2) out = out.slice(-KEEP);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, o.timeoutMs);
    child.on("error", (e) => {
      out += String(e.message);
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Environment variables whose names say they hold a credential. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION|^npm_config_|^NPM_/i;

/** Sets a variable, reusing the existing spelling on Windows, where `Path` and `PATH` are one variable. */
export function setEnv(env: NodeJS.ProcessEnv, name: string, value: string): void {
  const same = process.platform === "win32" ? Object.keys(env).filter((k) => k.toUpperCase() === name.toUpperCase()) : [];
  for (const k of same) delete env[k];
  env[same[0] ?? name] = value;
}

export function getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name];
  const k = Object.keys(env).find((x) => x.toUpperCase() === name.toUpperCase());
  return k === undefined ? undefined : env[k];
}
