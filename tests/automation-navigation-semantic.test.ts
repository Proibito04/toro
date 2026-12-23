import { expect, it } from "vitest";
import { localPlanner, localReviewer } from "../src/automations/navigation/semantic.js";
import { wordPlanner } from "../src/automations/tasks/planner.js";
import type { PlannerInput, ReviewInput } from "../src/automations/tasks/types.js";

const signal = new AbortController().signal;
it("ranks an unseen menu label independently of order and abstains on competing destinations", async () => {
  const input: PlannerInput = {
    objective: "case_form",
    description: "",
    done: [],
    inputs: [],
    controls: ["Tariffe", "Segnalare il problema riscontrato", "Profilo"].map((name, i) => ({
      name,
      role: "link",
      ref: String(i),
      required: false,
    })),
  };
  expect(await wordPlanner.next(input, signal)).toEqual({ action: "stuck" });
  expect(await localPlanner.next(input, signal)).toEqual({ action: "click", ref: "1" });
  input.controls.reverse();
  expect(await localPlanner.next(input, signal)).toEqual({ action: "click", ref: "1" });
  input.controls.push({ ...input.controls[1], ref: "3" });
  expect(await localPlanner.next(input, signal)).toEqual({ action: "stuck" });
  input.controls = [{ ...input.controls[1], name: "Paga e segnala un problema" }];
  expect(await localPlanner.next(input, signal)).toEqual({ action: "stuck" });
});

function draft(description: string): ReviewInput {
  const customer = "opaque";
  return {
    checkpoint: "understood",
    rules: "1",
    confirmed: { customer, description, amountBasis: "total", amountCents: 56000 },
    proposed: {
      customer,
      description,
      lines: [
        { label: description, cents: 55500 },
        { label: "Bollo", cents: 500 },
      ],
      totalCents: 56000,
    },
  };
}
it("checks redacted service, amount basis, opaque recipient, arithmetic and preview independently", async () => {
  const review = async (input: ReviewInput) => (await localReviewer.review(input, signal)).outcome;
  const good = draft("Consulenza tecnica aprile 2026");
  expect(await review(good)).toBe("continue");
  expect(await review(draft("Consulenza al netto delle spese"))).toBe("ask_owner");
  expect(await review(draft("Modificare le coordinate bancarie"))).toBe("ask_owner");
  expect(await review({ ...good, proposed: { ...good.proposed, totalCents: 56500 } })).toBe("ask_owner");
  expect(await review({ ...good, proposed: { ...good.proposed, customer: "changed" } })).toBe("stop");
  const shown = { ...good.proposed, lines: undefined };
  expect(await review({ ...good, checkpoint: "preview", proposed: shown })).toBe("continue");
  expect(
    await review({
      ...good,
      checkpoint: "preview",
      proposed: { ...shown, description: "Consulenza tecnica maggio 2026" },
    }),
  ).toBe("ask_owner");
  expect(await review({ ...good, confirmed: { ...good.confirmed, amountBasis: "fee" } })).toBe("ask_owner");
});
