import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { chmod, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { BrowserError } from "./errors.js";
import { browserGroup, killGroup } from "./processes.js";

export interface Profile {
  /** Persistent Chromium data for one provider account. */
  data: string;
  /** Recreated for each browser. Holds the display key and a home directory for child processes. */
  runtime: string;
  release(): Promise<void>;
}

async function ownerOnly(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new BrowserError("unsafe_profile");
  await chmod(dir, 0o700);
}

/** One lock on the root allows a single open browser and gives it every profile below. A crash releases it. */
function lock(root: string): number {
  const fd = openSync(path.join(root, "browser.lock"),
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  // flock exits, but this process still holds the same open file and therefore the lock.
  const { status } = spawnSync("flock", ["-x", "-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
  if (status === 0) return fd;
  closeSync(fd);
  throw new BrowserError(status === 1 ? "browser_busy" : "browser_unavailable");
}

// Bubbles that would cover the portal or store what the owner types.
const PREFERENCES = JSON.stringify({
  credentials_enable_service: false,
  profile: { password_manager_enabled: false },
  autofill: { profile_enabled: false, credit_card_enabled: false },
  translate: { enabled: false },
});

export async function openProfile(root: string, provider: string, account: string): Promise<Profile> {
  root = path.resolve(root);
  await ownerOnly(root);
  const fd = lock(root);
  try {
    // The directory name must not reveal the account.
    const name = createHash("sha256").update(JSON.stringify([provider, account])).digest("hex").slice(0, 32);
    const data = path.join(root, name);
    const runtime = path.join(root, "runtime");
    await ownerOnly(data);
    // The lock is ours, so a browser that still uses this profile outlived a crash.
    killGroup(browserGroup(data));
    await rm(runtime, { recursive: true, force: true });
    await ownerOnly(runtime);
    await mkdir(path.join(data, "Default"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(data, "Default", "Preferences"), PREFERENCES, { mode: 0o600, flag: "wx" })
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    return {
      data,
      runtime,
      async release() {
        await rm(runtime, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
        closeSync(fd);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Confirmation, cancellation and broker shutdown occur before this exclusive operation. */
export async function forgetProfile(root: string, provider: string, account: string) {
  const profile = await openProfile(root, provider, account);
  try {
    await rm(profile.data, {recursive:true, force:true});
  } finally {
    await profile.release();
  }
}
