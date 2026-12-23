import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createDatabase } from "../src/db/client.js";
import { AutomationStore } from "../src/automations/store.js";
import { AutomationControls } from "../src/automations/controls.js";
import { HandlerRegistry, heartbeat } from "../src/automations/registry.js";
import { tickCalendar } from "../src/automations/calendar.js";
import { Dispatcher } from "../src/automations/dispatcher.js";
import { LitequeQueue } from "../src/automations/queue.js";

test("the owner can maintain and inspect a schedule across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "toro-schedule-"));
  const file = join(dir, "test.db");
  let db = createDatabase(file);
  const registry = new HandlerRegistry([heartbeat]);
  const store = new AutomationStore(db);
  let now = new Date("2026-03-28T12:00Z");
  const controls = new AutomationControls(store, registry, () => now);
  const dispatcher = new Dispatcher(store, registry, new LitequeQueue(join(dir, "queue.db")));
  try {
    const input = { name: "Check", handler: "heartbeat", trigger: { kind: "cron", expression: "0 9 * * *" } };
    expect(() => controls.create({ ...input, trigger: { ...input.trigger, expression: "bogus" } })).toThrow();
    expect(() => controls.create({ ...input, parameters: { command: "untrusted" } })).toThrow();
    expect(controls.list()).toEqual([]);
    const draft = controls.create(input);
    expect(draft).toMatchObject({ enabled: false, mode: "preview" });
    expect(controls.inspect(draft.id).next).toEqual([
      "2026-03-29T07:00:00.000Z", "2026-03-30T07:00:00.000Z", "2026-03-31T07:00:00.000Z",
    ]);
    const revised = controls.update(draft.id, draft.revision, { ...input, mode: "live" });
    expect(() => controls.change(draft.id, draft.revision, "resume")).toThrow();
    const active = controls.change(draft.id, revised.revision, "resume");
    now = new Date("2026-04-04T10:00Z");
    tickCalendar(store, now);
    tickCalendar(store, now);
    expect(controls.history(draft.id)).toHaveLength(1);
    dispatcher.start();
    await vi.waitFor(() => expect(controls.inspect(active.id).last?.result).toBe("heartbeat_ok"), { timeout: 5000 });
    const paused = controls.change(active.id, active.revision, "pause");
    now = new Date("2026-04-10T10:00Z");
    tickCalendar(store, now);
    await dispatcher.stop();
    db.close();
    db = createDatabase(file);
    const reopened = new AutomationControls(new AutomationStore(db), registry, () => now);
    expect(reopened.history(paused.id)).toHaveLength(1);
    expect(reopened.inspect(paused.id)).toMatchObject({
      config: { enabled: false }, last: { status: "succeeded", result: "heartbeat_ok", attempts: 1 },
    });
    const resumed = reopened.change(paused.id, paused.revision, "resume");
    expect(resumed.nextAt).toBe("2026-04-11T07:00:00.000Z");
    reopened.change(paused.id, resumed.revision, "retire");
    expect(reopened.history(paused.id)).toHaveLength(1);
    expect(() => reopened.submit(paused.id, resumed.revision, true)).toThrow();
  } finally {
    await dispatcher.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
