import type { Page } from "playwright";
import { expect, test, vi } from "vitest";
import * as browser from "../src/automations/browser/index.js";
import { FakeBrowser } from "./automation-login-fixture.js";
import { closers, describeLive } from "./automation-browser-live.js";
import { dashboard } from "./dashboard-fixture.js";
import { missing } from "./private-page-fixture.js";

describeLive("the built Svelte dashboard", () => {
  test("one secret signs in, stays out of URLs and storage, and signs out across reloads", async () => {
    const { page, key, button, login, configRow, controls, origin, problems } = await dashboard();
    const run = controls.submit(configRow.id, 1, false);
    const requested: string[] = [];
    page.on("request", request => requested.push(request.url()));
    const secret = page.getByLabel("Secret key", { exact: true });
    const heading = page.getByRole("heading", { name: configRow.name, exact: true });
    await page.goto(origin + "/#/runs/" + run.id);
    await secret.fill("wrong");
    await button("Sign in").click();
    await page.getByText("That secret key was not accepted.").waitFor();
    expect(await page.content()).not.toContain(configRow.name);

    await login();
    await heading.waitFor();
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie])).toEqual([0, 0, ""]);
    expect(await page.context().cookies()).toMatchObject([{ httpOnly: true, secure: true, sameSite: "Strict" }]);
    expect(await page.content()).not.toContain(key);
    await page.reload();
    await heading.waitFor();
    await button("Sign out").click();
    await secret.waitFor();
    expect(await page.content()).not.toContain(configRow.name);
    await page.reload();
    await secret.waitFor();
    expect(await page.content()).not.toContain(configRow.name);
    expect(await page.context().cookies()).toEqual([]);
    expect(requested.some(address => address.includes(key))).toBe(false);
    expect(problems).toEqual([]);
  });

  test("keeps a month-long sign-in through reload and expires it when a sleeping tab returns", async () => {
    const { page, button, login, origin, problems } = await dashboard();
    await page.goto(origin + "/#/settings");
    const session = page.waitForResponse(r => r.url().endsWith("/api/dashboard/session") && r.request().method() === "POST");
    await login();
    const { expiresAt } = await (await session).json();
    expect(expiresAt - Date.now()).toBeGreaterThan(29 * 86_400_000);
    const expires = page.locator("main time");
    await expires.waitFor();
    expect(await expires.getAttribute("datetime")).toBe(new Date(expiresAt).toISOString());
    await page.clock.setFixedTime(expiresAt - 60_000);
    await page.reload();
    await button("Sign out").waitFor();
    expect(await expires.getAttribute("datetime")).toBe(new Date(expiresAt).toISOString());
    await page.clock.setFixedTime(expiresAt);
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await page.getByLabel("Secret key", { exact: true }).waitFor();
    expect(problems).toEqual([]);
  });

  test("preserves an unsaved decision during refresh and runs a tool through the shared session", async () => {
    const { page, button, login, approvalService, origin, problems } = await dashboard();
    const decision = approvalService.createPendingAction({
      actionType:"create_reminder", payload:{ title:"Call the plumber" }, previewText:"Call the plumber"
    });
    const repeating = approvalService.createPendingAction({
      actionType:"create_reminder", payload:{ title:"Pay rent", recurrence:"monthly" }, previewText:"Pay rent"
    });
    await page.goto(origin + "/#/approvals/" + decision.id);
    await login();
    const draft = page.getByLabel("Proposed text");
    await draft.fill("Call on Monday");
    const refreshed = page.waitForResponse(r => r.url().endsWith("/api/dashboard/decisions"));
    await button("Refresh").click();
    await refreshed;
    await button("Save changes").click();
    await expect.poll(() => JSON.parse(approvalService.getAction(decision.id)!.payloadJson).title).toBe("Call on Monday");
    await page.goto(origin + "/#/approvals/" + repeating.id);
    await page.locator("p.notice", { hasText: "🔁 Ogni mese" }).waitFor();
    expect(await draft.inputValue()).toBe("Pay rent");
    await button("Toggle theme").click();
    expect(await page.locator("html").getAttribute("class")).toContain("dark");
    await page.getByRole("link",{name:"Tool library"}).click();
    await page.getByLabel("Tool category").selectOption("Development");
    await page.getByLabel("Search tools").fill("list_projects");
    await page.getByRole("link",{name:/list_projects/}).click();
    await button("Run tool").click();
    await page.getByRole("dialog").getByRole("button",{name:"Run tool"}).click();
    await page.getByRole("heading",{name:"Result"}).waitFor();
    expect(await page.locator("pre").last().innerText()).toContain('"ok": true');
    // Nullable text in the OpenAPI schema is still an ordinary text field
    await page.goto(origin + "/#/tools/update_goal");
    expect(await page.getByLabel("target_date").getAttribute("placeholder")).toBe("string");
    expect(problems).toEqual([]);
  });

  test("edits a nullable date in the tool form as plain text, and clears it in JSON", async () => {
    const { page, button, login, memoryService, origin, problems } = await dashboard();
    const { reminders } = memoryService;
    const { id } = reminders.create({ title: "Pay rent" });
    await page.goto(origin + "/#/tools/update_reminder");
    await login();
    const field = (name: string) => page.locator("#arg-" + name);
    const json = page.getByLabel("JSON arguments");
    const runTool = async () => {
      const answer = page.waitForResponse(r => r.url().endsWith("/api/tools/update_reminder"));
      await button("Run tool").click();
      await page.getByRole("dialog").getByRole("button", { name: "Run tool" }).click();
      expect((await answer).status()).toBe(200);
    };
    // The schema of a constrained nullable field is an anyOf, which the form used to show as raw JSON
    for (const name of ["dueAt", "projectSlug", "goalId", "list", "title"]) {
      expect([name, await field(name).getAttribute("placeholder")]).toEqual([name, "string"]);
    }
    expect(await field("categories").getAttribute("placeholder")).toBe("JSON array");
    await field("id").fill(id);
    await field("dueAt").fill("2030-02-01T10:00:00+01:00");
    await field("recurrence").selectOption("weekly");
    await button("Edit JSON").click();
    const args = { id, dueAt: "2030-02-01T10:00:00+01:00", recurrence: "weekly" };
    expect(JSON.parse(await json.inputValue())).toEqual(args);
    await button("Show form").click();
    expect(await field("dueAt").inputValue()).toBe(args.dueAt);
    expect(await field("recurrence").inputValue()).toBe("weekly");
    await runTool();
    expect(reminders.require(id)).toMatchObject({ title: "Pay rent", dueAt: "2030-02-01T09:00:00.000Z", recurrence: "weekly" });

    await button("Edit JSON").click();
    await json.fill(JSON.stringify({ id, dueAt: null }));
    await button("Show form").click();
    await page.getByText("Keep JSON mode to preserve the value of dueAt.").waitFor();
    expect(JSON.parse(await json.inputValue())).toEqual({ id, dueAt: null });
    await runTool();
    expect(reminders.require(id)).toMatchObject({ title: "Pay rent", dueAt: null, recurrence: "weekly" });
    expect(problems).toEqual([]);
  });

  test("takes a note date as plain text in the tool form, as a day or a date-time", async () => {
    const { page, button, login, noteService, origin, problems } = await dashboard();
    await page.goto(origin + "/#/tools/create_note");
    await login();
    const field = (name: string) => page.locator("#arg-" + name);
    for (const name of ["title", "body", "notebook", "projectSlug", "date"]) {
      expect([name, await field(name).getAttribute("placeholder")]).toEqual([name, "string"]);
    }
    for (const date of ["2030-02-01", "2030-02-01T10:00:00+01:00"]) {
      await field("title").fill("Diary");
      await field("date").fill(date);
      await button("Edit JSON").click();
      expect(JSON.parse(await page.getByLabel("JSON arguments").inputValue())).toEqual({ title: "Diary", date });
      await button("Show form").click();
      expect(await field("date").inputValue()).toBe(date);
      const answer = page.waitForResponse(r => r.url().endsWith("/api/tools/create_note"));
      await button("Run tool").click();
      await page.getByRole("dialog").getByRole("button", { name: "Run tool" }).click();
      expect((await answer).status()).toBe(200);
    }
    expect(noteService.list().map(note => note.date).sort()).toEqual(["2030-02-01", "2030-02-01T09:00:00.000Z"]);
    expect(problems).toEqual([]);
  });

  test("creates, edits and snoozes a reminder in the planner with the documented requests", async () => {
    const { page, button, login, memoryService, origin, problems } = await dashboard();
    const { reminders } = memoryService;
    const goal = memoryService.createGoal({ title: "Move house" });
    const sent: unknown[] = [];
    page.on("request", r => {
      if (r.method() !== "GET" && r.url().includes("/api/reminders")) sent.push([r.method(), r.url().split("/").at(-1), r.postDataJSON()]);
    });
    const saved = () => page.getByRole("dialog").waitFor({ state: "detached" });
    const iso = (local: string) => page.evaluate(value => new Date(value).toISOString(), local);
    await page.goto(origin + "/#/reminders/new");
    await login();
    await page.getByLabel("Title", { exact: true }).fill("Pay rent");
    await page.getByLabel("Notes", { exact: true }).fill("bank");
    await page.getByLabel("Due date and time").fill("2030-02-01T10:00");
    await page.getByLabel("Categories", { exact: true }).fill("Home, Money");
    await page.getByLabel("Repeat").selectOption("monthly");
    await page.getByLabel("Goal", { exact: true }).selectOption(goal.id);
    await button("Save reminder").click();
    await saved();
    const fields = { title: "Pay rent", notes: "bank", recurrence: "monthly", categories: ["Home", "Money"], projectSlug: null };
    const dueAt = await iso("2030-02-01T10:00");
    expect(sent.splice(0)).toEqual([["POST", "reminders", { ...fields, dueAt, goalId: goal.id }]]);
    const [row] = reminders.list();
    expect(row).toMatchObject({ title: "Pay rent", dueAt, recurrence: "monthly", categories: ["Home", "Money"], goalId: goal.id });

    await page.getByRole("button", { name: /^Pay rent/ }).click();
    await page.getByLabel("Repeat").selectOption("none");
    await page.getByLabel("Due date and time").fill("");
    await button("Save reminder").click();
    await saved();
    expect(sent.splice(0)).toEqual([["PATCH", row.id, { ...fields, recurrence: "none", dueAt: null }]]);
    expect(reminders.require(row.id)).toMatchObject({ dueAt: null, recurrence: "none", notes: "bank", goalId: goal.id });

    await button("Snooze").click();
    await page.getByLabel("Remind me at").fill("2030-03-01T09:30");
    await page.getByRole("dialog").getByRole("button", { name: "Snooze", exact: true }).click();
    await saved();
    const until = await iso("2030-03-01T09:30");
    expect(sent).toEqual([["POST", "snooze", { until }]]);
    expect(reminders.require(row.id).dueAt).toBe(until);
    expect(problems).toEqual([]);
  });

  test("creates, edits, extends, deletes and restores a note in the planner with the documented requests", async () => {
    const { page, button, login, noteService, database, origin, problems } = await dashboard();
    database.sqlite.exec("INSERT INTO projects (id, slug, name, root_path, created_at, updated_at) VALUES ('demo', 'demo', 'Demo', '/x', '', '')");
    const sent: unknown[] = [];
    page.on("request", r => {
      if (r.method() !== "GET" && r.url().includes("/api/notes")) sent.push([r.method(), r.url().split("/").at(-1), r.postDataJSON()]);
    });
    const saved = () => page.getByRole("dialog").waitFor({ state: "detached" });
    const open = () => page.getByRole("button", { name: /^Roof/ }).click();
    await page.goto(origin + "/#/notes/new");
    await login();
    await page.getByLabel("Title", { exact: true }).fill("Roof");
    await page.getByLabel("Note", { exact: true }).fill("Call Anna");
    await page.getByLabel("Journal date").fill("2030-02-01");
    await page.getByLabel("Tags", { exact: true }).fill("Home, Money");
    await page.getByRole("dialog").getByLabel("Project").selectOption("demo");
    await button("Save note").click();
    await saved();
    const fields = { title: "Roof", body: "Call Anna", tags: ["Home", "Money"], date: "2030-02-01", projectSlug: "demo" };
    expect(sent.splice(0)).toEqual([["POST", "notes", fields]]);
    const [note] = noteService.list();
    expect(note).toMatchObject({ title: "Roof", date: "2030-02-01", projectId: "demo", tags: ["Demo", "Home", "Money"] });

    // The same day keeps the time that the phone chose
    noteService.update(note.id, { date: "2030-02-01T20:00:00Z" });
    const reloaded = page.waitForResponse(r => r.url().includes("/api/notes?"));
    await button("Find").click();
    await reloaded;
    await open();
    await page.getByLabel("Note", { exact: true }).fill("Call Bob");
    await button("Save note").click();
    await saved();
    const edited = { ...fields, body: "Call Bob", tags: ["Demo", "Home", "Money"], date: "2030-02-01T20:00:00.000Z" };
    expect(sent.splice(0)).toEqual([["PATCH", note.id, edited]]);
    await open();
    await page.getByLabel("Journal date").fill("");
    await page.getByRole("dialog").getByLabel("Project").selectOption("");
    await button("Save note").click();
    await saved();
    expect(sent.splice(0)).toEqual([["PATCH", note.id, { ...edited, tags: ["Home", "Money"], date: null, projectSlug: null }]]);
    expect(noteService.require(note.id)).toMatchObject({ tags: ["Home", "Money"], date: null, projectId: null });

    await open();
    await button("Append text").click();
    await page.getByLabel("Additional text").fill("on Monday");
    await button("Append").click();
    await saved();
    await open();
    await button("Delete").click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await saved();
    await page.getByLabel("Status", { exact: true }).selectOption("deleted");
    await open();
    await button("Restore note").click();
    await saved();
    expect(sent).toEqual([["POST", "append", { text: "on Monday" }], ["DELETE", note.id, null], ["POST", "restore", {}]]);
    expect(noteService.require(note.id)).toMatchObject({ body: "Call Bob\non Monday", status: "active" });
    expect(problems).toEqual([]);
  });

  test("keeps an older recurrence and a cleared project until he changes them", async () => {
    const { page, button, login, memoryService, database, origin, problems } = await dashboard();
    const { reminders } = memoryService;
    const { id } = reminders.create({ title: "Car tax", dueAt: "2030-02-01T09:00:00Z", categories: ["Demo"] });
    database.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(id);
    database.sqlite.exec("INSERT INTO projects (id, slug, name, root_path, created_at, updated_at) VALUES ('demo', 'demo', 'Demo', '/x', '', '')");
    const sent: Record<string, unknown>[] = [];
    page.on("request", r => { if (r.method() === "PATCH") sent.push(r.postDataJSON()); });
    await page.goto(origin + "/#/reminders");
    await login();
    const edit = async (change: () => Promise<unknown>) => {
      await page.getByRole("button", { name: /^Car tax/ }).click();
      await change();
      await button("Save reminder").click();
      await page.getByRole("dialog").waitFor({ state: "detached" });
      return sent.splice(0);
    };
    const repeat = page.getByLabel("Repeat");
    const fields = { title: "Car tax", dueAt: "2030-02-01T09:00:00.000Z", categories: ["Demo"], projectSlug: null };
    expect(await edit(async () => {
      expect(await repeat.locator("option:checked").textContent()).toBe("Keep yearly");
      await page.getByLabel("Notes", { exact: true }).fill("online");
    })).toEqual([{ ...fields, notes: "online" }]);
    expect(reminders.require(id)).toMatchObject({ notes: "online", recurrence: "yearly", projectId: null, categories: ["Demo"] });

    expect(await edit(() => repeat.selectOption("monthly"))).toEqual([{ ...fields, notes: "online", recurrence: "monthly" }]);
    expect(reminders.require(id)).toMatchObject({ recurrence: "monthly", projectId: null });

    // Without a project to clear, changed categories still choose one
    const { projectSlug: _, ...open } = fields;
    expect(await edit(async () => {
      expect(await repeat.locator("option").allTextContents()).toEqual(["None", "Daily", "Weekly", "Monthly"]);
      await page.getByLabel("Categories", { exact: true }).fill("Demo, Home");
    })).toEqual([{ ...open, notes: "online", recurrence: "monthly", categories: ["Demo", "Home"] }]);
    expect(reminders.require(id).projectId).toBe("demo");
    expect(problems).toEqual([]);
  });

  test("keeps a note without a project until its tags change", async () => {
    const { page, button, login, noteService, database, origin, problems } = await dashboard();
    const { id } = noteService.create({ title: "Domain", tags: ["Demo"] });
    database.sqlite.exec("INSERT INTO projects (id, slug, name, root_path, created_at, updated_at) VALUES ('demo', 'demo', 'Demo', '/x', '', '')");
    const sent: Record<string, unknown>[] = [];
    page.on("request", r => { if (r.method() === "PATCH") sent.push(r.postDataJSON()); });
    await page.goto(origin + "/#/notes");
    await login();
    const edit = async (label: string, text: string) => {
      await page.getByRole("button", { name: /^Domain/ }).click();
      await page.getByLabel(label, { exact: true }).fill(text);
      await button("Save note").click();
      await page.getByRole("dialog").waitFor({ state: "detached" });
      return sent.splice(0);
    };
    const fields = { title: "Domain", body: "May", date: null };
    expect(await edit("Note", "May")).toEqual([{ ...fields, tags: ["Demo"], projectSlug: null }]);
    expect(noteService.require(id)).toMatchObject({ body: "May", tags: ["Demo"], projectId: null });
    expect(await edit("Tags", "Demo, Home")).toEqual([{ ...fields, tags: ["Demo", "Home"] }]);
    expect(noteService.require(id)).toMatchObject({ tags: ["Demo", "Home"], projectId: "demo" });
    expect(problems).toEqual([]);
  });

  test("opens legacy activity links, controls a run, and revokes its session", async () => {
    const { page, button, login, controls, configRow, origin, problems } = await dashboard();
    const run = controls.submit(configRow.id, 1, false);
    await page.goto(origin + "/attivita#" + run.id);
    await page.getByLabel("Secret key", { exact:true }).waitFor();
    await login();
    await button("Pause").click();
    await button("Resume").click();
    await button("Pause").waitFor();
    await page.getByRole("link",{name:"Overview",exact:true}).click();
    await page.getByText("Document sync",{exact:true}).waitFor();
    await page.setViewportSize({width:375,height:812});
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    await button("Open navigation").click();
    await page.getByRole("dialog").getByRole("button",{name:"Sign out"}).click();
    await page.getByLabel("Secret key",{exact:true}).waitFor();
    await page.reload();
    await page.getByLabel("Secret key",{exact:true}).waitFor();
    expect(problems).toEqual([]);
  });

  // Only the remote site is synthetic. The dashboard, login broker, grants and viewer socket are real.
  async function signInView(phone: boolean) {
    const log: string[] = [];
    const site = new FakeBrowser("login", log);
    const factory = vi.spyOn(browser, "createBrowserFactory").mockReturnValueOnce(async ({ origin }) => {
      site.origin = origin;
      return site;
    });
    closers.push(() => factory.mockRestore());
    const { page, button, login, configRow, controls, runtime, origin, problems } = await dashboard(undefined, { phone });
    const sheet = await page.context().browser()!.newPage({ viewport: { width: 540, height: 960 } });
    await sheet.setContent("<body style='margin:0;background:linear-gradient(#f00 0 50%, #00f 50% 100%)'>");
    const picture = await sheet.screenshot({ type: "jpeg", quality: 90 });
    await sheet.close();
    const view = site.view.bind(site);
    site.view = send => view(() => send(picture));

    const requested: string[] = [];
    page.on("request", request => requested.push(request.url()));
    const run = controls.submit(configRow.id, 1, false);
    runtime.start();
    await vi.waitFor(() => expect(controls.inspectRun(run.id).run.status).toBe("waiting_for_login"), 5_000);
    const url = origin + "/#/runs/" + run.id;
    await page.goto(url);
    await login();
    await page.getByRole("heading", { name: "Sign in to the portal" }).waitFor();
    expect(site.views).toBe(0);
    if (phone) await button("Open browser").tap();
    else await button("Open browser").click();
    await painted(page);
    expect(requested).toContain(origin + "/accessi/api/requests/" + run.id + "/open");
    expect(requested.some(url => url.includes("/api/browser-tasks/"))).toBe(false);
    return { page, button, site, log, url, problems };
  }

  async function painted(page: Page) {
    await expect.poll(() => page.getByLabel("Remote browser").evaluate(node => {
      const pixel = (node as HTMLCanvasElement).getContext("2d")!.getImageData(10, 10, 1, 1).data;
      return [...pixel.slice(0, 3)].map(n => Math.round(n / 255));
    })).toEqual([1, 0, 0]);
  }

  test("a phone can tap, scroll and type on a reviewed portal sign-in screen", async () => {
    const { page, button, site, problems } = await signInView(true);
    const canvas = page.getByLabel("Remote browser");
    await canvas.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await canvas.boundingBox())!;
    expect(width / height).toBeCloseTo(540 / 960, 2);
    await page.touchscreen.tap(x + width * 0.25, y + height * 0.75);
    await expect.poll(() => site.inputs.length).toBe(1);
    const tap = site.inputs[0] as { type: string; x: number; y: number };
    expect([tap.type, tap.x.toFixed(2), tap.y.toFixed(2)]).toEqual(["tap", "0.25", "0.75"]);
    await button("Scroll down").tap();
    await expect.poll(() => site.inputs[1]).toEqual({ type: "scroll", dy: 400 });
    await button("Scroll up").tap();
    await expect.poll(() => site.inputs[2]).toEqual({ type: "scroll", dy: -400 });
    await button("Show keyboard").tap();
    await page.keyboard.type("è 4€");
    await page.keyboard.press("Tab");
    await expect.poll(() => site.inputs.slice(3)).toEqual([
      ...[..."è 4€"].map(text => ({ type: "text", text })), { type: "key", key: "Tab" },
    ]);
    expect(await page.getByLabel("Remote keyboard").inputValue()).toBe("");
    await button("Close browser view").tap();
    await canvas.waitFor({ state: "hidden" });
    await expect.poll(() => site.show).toBeNull();
    expect(problems).toEqual([]);
  });

  test("desktop pointer motion, scrolling and taps stay in bounds and a replacement view closes the original", async () => {
    const { page, site, url, log, problems } = await signInView(false);
    const canvas = page.getByLabel("Remote browser");
    await canvas.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await canvas.boundingBox())!;
    await page.mouse.move(x + width / 2, y + height / 2);
    await expect.poll(() => site.inputs.some(i => i.type === "move")).toBe(true);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => site.inputs).toContainEqual({ type: "scroll", dy: 300 });
    await page.mouse.click(x + width / 2, y + height / 2);
    await page.mouse.click(x + width + 10, y + height / 2);
    await expect.poll(() => site.inputs.filter(i => i.type === "tap")).toHaveLength(1);
    const other = await page.context().newPage();
    await other.goto(url);
    await other.getByRole("button", { name: "Open browser" }).click();
    await painted(other);
    await page.getByText("The page was opened elsewhere.").waitFor();
    expect(site.views).toBe(2);
    expect(site.inputs.filter(i => i.type === "tap")).toHaveLength(1);
    await other.getByRole("button", { name: "Close browser view" }).click();
    await expect.poll(() => log.filter(line => line === "view stopped")).toHaveLength(2);
    await other.getByRole("button", { name: "Open browser" }).click();
    await painted(other);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => log.filter(line => line === "view stopped")).toHaveLength(3);
    await other.getByLabel("Remote browser").waitFor({ state: "hidden" });
    expect(problems).toEqual([]);
  });
});

describeLive("automation setup on the dashboard", () => {
  test.skipIf(missing.length > 0)("reviews a schedule, starts one preview and pauses the next revision for review", async () => {
    const { page, button, login, origin, controls, problems } = await dashboard();
    await page.goto(origin + "/#/automations/new");
    await login();
    await page.getByLabel("Name", { exact: true }).fill("Monthly system check");
    await page.getByLabel("Execution mode").selectOption("live");
    await page.getByLabel("When to run").selectOption("cron");
    await page.getByLabel("Cron expression").fill("0 10 5 * *");
    await button("Save and review").click();
    await button("Enable automation").waitFor();
    const id = new URL(page.url()).hash.split("/").at(-1)!;
    expect(controls.inspect(id).config).toMatchObject({
      enabled: false, handler: "heartbeat", mode: "live", revision: 1,
      trigger: { kind: "cron", expression: "0 10 5 * *", timezone: "Europe/Rome" },
      parameters: {},
    });
    await button("Enable automation").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("0 10 5 * *").waitFor();
    await dialog.getByRole("button", { name: "Enable automation" }).click();
    await button("Pause").waitFor();
    expect(controls.inspect(id).config.enabled).toBe(true);
    await button("Preview").click();
    await page.getByRole("link", { name: "Open run" }).waitFor();
    expect(controls.history(id)).toMatchObject([{ preview: true, revision: 1 }]);
    await button("Edit").click();
    await page.getByLabel("Cron expression").fill("0 11 5 * *");
    await button("Save and review").click();
    await button("Enable automation").waitFor();
    expect(controls.inspect(id).config).toMatchObject({
      enabled: false, revision: 2, trigger: { kind: "cron", expression: "0 11 5 * *" },
    });
    expect(problems).toEqual([]);
  });
});
