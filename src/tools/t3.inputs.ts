import { z } from "zod";
import type { ApprovalService } from "../services/approval.service.js";
import type { T3Service, T3StartInput } from "../services/t3/t3.service.js";
import type { ToolExecutionContext } from "./registry.js";

export const identifier = z.string().trim().min(1);
export const message = identifier.max(120_000);
export const requestId = identifier.max(256).regex(/^[^\uD800-\uDFFF]+$/u);
export const answers = z.record(z.unknown());
export const launch = z.object({
  projectSlug: identifier.optional(),
  title: identifier,
  message,
  providerInstanceId: identifier.optional(),
  model: identifier.optional(),
  worktree: z.object({
    baseRef: identifier,
    startFromOrigin: z.boolean().optional(),
    branch: identifier.optional(),
  }).strict().optional(),
  clientRequestId: requestId,
}).strict();
export const startInput = launch
  .refine((v) => !!v.providerInstanceId === !!v.model, "Specify providerInstanceId and model together")
  .refine((v) => !v.worktree || !!v.projectSlug, "A worktree requires a project");

export function proposeThread(
  t3: T3Service,
  approvals: ApprovalService | undefined,
  input: T3StartInput,
  ctx?: ToolExecutionContext
) {
  if (!approvals) throw new Error("T3 approvals unavailable");
  const target = input.worktree ? `worktree ${JSON.stringify(input.worktree)}` : "checkout";
  const action = approvals.proposeT3Thread({
    actionType: "start_t3_thread",
    projectId: ctx?.projectScope?.id,
    sourceConversationId: ctx?.conversationId,
    requestedBy: ctx?.source ?? "api",
    payload: { clientRequestId: input.clientRequestId },
    previewText: `Start T3 with full access on ${input.projectSlug ?? "scratch"} (${target}, ${input.providerInstanceId ?? "default"}/${input.model ?? "default"})\n${input.title}\n${input.message}`,
  }, async () => {
    try {
      const { threadId, link, runId } = await t3.startThread(input);
      return { threadId, link, runId };
    } catch {
      // Upstream errors may echo the submitted prompt into the approval log.
      throw new Error("T3 launch failed. Check T3 before retrying with the same clientRequestId.");
    }
  });
  ctx?.createdPendingActions.push(action);
  return { status: "pending_confirmation", actionId: action.id, preview: action.previewText };
}
