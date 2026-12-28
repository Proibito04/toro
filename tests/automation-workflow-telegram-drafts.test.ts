import { describe, expect, it, test, vi } from "vitest";
import { assistantEdit, EXAMPLES, example, OWNER, WEB, workflowBot, type WorkflowBot } from "./automation-workflow-telegram-harness.js";

const briefing = {
  name: "Calendar briefing", trigger: { kind: "cron", expression: "0 18 * * 5", timezone: "Europe/Rome" },
  checklist: [
    { id: "read", action: "calendar.read", days: 1, output: "events" },
    { id: "brief", action: "ai.compose", instruction: "Summarize my day", input: "{{events}}", output: "summary" },
    { id: "notify", action: "telegram.send", text: "{{summary}}" },
  ],
};
/** The assistant's first answer, which creates that workflow. */
const { checklist: steps, ...settings } = briefing;
const created = assistantEdit("I prepared a draft.", settings, steps.map(({ id, ...step }) => [id, step]), "Created the workflow");
const monday = { trigger: { expression: "0 8 * * 1" } };

const draftOf = (t: WorkflowBot) => t.studio.list()[0]!;
/** The same change the web editor makes. */
const editOnWeb = (t: WorkflowBot, change: (definition: any) => void) => {
  const { id, revision, definition } = draftOf(t);
  change(definition);
  return t.studio.save({ id, revision, definition });
};
const describeInChat = async (t: WorkflowBot) => {
  t.ai.mockResolvedValueOnce(created);
  await t.say("/automations new Every Friday at 18:00, tell me about my day");
  return t.sees("I prepared a draft.");
};

describe("workflow drafts in a Telegram chat", () => {
  it("creates and edits a draft, and an undo keeps what was edited later in the web app", async () => {
    const t = await workflowBot();
    const card = await describeInChat(t);
    expect(card.text).toContain("Calendar briefing");
    expect(card.text).toContain("Every Friday at 18:00 (Europe/Rome)");
    expect(card.text).toContain("Nothing runs until you review and approve it.");
    expect(card.text).toContain("AI compose · Summarize my day");
    expect(card.buttons).toContainEqual({ text: "🌐 Open the web editor", url: `${WEB}/#/automations/${draftOf(t).id}` });
    expect(draftOf(t)).toMatchObject({ revision: 1, automationId: null, definition: briefing, conversation: [
      { role: "user", text: "Every Friday at 18:00, tell me about my day" },
      { role: "assistant", text: "I prepared a draft.\n\nChanges: Created the workflow" },
    ] });
    expect(t.store.list()).toEqual([]);

    // The chat is still open: the next message is about the same draft
    t.ai.mockResolvedValueOnce(assistantEdit("Moved to Monday.", monday));
    await t.say("On Monday at 8 instead");
    const edited = await t.sees("Moved to Monday.");
    expect(edited.text).toContain("When: Every Friday at 18:00 (Europe/Rome), one catch-up run after downtime → Every Monday at 08:00 (Europe/Rome)");
    expect(JSON.parse(t.ai.mock.calls[1]![0].userPrompt)).toMatchObject({ definition: briefing, message: "On Monday at 8 instead", conversation: [{}, {}] });
    expect(draftOf(t).conversation).toHaveLength(4);
    expect(t.brain).not.toHaveBeenCalled();

    editOnWeb(t, (definition) => { definition.name = "Briefing"; definition.checklist[1].instruction = "Be brief"; });
    const undo = await t.tap("↩️ Undo");
    expect(t.toast()).toBe("↩️ Undone");
    expect(draftOf(t).definition).toEqual({ ...briefing, name: "Briefing", checklist: [
      briefing.checklist[0], { ...briefing.checklist[1], instruction: "Be brief" }, briefing.checklist[2],
    ] });
    expect(t.message(edited.id)!.text).toContain("Edits made after it are still there");
    const { revision } = draftOf(t);
    await t.press(undo);
    expect(t.toast()).toContain("already used");
    expect(draftOf(t).revision).toBe(revision);

    // An undo is a change like any other
    await t.tap("↩️ Undo");
    expect(draftOf(t).definition.trigger).toEqual({ ...briefing.trigger, ...monday.trigger });
  });

  it("asks before it changes a draft that was edited while the assistant was answering", async () => {
    const t = await workflowBot();
    await describeInChat(t);
    const propose = async (answer: object) => {
      const thinking = Promise.withResolvers<unknown>();
      t.ai.mockReturnValueOnce(thinking.promise);
      await t.say("On Monday, and in detail");
      const status = await t.sees("Working on it");
      await t.until(() => expect(t.ai).toHaveBeenCalled());
      editOnWeb(t, (definition) => {
        definition.description = "Edited on the web";
        definition.checklist[1].instruction = "Two lines";
      });
      const before = draftOf(t);
      t.ai.mockClear();
      thinking.resolve(answer);
      await t.until(() => expect(t.message(status.id)!.text).toContain("changed in the meantime"));
      expect(draftOf(t)).toEqual(before);
      return { before, text: t.message(status.id)!.text };
    };
    t.ai.mockClear();
    const answer = assistantEdit("Monday, with details.", monday, [["brief", { instruction: "In detail" }]]);
    const kept = await propose(answer);
    expect(kept.text).toContain("nothing was applied yet");
    expect(kept.text).toContain("Changed step 2, “AI compose”, instruction: Two lines → In detail");
    expect(kept.text).toContain("You also changed: ai.compose: instruction. Applying replaces your version there.");
    const apply = t.button("✅ Apply");
    await t.tap("Keep mine");
    expect(draftOf(t)).toEqual(kept.before);
    await t.press(apply);
    expect(t.toast()).toContain("already used");
    expect(draftOf(t)).toEqual(kept.before);

    const { before } = await propose(answer);
    await t.tap("✅ Apply");
    expect(draftOf(t)).toMatchObject({ revision: before.revision + 1, definition: {
      description: "Edited on the web", trigger: { expression: "0 8 * * 1" }, checklist: [{}, { instruction: "In detail" }, {}],
    } });
    expect(draftOf(t).conversation.at(-1)!.text).toContain("Monday, with details.");
  });

  it("asks again when the draft changes between a proposal and its approval", async () => {
    const t = await workflowBot();
    await describeInChat(t);
    const thinking = Promise.withResolvers<unknown>();
    t.ai.mockClear();
    t.ai.mockReturnValueOnce(thinking.promise);
    await t.say("On Monday");
    await t.until(() => expect(t.ai).toHaveBeenCalled());
    editOnWeb(t, (definition) => { definition.name = "First edit"; });
    thinking.resolve(assistantEdit("Monday.", monday));
    await t.sees("changed in the meantime");
    editOnWeb(t, (definition) => { definition.trigger.expression = "0 9 * * 2"; });
    await t.tap("✅ Apply");
    expect((await t.sees("changed in the meantime")).text).toContain("You also changed: trigger: expression");
    expect(draftOf(t).definition).toMatchObject({ name: "First edit", trigger: { expression: "0 9 * * 2" } });
    await t.tap("✅ Apply");
    expect(draftOf(t).definition).toMatchObject({ name: "First edit", trigger: { expression: "0 8 * * 1" } });
  });

  it("answers several messages in order, each from the result of the one before", async () => {
    const t = await workflowBot();
    await describeInChat(t);
    const slow = Promise.withResolvers<unknown>();
    t.ai.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(assistantEdit("Renamed.", { name: "Second" }));
    await t.say("On Monday");
    await t.say("Rename it");
    slow.resolve(assistantEdit("Moved.", monday));
    await t.sees("Renamed.");
    expect(draftOf(t).definition).toMatchObject({ name: "Second", trigger: { expression: "0 8 * * 1" } });
    expect(draftOf(t).conversation).toHaveLength(6);
    expect(t.chat()).not.toContain("changed in the meantime");
  });

  it("says when the assistant fails, and leaves the draft as it was", async () => {
    const t = await workflowBot();
    await describeInChat(t);
    const before = draftOf(t);
    t.ai.mockRejectedValueOnce(new Error("private provider detail"));
    await t.say("On Monday");
    expect((await t.sees("could not produce a safe edit")).text).not.toContain("private provider detail");
    // Steps and settings that could carry a command are refused by the studio
    t.ai.mockResolvedValueOnce(assistantEdit("Done", { parameters: { shellCommand: "x" } }));
    await t.say("Run a script");
    await t.until(() => expect(t.telegram.messages.filter(({ text }) => text.includes("could not produce a safe edit"))).toHaveLength(2));
    expect(draftOf(t)).toEqual(before);
    expect(t.chat()).not.toContain("Working on it");
  });

  it("closes the chat on request, after half an hour, or when another question takes its place", async () => {
    const t = await workflowBot();
    const general = async (text: string) => {
      t.brain.mockClear();
      await t.say(text);
      await t.until(() => expect(t.brain).toHaveBeenCalledOnce());
      expect(t.brain.mock.calls[0]![0].text).toContain(text);
    };
    await describeInChat(t);
    t.ai.mockClear();
    await t.tap("✖️ Close chat");
    expect(t.toast()).toBe("Chat closed");
    await general("What is the weather like?");

    vi.useFakeTimers({ toFake: ["Date"] });
    await t.tap("💬 Change it in chat");
    expect(t.last().text).toContain("Write what to change");
    vi.setSystemTime(Date.now() + 31 * 60_000);
    await general("An hour later");

    await t.say("/automations drafts");
    await t.tap("Calendar briefing");
    await t.tap("💬 Change it in chat");
    await t.say("/automations create");
    await general("Not about the draft");
    expect(t.ai).not.toHaveBeenCalled();
  });
});

describe("workflow JSON in Telegram", () => {
  test.each(EXAMPLES)("imports, reviews and enables %s", async (name) => {
    const t = await workflowBot();
    const json = example(name);
    if (name.length % 2) await t.say(`/automations create ${json}`);
    else {
      await t.say("/automations new");
      await t.tap("{ } Import JSON");
      await t.upload(`${name}.json`, json);
    }
    await t.sees("Imported as a draft.");
    expect(draftOf(t).definition).toEqual(JSON.parse(json));
    expect(t.last().text).toContain("Imported as a draft.");
    expect(t.last().text).not.toContain("Still to fix");

    await t.tap("🔎 Simulate and review");
    const review = await t.sees("Approving publishes exactly this");
    expect(t.store.list()).toEqual([]);
    expect(t.labels(review)).toContain("✅ Approve and enable");
    await t.tap("✅ Approve and enable");
    await t.sees("is active");
    expect(t.store.list()).toMatchObject([{ name: JSON.parse(json).name, handler: "workflow", mode: "live", enabled: true, revision: 1 }]);
    expect(t.studio.list()).toEqual([]);
    expect(t.ai).not.toHaveBeenCalled();
  });

  it("shows everything the owner approves", async () => {
    const t = await workflowBot();
    const read = async (name: string) => {
      const from = t.telegram.messages.length;
      await t.say(`/automations create ${example(name)}`);
      await t.sees("Imported as a draft.");
      await t.tap("🔎 Simulate and review");
      await t.until(() => expect(t.button("✅ Approve and enable").message).toBe(t.last().id));
      return t.telegram.messages.slice(from + 1).map(({ text }) => text).join("\n");
    };
    const weekly = await read("weekly-summary");
    for (const text of [
      "Every Friday at 18:00 (Europe/Rome)", "Next: ", "only simulated: nothing was sent or changed", "Exclude newsletters and automated messages.",
      "Telegram: you, without asking", "Account: personal", "Data: email", "Never: no step needs it.", "When a step fails: asks you",
    ]) expect(weekly).toContain(text);
    expect(weekly.match(/Next: /g)).toHaveLength(3);
    expect(weekly.split("AI decides")[1]).toMatch(/2\. .*\n.*3\. .*\n.*4\. /);

    const deliver = await read("deliver-document");
    expect(deliver).toMatch(/3\. .*\n.*✋ asks you every time/);
    expect(deliver).toMatch(/WhatsApp: .*✋ asks you every time/);
    expect(deliver).toContain("contact: Sam Example");
    expect(deliver.split("Asks for your approval")[1]).toMatch(/^\n+• 3\. /);
    expect(await read("retrieve-document")).toMatch(/Account: MEMBER-01\n.*Site: records/);
    expect(await read("attachment-archive")).toContain("New email in personal where");
  });

  it("turns a checklist in plain words into steps, and tells which line it cannot do", async () => {
    const t = await workflowBot({ services: { aiProvider: undefined } });
    await t.say("/automations new");
    await t.tap("{ } Import JSON");
    expect(t.telegram.messages.at(-2)!.text).toContain("A checklist in plain words works too");
    await t.say(JSON.stringify({ name: "Plain", checklist: ["Read calendar events for today", "Send a message to me on Telegram"] }));
    const card = await t.sees(/Imported as a draft|Nothing was saved/);
    expect(card.text).toContain("Imported as a draft");
    expect(draftOf(t).definition).toMatchObject({ name: "Plain", trigger: { kind: "manual" }, checklist: [{ action: "calendar.read" }, { action: expect.stringMatching(/send/) }] });

    await t.say(`/automations create ${JSON.stringify({ checklist: ["Read calendar events for today", "Launch a rocket"] })}`);
    expect((await t.sees("Nothing was saved.")).text).toContain("Instruction 2 could not be mapped");
    expect(t.studio.list()).toHaveLength(1);
  });

  it("replaces the definition of a draft, keeps its review when nothing changed, and can undo it", async () => {
    const t = await workflowBot();
    await t.say(`/automations create ${JSON.stringify(briefing)}`);
    await t.sees("Imported as a draft.");
    await t.tap("🔎 Simulate and review");
    await t.sees("Approving publishes exactly this");
    const approve = t.button("✅ Approve and enable");

    await t.tap("‹ Draft");
    await t.tap("{ } JSON");
    const shown = t.telegram.messages.at(-2)!;
    expect(shown.text).toContain(JSON.stringify(briefing, null, 2));
    await t.say(JSON.stringify(briefing));
    await t.sees("The JSON is in the draft.");
    expect(draftOf(t).revision).toBe(1);

    await t.tap("{ } JSON");
    await t.say("this is not for the draft");
    await t.until(() => expect(t.brain).toHaveBeenCalledOnce());
    await t.tap("{ } JSON");
    await t.say("{ \"name\": ");
    expect(t.last().text).toContain("That is not valid JSON");
    await t.say(`\`\`\`json\n${JSON.stringify({ ...briefing, name: "Renamed" }, null, 2)}\n\`\`\``);
    expect((await t.sees("Name: Calendar briefing → Renamed")).text).toContain("The JSON is in the draft.");
    expect(draftOf(t)).toMatchObject({ revision: 2, definition: { name: "Renamed" } });
    await t.press(approve);
    await t.sees("Nothing was published");
    expect(t.store.list()).toEqual([]);
    await t.press(t.button("↩️ Undo"));
    expect(draftOf(t).definition).toEqual(briefing);
  });

  it("refuses unsafe, foreign and oversized JSON, and leaves other files to the assistant", async () => {
    const t = await workflowBot();
    await t.say(`/automations create ${JSON.stringify({ ...briefing, parameters: { apiToken: "abc" } })}`);
    await t.sees("Nothing was saved.");
    await t.tap("{ } Try again");
    await t.say(JSON.stringify({ name: "Beat", handler: "heartbeat", version: 1, trigger: { kind: "manual" }, parameters: {} }));
    expect(t.last().text).toContain("another kind of automation");
    await t.upload("big.json", "{}", { size: 10_000_000 });
    expect(t.last().text).toMatch(/up to \d+ KiB/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    await t.upload("photo.png", "png", { mimeType: "image/png" });
    expect(t.last().text).toContain("Attachments are not enabled");
    expect(t.studio.list()).toEqual([]);

    // The question is still open after a mistake
    await t.upload("flow.json", `\uFEFF${JSON.stringify(briefing)}`, { mimeType: "application/octet-stream" });
    await t.sees("Imported as a draft.");
    expect(draftOf(t).definition).toEqual(briefing);
    await t.upload("flow.json", JSON.stringify(briefing));
    expect(t.last().text).toContain("Attachments are not enabled");
    expect(t.studio.list()).toHaveLength(1);
  });

  it("sends a definition that is too long for a message as a file", async () => {
    const t = await workflowBot();
    const long = { ...briefing, checklist: briefing.checklist.map((step) => step.id === "brief" ? { ...step, instruction: "Detail. ".repeat(600) } : step) };
    t.studio.save({ definition: long });
    await t.say("/automations drafts");
    await t.tap("Calendar briefing");
    await t.tap("{ } JSON");
    const { file } = t.telegram.messages.at(-3)!;
    expect(file!.name).toBe("Calendar-briefing.json");
    expect(JSON.parse(file!.content.toString())).toEqual(long);
    expect(t.telegram.messages.at(-2)!.text).toContain("in the file above");
  });
});

describe("review and publication in Telegram", () => {
  const review = async (t: WorkflowBot, definition: object = briefing) => {
    t.studio.save({ definition });
    await t.say("/automations drafts");
    await t.tap(String((definition as typeof briefing).name));
    await t.tap("🔎 Simulate and review");
    return t.sees(/Approving publishes exactly this|cannot be enabled yet|too long to review/);
  };

  it("does not offer approval while something is missing", async () => {
    const t = await workflowBot();
    const card = await review(t, { ...briefing, checklist: [{ id: "notify", action: "telegram.send" }] });
    expect(card.text).toContain("Fix this first");
    expect(t.labels(card)).not.toContain("✅ Approve and enable");
  });

  it("publishes once when the button is pressed twice", async () => {
    const t = await workflowBot();
    await review(t);
    const approve = t.button("✅ Approve and enable");
    const publish = vi.spyOn(t.studio, "publish");
    await Promise.all([t.press(approve), t.press(approve)]);
    const done = await t.sees("is active");
    expect(done.text).toMatch(/Next run: .* 18:00/);
    await t.press(approve);
    expect(publish.mock.calls.length).toBeLessThanOrEqual(2);
    expect(t.store.list()).toHaveLength(1);
    expect(t.telegram.messages.filter(({ text }) => text.includes("is active"))).toHaveLength(1);
    expect(t.message(approve.message)!.buttons).toEqual([]);
  });

  it.each(["edited", "simulated again", "published", "discarded"])("refuses an approval after the draft was %s on another device", async (change) => {
    const t = await workflowBot();
    await review(t);
    const { id, revision } = draftOf(t);
    if (change === "edited") editOnWeb(t, (definition) => { definition.checklist[2].text = "Changed"; });
    else if (change === "discarded") t.studio.discard(id, { revision });
    else {
      const { reviewId } = await t.studio.simulate(id, { revision });
      if (change === "published") await t.studio.publish(id, { revision, reviewId });
    }
    const saved = t.store.list();
    await t.tap("✅ Approve and enable");
    await t.sees("Nothing was published");
    expect(t.store.list()).toEqual(saved);
    expect(t.chat()).not.toContain("is active");
  });

  it("says so when a workflow is too long to be read in a chat", async () => {
    const t = await workflowBot();
    const checklist = Array.from({ length: 30 }, (_, index) => ({
      id: `step_${index}`, action: "ai.compose", instruction: "Explain it in detail. ".repeat(60), output: `text_${index}`,
    }));
    const card = await review(t, { ...briefing, checklist });
    expect(card.text).toContain("too long to review in a chat");
    expect(card.buttons).toContainEqual({ text: "🌐 Open the web editor", url: `${WEB}/#/automations/${draftOf(t).id}` });
    expect(t.telegram.messages.flatMap(t.labels)).not.toContain("✅ Approve and enable");
  });

  it("puts the approval only after the whole review, over several messages", async () => {
    const t = await workflowBot();
    const instructions = [1, 2, 3].map((n) => `Start ${n}. ${"Explain. ".repeat(250)}End ${n}.`);
    const checklist = instructions.map((instruction, index) => ({ id: `step_${index}`, action: "ai.compose", instruction, output: `text_${index}` }));
    const card = await review(t, { ...briefing, checklist });
    const pages = t.telegram.messages.slice(t.telegram.messages.findIndex(({ text }) => text.startsWith("🔎")));
    expect(pages.length).toBeGreaterThan(2);
    const all = pages.map(({ text }) => text).join("");
    for (const n of [1, 2, 3]) expect(all).toContain(`End ${n}.`);
    expect(all.match(/Explain\./g)).toHaveLength(750);
    expect(card).toBe(pages.at(-1));
    for (const page of pages.slice(0, -1)) expect(page.buttons).toEqual([]);
    for (const page of pages) expect(page.text.length).toBeLessThanOrEqual(4096);
  });
});

describe("published workflows in Telegram", () => {
  const live = async (t: WorkflowBot) => {
    const config = await t.publish(briefing.checklist, { name: briefing.name, trigger: briefing.trigger });
    await t.say("/automations");
    await t.tap("Calendar briefing");
    return config;
  };

  it("edits one as a draft while the active revision keeps running, and brings an older one back", async () => {
    const t = await workflowBot();
    const { id } = await live(t);
    await t.tap("Edit");
    expect(draftOf(t)).toMatchObject({ automationId: id, baseRevision: 1 });
    expect(t.last().text).toContain("The saved workflow (revision 1) keeps running until you approve this one.");
    // The button opens the draft that is already there
    await t.say("/automations");
    await t.tap("Calendar briefing");
    await t.tap("Edit");
    expect(t.studio.list()).toHaveLength(1);

    t.ai.mockResolvedValueOnce(assistantEdit("Renamed.", { name: "Evening briefing" }));
    await t.tap("💬 Change it in chat");
    await t.say("Rename it");
    await t.sees("Renamed.");
    expect(t.store.get(id)).toMatchObject({ name: "Calendar briefing", revision: 1, enabled: true });
    await t.tap("🔎 Simulate and review");
    const review = await t.sees("Approving publishes exactly this");
    expect(review.text).toContain("Name: Calendar briefing → Evening briefing");
    expect(review.text).toContain("This replaces revision 1, which stays in place until you approve.");
    await t.tap("✅ Approve and enable");
    await t.sees("Evening briefing is active");
    expect(t.store.get(id)).toMatchObject({ name: "Evening briefing", revision: 2, enabled: true });

    await t.tap("🔁 Open");
    await t.tap("Versions");
    expect(t.last().text).toMatch(/Revision 2 · current[^]*Revision 1/);
    await t.tap("↩️ Bring back revision 1");
    expect(t.last().text).toContain("Name: Evening briefing → Calendar briefing");
    expect(draftOf(t)).toMatchObject({ automationId: id, baseRevision: 2, definition: { name: "Calendar briefing" } });
    expect(t.store.get(id)).toMatchObject({ name: "Evening briefing", revision: 2 });
  });

  it("moves a draft onto the revision that another device published", async () => {
    const t = await workflowBot();
    const { id } = await live(t);
    await t.tap("Edit");
    editOnWeb(t, (definition) => { definition.name = "Mine"; definition.checklist[1].instruction = "My words"; });
    const other = t.studio.save({ automationId: id, definition: { ...t.studio.versions(id)[0]!.definition, name: "Theirs", trigger: { ...briefing.trigger, expression: "0 7 * * *" } } });
    const { reviewId } = await t.studio.simulate(other.id, { revision: other.revision });
    await t.studio.publish(other.id, { revision: other.revision, reviewId });

    await t.say("/automations drafts");
    await t.tap("Mine");
    expect(t.last().text).toContain("now at revision 2");
    expect(t.labels(t.last())).not.toContain("🔎 Simulate and review");
    await t.tap("⤴️ Move onto revision 2");
    expect(t.last().text).toContain("Both had changed: name. The draft keeps your version there.");
    expect(t.studio.list()).toHaveLength(1);
    expect(draftOf(t)).toMatchObject({ baseRevision: 2, definition: {
      name: "Mine", trigger: { expression: "0 7 * * *" }, checklist: [{}, { instruction: "My words" }, {}],
    } });
    expect(t.labels(t.last())).toContain("🔎 Simulate and review");
  });

  it("discards a draft only after a confirmation for its current version", async () => {
    const t = await workflowBot();
    await live(t);
    await t.tap("Edit");
    await t.tap("🗑 Discard");
    expect(t.last().text).toContain("The saved workflow stays as it is.");
    const confirm = t.button("🗑 Discard");
    editOnWeb(t, (definition) => { definition.name = "Still needed"; });
    await t.press(confirm);
    expect(t.toast()).toContain("The draft changed");
    expect(draftOf(t).definition.name).toBe("Still needed");
    await t.tap("🗑 Discard");
    await t.tap("🗑 Discard");
    expect(t.studio.list()).toEqual([]);
    expect(t.last().text).toContain("No draft yet.");
    expect(t.store.list()).toHaveLength(1);
  });
});

describe("who can use workflow drafts", () => {
  it("ignores everybody except the owner's private chat", async () => {
    const t = await workflowBot();
    t.studio.save({ definition: briefing });
    const { id, revision } = draftOf(t);
    const { reviewId } = await t.studio.simulate(id, { revision });
    const saved = t.studio.list();
    const buttons = ["l", "n", "nc", "nj", `o:${id}`, `c:${id}`, `j:${id}`, `r:${id}:1`, `ok:${id}:1:${reviewId}`, `xx:${id}:1`];
    const group = { id: -100123, type: "supergroup", title: "Family" };
    for (const button of buttons) await t.press({ data: `wf:${button}`, message: 500 }, 7);
    for (const text of ["/automations new Something", "/automations drafts", `/automations create ${JSON.stringify(briefing)}`]) {
      await t.say(text, 7);
      await t.say(text, OWNER, { chat: group });
    }
    await t.upload("flow.json", JSON.stringify(briefing), { who: 7 });
    expect(t.studio.list()).toEqual(saved);
    expect(t.store.list()).toEqual([]);
    expect(t.ai).not.toHaveBeenCalled();
    expect(t.chat()).not.toContain("Calendar briefing");
  });

  it("needs the owner to be named in the configuration", async () => {
    const t = await workflowBot({ owner: "" });
    t.studio.save({ definition: briefing });
    await t.say("/automations new Something");
    expect(t.last().text).toContain("TELEGRAM_OWNER_CHAT_ID");
    await t.press({ data: `wf:o:${draftOf(t).id}`, message: 500 });
    expect(t.toast()).toBe("Not available");
    expect(t.chat()).not.toContain("Calendar briefing");
    expect(t.ai).not.toHaveBeenCalled();
  });

  it("shows hidden characters in names that could mislead", async () => {
    const t = await workflowBot();
    t.studio.save({ definition: { ...briefing, name: "Report\u202Egnp.exe <b>" } });
    await t.say("/automations drafts");
    expect(t.last().text).toContain("Report⟦U+202E⟧gnp.exe <b>");
  });
});
