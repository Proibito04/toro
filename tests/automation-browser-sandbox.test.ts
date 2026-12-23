import { beforeEach, describe, expect, test, vi } from "vitest";
import { chromiumEnvironment } from "../src/automations/browser/sandbox.js";

const fs = vi.hoisted(() => ({ readFileSync: vi.fn(), lstatSync: vi.fn() }));
vi.mock("node:fs", () => fs);

describe.skipIf(process.platform !== "linux")("Chromium sandbox on Ubuntu", () => {
  const display = { DISPLAY: ":123", HOME: "/private" };
  const helper = "/opt/google/chrome/chrome-sandbox";
  beforeEach(() => {
    vi.resetAllMocks();
    fs.readFileSync.mockReturnValue("1\n");
    fs.lstatSync.mockReturnValue({ isFile: () => true, uid: 0, mode: 0o104755 });
  });

  test("only the browser receives the system helper, never an inherited path", () => {
    vi.stubEnv("CHROME_DEVEL_SANDBOX", "/untrusted");
    try {
      expect(chromiumEnvironment(display)).toEqual({ ...display, CHROME_DEVEL_SANDBOX: helper });
      expect(fs.lstatSync).toHaveBeenCalledWith(helper);
      expect(display).not.toHaveProperty("CHROME_DEVEL_SANDBOX");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each([
    ["user-owned", 1000, 0o4755, true],
    ["writable by others", 0, 0o4777, true],
    ["missing setuid", 0, 0o755, true],
    ["symbolic link", 0, 0o4755, false],
  ])("ignores an unsuitable helper (%s)", (_, uid, mode, regular) => {
    fs.lstatSync.mockReturnValue({ isFile: () => regular, uid, mode });
    expect(chromiumEnvironment(display)).toBe(display);
  });

  test("keeps Chromium defaults without the Ubuntu restriction or the helper", () => {
    fs.readFileSync.mockReturnValueOnce("0\n");
    expect(chromiumEnvironment(display)).toBe(display);
    expect(fs.lstatSync).not.toHaveBeenCalled();
    fs.lstatSync.mockImplementation(() => { throw new Error("not installed"); });
    expect(chromiumEnvironment(display)).toBe(display);
  });
});
