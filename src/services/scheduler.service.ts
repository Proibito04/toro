import type { AppConfig } from "../config/env.js";
import type { ReminderRow } from "../db/schema.js";
import type { Logger } from "../utils/logger.js";
import type { ApprovalService } from "./approval.service.js";
import type { MemoryService } from "./memory.service.js";

export class SchedulerService {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly memoryService: MemoryService,
    private readonly approvalService: ApprovalService,
    private readonly onReminderDue: (reminder: ReminderRow) => Promise<void>,
    private readonly logger: Logger
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.REMINDER_POLL_INTERVAL_MS);
    this.logger.info(
      { intervalMs: this.config.REMINDER_POLL_INTERVAL_MS },
      "Scheduler started (reminders & action expiration)"
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    try {
      this.approvalService.expireStaleActions();
      const due = this.memoryService.reminders.getDue();
      for (const reminder of due) {
        if (!reminder.dueAt) continue;
        const claimed = this.memoryService.reminders.markNotified(reminder.id, reminder.dueAt);
        if (!claimed) continue;
        try {
          await this.onReminderDue(claimed);
        } catch (err) {
          this.logger.error({ err, reminderId: reminder.id }, "Failed notifying due reminder");
        }
      }
    } catch (err) {
      this.logger.error({ err }, "Scheduler tick error");
    }
  }
}
