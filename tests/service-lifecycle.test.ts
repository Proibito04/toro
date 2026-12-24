import { mkdtempSync, linkSync, rmSync, statSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AttachmentService } from "../src/services/attachment.service.js";
import { shutdownServices } from "../src/utils/shutdown.js";

it("closes later services in order after both synchronous and asynchronous shutdown failures", async () => {
  const error = vi.fn();
  const order: string[] = [];
  expect(await shutdownServices({
    scheduler: () => { throw new Error("sync"); },
    worker: async () => { await Promise.resolve(); order.push("worker"); throw new Error("async"); },
    database: () => { order.push("database"); },
  }, { error })).toBe(false);
  expect(order).toEqual(["worker", "database"]);
  expect(error.mock.calls.map(([details]) => details.service)).toEqual(["scheduler", "worker"]);
  expect(await shutdownServices({ database: () => {} }, { error })).toBe(true);
});

it("lists regular attachments only and creates private attachment directories", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "toro-attachments-"));
  try {
    const service = new AttachmentService(path.join(root, "store"));
    const dir = service.scopeDir("work");
    const file = service.save({ scope: "work", fileName: "note.txt", data: Buffer.from("abc") });
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o077).toBe(0);
      symlinkSync(file.path, path.join(dir, "link"));
    }
    expect(service.listRecent("work")).toEqual([expect.objectContaining({ path: file.path, sizeBytes: 3 })]);
    linkSync(file.path, path.join(dir, "copy"));
    expect(service.listRecent("work")).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
