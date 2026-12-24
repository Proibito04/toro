import { aiActions } from "./actions/ai.js";
import { browserActions } from "./actions/browser.js";
import { calendarActions } from "./actions/calendar.js";
import { controlActions } from "./actions/control.js";
import { emailActions } from "./actions/email.js";
import { fileActions } from "./actions/files.js";
import { messageActions } from "./actions/messages.js";
import { reminderActions } from "./actions/reminders.js";
import { parseStringCondition } from "./conditions.js";
import { containsTemplate } from "./context.js";
import { ACTION_ID_PATTERN } from "./schema.js";
import {
  extractStepActionArgs,
  type ActionDefinition,
  type ActionFieldSpec,
  type ActionPermission,
  type IntegrationId,
  type PreviewBehavior,
  type ValidationIssue,
  type WorkflowCapabilities,
  type WorkflowStep,
} from "./types.js";

export interface AssistantActionMetadata {
  id: string;
  category: string;
  label: string;
  description: string;
  aiAssisted: boolean;
  inputFields: ActionFieldSpec[];
  outputDescription: string;
  requiredIntegrations: IntegrationId[];
  available: boolean;
  missingIntegrations: IntegrationId[];
}

export interface EditorActionMetadata extends AssistantActionMetadata {
  permissions: ActionPermission[];
  previewBehavior: PreviewBehavior;
  retryable: boolean;
  requiresApprovalByDefault: boolean;
  approvalCategory?: string;
}

export interface StepValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  missingIntegrations: IntegrationId[];
}

/**
 * Single source of truth for all workflow actions.
 * Drives execution, simulation, static validation, assistant discovery, and visual editor metadata.
 * Registering a new action makes it immediately discoverable across the entire workflow subsystem.
 */
export class ActionCatalog {
  private readonly actions = new Map<string, ActionDefinition>();

  register<TInput = Record<string, unknown>, TOutput = unknown>(
    def: ActionDefinition<TInput, TOutput>,
  ): this {
    if (!ACTION_ID_PATTERN.test(def.id)) {
      throw new Error(`Invalid action identifier: "${def.id}"`);
    }
    if (this.actions.has(def.id)) {
      throw new Error(`Duplicate workflow action registration: "${def.id}"`);
    }
    this.actions.set(def.id, def as unknown as ActionDefinition);
    return this;
  }

  get(id: string): ActionDefinition | undefined {
    return this.actions.get(id);
  }

  require(id: string): ActionDefinition {
    const found = this.actions.get(id);
    if (!found) throw new Error(`Unknown workflow action: "${id}"`);
    return found;
  }

  has(id: string): boolean {
    return this.actions.has(id);
  }

  list(): ActionDefinition[] {
    return [...this.actions.values()];
  }

  byCategory(): Record<string, ActionDefinition[]> {
    const grouped: Record<string, ActionDefinition[]> = {};
    for (const def of this.actions.values()) {
      (grouped[def.category] ??= []).push(def);
    }
    return grouped;
  }

  private availabilityFor(
    def: ActionDefinition,
    capabilities?: WorkflowCapabilities,
  ): { available: boolean; missingIntegrations: IntegrationId[] } {
    if (!capabilities) return { available: true, missingIntegrations: [] };
    // Unified router `message.send` is available if either Telegram or WhatsApp is available
    if (def.id === "message.send") {
      const tg = capabilities.integrations.telegram.available;
      const wa = capabilities.integrations.whatsapp.available;
      if (tg || wa) return { available: true, missingIntegrations: [] };
      return { available: false, missingIntegrations: ["telegram", "whatsapp"] };
    }
    const missing = def.requiredIntegrations.filter(
      (id) => !capabilities.integrations[id]?.available,
    );
    return { available: missing.length === 0, missingIntegrations: missing };
  }

  describeForAssistant(capabilities?: WorkflowCapabilities): AssistantActionMetadata[] {
    return this.list().map((def) => {
      const { available, missingIntegrations } = this.availabilityFor(def, capabilities);
      return {
        id: def.id,
        category: def.category,
        label: def.label,
        description: def.description,
        aiAssisted: Boolean(def.aiAssisted),
        inputFields: def.inputFields,
        outputDescription: def.outputDescription,
        requiredIntegrations: [...def.requiredIntegrations],
        available,
        missingIntegrations,
      };
    });
  }

  describeForEditor(capabilities?: WorkflowCapabilities): EditorActionMetadata[] {
    return this.list().map((def) => {
      const { available, missingIntegrations } = this.availabilityFor(def, capabilities);
      return {
        id: def.id,
        category: def.category,
        label: def.label,
        description: def.description,
        aiAssisted: Boolean(def.aiAssisted),
        inputFields: def.inputFields,
        outputDescription: def.outputDescription,
        requiredIntegrations: [...def.requiredIntegrations],
        available,
        missingIntegrations,
        permissions: [...def.permissions],
        previewBehavior: def.previewBehavior,
        retryable: def.retryable,
        requiresApprovalByDefault: Boolean(def.requiresApprovalByDefault),
        ...(def.approvalCategory ? { approvalCategory: def.approvalCategory } : {}),
      };
    });
  }

  /**
   * Validates a workflow step against the catalog definition, its input schema (tolerating
   * `{{...}}` template expressions statically while still checking required fields), condition
   * syntax, and optional runtime capabilities & site availability.
   */
  validateStep(
    step: WorkflowStep,
    capabilities?: WorkflowCapabilities,
    stepIndex?: number,
  ): StepValidationResult {
    const issues: ValidationIssue[] = [];
    const missingIntegrations: IntegrationId[] = [];
    const def = this.get(step.action);

    if (!def) {
      issues.push({
        code: "unknown_action",
        severity: "error",
        message: `Step "${step.id}" uses unregistered action "${step.action}".`,
        stepId: step.id,
        stepIndex,
        fixHint: "Select an action from the registered workflow action catalog.",
      });
      return { valid: false, issues, missingIntegrations };
    }

    if (typeof step.when === "string") {
      try {
        parseStringCondition(step.when);
      } catch (err) {
        issues.push({
          code: "invalid_condition",
          severity: "error",
          message: `Step "${step.id}" has an invalid "when" condition: ${err instanceof Error ? err.message : String(err)}`,
          stepId: step.id,
          stepIndex,
          fixHint: 'Use a valid condition like "{{unanswered.length}} > 0" or a structured { field, op, value } object.',
        });
      }
    }

    const args = extractStepActionArgs(step, def);
    const hasTemplates = containsTemplate(args);

    // Always verify declared required fields exist
    for (const field of def.inputFields) {
      if (field.required && (args[field.name] === undefined || args[field.name] === "")) {
        issues.push({
          code: "missing_required_field",
          severity: "error",
          message: `Step "${step.id}" (${def.id}) is missing required field "${field.name}".`,
          path: `checklist[${stepIndex ?? 0}].${field.name}`,
          stepId: step.id,
          stepIndex,
          fixHint: `Provide "${field.name}": ${field.description}.`,
        });
      }
    }

    // If no template placeholders exist in args, validate strictly with Zod right now
    if (!hasTemplates) {
      const parsed = def.inputSchema.safeParse(args);
      if (!parsed.success) {
        for (const zIssue of parsed.error.issues) {
          issues.push({
            code: "invalid_step_input",
            severity: "error",
            message: `Step "${step.id}" (${def.id}) invalid input${zIssue.path.length ? ` at "${zIssue.path.join(".")}"` : ""}: ${zIssue.message}`,
            path: zIssue.path.length ? `${step.id}.${zIssue.path.join(".")}` : step.id,
            stepId: step.id,
            stepIndex,
          });
        }
      }
    }

    if (capabilities) {
      const dynamicIntegrations = def.resolveRequiredIntegrations
        ? def.resolveRequiredIntegrations(args)
        : [];
      const required = [...new Set([...def.requiredIntegrations, ...dynamicIntegrations])];

      for (const integration of required) {
        const cap = capabilities.integrations[integration];
        if (!cap?.available) {
          missingIntegrations.push(integration);
          issues.push({
            code: "missing_capability",
            severity: "error",
            message: `Step "${step.id}" (${def.id}) requires "${integration}" which is currently unavailable${cap?.reason ? ` (${cap.reason})` : ""}.`,
            stepId: step.id,
            stepIndex,
            fixHint: `Configure or connect the "${integration}" integration before activating this workflow.`,
          });
        }
      }

      // Check siteId against registered sites when literal
      if (
        def.category === "browser" &&
        typeof args.siteId === "string" &&
        !containsTemplate(args.siteId)
      ) {
        const siteCap = capabilities.sites.find((s) => s.siteId === args.siteId);
        if (!siteCap) {
          issues.push({
            code: "unknown_site",
            severity: "error",
            message: `Step "${step.id}" references unregistered browser siteId "${args.siteId}".`,
            stepId: step.id,
            stepIndex,
            fixHint: "Choose one of the approved sites registered in Toro's SiteRegistry.",
          });
        } else if (!siteCap.available) {
          issues.push({
            code: "site_unavailable",
            severity: "error",
            message: `Site "${args.siteId}" used by step "${step.id}" is currently unavailable (${siteCap.reason}).`,
            stepId: step.id,
            stepIndex,
          });
        }
      }
    }

    return {
      valid: issues.every((i) => i.severity !== "error"),
      issues,
      missingIntegrations: [...new Set(missingIntegrations)],
    };
  }
}

/**
 * Builds the default action catalog for all built-in categories.
 * browser, email, files, whatsapp, telegram, calendar, reminders, ai, control.
 */
export function createDefaultActionCatalog(): ActionCatalog {
  const catalog = new ActionCatalog();
  for (const def of [
    ...browserActions,
    ...emailActions,
    ...fileActions,
    ...messageActions,
    ...calendarActions,
    ...reminderActions,
    ...aiActions,
    ...controlActions,
  ]) {
    catalog.register(def);
  }
  return catalog;
}
