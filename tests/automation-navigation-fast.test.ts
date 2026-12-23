import { expect, it, vi } from "vitest";
import { createBillHandler, fixturePdf } from "../src/automations/billing/index.js";
import { context, setup, database } from "./automation-billing-harness.js";

it.each(["attachment", "api", "portal"])(
  "prefers the verified %s path without unnecessary launch or discovery",
  async (source) => {
    const { ctx } = context();
    const { attachment, portal, approvals, archiveRoot } = setup(source === "attachment" ? fixturePdf() : null);
    const api = vi.fn(async () => (source === "api" ? fixturePdf() : null));
    const handler = createBillHandler({ database, archiveRoot, attachment, api, portal, approvals });
    expect(await handler.execute(ctx)).toMatchObject({ status: "waiting_for_approval" });
    expect(attachment).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledTimes(source === "attachment" ? 0 : 1);
    expect(portal.open).toHaveBeenCalledTimes(source === "portal" ? 1 : 0);
    expect(approvals.propose).toHaveBeenCalledOnce();
  },
);
