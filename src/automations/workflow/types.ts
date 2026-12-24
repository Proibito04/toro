import type { ZodTypeAny } from "zod";
import type { AiProvider } from "../../providers/ai-provider.js";
import type { CalendarService } from "../../services/calendar.service.js";
import type { ContactService } from "../../services/contact.service.js";
import type { EmailService, FetchedImapMessage, OriginalMail } from "../../services/email.service.js";
import type { PendingActionType } from "../../services/approval.service.js";
import type { ReminderService } from "../../services/reminder.service.js";
import type { WhatsAppService } from "../../services/whatsapp.service.js";
import type { BrowserFactory, BrowserSession, Execution, RunStatus, Trigger } from "../contracts.js";
import type { MailFilter } from "../mail-filter.js";
import type { SiteAvailability, SiteRegistry } from "../shared/sites.js";

export type IntegrationId =
  | "email"
  | "whatsapp"
  | "telegram"
  | "calendar"
  | "reminders"
  | "contacts"
  | "files"
  | "browser"
  | "ai";

export type BuiltInActionCategory =
  | "browser"
  | "email"
  | "files"
  | "whatsapp"
  | "telegram"
  | "calendar"
  | "reminders"
  | "ai"
  | "control";

export type ActionCategory = BuiltInActionCategory | (string & {});

export type ActionPermission =
  | "read_email"
  | "read_files"
  | "write_files"
  | "send_message"
  | "send_external"
  | "read_calendar"
  | "write_calendar"
  | "read_reminders"
  | "write_reminders"
  | "use_ai"
  | "use_browser"
  | "control_flow";

export type PreviewBehavior = "read_only" | "simulated" | "side_effect_preview";

export type WorkflowErrorPolicy = "ask_owner" | "fail" | "continue";
export type WorkflowAmbiguityPolicy = "ask_owner" | "fail";
export type WorkflowStepErrorPolicy = "inherit" | WorkflowErrorPolicy;

export interface WorkflowPolicy {
  onError: WorkflowErrorPolicy;
  onAmbiguity: WorkflowAmbiguityPolicy;
  maxRetries: number;
  preventDuplicates: boolean;
  requireApproval: string[];
}

export interface WorkflowNotifications {
  onStart: boolean;
  onSuccess: boolean;
  onFailure: boolean;
  onIntervention: boolean;
}

export type ConditionOperator =
  | "equals"
  | "not_equals"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "ends_with"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "exists"
  | "not_exists"
  | "empty"
  | "not_empty"
  | "truthy"
  | "falsy"
  | "changed";

export interface StructuredCondition {
  field: string;
  op: ConditionOperator;
  value?: unknown;
}

export type WorkflowCondition =
  | StructuredCondition
  | { and: WorkflowCondition[] }
  | { or: WorkflowCondition[] }
  | { not: WorkflowCondition }
  | string;

export type WorkflowTrigger =
  | { kind: "manual" }
  | { kind: "cron"; expression: string; timezone: string; misfire: "once" | "skip" }
  | { kind: "mail"; account: string; filter?: MailFilter };

export interface WorkflowStep {
  id: string;
  action: string;
  title?: string;
  instruction?: string;
  input?: unknown;
  inputs?: Record<string, unknown>;
  output?: string;
  when?: WorkflowCondition;
  requireApproval?: boolean;
  onError?: WorkflowStepErrorPolicy;
  maxRetries?: number;
  [key: string]: unknown;
}

export type PlainLanguageChecklist = string[];

export interface WorkflowDefinition {
  name: string;
  description?: string;
  handler: "workflow";
  version: 1;
  mode: "preview" | "live";
  trigger: WorkflowTrigger;
  parameters: Record<string, unknown>;
  checklist: WorkflowStep[];
  policy: WorkflowPolicy;
  notifications: WorkflowNotifications;
}

export interface WorkflowParametersEnvelope {
  description?: string;
  parameters: Record<string, unknown>;
  checklist: WorkflowStep[];
  policy: WorkflowPolicy;
  notifications: WorkflowNotifications;
}

export interface WorkflowTemplateContext {
  parameters: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  previous: Record<string, unknown>;
  outputs: Record<string, unknown>;
  steps: Record<string, unknown>;
  run?: {
    id: string;
    automationId: string;
    revision: number;
    preview: boolean;
    eventKey: string;
    now: string;
  };
}

export type ReferenceIssueCode =
  | "duplicate_step_id"
  | "duplicate_output"
  | "reserved_output_name"
  | "self_reference"
  | "forward_reference"
  | "undefined_reference"
  | "undefined_parameter"
  | "invalid_condition";

export interface ReferenceIssue {
  code: ReferenceIssueCode;
  severity: "error" | "warning";
  message: string;
  fixHint: string;
  stepId: string;
  stepIndex: number;
  relatedStepId?: string;
  relatedStepIndex?: number;
  reference: string;
}

export interface ValidationIssue {
  code: string;
  severity: "error" | "warning";
  message: string;
  path?: string;
  stepId?: string;
  stepIndex?: number;
  relatedStepId?: string;
  relatedStepIndex?: number;
  fixHint?: string;
}

export interface ValidationResult {
  valid: boolean;
  definition?: WorkflowDefinition;
  issues: ValidationIssue[];
  referenceIssues: ReferenceIssue[];
  securityIssues: ValidationIssue[];
  missingCapabilities: IntegrationId[];
}

export interface IntegrationCapability {
  id: IntegrationId;
  available: boolean;
  configured: boolean;
  connected?: boolean;
  reason?: string;
  details?: Record<string, unknown>;
}

export type WorkflowSiteCapability = SiteAvailability & {
  siteId: string;
  routes?: string[];
};

export interface WorkflowCapabilities {
  integrations: Record<IntegrationId, IntegrationCapability>;
  emailAccounts: Array<{ slug: string; displayName: string; listening: boolean }>;
  sites: WorkflowSiteCapability[];
  browserEnabled: boolean;
  aiAvailable: boolean;
}

export type ActionFieldType =
  | "string"
  | "number"
  | "boolean"
  | "array"
  | "object"
  | "any"
  | "enum";

export interface ActionFieldSpec {
  name: string;
  type: ActionFieldType;
  required?: boolean;
  description: string;
  enumValues?: readonly string[];
  defaultValue?: unknown;
  example?: unknown;
}

export interface DeliveryPayloadFingerprint {
  channel: string;
  recipient: string;
  text: string;
  caption: string;
  attachmentSha256: string;
  attachmentName: string;
  actionType: PendingActionType;
}

export interface StepApprovalRequest {
  whatsappAttachment?: import("../../services/approval.service.js").WhatsAppDocument;
  /** Private review copy for permission-only file actions. Never included in the JSON payload. */
  reviewBytes?: Buffer;
  actionType: PendingActionType;
  channel: string;
  recipient: string;
  text?: string;
  caption?: string;
  attachmentName?: string;
  attachmentSha256?: string;
  payload: Record<string, unknown>;
  previewText: string;
  summary: Record<string, unknown>;
  dedupKey?: string;
  ttlMinutes?: number;
}

export interface ActionExecutionResult<TOutput = unknown> {
  output: TOutput;
  outputRef?: string;
  preview?: Record<string, unknown>;
  aiUsed?: boolean;
  aiModel?: string;
  stopWorkflow?: boolean;
  stopCode?: string;
}

export interface ActionSimulationResult<TOutput = unknown> {
  stopWorkflow?: boolean;
  output: TOutput;
  preview: Record<string, unknown>;
  dependsOnLiveData?: boolean;
  aiUsed?: boolean;
  issues?: string[];
  /** Optional review hints aggregated by WorkflowEngine.simulate(). */
  reviewHints?: {
    accounts?: string[];
    sites?: string[];
    dataAccessed?: string[];
    expectedFiles?: string[];
    recipients?: Array<{ channel: string; recipient: string }>;
  };
}

export interface WorkflowTelegramAdapter {
  isConfigured(): boolean;
  canSendExternal?(): boolean;
  sendOwnerMessage(text: string, options?: { format?: "plain" | "markdown" }): Promise<{ messageId?: string | number; sent: true }>;
  sendMessage?(input: {
    chatId: string;
    text: string;
    format?: "plain" | "markdown";
  }): Promise<{ messageId?: string | number; sent: true }>;
  sendFile?(input: {
    bytes?: Buffer;
    chatId?: string;
    recipient?: string;
    filePath?: string;
    filename: string;
    caption?: string;
  }): Promise<{ messageId?: string | number; sent: true }>;
}

export interface WorkflowWhatsAppAdapter {
  isConnected(): boolean;
  hasSavedAuth?(): boolean;
  findChatsByQuery(query: string, limit?: number): Array<{ externalId: string; title: string; chatType?: string }>;
  sendMessage(input: { jid: string; text: string }): Promise<{ jid: string; messageId: string; sent: true }>;
  sendDocument?(input: {
    jid: string;
    filePath?: string;
    bytes?: Buffer;
    filename: string;
    mimeType?: string;
    caption?: string;
  }): Promise<{ jid: string; messageId: string; sent: true }>;
}

/** High-level browser actions supported by both real SiteSession and test doubles. */
export interface WorkflowBrowserHandle extends BrowserSession {
  navigate?(route: string, query?: Record<string, string>): Promise<{ url?: string; route: string }>;
  click?(target: { selector?: string; role?: string; name?: string; text?: string }): Promise<{ clicked: boolean }>;
  fill?(target: { selector?: string; label?: string; name?: string }, value: string): Promise<{ filled: boolean }>;
  extract?(options: { selector?: string; fields?: string[]; format?: "text" | "json" | "table" }): Promise<unknown>;
  downloadDocument?(options: {
    selector?: string;
    target?: string;
    timeoutMs?: number;
  }): Promise<{ bytes: Buffer; filename?: string; mimeType?: string }>;
}

export interface WorkflowNotificationEvent {
  kind: "start" | "success" | "failure" | "intervention";
  automationId: string;
  automationName: string;
  runId: string;
  stepId?: string;
  status: RunStatus | "running";
  code: string;
  message: string;
}

export interface WorkflowServices {
  /** A pause takes effect between steps. No in-flight effect is interrupted. */
  pauseRequested?: (runId: string) => boolean;
  email?: Pick<
    EmailService,
    "listAccounts" | "getAccountBySlug" | "listEmails" | "searchEmails" | "readEmail" | "syncAccount" | "fetchOriginal"
  >;
  whatsapp?: WorkflowWhatsAppAdapter | Pick<WhatsAppService, "isConnected" | "hasSavedAuth" | "findChatsByQuery" | "sendMessage">;
  telegram?: WorkflowTelegramAdapter;
  calendar?: Pick<CalendarService, "listCalendars" | "listEvents" | "createEvent">;
  reminders?: Pick<ReminderService, "create" | "list" | "complete" | "get">;
  contacts?: Pick<ContactService, "search">;
  aiProvider?: AiProvider;
  sites?: SiteRegistry;
  browserFactory?: BrowserFactory;
  browserEnabled?: boolean;
  filesRoot?: string;
  fetchTriggeredMail?: (ctx: Execution) => Promise<FetchedImapMessage | OriginalMail | null>;
  notify?: (event: WorkflowNotificationEvent) => Promise<void> | void;
}

export interface WorkflowRuntimeState {
  browserSessions: Map<string, WorkflowBrowserHandle>;
  activeBrowserKey: string | null;
  cleanups: Array<() => Promise<void> | void>;
}

export interface WorkflowRecoveryReader {
  getSnapshot(automationId: string, stepId: string): WorkflowSnapshotRecord | null;
  listSnapshots(automationId: string): WorkflowSnapshotRecord[];
  requestInput(input: {
    runId: string;
    stepId: string;
    kind: WorkflowRunInputKind;
    question: string;
    options?: string[];
  }): WorkflowRunInputRecord;
  getAnsweredInput(runId: string, stepId: string): WorkflowRunInputRecord | null;
  getPendingInput(runId: string, stepId?: string): WorkflowRunInputRecord | null;
}

export interface WorkflowActionContext {
  execution?: Execution;
  runId: string;
  automationId: string;
  step: WorkflowStep;
  stepIndex: number;
  preview: boolean;
  signal: AbortSignal;
  guard(): void;
  templateContext: WorkflowTemplateContext;
  services: WorkflowServices;
  recovery?: WorkflowRecoveryReader;
  /** Initial snapshots by raw key, before applying output aliases. */
  previousSnapshots?: ReadonlyMap<string, unknown>;
  runtimeState: WorkflowRuntimeState;
  ownerAnswer?: unknown;
  sampleData?: Record<string, unknown>;
}

export interface ActionDefinition<TInput = Record<string, unknown>, TOutput = unknown> {
  id: string;
  category: ActionCategory;
  label: string;
  description: string;
  aiAssisted?: boolean;
  inputSchema: ZodTypeAny;
  inputFields: ActionFieldSpec[];
  outputDescription: string;
  requiredIntegrations: IntegrationId[];
  /** Optional dynamic integration resolver (e.g. `message.send` checking `channel`). */
  resolveRequiredIntegrations?: (input: Record<string, unknown>) => IntegrationId[];
  permissions: ActionPermission[];
  previewBehavior: PreviewBehavior;
  retryable: boolean;
  defaultMaxRetries?: number;
  requiresApprovalByDefault?: boolean;
  approvalCategory?: string;
  /** Optional hook producing the canonical approval proposal for actions requiring approval. */
  prepareApproval?: (input: TInput, ctx: WorkflowActionContext) => Promise<StepApprovalRequest>;
  execute(input: TInput, ctx: WorkflowActionContext): Promise<ActionExecutionResult<TOutput>>;
  simulate(input: TInput, ctx: WorkflowActionContext): Promise<ActionSimulationResult<TOutput>>;
}

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "skipped"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "waiting_for_login"
  | "uncertain"
  | "cancelled";

export interface WorkflowStepRecord {
  runId: string;
  stepId: string;
  stepIndex: number;
  action: string;
  status: WorkflowStepStatus;
  attempt: number;
  aiUsed: boolean;
  aiModel: string | null;
  durationMs: number | null;
  inputSummaryJson: string | null;
  outputName: string | null;
  outputJson: string | null;
  outputRef: string | null;
  previewJson: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export type WorkflowStepApprovalOutcome =
  | "executed"
  | "rejected"
  | "expired"
  | "failed"
  | "uncertain"
  | "withdrawn";

export interface WorkflowStepApprovalRecord {
  actionId: string;
  runId: string;
  stepId: string;
  automationId: string;
  revision: number;
  deliveryKey: string;
  payloadHash: string;
  summaryJson: string;
  outcome: WorkflowStepApprovalOutcome | null;
  createdAt: string;
  settledAt: string | null;
}

export type WorkflowRunInputKind = "ambiguity" | "error" | "question" | "choice";
export type WorkflowRunInputStatus = "pending" | "answered" | "cancelled" | "expired";

export interface WorkflowRunInputRecord {
  id: string;
  runId: string;
  stepId: string;
  kind: WorkflowRunInputKind;
  question: string;
  options: string[] | null;
  answer: unknown;
  status: WorkflowRunInputStatus;
  createdAt: string;
  answeredAt: string | null;
}

export interface WorkflowSnapshotRecord {
  automationId: string;
  stepId: string;
  runId: string;
  outputHash: string;
  output: unknown;
  updatedAt: string;
}

export interface WorkflowSimulationStepResult {
  stepId: string;
  action: string;
  title?: string;
  status: "simulated" | "skipped" | "error";
  aiUsed: boolean;
  dependsOnLiveData: boolean;
  wouldRequireApproval: boolean;
  approvalReason?: string;
  preview: Record<string, unknown>;
  output: unknown;
  skippedReason?: string;
  issues: string[];
}

export interface WorkflowSimulationReviewSummary {
  accounts: string[];
  sites: string[];
  dataAccessed: string[];
  expectedFiles: string[];
  recipients: Array<{ channel: string; recipient: string; requiresApproval: boolean }>;
  aiDecisions: Array<{ stepId: string; action: string; instruction?: string }>;
  approvalSteps: string[];
  missingCapabilities: IntegrationId[];
}

export interface WorkflowSimulationResult {
  valid: boolean;
  validation: ValidationResult;
  steps: WorkflowSimulationStepResult[];
  review: WorkflowSimulationReviewSummary;
}

export type WorkflowStepErrorKind =
  | "transient"
  | "fatal"
  | "ambiguity"
  | "input_required"
  | "login_required"
  | "uncertain";

export class WorkflowStepError extends Error {
  readonly code: string;
  readonly kind: WorkflowStepErrorKind;
  readonly retryable: boolean;
  readonly question?: string;
  readonly options?: string[];
  readonly candidates?: readonly unknown[];

  constructor(
    code: string,
    message: string,
    opts: {
      kind?: WorkflowStepErrorKind;
      retryable?: boolean;
      question?: string;
      options?: string[];
      candidates?: readonly unknown[];
      cause?: unknown;
    } = {},
  ) {
    super(message, opts.cause ? { cause: opts.cause } : undefined);
    this.name = "WorkflowStepError";
    this.code = code;
    this.kind = opts.kind ?? (opts.retryable ? "transient" : "fatal");
    this.retryable = opts.retryable ?? this.kind === "transient";
    this.question = opts.question;
    this.options = opts.options;
    this.candidates = opts.candidates;
  }
}

/** Diagnostic code format accepted by Dispatcher and AutomationStore. */
const DIAGNOSTIC_CODE = /^(?!.*\d{4})[a-z][a-z0-9_.:-]{0,63}$/i;

export function toDiagnosticCode(raw: string | undefined | null, fallback = "workflow_error"): string {
  if (!raw) return fallback;
  const cleaned = raw
    .trim()
    .replace(/[^a-z0-9_.:-]+/gi, "_")
    .replace(/^[^a-z]+/i, "")
    .replace(/\d{4,}/g, "num")
    .slice(0, 64);
  return DIAGNOSTIC_CODE.test(cleaned) ? cleaned : fallback;
}

/** Non-action envelope keys reserved on `WorkflowStep`. */
export const RESERVED_STEP_KEYS = new Set<string>([
  "id",
  "action",
  "title",
  "instruction",
  "output",
  "when",
  "requireApproval",
  "onError",
  "maxRetries",
  "inputs",
]);

/**
 * Extracts flat action arguments from a `WorkflowStep`, merging `step.inputs`, flat keys,
 * `step.title` / `step.instruction` (when accepted by the action), and `step.input` cleanly
 * so a JSON step may put action arguments next to its ID.
 */
export function extractStepActionArgs(
  step: WorkflowStep,
  actionDef?: Pick<ActionDefinition, "inputFields">,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (step.inputs && typeof step.inputs === "object" && !Array.isArray(step.inputs)) {
    Object.assign(args, step.inputs);
  }
  for (const [key, value] of Object.entries(step)) {
    if (RESERVED_STEP_KEYS.has(key) || key === "input") continue;
    if (value !== undefined) args[key] = value;
  }

  const acceptsField = (name: string) =>
    actionDef ? actionDef.inputFields.some((f) => f.name === name) : true;

  if (step.title !== undefined && args.title === undefined && actionDef && acceptsField("title")) {
    args.title = step.title;
  }
  if (step.instruction !== undefined && args.instruction === undefined && acceptsField("instruction")) {
    args.instruction = step.instruction;
  }

  if (step.input !== undefined) {
    const expectsInputField = acceptsField("input");
    const isPlainObj =
      typeof step.input === "object" &&
      step.input !== null &&
      !Array.isArray(step.input) &&
      Object.getPrototypeOf(step.input) === Object.prototype;
    if (isPlainObj && actionDef && !expectsInputField) {
      Object.assign(args, step.input as Record<string, unknown>);
    } else {
      args.input = step.input;
    }
  }
  return args;
}

export type TriggerKind = Trigger["kind"];
