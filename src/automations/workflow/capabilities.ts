import type {
  IntegrationCapability,
  IntegrationId,
  WorkflowCapabilities,
  WorkflowServices,
  WorkflowSiteCapability,
} from "./types.js";

export interface WorkflowCapabilitiesDeps extends WorkflowServices {
  calendarConfigured?: boolean;
  contactsConfigured?: boolean;
  telegramConfigured?: boolean;
}

/**
 * Fast, strictly non-probing capability inspector for workflow validation, editor availability,
 * and assistant discovery. Reads only local configuration, database rows, and in-memory state —
 * never makes outbound network requests.
 */
export function buildWorkflowCapabilities(deps: WorkflowCapabilitiesDeps): WorkflowCapabilities {
  const accounts = deps.email?.listAccounts() ?? [];
  const enabledAccounts = accounts.filter((a) => a.enabled);
  const emailAccounts = enabledAccounts.map((a) => ({
    slug: a.slug,
    displayName: a.displayName,
    listening: a.listening,
  }));

  const emailCap: IntegrationCapability = {
    id: "email",
    configured: accounts.length > 0,
    available: enabledAccounts.length > 0,
    reason:
      enabledAccounts.length > 0
        ? undefined
        : deps.email
          ? "No enabled email accounts configured"
          : "Email service not configured",
    details: { accountCount: enabledAccounts.length },
  };

  const waConnected = deps.whatsapp?.isConnected() ?? false;
  const waSavedAuth = deps.whatsapp?.hasSavedAuth?.() ?? waConnected;
  const whatsappCap: IntegrationCapability = {
    id: "whatsapp",
    configured: Boolean(deps.whatsapp && waSavedAuth),
    connected: waConnected,
    available: Boolean(deps.whatsapp && waConnected),
    reason: !deps.whatsapp
      ? "WhatsApp integration not configured"
      : !waConnected
        ? waSavedAuth
          ? "WhatsApp is disconnected"
          : "WhatsApp is not linked yet"
        : undefined,
  };

  const telegramReady = deps.telegram?.isConfigured() ?? deps.telegramConfigured ?? false;
  const telegramCap: IntegrationCapability = {
    id: "telegram",
    configured: telegramReady,
    connected: telegramReady,
    available: telegramReady,
    reason: telegramReady ? undefined : "Telegram delivery is not configured",
  };

  const calendarReady = Boolean(deps.calendar) || Boolean(deps.calendarConfigured);
  const calendarCap: IntegrationCapability = {
    id: "calendar",
    configured: calendarReady,
    available: calendarReady,
    reason: calendarReady ? undefined : "CalDAV calendar is not configured",
  };

  const remindersReady = Boolean(deps.reminders);
  const remindersCap: IntegrationCapability = {
    id: "reminders",
    configured: remindersReady,
    available: remindersReady,
    reason: remindersReady ? undefined : "Reminders service is not available",
  };

  const contactsReady = Boolean(deps.contacts) || Boolean(deps.contactsConfigured);
  const contactsCap: IntegrationCapability = {
    id: "contacts",
    configured: contactsReady,
    available: contactsReady,
    reason: contactsReady ? undefined : "CardDAV contacts are not configured",
  };

  const filesReady = Boolean(deps.filesRoot && deps.filesRoot.trim().length > 0);
  const filesCap: IntegrationCapability = {
    id: "files",
    configured: filesReady,
    available: filesReady,
    reason: filesReady ? undefined : "Private automation files directory is not configured",
  };

  const browserEnabled = Boolean(
    deps.browserEnabled !== undefined ? deps.browserEnabled : deps.browserFactory,
  );
  const registeredSites = deps.sites?.list() ?? [];
  const sites: WorkflowSiteCapability[] = registeredSites.map((site) =>
    browserEnabled
      ? {
          siteId: site.siteId,
          available: true,
          origin: site.origin,
          routes: site.routes ? Object.keys(site.routes) : [],
        }
      : {
          siteId: site.siteId,
          available: false,
          reason: "browser_disabled",
        },
  );

  const browserCap: IntegrationCapability = {
    id: "browser",
    configured: browserEnabled,
    available: browserEnabled,
    reason: browserEnabled ? undefined : "Browser automation is disabled",
    details: { registeredSiteCount: registeredSites.length },
  };

  const aiAvailable = Boolean(deps.aiProvider);
  const aiCap: IntegrationCapability = {
    id: "ai",
    configured: aiAvailable,
    available: aiAvailable,
    reason: aiAvailable ? undefined : "AI provider is not configured",
    details: deps.aiProvider ? { provider: deps.aiProvider.name } : undefined,
  };

  const integrations: Record<IntegrationId, IntegrationCapability> = {
    email: emailCap,
    whatsapp: whatsappCap,
    telegram: telegramCap,
    calendar: calendarCap,
    reminders: remindersCap,
    contacts: contactsCap,
    files: filesCap,
    browser: browserCap,
    ai: aiCap,
  };

  return {
    integrations,
    emailAccounts,
    sites,
    browserEnabled,
    aiAvailable,
  };
}
