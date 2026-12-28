import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { listPhoneItems, type PhoneItem, type PhoneItemSources } from "../services/phone-notifications.js";
import type { PushService } from "../services/push.service.js";
import { clip } from "../utils/text.js";
import { mobileDecision } from "./decisions.routes.js";
import { requireService } from "./mobile-support.js";
import type { ApiServerDeps } from "./server.js";

declare module "./server.js" {
  interface ApiServerDeps {
    /** Absent = Firebase is not set up: the app checks every 15 minutes instead */
    pushService?: PushService;
    supervision?: PhoneItemSources["supervision"] & Pick<import("../automations/supervision/index.js").Supervision,"find">;
    logins?: PhoneItemSources["logins"];
  }
}

const device = z.object({ token: z.string().trim().min(1).max(4096) }).strict();
const MAX_BODY = 300;

/** What the notification says. The app writes the title of a proposal from its type. */
function describe(deps: ApiServerDeps, { kind, id }: PhoneItem) {
  if (kind === "workflow") return { title: "Automazione in attesa", body: "Apri Toro per continuare." };
  if (kind === "run") return {title:"Attività nel browser",body:"Apri Toro per continuare."};
  if (kind === "login") return { title: "Accesso richiesto", body: "Apri Toro per continuare." };
  if (kind === "alert") {
    const entry = requireService(deps.attentionService).getBoardEntry(id);
    return entry && {
      title: `${entry.senderName || entry.conversation.title} · ${entry.platform}`,
      body: clip(entry.summary || entry.messages.at(-1)?.content || "", MAX_BODY),
    };
  }
  if (kind === "reminder") {
    const reminder = deps.memoryService.reminders.get(id);
    return reminder && { title: reminder.title, body: clip(reminder.notes ?? "", MAX_BODY) };
  }
  const row = deps.approvalService.getAction(id);
  if (!row) return null;
  const { actionType, phase, summary, previewText } = mobileDecision(deps, row);
  return { title: "", body: clip(summary || previewText, MAX_BODY), actionType, phase };
}

export function registerNotificationRoutes(app: FastifyInstance, deps: ApiServerDeps) {
  // The full content of the phone's notification shade: the app shows what is new and removes the rest
  app.get("/api/mobile/notifications", async () => ({
    items: listPhoneItems({
      attentionService: requireService(deps.attentionService),
      approvalService: deps.approvalService,
      reminders: deps.memoryService.reminders,
      logins: deps.logins,
      supervision: deps.supervision,
      workflowMonitor: deps.workflowMonitor,
    }).flatMap((item) => {
      const text = describe(deps, item);
      return text ? [{ ...item, ...text }] : [];
    }),
  }));

  app.get("/api/mobile/push", async () => ({ firebase: deps.pushService?.appConfig ?? null }));

  app.post("/api/mobile/push/devices", async (req) => {
    requireService(deps.pushService).devices.add(device.parse(req.body).token);
    return { ok: true };
  });
}
