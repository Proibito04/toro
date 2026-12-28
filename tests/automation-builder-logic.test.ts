import { describe, expect, it } from "vitest";
import {
  available, blank, changeAction, complete, dependents, describeCondition, duplicateStep, explain, insertStep, moveStep, newStep,
  placeOf, related, removeStep, renameResult, shapeProblem, simpleCondition, sourcesOf, stepKey, uniqueName,
} from "../web/src/lib/automation/builder/definition.js";
import { readOperand, readValue, showOperand, showValue } from "../web/src/lib/automation/builder/fields.js";
import { jsonErrorAt, jsonProblem } from "../web/src/lib/automation/builder/json.js";
import { describeChange, describeStep, isOwner } from "../web/src/lib/automation/builder/labels.js";
import { diff, equal, merge } from "../web/src/lib/automation/builder/merge.js";
import { describeTrigger, readSchedule, writeSchedule } from "../web/src/lib/automation/builder/schedule.js";
import type { Action, Condition, Definition, Step } from "../web/src/lib/automation/builder/types.js";

const step = (id: string, extra: Partial<Step> = {}): Step => ({ id, action: "ai.compose", ...extra });
const plan = (...checklist: Step[]): Definition => ({ ...blank(), name: "Plan", checklist });
const ids = ({ checklist }: Definition) => checklist.map((item) => item.id);
const action = (id: string, inputs: string[] = [], extra: Partial<Action> = {}) =>
  ({ id, label: "Label " + id, category: id.split(".")[0], inputFields: inputs.map((name) => ({ name, type: "string", description: "" })), ...extra }) as Action;

describe("combining edits", () => {
  const base = plan(step("a", { title: "One" }), step("b", { title: "Two" }), step("c"));

  it("keeps edits to different fields and reports only real conflicts", () => {
    const mine = { ...base, name: "Mine", checklist: base.checklist.with(0, { ...base.checklist[0], title: "First", days: 3 }) };
    const theirs = { ...base, trigger: { kind: "cron" as const, expression: "0 9 * * 1" }, checklist: base.checklist.with(0, { ...base.checklist[0], title: "Uno", limit: 5 }) };
    const { definition, conflicts } = merge(base, mine, theirs, "mine");
    expect(definition).toMatchObject({ name: "Mine", trigger: { expression: "0 9 * * 1" }, checklist: [{ title: "First", days: 3, limit: 5 }, { title: "Two" }, {}] });
    expect(conflicts).toEqual([{ kind: "changed", area: "step", step: "a", field: "title", before: "First", after: "Uno" }]);
    expect(merge(base, mine, theirs, "theirs").definition.checklist[0].title).toBe("Uno");
  });

  it("combines added, removed and moved steps", () => {
    const mine = insertStep(base, step("mine"), 1);
    const theirs = removeStep(insertStep(moveStep(base, 2, 0), step("theirs")), 2);
    expect(ids(theirs)).toEqual(["c", "a", "theirs"]);
    const { definition, conflicts } = merge(base, mine, theirs, "mine");
    expect(ids(definition)).toEqual(["c", "a", "mine", "theirs"]);
    expect(conflicts).toEqual([]);
    // A step that one side deleted and the other edited is a question for the owner.
    const edited = { ...base, checklist: base.checklist.with(1, { ...base.checklist[1], title: "Changed" }) };
    const clash = merge(base, edited, theirs, "mine");
    expect(clash.conflicts).toMatchObject([{ kind: "removed", step: "b", field: "step" }]);
    expect(ids(clash.definition)).toContain("b");
    expect(ids(merge(base, edited, theirs, "theirs").definition)).not.toContain("b");
  });

  it("undoes one change and leaves every later edit alone", () => {
    const after = { ...base, name: "Assistant", checklist: [...base.checklist.with(1, { ...base.checklist[1], days: 9 }), step("extra")] };
    const later = moveStep({ ...after, trigger: { kind: "cron" as const, expression: "0 7 * * *" } }, 3, 0);
    const { definition, conflicts } = merge(after, later, base, "mine");
    expect(definition).toMatchObject({ name: "Plan", trigger: { expression: "0 7 * * *" } });
    expect(ids(definition)).toEqual(["a", "b", "c"]);
    expect(definition.checklist[1]).toEqual(base.checklist[1]);
    expect(conflicts).toEqual([]);
    expect(merge(after, { ...after, name: "Owner" }, base, "mine")).toMatchObject({ definition: { name: "Owner" }, conflicts: [{ field: "name" }] });
  });

  it("settles on the same result whoever saves first", () => {
    const edits = [
      { ...base, name: "x" }, moveStep(base, 0, 2), removeStep(base, 1), insertStep(base, step("n"), 0), insertStep(base, step("m"), 3),
      { ...base, policy: { ...base.policy, maxRetries: 1 } }, { ...base, checklist: base.checklist.with(2, { ...base.checklist[2], when: "a" }) },
    ];
    for (const mine of edits) {
      expect(merge(base, mine, base, "mine").definition).toEqual(mine);
      expect(merge(base, base, mine, "mine").definition).toEqual(mine);
      for (const theirs of edits) {
        const one = merge(base, mine, theirs, "mine");
        if (one.conflicts.length) continue;
        const other = merge(base, theirs, mine, "mine").definition;
        expect(new Set(ids(one.definition))).toEqual(new Set(ids(other)));
        expect(equal({ ...one.definition, checklist: [] }, { ...other, checklist: [] })).toBe(true);
      }
    }
  });

  it("describes differences in the words of the editor", () => {
    const next = moveStep({ ...base, trigger: { kind: "cron", expression: "30 7 * * 1-5", timezone: "Europe/Rome" }, checklist: base.checklist.with(1, { ...base.checklist[1], requireApproval: true }) }, 2, 0);
    const said = diff(base, next).map((change) => describeChange(change, (id) => next.checklist.find((item) => item.id === id), () => action("ai.compose")));
    expect(said).toEqual([
      { what: "When to run", before: "When you start it", after: "Every weekday at 07:30 (Europe/Rome)" },
      { what: "Moved step “Label ai.compose”" },
      { what: "“Two” · Approval", before: "Follow the approval rules", after: "Always ask me first" },
    ]);
    expect(diff(base, { ...base, description: undefined })).toEqual([]);
  });
});

describe("steps and references", () => {
  const chain = plan(
    step("read", { output: "emails" }), step("filter", { input: "{{emails}}", when: "emails.length > 0 and 'emails' == 'emails'" }),
    step("tell", { text: "{{emails[0].subject}} for {{ filter }} on {{steps.read.at}}", when: { and: [{ field: "emails", op: "not_empty" }, { not: "{{emails}} contains 'emails'" }] } }),
  );

  it("follows a renamed result everywhere and leaves quoted text alone", () => {
    const { checklist } = renameResult(chain, 0, "letters");
    expect(checklist[0].output).toBe("letters");
    expect(checklist[1]).toMatchObject({ input: "{{letters}}", when: "letters.length > 0 and 'emails' == 'emails'" });
    expect(checklist[2]).toMatchObject({
      text: "{{letters[0].subject}} for {{ filter }} on {{steps.read.at}}",
      when: { and: [{ field: "letters", op: "not_empty" }, { not: "{{letters}} contains 'emails'" }] },
    });
    expect(sourcesOf(checklist[2]).sort()).toEqual(["filter", "letters", "read"]);
    // Clearing the name falls back to the id of the step.
    expect(renameResult(chain, 0, "").checklist[1].input).toBe("{{read}}");
  });

  it("knows who needs a result and offers only what already ran", () => {
    expect(dependents(chain.checklist, 0)).toEqual([1, 2]);
    expect(dependents(chain.checklist, 2)).toEqual([]);
    const contact = action("whatsapp.resolve_contact", [], { outputDescription: "Resolved contact ({ jid, name, source })" });
    const sources = available({ ...plan(step("find", { action: contact.id }), step("later")), trigger: { kind: "mail" }, parameters: { city: "Rome" } }, 1, () => contact);
    expect(sources.map((source) => source.expression)).toEqual([
      "find", "find.jid", "find.name", "find.source", "trigger.from", "trigger.to", "trigger.subject", "trigger.body", "trigger.sentAt", "parameters.city",
    ]);
  });

  it("gives new, copied and repeated steps names that cannot clash", () => {
    const two = insertStep(chain, newStep(action("ai.compose"), chain.checklist));
    expect(newStep(action("ai.compose"), two.checklist).id).toBe("ai_compose_2");
    const copy = duplicateStep(chain, 0);
    expect(copy.checklist[1]).toMatchObject({ id: "read_2", output: "emails_2" });
    expect(ids(chain)).toEqual(["read", "filter", "tell"]);
    expect(uniqueName("trigger", [])).toBe("trigger_2");
    expect(uniqueName("9 lives!", [])).toBe("lives_");
    const repeated = [step("a"), step("a"), step("b")];
    expect(repeated.map((_, i) => stepKey(repeated, i))).toEqual(["a", "a#1", "b"]);
  });

  it("keeps only the inputs a different action knows", () => {
    const next = changeAction(step("s", { title: "T", text: "hi", days: 3, output: "o" }), action("telegram.send", ["text", "recipient"]));
    expect(next).toEqual({ id: "s", action: "telegram.send", title: "T", output: "o", text: "hi" });
  });

  it("fills in what a stored draft leaves out and explains what cannot be shown", () => {
    expect(complete({ checklist: [{ id: "a", action: "x" }, "text"], extra: 1 })).toMatchObject({ ...blank(), checklist: [{ id: "a", action: "x" }], extra: 1 });
    expect(shapeProblem({ trigger: { kind: "cron" }, checklist: [{ id: "a", action: "b" }] })).toBeUndefined();
    expect(shapeProblem([])).toContain("JSON object");
    expect(shapeProblem({ trigger: { kind: "manual" }, checklist: [{ id: "a", action: "b" }, { id: "c" }] })).toBe('Step 2 needs an "id" and an "action".');
    expect(shapeProblem({ trigger: { kind: "manual" }, checklist: [], policy: { requireApproval: "all" } })).toContain("requireApproval");
  });
});

describe("conditions", () => {
  it.each<[Condition, object]>([
    ["{{emails}} not_empty", { field: "emails", op: "not_empty" }],
    ["report.count >= 3", { field: "report.count", op: "gte", value: 3 }],
    ["{{ a.b }} == 'x y'", { field: "a.b", op: "equals", value: "x y" }],
    ["done", { field: "done", op: "truthy" }],
    [{ field: "{{a}}", op: "changed" }, { field: "a", op: "changed" }],
  ])("shows %j in the form", (when, expected) => expect(simpleCondition(when)).toEqual(expected));

  it.each(["a > 1 and b < 2", "not a", "a in b", ""])("leaves %j as an expression", (when) => expect(simpleCondition(when)).toBeUndefined());

  it("reads naturally", () => {
    expect(describeCondition({ or: [{ field: "a", op: "empty" }, { not: { field: "b", op: "equals", value: 2 } }] })).toBe("a is empty or not (b is 2)");
  });
});

describe("schedules", () => {
  it.each([
    ["0 18 * * 5", "Every Friday at 18:00 (Europe/Rome)"], ["30 7 * * MON-FRI", "Every weekday at 07:30 (Europe/Rome)"],
    ["5 * * * *", "Every hour at minute 05"], ["0 9 31 * *", "On day 31 of every month at 09:00 (Europe/Rome)"],
    ["0 8 * * 0,6", "Every Sunday and Saturday at 08:00 (Europe/Rome)"], ["*/5 9-17 * * *", "Custom schedule */5 9-17 * * * (Europe/Rome)"],
  ])("describes %s", (expression, text) => {
    expect(describeTrigger({ kind: "cron", expression })).toBe(text);
    const read = readSchedule(expression);
    // What the form shows is what it would write.
    if (read.every !== "custom") expect(readSchedule(writeSchedule(read))).toEqual(read);
  });

  it("does not mistake an unusual expression for a simple one", () => {
    for (const expression of ["0 9 1 * 1", "0 9 * 6 *", "0 9 * * 5-1", "0 9 * * 8", "61 9 * * *", "0 0 9 * * *", "@daily", ""]) {
      expect(readSchedule(expression).every).toBe("custom");
    }
  });
});

describe("typed values", () => {
  it("reads text back as the type an input expects", () => {
    expect(readValue("number", " 7 ")).toEqual({ value: 7 });
    expect(readValue("number", "{{parameters.days}}")).toEqual({ value: "{{parameters.days}}" });
    expect(readValue("number", "seven")).toEqual({ error: "Enter a number." });
    expect(readValue("array", "one\n\n two ")).toEqual({ value: ["one", "two"] });
    expect(readValue("array", "[1")).toHaveProperty("error");
    expect(readValue("object", '{"a":1}')).toEqual({ value: { a: 1 } });
    expect(readValue("any", "42")).toEqual({ value: "42" });
    expect(readValue("string", "  ")).toEqual({ value: undefined });
    for (const value of [["a", "b"], { a: [1] }, "text"]) expect(readValue(typeof value === "string" ? "string" : "any", showValue(value))).toEqual({ value: Array.isArray(value) ? "a\nb" : value });
  });

  it("tells the number 3 from the text “3” in a comparison", () => {
    for (const value of [3, "3", true, "true", "plain", ""]) expect(readOperand(showOperand(value))).toBe(value);
  });
});

describe("where JSON breaks", () => {
  const sample = JSON.stringify({ name: "Plan \"x\" \\ é", n: [-1.5e3, 0, true, null, {}, []], checklist: [{ id: "a", when: { and: [] } }] }, null, 2);

  it("agrees with JSON.parse on every damaged version of a document", () => {
    const parses = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };
    expect(jsonErrorAt(sample)).toBeUndefined();
    let broken = 0;
    for (let i = 0; i < sample.length; i++) {
      for (const text of [sample.slice(0, i), sample.slice(0, i) + sample.slice(i + 1), sample.slice(0, i) + "," + sample.slice(i), sample.slice(0, i) + "0" + sample.slice(i)]) {
        const at = jsonErrorAt(text);
        expect(at === undefined, text).toBe(parses(text));
        if (at !== undefined) broken++;
      }
    }
    expect(broken).toBeGreaterThan(300);
  });

  it("points at the character that does not fit", () => {
    expect(jsonProblem('{\n  "a": 1,\n}')).toBe("This is not valid JSON. Check line 3, column 1.");
    expect(jsonProblem('{"a": 1 "b": 2}')).toBe("This is not valid JSON. Check line 1, column 9.");
    expect(jsonProblem("")).toBe("This is not valid JSON. Check line 1, column 1.");
    expect(jsonProblem("[".repeat(200_000))).toBe("This is not valid JSON.");
  });
});

describe("readable problems", () => {
  const steps = [step("find", { action: "whatsapp.resolve_contact", title: "Find Anna", output: "contact" }), step("send", { action: "whatsapp.send", jid: "{{contact.jid}}" }), step("late", { output: "late" })];
  const say = (issue: { code: string; path?: string; message?: string } & object) => {
    const { text, hint } = explain({ severity: "error", message: "", ...issue }, steps, (id) => action(id));
    return [text, hint].filter(Boolean).join(" ");
  };

  it.each([
    [{ code: "missing_required_field", path: "checklist[0].query" }, "Contact is required."],
    [{ code: "invalid_step_input", path: "checklist[1].jid", message: "String must contain at least 1 character(s)" },
      "WhatsApp ID cannot be empty. Its value comes from step 01 “Find Anna”. Check that step too."],
    [{ code: "invalid_step_input", path: "send.days", stepId: "send", message: 'Step "send" (email.read) invalid input at "days": Number must be less than or equal to 365' }, "Days must be at most 365."],
    [{ code: "schema_invalid", path: "checklist.2.maxRetries", message: "checklist.2.maxRetries: Expected number, received string" }, "Max retries must be a number."],
    [{ code: "schema_invalid", path: "checklist.2.onError", message: "checklist.2.onError: Invalid enum value. Expected 'inherit' | 'fail', received 'panic'" }, "On error cannot be “panic”. Use inherit or fail."],
    [{ code: "schema_invalid", path: "trigger.filter.value", message: "trigger.filter.value: String must contain at least 1 character(s)" }, "The text to match cannot be empty."],
    [{ code: "forward_reference", stepId: "send", relatedStepId: "late" }, "This step uses the result of step 03 “Label ai.compose”, which runs later. Move that step above this one, or choose an earlier result."],
    [{ code: "anything_new", message: "A sentence written for people." }, "A sentence written for people."],
  ])("explains %j", (issue, text) => expect(say(issue)).toBe(text));

  it("finds the step after it moved since the last check", () => {
    const issue = { code: "x", severity: "error" as const, message: "", stepId: "send", stepIndex: 0, relatedStepId: "late", relatedStepIndex: 1 };
    expect(placeOf(issue, steps)).toMatchObject({ area: "step", step: 1 });
    expect(related(issue, steps)).toBe(2);
    expect(placeOf({ ...issue, stepId: "gone", stepIndex: undefined }, steps).area).toBe("general");
    expect(placeOf({ code: "mail_not_listening", severity: "error", message: "", path: "trigger.account" }, steps)).toMatchObject({ area: "trigger", field: "account" });
  });

  it("calls only the Telegram owner “me”", () => {
    expect([isOwner("telegram", " Owner "), isOwner("telegram", "me"), isOwner("telegram", "Anna"), isOwner("whatsapp", "owner")]).toEqual([true, true, false, false]);
    expect(describeStep(step("s", { action: "telegram.send", recipient: "owner" }), action("telegram.send"))).toEqual(["to me"]);
    expect(describeStep(step("s", { action: "message.send", channel: "whatsapp", recipient: "owner" }), action("message.send", [], { category: "telegram" }))).toEqual(["owner"]);
  });
});
