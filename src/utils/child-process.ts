import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { childEnvironment } from "./child-env.js";

/** A separate POSIX process group lets cancellation reach the worker's subprocesses. */
export function spawnWorker(command: string, args: string[], cwd: string) {
  return spawn(command, args, { cwd, env: childEnvironment(), detached: process.platform !== "win32" });
}

/** Only use with spawnWorker. Clear the escalation timer when the worker closes. */
export function terminateWorker(child: ChildProcessWithoutNullStreams, onForce: () => void): NodeJS.Timeout {
  const signal = (name: NodeJS.Signals) => {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, name);
        return;
      } catch {
        // The group may already have exited.
      }
    }
    child.kill(name);
  };
  signal("SIGTERM");
  return setTimeout(() => {
    signal("SIGKILL");
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    onForce();
  }, 4_000).unref();
}
