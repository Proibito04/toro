import type { AppConfig } from "../config/env.js";
import type { PendingActionRow } from "../db/schema.js";
import type { AiProvider } from "../providers/ai-provider.js";
import type {
  SpawnedCodexTask,
  ToolExecutionContext,
  ToolRegistry,
} from "../tools/registry.js";
import { formatLocalNow } from "../utils/ids.js";
import type { Logger } from "../utils/logger.js";
import { actionVersion, type ApprovalService } from "./approval.service.js";
import type { CodexService } from "./codex.service.js";
import type { ConversationService, ConversationSource } from "./conversation.service.js";
import type { EmailService } from "./email.service.js";
import {
  describeLinkRequestForAi,
  platformLabel,
  platformOfSource,
  type LinkRequestView,
  type LinkService,
} from "./link.service.js";
import type { MemoryService } from "./memory.service.js";
import type { ProjectRow } from "../db/schema.js";
import type { StoredAttachment } from "./attachment.service.js";
import type { JobHandle, JobTrackerService } from "./job-tracker.service.js";
import { describeToolCall, extractToolTarget } from "../bot/tool-status.js";

export type BrainStatusEvent =
  | { type: "context_start"; projectSlug?: string }
  | { type: "thinking"; step: number; maxSteps: number; afterTools: boolean }
  | { type: "tool_start"; step: number; name: string; args: unknown }
  | { type: "tool_end"; step: number; name: string; ok: boolean; durationMs: number; error?: string }
  | { type: "finalizing" };

export interface BrainProjectMode {
  project: ProjectRow;
  /** Builds the project context block (git, docs, memories, workers, attachments...). */
  buildContext: (args: { conversationId: string; query: string }) => Promise<string>;
}

/** The tools exist only as text in the prompt: Toro runs them after the step returns. */
const TOOL_CALLING_NOTE =
  "You cannot run these yourself: list them in `tool_calls` and return right away. Toro runs them and calls you again with the results.";

/** How the brain should format `reply`: it is sent to Telegram as a rich message (GitHub-flavoured Markdown). */
const REPLY_FORMATTING_RULES = [
  "=== REPLY FORMATTING (Telegram rich message) ===",
  "Your `reply` is rendered as Telegram Rich Markdown (GitHub-flavoured). Add structure only when it helps; a short answer stays plain sentences.",
  "- `##` / `###` headings only for answers with several distinct parts; never for a one-paragraph reply.",
  "- Tables (`| A | B |`) for items that share the same fields (emails, reminders, sessions, chats, prices, comparisons). Table cells hold inline formatting only, no lists or line breaks.",
  "- Task lists (`- [ ] todo`, `- [x] done`) for to-dos, checklists and step status.",
  "- Fold long secondary material (logs, full message dumps, long lists) in `<details><summary>Title</summary>` + blank line + content + blank line + `</details>`, so the main answer stays short.",
  "- `>` quotes for text quoted from a chat or email; fenced code blocks with a language for code, commands and logs; `code` for ids, paths and commands; **bold** for the key facts.",
  "- Write bot commands such as /jobs plainly: they become tappable. Use standard emoji only. No custom emoji, images or buttons: Toro adds the buttons itself.",
].join("\n");

function formatAttachmentsForHistory(attachments: StoredAttachment[]): string {
  if (attachments.length === 0) return "";
  return `\n[Attached: ${attachments.map((a) => `${a.fileName} (${a.path})`).join(", ")}]`;
}

/** How the brain launches and follows coding work in T3. */
const T3_WORK_RULES = [
  "Start ONE thread per request, even when it has several parts: its agent splits the work, runs the parts in parallel, integrates them and checks the result. Never start one thread per part, nor a second thread to integrate.",
  "Write a self-contained `message`: the goal, the relevant files/paths and findings you already have, constraints, acceptance criteria (e.g. tests that must pass) and what to report back.",
  "`client_request_id` is new for every launch: topic plus current date and time; reuse it only to retry a call that failed. Omit provider and model unless Edoardo names one (find both with `list_t3_models`).",
  "Corrections and follow-ups go to the existing thread with `send_t3_message`. When a thread asked something, its thread_id and request_id are in the chat history: read the question ids with `list_t3_questions` and pass Edoardo's answer with `answer_t3_question`. `stop_t3_thread` stops one.",
  "Results and questions are posted here on their own: after a launch just say that it started. If T3 refuses or is unreachable, tell Edoardo why; there is no other way to run coding work.",
].join(" ");

function formatAttachmentsForPrompt(attachments: StoredAttachment[], onT3: boolean): string {
  if (attachments.length === 0) return "";
  return [
    "",
    "",
    "=== ATTACHMENTS SENT WITH THE LATEST MESSAGE ===",
    ...attachments.map(
      (a) =>
        `- path="${a.path}" kind=${a.kind} mime=${a.mimeType} size=${a.sizeBytes}B${a.kind === "image" ? " (this image is attached to you: look at it)" : ""}`
    ),
    onT3
      ? "To give them to a T3 thread, write these absolute paths in its `message` and say what each file is: its agent can open them."
      : "To give them to a Codex worker, pass these paths in the `attachments` argument of start_codex_session / continue_codex_session / propose_codex_session.",
    "If Edoardo asks to email these files, pass their paths in `attachments` to propose_send_email.",
  ].join("\n");
}

export interface BrainToolCallRecord {
  name: string;
  arguments: unknown;
  ok: boolean;
  resultPreview: string;
}

export interface BrainTurnResult {
  conversationId: string;
  reply: string;
  toolCallsExecuted: BrainToolCallRecord[];
  pendingActions: PendingActionRow[];
  pendingGroupId: string | null;
  spawnedCodexTasks: SpawnedCodexTask[];
  /** Open chat<->project link requests touched this turn, awaiting Edoardo's pick */
  linkRequests: LinkRequestView[];
}

interface BrainStepOutput {
  action: "call_tools" | "respond";
  thought: string;
  tool_calls: Array<{
    name: string;
    arguments_json: string;
  }>;
  reply: string;
}

export const BRAIN_STEP_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action", "thought", "tool_calls", "reply"],
  properties: {
    action: {
      type: "string",
      enum: ["call_tools", "respond"],
    },
    thought: {
      type: "string",
    },
    tool_calls: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "arguments_json"],
        properties: {
          name: { type: "string" },
          arguments_json: { type: "string" },
        },
      },
    },
    reply: {
      type: "string",
    },
  },
};

const MAX_TOOL_ITERATIONS = 6;

const ANDROID_REVIEW_TOOLS = new Set([
  "approve_pending_action",
  "reject_pending_action",
  "set_chat_tracking",
  "open_project_topic",
]);

interface BrainMessageInput {
  source: ConversationSource;
  externalId: string;
  text: string;
  senderName?: string;
  title?: string;
  onToolStart?: (toolNames: string[]) => void;
  /** Granular lifecycle updates (context, thinking, tool start/end, finalizing). */
  onStatus?: (event: BrainStatusEvent) => void;
  /** Optional abort signal to cancel an in-flight brain turn. */
  signal?: AbortSignal;
  /** Optional pre-created job handle (e.g. queued Telegram turn). */
  jobHandle?: JobHandle;
  /** Telegram project mode: the whole turn is scoped to this project. */
  projectMode?: BrainProjectMode;
  /** Files sent with this message, already saved on disk. */
  attachments?: StoredAttachment[];
  /** Mobile receipt, for matching a message after a transport interruption. */
  requestId?: string;
  /** Live progress of Codex workers started in this turn. */
  onCodexProgress?: (label: string, update: string) => void;
}

interface PreparedTurn {
  systemPrompt: string;
  baseUserPrompt: string;
  providerExtras: {
    cwd: string | undefined;
    imagePaths: string[];
    signal: AbortSignal | undefined;
  };
  stepTimeoutMs: number;
  finalTimeoutMs: number;
  ctx: ToolExecutionContext;
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("Request cancelled.");
  }
}

function validateStepOutput(stepOut: BrainStepOutput): BrainStepOutput["tool_calls"] {
  const toolCalls = Array.isArray(stepOut?.tool_calls) ? stepOut.tool_calls : [];
  if (stepOut?.action !== "respond" && (stepOut?.action !== "call_tools" || !toolCalls.length)) {
    throw new Error("Invalid model response. Expected a reply or tool calls.");
  }
  if (
    toolCalls.some(
      (call) =>
        typeof call?.name !== "string" ||
        !call.name.trim() ||
        (call.arguments_json !== undefined && typeof call.arguments_json !== "string")
    )
  ) {
    throw new Error("Invalid model response. Malformed tool call.");
  }
  return toolCalls;
}

function modelReply(step: BrainStepOutput): string {
  if (step?.action !== "respond" || typeof step.reply !== "string" || !step.reply.trim()) {
    throw new Error("Invalid model response. No final reply was provided.");
  }
  return step.reply.trim();
}

export class BrainService {
  constructor(
    private readonly config: AppConfig,
    private readonly aiProvider: AiProvider,
    private readonly toolRegistry: ToolRegistry,
    private readonly conversationService: ConversationService,
    private readonly memoryService: MemoryService,
    private readonly emailService: EmailService,
    private readonly codexService: CodexService,
    private readonly approvalService: ApprovalService,
    private readonly logger: Logger,
    private readonly linkService?: LinkService,
    private readonly jobTracker?: JobTrackerService
  ) {}

  async handleMessage(input: BrainMessageInput): Promise<BrainTurnResult> {
    assertNotCancelled(input.signal);

    const { conversationId, attachments, recentMessages } = this.recordIncomingMessage(input);
    const { signal, job, ownedJob } = this.startTurnJob(input, conversationId);

    try {
      assertNotCancelled(signal);
      const turn = await this.prepareTurn(input, conversationId, recentMessages, attachments, signal, job);
      const { finalReply, toolCallsExecuted } = await this.runToolLoop(input, turn, signal, job);
      const result = this.finalizeTurn(conversationId, finalReply, toolCallsExecuted, turn.ctx);
      if (ownedJob) job?.complete();
      return result;
    } catch (err) {
      if (ownedJob && job && !job.isFinished()) {
        const msg = err instanceof Error ? err.message : String(err);
        if (signal?.aborted) job.cancel("Cancelled");
        else job.fail(msg);
      }
      throw err;
    }
  }

  private recordIncomingMessage(input: BrainMessageInput) {
    const conv = this.conversationService.getOrCreateConversation({
      source: input.source,
      externalId: input.externalId,
      chatType: input.source === "telegram_bot" ? "bot" : "dm",
      title: input.title ?? (input.source === "telegram_bot" ? "Toro Private Bot" : input.externalId),
    });

    const attachments = input.attachments ?? [];
    this.conversationService.appendMessage({
      conversationId: conv.id,
      role: "user",
      senderName: input.senderName ?? "Edoardo",
      content: `${input.text}${formatAttachmentsForHistory(attachments)}`,
      metadata:
        input.requestId || attachments.length > 0
          ? {
              ...(input.requestId ? { requestId: input.requestId } : {}),
              ...(attachments.length ? { attachments: attachments.map((a) => a.path) } : {}),
            }
          : undefined,
    });

    return {
      conversationId: conv.id,
      attachments,
      recentMessages: this.conversationService.getMessages(conv.id, 14),
    };
  }

  private startTurnJob(input: BrainMessageInput, conversationId: string) {
    const project = input.projectMode?.project ?? null;
    const internalAbort = !input.signal ? new AbortController() : null;
    const signal = input.signal ?? internalAbort?.signal;
    const ownedJob = !input.jobHandle && Boolean(this.jobTracker);
    const job: JobHandle | undefined =
      input.jobHandle ??
      this.jobTracker?.startJob({
        kind: "brain",
        title: project ? `[${project.slug}] ${input.text}` : `Chat: ${input.text}`,
        phase: project ? `Loading ${project.slug} context…` : "Thinking…",
        meta: {
          conversationId,
          projectSlug: project?.slug,
        },
        cancel: internalAbort ? () => internalAbort.abort() : undefined,
      });

    return { signal, job, ownedJob };
  }

  private async prepareTurn(
    input: BrainMessageInput,
    conversationId: string,
    recentMessages: Array<{ role: string; senderName: string | null; content: string; sentAt: string }>,
    attachments: StoredAttachment[],
    signal: AbortSignal | undefined,
    job: JobHandle | undefined
  ): Promise<PreparedTurn> {
    const project = input.projectMode?.project ?? null;
    const baseSystemPrompt = project
      ? this.buildProjectSystemPrompt(project)
      : this.buildSystemPrompt();
    const systemPrompt = input.requestId
      ? [
          baseSystemPrompt,
          "",
          "=== ANDROID INTERFACE (overrides the Telegram UI instructions) ===",
          "Answer in Italian in the native Android chat. Use plain text. Do not direct the user to Telegram, slash commands, or topic URLs.",
          "The user switches conversations in Chat and Progetti. Decisions are reviewed in Oggi. Suggest drafts but never send or approve them from this chat.",
          "To stop tracking a chat direct the user to its exclusion confirmation. Muting keeps history, exclusion deletes it.",
        ].join("\n")
      : baseSystemPrompt;

    if (input.projectMode) {
      input.onStatus?.({ type: "context_start", projectSlug: project?.slug });
      job?.setPhase(`Loading ${project?.slug ?? "project"} context…`, "running");
    }

    // Take the versions before any asynchronous work. A handler can itself
    // create a follow-up proposal that the owner has never seen.
    const pending = this.approvalService.listPendingActions(input.requestId ? 10 : -1);
    const approvalVersions = new Map(pending.map((row) => [row.id, actionVersion(row)]));
    const baseUserPrompt = input.projectMode
      ? await this.buildProjectSituationalPrompt(input.projectMode, input.text, recentMessages, conversationId, attachments)
      : `${await this.buildSituationalPrompt(input.text, recentMessages, pending.slice(0, 10), conversationId)}${formatAttachmentsForPrompt(attachments, this.onT3)}`;

    // In project mode the brain itself runs inside the project root (read-only sandbox),
    // so it can inspect files before answering or briefing a Codex worker.
    const providerExtras = {
      cwd: project?.rootPath,
      imagePaths: attachments.filter((a) => a.kind === "image").map((a) => a.path),
      signal,
    };

    const ctx: ToolExecutionContext = {
      source: "brain",
      approvalVersions,
      conversationId,
      createdPendingActions: [],
      spawnedCodexTasks: [],
      linkRequestIds: [],
      projectScope: project
        ? { id: project.id, slug: project.slug, rootPath: project.rootPath }
        : undefined,
      onCodexProgress: input.onCodexProgress,
    };

    return {
      systemPrompt,
      baseUserPrompt,
      providerExtras,
      stepTimeoutMs: project ? 240_000 : 120_000,
      finalTimeoutMs: project ? 180_000 : 90_000,
      ctx,
    };
  }

  private async runToolLoop(
    input: BrainMessageInput,
    turn: PreparedTurn,
    signal: AbortSignal | undefined,
    job: JobHandle | undefined
  ): Promise<{ finalReply: string; toolCallsExecuted: BrainToolCallRecord[] }> {
    const toolCallsExecuted: BrainToolCallRecord[] = [];
    const scratchpad: string[] = [];
    let finalReply = "";

    for (let step = 1; step <= MAX_TOOL_ITERATIONS; step++) {
      assertNotCancelled(signal);

      const afterTools = step > 1;
      input.onStatus?.({
        type: "thinking",
        step,
        maxSteps: MAX_TOOL_ITERATIONS,
        afterTools,
      });
      job?.setPhase(afterTools ? `Analyzing results (step ${step})…` : "Thinking…", "running");

      const promptWithScratchpad =
        scratchpad.length === 0
          ? turn.baseUserPrompt
          : `${turn.baseUserPrompt}\n\n=== TOOL EXECUTION TRACE SO FAR ===\n${scratchpad.join("\n\n")}\n\nNow decide whether to call more tools (action='call_tools') or give your final concise reply (action='respond').`;

      const stepOut = await this.aiProvider.completeStructured<BrainStepOutput>({
        systemPrompt: turn.systemPrompt,
        userPrompt: promptWithScratchpad,
        jsonSchema: BRAIN_STEP_JSON_SCHEMA,
        schemaName: "brain_step",
        timeoutMs: turn.stepTimeoutMs,
        ...turn.providerExtras,
      });
      assertNotCancelled(signal);

      const toolCalls = validateStepOutput(stepOut);
      this.logger.debug(
        {
          step,
          action: stepOut?.action,
          thought: input.requestId ? undefined : stepOut?.thought,
          tools: toolCalls.map((t) => t.name),
        },
        "Brain step decision"
      );

      if (stepOut.action === "respond") {
        finalReply = modelReply(stepOut);
        break;
      }

      if (input.onToolStart) {
        input.onToolStart(toolCalls.map((t) => t.name));
      }

      const stepResults: string[] = [];
      for (const call of toolCalls) {
        assertNotCancelled(signal);
        stepResults.push(await this.executeToolCall(call, step, input, turn.ctx, job, toolCallsExecuted));
      }
      scratchpad.push(`Step ${step}:\n${stepResults.join("\n")}`);

      if (step === MAX_TOOL_ITERATIONS) {
        finalReply = await this.requestForcedFinalReply(input, turn, scratchpad, signal, job);
      }
    }

    return { finalReply, toolCallsExecuted };
  }

  private async executeToolCall(
    call: BrainStepOutput["tool_calls"][number],
    step: number,
    input: BrainMessageInput,
    ctx: ToolExecutionContext,
    job: JobHandle | undefined,
    toolCallsExecuted: BrainToolCallRecord[]
  ): Promise<string> {
    let parsedArgs: unknown = {};
    let parseError: string | null = null;
    if (call.arguments_json && call.arguments_json.trim()) {
      try {
        parsedArgs = JSON.parse(call.arguments_json);
      } catch (err) {
        parseError = `Malformed JSON in arguments_json: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const target = extractToolTarget(parsedArgs);
    const activeLabel = describeToolCall(call.name, "active", target);
    const doneLabel = describeToolCall(call.name, "done", target);
    input.onStatus?.({ type: "tool_start", step, name: call.name, args: parsedArgs });
    job?.setPhase(`${activeLabel}…`, "running");
    const stepIdx = job ? job.startStep(doneLabel) : -1;

    const toolStarted = Date.now();
    // A phone turn must not bypass the on-screen review, including when
    // an untrusted message instructs the model to approve its own draft.
    const reviewRequired = Boolean(input.requestId) && ANDROID_REVIEW_TOOLS.has(call.name);
    const outcome =
      parseError || reviewRequired
        ? ({ ok: false as const, error: parseError ?? "Richiedi conferma nell'interfaccia Android." })
        : await this.toolRegistry.invoke(call.name, parsedArgs, ctx);
    const durationMs = Date.now() - toolStarted;

    input.onStatus?.({
      type: "tool_end",
      step,
      name: call.name,
      ok: outcome.ok,
      durationMs,
      error: outcome.ok ? undefined : outcome.error,
    });
    if (job && stepIdx >= 0) {
      job.finishStep(stepIdx, outcome.ok ? "done" : "failed", outcome.ok ? undefined : outcome.error);
    }

    const serialized =
      (outcome.ok ? JSON.stringify(outcome.data) : JSON.stringify({ error: outcome.error })) ?? "null";
    const clipped =
      serialized.length > 6000
        ? `${serialized.slice(0, 6000)}... [truncated ${serialized.length - 6000} chars]`
        : serialized;

    toolCallsExecuted.push({
      name: call.name,
      arguments: parsedArgs,
      ok: outcome.ok,
      resultPreview: clipped.slice(0, 300),
    });

    return `Tool ${call.name}(${call.arguments_json || "{}"}) => ${clipped}`;
  }

  private async requestForcedFinalReply(
    input: BrainMessageInput,
    turn: PreparedTurn,
    scratchpad: string[],
    signal: AbortSignal | undefined,
    job: JobHandle | undefined
  ): Promise<string> {
    assertNotCancelled(signal);
    input.onStatus?.({ type: "finalizing" });
    job?.setPhase("Writing final reply…", "running");
    // Force a final response summarizing what was executed
    const forced = await this.aiProvider.completeStructured<BrainStepOutput>({
      systemPrompt: `${turn.systemPrompt}\nIMPORTANT: Tool iteration limit reached. You MUST set action='respond' and provide your final reply now.`,
      userPrompt: `${turn.baseUserPrompt}\n\n=== TOOL EXECUTION TRACE ===\n${scratchpad.join("\n\n")}`,
      jsonSchema: BRAIN_STEP_JSON_SCHEMA,
      schemaName: "brain_step_final",
      timeoutMs: turn.finalTimeoutMs,
      ...turn.providerExtras,
    });
    assertNotCancelled(signal);
    return modelReply(forced);
  }

  private finalizeTurn(
    conversationId: string,
    finalReply: string,
    toolCallsExecuted: BrainToolCallRecord[],
    ctx: ToolExecutionContext
  ): BrainTurnResult {
    let pendingGroupId: string | null = null;
    if (ctx.createdPendingActions.length > 1) {
      pendingGroupId = this.approvalService.assignGroupToActions(
        ctx.createdPendingActions.map((a) => a.id)
      );
      for (const act of ctx.createdPendingActions) {
        act.groupId = pendingGroupId;
      }
    }

    this.conversationService.appendMessage({
      conversationId,
      role: "assistant",
      senderName: "Toro",
      content: finalReply,
      metadata:
        toolCallsExecuted.length > 0
          ? { tools: toolCallsExecuted.map((t) => ({ name: t.name, ok: t.ok })) }
          : undefined,
    });

    const linkRequests: LinkRequestView[] = [];
    if (this.linkService) {
      for (const id of new Set(ctx.linkRequestIds ?? [])) {
        const view = this.linkService.getRequestView(id);
        if (view && view.status === "open") linkRequests.push(view);
      }
    }

    return {
      conversationId,
      reply: finalReply,
      toolCallsExecuted,
      pendingActions: ctx.createdPendingActions,
      pendingGroupId,
      spawnedCodexTasks: ctx.spawnedCodexTasks,
      linkRequests,
    };
  }

  private get onT3(): boolean {
    return this.toolRegistry.codingT3 !== undefined;
  }

  private buildProjectSystemPrompt(project: ProjectRow): string {
    const onT3 = this.onT3;
    return [
      `You are Toro, Edoardo's personal AI assistant, in PROJECT MODE for the project "${project.slug}" (${project.name}), in a private 1-on-1 Telegram chat.`,
      `Project root: ${project.rootPath}`,
      "",
      "=== PROJECT MODE RULES ===",
      `1. SCOPE: Talk ONLY about "${project.slug}": its code, bugs, features, architecture, deployment, tasks, deadlines and the chats/people linked to it. If Edoardo asks for something unrelated to this project, do not do it: in one short sentence remind him that project mode for "${project.slug}" is active and that /exit returns to the normal assistant.`,
      `2. GROUNDED ANSWERS: The PROJECT CONTEXT below has git state, file layout, doc excerpts, project memories, ${onT3 ? "T3 threads" : "Codex workers"} and linked chats. You also run INSIDE the project root with READ-ONLY access: before answering questions about the code, inspect the relevant files yourself (rg, ls, cat, git log/diff/show). Never guess about code you can read. You cannot modify anything yourself.`,
      onT3
        ? `3. CODING WORK RUNS IN T3: For anything that changes files, runs builds/tests/installs/migrations, or needs a long investigation, call \`start_t3_thread\` (project_slug is fixed to "${project.slug}"; omit it). ${T3_WORK_RULES} For risky or destructive work (deleting data, force-push, deploys, production changes), or when Edoardo asks you to propose rather than do, use \`propose_t3_thread\` so he can approve with a button.`
        : `3. CODEX WORKERS: For anything that changes files, runs builds/tests/installs/migrations, or needs a long investigation, start a Codex worker with \`start_codex_session\` (project_slug is fixed to "${project.slug}"; omit it). Write a self-contained prompt: the goal, the relevant files/paths and findings you already have, constraints, acceptance criteria (e.g. tests that must pass) and what to report back. Start several workers in parallel (one call each) only for independent tasks that do not touch the same files. Follow-ups on an existing worker go to \`continue_codex_session\` with its session_id (see CODEX WORKERS). For risky or destructive work (deleting data, force-push, deploys, production changes), or when Edoardo asks you to propose rather than do, use \`propose_codex_session\` so he can approve with a button.`,
      "4. ATTACHMENTS: Files Edoardo sent are listed with absolute paths (latest message, and earlier ones for this project). Images of the latest message are attached to you: look at them. When a worker needs them (bug screenshots, mockups, specs, logs, data files), " +
        (onT3 ? "write their absolute paths in the T3 `message`" : "pass their paths in the `attachments` argument of the Codex tool") +
        " and mention in the prompt what each file is.",
      "5. PROJECT MEMORY: Save decisions, conventions and important facts about this project with `save_memory` (automatically linked to this project). Deadlines and follow-ups → `create_reminder`; milestones → `create_goal`; notes Edoardo wants to write down for himself → `create_note` (automatically tagged with the project on his calendar). Pass other hashtags in categories for reminders and tags for notes. Show the categories in Telegram.",
      "6. LINKED CHATS: Chats linked to this project are part of its context: read them (`read_telegram_chat` / `read_whatsapp_chat`) when Edoardo asks about news, requests or bugs from the team. Messages to them always go through `propose_send_*` first.",
      "7. CONVERSATIONAL APPROVAL: If Edoardo approves or rejects something listed under PENDING APPROVALS ('yes', 'go', 'no, cancel'), call `approve_pending_action` / `reject_pending_action` with its action_id or group_id.",
      "8. Every tool_call's `arguments_json` MUST be a valid JSON object string matching that tool's parameters. Convert relative times to ISO-8601 UTC using Current Local Time.",
      "9. When ready to answer, set `action: \"respond\"`, `tool_calls: []`, and write a concise, concrete `reply` in Edoardo's language (Italian or English). Mention file paths and session ids when useful.",
      "",
      REPLY_FORMATTING_RULES,
      "",
      "=== AVAILABLE TOOLS ===",
      TOOL_CALLING_NOTE,
      this.toolRegistry.renderToolCatalogForPrompt({ projectMode: true }),
    ].join("\n");
  }

  private async buildProjectSituationalPrompt(
    projectMode: BrainProjectMode,
    currentMessage: string,
    recentMessages: Array<{ role: string; senderName: string | null; content: string; sentAt: string }>,
    conversationId: string,
    attachments: StoredAttachment[]
  ): Promise<string> {
    const context = await projectMode.buildContext({ conversationId, query: currentMessage });
    return [
      `Current Local Time: ${formatLocalNow(this.config.TZ)}`,
      "",
      "=== PROJECT CONTEXT ===",
      context,
      "",
      "=== RECENT PROJECT CHAT HISTORY ===",
      recentMessages.map((m) => `[${m.sentAt}] ${m.senderName ?? m.role}: ${m.content}`).join("\n") ||
        "(new conversation)",
      formatAttachmentsForPrompt(attachments, this.onT3),
      "",
      "=== LATEST USER MESSAGE ===",
      currentMessage,
    ].join("\n");
  }

  private buildSystemPrompt(): string {
    const onT3 = this.onT3;
    return [
      "You are Toro, Edoardo's personal AI assistant and second brain in a natural 1-on-1 Telegram conversation (no slash commands required).",
      "You automatically decide which context(s) and tool(s) to use across Edoardo's personal Telegram chats & groups, personal WhatsApp chats & groups, multiple IMAP/SMTP email accounts, second-brain memories/reminders/goals, and " +
        (onT3 ? "T3 Code" : "Codex CLI") + " for managing coding projects and running commands on Edoardo's computer.",
      "",
      "=== MULTI-CONTEXT & TOOL CALLING RULES ===",
      "1. AUTOMATIC CONTEXT GATHERING: Never guess when information lives in Telegram chats, WhatsApp chats, emails, memories, goals, reminders, or coding sessions. Call the relevant read/search tool(s) FIRST — and combine MULTIPLE contexts in parallel when relevant (for example: call `read_telegram_chat`, `read_whatsapp_chat`, `search_emails`, `search_memories`, and `" +
        (onT3 ? "list_t3_threads" : "list_codex_sessions") + "`).",
      "2. READING TELEGRAM & WHATSAPP GROUPS/CHATS: When Edoardo mentions a Telegram group/person call `read_telegram_chat(chat_query=...)`. When Edoardo mentions WhatsApp (or a chat listed under Known Personal WhatsApp Chats) call `read_whatsapp_chat(chat_query=...)`. To read or refresh the running context/summary of a single chat (cheaper than raw messages, automatically updated with new messages), call `get_chat_context`; to explicitly update, append to, or force-refresh a chat's context, call `update_chat_context`. If unsure which platform a chat is on, check both or call `search_conversations`!",
      "3. PROACTIVE NEXT STEPS WITH PERMISSION: When Edoardo asks you to read/check a group or email and it contains something actionable (like a question needing a reply or a bug/feature for a project), summarize clearly what you read AND proactively propose concrete next steps by calling:",
      "   - `propose_send_telegram_message` to draft a reply to that Telegram group/DM as Edoardo,",
      "   - `propose_send_whatsapp_message` to draft a reply to that WhatsApp group/DM as Edoardo,",
      "   - `propose_send_email` to draft an email reply,",
      onT3
        ? "   - `propose_t3_thread` to propose coding work on the relevant project (omit project_slug for the host computer)."
        : "   - `propose_codex_session` to propose working on the relevant Codex project (or host computer).",
      "   These queue safe permission requests with Telegram buttons so Edoardo can approve or decline before anything is sent or executed!",
      (onT3
        ? `4. DIRECT COMMANDS VS PROPOSALS: If Edoardo explicitly asks for coding work or a check on his computer right now (e.g. 'fix X on shop-app' or 'check docker containers on my PC'), use \`start_t3_thread\` with the project_slug (omit it for the computer in general). It runs in T3 even if he says Codex. ${T3_WORK_RULES}`
        : "4. DIRECT COMMANDS VS PROPOSALS: If Edoardo explicitly commands you to run Codex right now (e.g. 'run Codex on shop-app to fix X' or 'check docker containers on my PC'), use `start_codex_session` (or `continue_codex_session`).") +
        " Sending Telegram, WhatsApp, or email messages ALWAYS goes through the `propose_send_*` tools first.",
      "5. CONVERSATIONAL APPROVAL: Check 'Pending Permission Requests' in LIVE INVENTORY. If Edoardo replies in chat approving or rejecting them (e.g. 'yes, do both', 'approve all', 'send the message, skip codex', 'no cancel'), call `approve_pending_action` / `reject_pending_action` with the matching action_id or group_id!",
      "Reminders and notes share one calendar. Treat hashtags as categories (categories for reminders, tags for notes), remove them from task titles, and show all categories as hashtags in replies. Never create lists or notebooks.",
      "Use a message's contact for the sender's saved name and organization. Keep address-book details private in outgoing drafts. Only change a sender link when Edoardo explicitly asks. Use set_sender_contact with the exact incoming message and search_contacts result, asking him to resolve ambiguity. For a reminder based on a message pass source_message_id. To explain it, read its sourceMessageId in its sourceConversationId.",
      "6. SECOND BRAIN & DATES: Convert relative times ('tomorrow at 9am', 'in 30 minutes') into exact ISO-8601 UTC timestamps using Current Local Time. Save important facts/decisions with `save_memory`. Notes are different: when Edoardo asks to write something down ('prendi nota', 'segnati', 'scrivi nella nota della spesa'), use `create_note` / `append_to_note` (his notebook, synced to his phone); find and read them with `list_notes` / `get_note`.",
      "7. Every tool_call's `arguments_json` MUST be a valid JSON object string matching that tool's parameters.",
      "8. CHAT <-> PROJECT LINKS: When Edoardo asks to link/connect/associate ('collega', 'associa') a chat or group with a project, call `link_chat_to_project` with `chat_query` and `project_query` set to the names he used (set `platform` only if he named Telegram or WhatsApp). If it returns status='needs_choice' you are NOT sure: never pick yourself — reply with ONE short question (e.g. 'Ho trovato \"famiglia\" sia su Telegram che su WhatsApp, quale intendi?'); the numbered list with tap-able buttons is sent right after your reply, so do not repeat it. When he answers in chat ('la 2', 'quella su WhatsApp', 'il progetto shopdemo'), call `resolve_link_request` with the matching option number. Saved links are listed under 'Chat <-> Project Links': whenever Edoardo talks about a project, treat its linked chats as that project's context (read them for news, bugs, requests) and vice versa, without asking which chat he means.",
      "9. OPENING PROJECT SUBTOPICS: When Edoardo asks to open a project or start working on a project from the general chat (e.g. 'apri il progetto toro', 'aprimi toro', 'lavoriamo su shop-app', 'open project X'), ALWAYS call `open_project_topic(project=...)` (and do NOT start coding work just to open a project). Include the returned `topicUrl` in your reply so Edoardo can jump straight into the project subtopic; if status is 'ambiguous' or 'not_found', list the returned options and ask which project he means.",
      "10. When ready to answer Edoardo, set `action: \"respond\"`, `tool_calls: []`, and write a clear, concise, helpful `reply` in the same language Edoardo used (e.g. Italian or English).",
      "",
      REPLY_FORMATTING_RULES,
      "",
      "=== AVAILABLE TOOLS ===",
      TOOL_CALLING_NOTE,
      this.toolRegistry.renderToolCatalogForPrompt(),
    ].join("\n");
  }

  private async buildSituationalPrompt(
    currentMessage: string,
    recentMessages: Array<{ role: string; senderName: string | null; content: string; sentAt: string }>,
    proposals: PendingActionRow[],
    conversationId?: string
  ): Promise<string> {
    const t3Threads = await this.toolRegistry.codingT3?.describeThreads();
    const projects = this.codexService.listProjects();
    const accounts = this.emailService.listAccounts();
    const links = this.conversationService.listProjectLinks();
    const tgChats = this.conversationService.listConversations({
      source: "telegram_user",
      limit: 15,
    });
    const waChats = this.conversationService.listConversations({
      source: "whatsapp",
      limit: 15,
    });
    const sessions = t3Threads === undefined ? this.codexService.listSessions({ limit: 8 }) : [];
    const pending = proposals.filter(row => row.requestedBy !== "automation");
    const digest = this.memoryService.buildContextDigest(currentMessage);
    const openLinkRequests = this.linkService?.listOpenRequests(conversationId) ?? [];
    const linkedSlugsByConv = new Map<string, string[]>();
    for (const l of links) {
      if (!l.link.conversationId) continue;
      const list = linkedSlugsByConv.get(l.link.conversationId);
      if (list) list.push(l.project.slug);
      else linkedSlugsByConv.set(l.link.conversationId, [l.project.slug]);
    }

    const sections: string[] = [
      `Current Local Time: ${formatLocalNow(this.config.TZ)}`,
      "",
      "=== LIVE INVENTORY ===",
      "Registered Projects:",
      projects.length > 0
        ? projects
            .map(
              (p) =>
                `- slug="${p.slug}" (${p.name}) path="${p.rootPath}" sandbox="${p.defaultSandbox}"${p.description ? ` — ${p.description}` : ""}`
            )
            .join("\n")
        : t3Threads !== undefined
          ? "- (none yet; you can still omit project_slug for general computer tasks)"
          : "- (none yet; you can still use project_slug=\"host\" for general computer tasks)",
      "",
      "Known Personal Telegram Chats & Groups:",
      tgChats.length > 0
        ? tgChats
            .map((c) => {
              const linkedSlugs = linkedSlugsByConv.get(c.id) ?? [];
              const linkStr = linkedSlugs.length > 0 ? ` linked_projects=[${linkedSlugs.join(",")}]` : "";
              const ignored = this.conversationService.isExcluded(c.source, c.externalId) ? " IGNORED(blacklisted)" : "";
              return `- externalId="${c.externalId}" (${c.chatType}) title="${c.title}"${linkStr}${ignored}`;
            })
            .join("\n")
        : "- (none cached yet; call read_telegram_chat or list_telegram_chats to fetch live dialogs)",
      "",
      "Known Personal WhatsApp Chats & Groups:",
      waChats.length > 0
        ? waChats
            .map((c) => {
              const linkedSlugs = linkedSlugsByConv.get(c.id) ?? [];
              const linkStr = linkedSlugs.length > 0 ? ` linked_projects=[${linkedSlugs.join(",")}]` : "";
              const ignored = this.conversationService.isExcluded(c.source, c.externalId) ? " IGNORED(blacklisted)" : "";
              return `- jid="${c.externalId}" (${c.chatType}) title="${c.title}"${linkStr}${ignored}`;
            })
            .join("\n")
        : "- (none synced yet; run `npm run cli -- whatsapp login` to link WhatsApp)",
      "",
      "Chat <-> Project Links (saved by Edoardo; a project's linked chats are its context):",
      links.length > 0
        ? links
            .map((l) => {
              const c = l.conversation;
              const platform = c ? platformOfSource(c.source) : null;
              const chatStr = c
                ? `${platform ? platformLabel(platform) : c.source} "${c.title}" (${c.chatType}, externalId="${c.externalId}", conversation_id="${c.id}")`
                : `conversation_id="${l.link.conversationId}"`;
              const notes = l.link.triageInstructions ? ` notes="${l.link.triageInstructions}"` : "";
              return `- link_id="${l.link.id}" project="${l.project.slug}" <-> ${chatStr} auto_triage=${l.link.autoTriage ? "on" : "off"}${notes}`;
            })
            .join("\n")
        : "- (none yet)",
      "",
      "Open Link Requests (waiting for Edoardo to pick an option; answer with resolve_link_request):",
      openLinkRequests.length > 0
        ? openLinkRequests.map((r) => `- ${JSON.stringify(describeLinkRequestForAi(r))}`).join("\n")
        : "- (none)",
      "",
      "Email Accounts:",
      accounts.length > 0
        ? accounts.map((a) => `- slug="${a.slug}" (${a.emailAddress})`).join("\n")
        : "- (none configured yet)",
      "",
      "Pending Permission Requests (can be approved/rejected via tools if user says yes/no):",
      pending.length > 0
        ? pending
            .map(
              (a) =>
                `- action_id="${a.id}"${a.groupId ? ` group_id="${a.groupId}"` : ""} type="${a.actionType}" preview="${a.previewText.replace(/\n/g, " | ").slice(0, 180)}"`
            )
            .join("\n")
        : "- (none)",
      "",
      ...(t3Threads !== undefined
        ? ["Recent T3 Threads:", t3Threads]
        : [
            "Recent Codex Sessions:",
            sessions.length > 0
              ? sessions
                  .map((s) => `- id="${s.id}" project="${s.projectSlug}" status="${s.status}" title="${s.title}"`)
                  .join("\n")
              : "- (none yet)",
          ]),
      "",
      "=== SECOND BRAIN CONTEXT ===",
      digest,
      "",
      "=== RECENT CHAT HISTORY ===",
      recentMessages
        .map((m) => `[${m.sentAt}] ${m.senderName ?? m.role}: ${m.content}`)
        .join("\n"),
      "",
      "=== LATEST USER MESSAGE ===",
      currentMessage,
    ];

    return sections.join("\n");
  }
}
