import { newId } from "../utils/ids.js";
import { occurrences } from "./calendar.js";
import type { Automation, Controls, Definition, Registry, Run, RunStore } from "./contracts.js";

/** Transport-independent commands. Only the owner adapters receive mutation rights. */
export class AutomationControls implements Controls {
  constructor(
    private readonly store: RunStore,
    private readonly registry: Registry,
    private readonly clock: () => Date = () => new Date(),
    private readonly cancelRun: (id: string) => Run = id => store.cancel(id),
    private readonly warning?: (config: Automation) => string | undefined,
  ) {}

  list() { return this.store.list(); }
  history(id: string) { return this.store.history(id); }
  inspectRun(runId: string) {
    return { run: this.store.run(runId), attempts: this.store.attempts?.(runId) ?? [] };
  }
  inspect(id: string) {
    const config = this.store.get(id);
    return {
      config,
      warning: this.warning?.(config),
      next: config.retired ? [] : occurrences(config.trigger, this.clock()),
      last: this.store.history(id, 1)[0] ?? null,
    };
  }

  private next(def: Definition) {
    return occurrences(def.trigger, this.clock())[0] ?? null;
  }

  create(input: unknown) {
    const def = this.registry.validate(input);
    if (def.handler === "workflow") throw new Error("Save a workflow draft and review its simulation first.");
    if (def.handler === "browser_task") throw new Error("Use a private task request");
    return this.store.create(def, this.next(def));
  }

  update(id: string, revision: number, input: unknown) {
    const def = this.registry.validate(input);
    if (def.handler === "workflow" || this.store.get(id).handler === "workflow") {
      throw new Error("Edit a workflow draft and review its simulation first.");
    }
    if (def.handler === "browser_task" || this.store.get(id).handler === "browser_task") throw new Error("Use a private task request");
    return this.store.update(id, revision, def, this.next(def));
  }

  change(id: string, revision: number, state: "pause" | "resume" | "retire") {
    const config = this.store.get(id);
    if (state !== "resume") return this.store.setState(id, revision, state);
    this.validateSaved(config);
    const warning = this.warning?.(config);
    if (warning) throw new Error(warning);
    return this.store.setState(id, revision, state, this.next(config));
  }

  private validateSaved(config: Automation) {
    const { name, handler, version, parameters, trigger, mode } = config;
    this.registry.validate({ name, handler, version, parameters, trigger, mode });
  }

  submit(id: string, revision: number, preview: boolean, requestId?: string) {
    const config = this.store.get(id);
    this.validateSaved(config);
    if (config.handler === "browser_task") throw new Error("Use a private task request");
    if (!preview && config.mode !== "live") throw new Error("Use preview or review a live revision first");
    const kind = preview ? "preview" : "manual";
    const event = requestId ? `${kind}:${revision}:${requestId}` : newId(kind);
    return this.store.admit(id, revision, event, { preview });
  }

  cancel(runId: string) { return this.cancelRun(runId); }
  retry(runId: string) {
    const run = this.store.run(runId);
    if (run.preview) throw new Error("Start a fresh preview");
    if (run.status !== "failed" && run.status !== "review") throw new Error("Run cannot be safely retried");
    this.validateSaved(this.store.get(run.automationId));
    return this.store.retry(runId);
  }
}
