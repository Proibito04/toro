import { lstatSync, readFileSync } from "node:fs";

const HELPER = "/opt/google/chrome/chrome-sandbox";

/**
 * On Ubuntu, AppArmor can deny user namespaces to Playwright's downloaded Chromium.
 * Allow Chromium to use Chrome's installed sandbox helper on those hosts. Never
 * accept an executable path from a job, the parent environment or a user profile.
 */
export function chromiumEnvironment(env: Record<string, string>): Record<string, string> {
  if (process.platform !== "linux") return env;
  try {
    if (readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() !== "1") return env;
    const helper = lstatSync(HELPER);
    if (helper.isFile() && helper.uid === 0 && (helper.mode & 0o7777) === 0o4755) {
      return { ...env, CHROME_DEVEL_SANDBOX: HELPER };
    }
  } catch {
    // Neither the Ubuntu policy nor the optional helper is required on other hosts.
  }
  return env;
}
