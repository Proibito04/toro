import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";

export interface Process { pid: number; parent: number; group: number; command: string }

/** Linux only. Processes that end during the scan are skipped. */
export function processes(): Process[] {
  const found: Process[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const [state, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state === "Z") continue;
      const command = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ");
      found.push({ pid: Number(name), parent: Number(parent), group: Number(group), command });
    } catch {
      // It ended.
    }
  }
  return found;
}

/** Playwright starts Chromium as a group leader, and only the leader's arguments name the profile. */
export function browserGroup(profile: string): number | undefined {
  return processes().find((p) => p.pid === p.group && p.command.includes(` --user-data-dir=${profile} `))?.group;
}

export function killGroup(group: number | undefined): void {
  if (!group) return;
  try {
    process.kill(-group, "SIGKILL");
  } catch {
    // Every member has already gone.
  }
}

/** Resolves only after the process has ended. */
export async function terminate(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  ended.catch(() => {});
  try {
    child.kill(signal);
  } catch {
    return;
  }
  const force = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }, 2_000);
  force.unref();
  try {
    await ended;
  } finally {
    clearTimeout(force);
  }
}
