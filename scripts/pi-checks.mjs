import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";

const model = "/proc/device-tree/model";
export const isPi = existsSync(model) && readFileSync(model, "utf8").startsWith("Raspberry Pi");

// Vitest also calls this for direct invocations such as npx vitest run.
export default function lockChecks(project) {
  if (!isPi || project?.config?.watch) return;

  // The parent retains the same open file description after flock exits.
  // Closing the descriptor or exiting releases the lock, even after a crash.
  const fd = openSync(new URL("../package.json", import.meta.url), "r");
  try {
    execFileSync("flock", ["-x", "3"], { stdio: ["ignore", "inherit", "inherit", fd] });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return () => closeSync(fd);
}
