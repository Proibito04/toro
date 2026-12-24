import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BrowserSession, Execution } from "../contracts.js";
import { BrowserError } from "../browser/errors.js";
import type { RecoveryRequest } from "../learning/recovery.js";
import type { Control as Choice, Recovery } from "./agent.js";
import { NavigationStop } from "./budget.js";

const revision = z.string().uuid();
const coordinate = z.number().min(0).max(1);
const command = z.discriminatedUnion("action", [
  z.object({
    revision,
    action: z.enum(["start", "pause", "stop", "discard", "select", "confirm", "return"]),
    ref: z.string().uuid().optional(),
  }).strict(),
  z.object({ revision, action: z.enum(["tap", "move"]), x: coordinate, y: coordinate }).strict(),
  z.object({ revision, action: z.literal("scroll"), dy: z.number().int().min(-800).max(800) }).strict(),
]);
const same = (a: Omit<Choice, "ref">, b: Omit<Choice, "ref">) =>
  a.role === b.role && a.name === b.name && a.action === b.action && a.input === b.input;

type Demo = {
  ctx: Execution;
  session: BrowserSession;
  request: Recovery & Pick<RecoveryRequest, "motion" | "hit">;
  moving?: Promise<void>;
  busy?: boolean;
  revision: string;
  phase: "ready" | "recording" | "paused" | "review" | "executing";
  choices: Choice[];
  selected?: Choice;
  steps: string[];
  done: (result: "confirmed" | "return") => void;
  fail: (reason: Error) => void;
};

/** A manual demonstration uses semantic targets from the same authorized region as replay.
 * No general keyboard, coordinates, frames or owner input are recorded here. */
export class Teaching {
  private active = new Map<string, Demo>();

  view(runId: string) {
    const demo = this.active.get(runId);
    if (!demo) return null;
    const { revision, phase, choices, selected, steps } = demo;
    return { revision, phase, choices: phase === "recording" ? choices : [], selected, steps };
  }

  async offer(ctx: Execution, session: BrowserSession, request: Demo["request"]) {
    const id = ctx.run.id;
    if (this.active.has(id)) throw new NavigationStop("busy");
    await this.verify(ctx, session);
    let resolve!: Demo["done"];
    let reject!: Demo["fail"];
    const promise = new Promise<"confirmed" | "return">((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const demo: Demo = {
      ctx,
      session,
      request,
      revision: randomUUID(),
      phase: "ready",
      choices: [],
      steps: [],
      done: resolve,
      fail: reject,
    };
    this.active.set(id, demo);
    const abort = () => reject(new NavigationStop("blocked"));
    ctx.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 10 * 60_000);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", abort);
      this.active.delete(id);
    }
  }

  private async verify(ctx: Execution, session: BrowserSession) {
    ctx.guard();
    const state = await session.check();
    ctx.guard();
    if (state !== "signed_in") throw new BrowserError(state === "login" ? "login_required" : "account_mismatch");
  }

  private async choices(demo: Demo) {
    const { controls } = await demo.request.snapshot();
    return controls
      .filter(
        (c) =>
          (["download", "click"].includes(c.action) && ["link", "button"].includes(c.role)) ||
          (["select", "fill"].includes(c.action) && !!c.input),
      )
      .map(({ name, role, action, input }) => ({ ref: randomUUID(), name, role, action, input }));
  }

  private async press(demo: Demo, choice: Choice) {
    const { controls } = await demo.request.snapshot();
    const matches = controls.filter((c) => same(c, choice));
    if (matches.length !== 1) throw new NavigationStop("blocked");
    await this.verify(demo.ctx, demo.session);
    const result = await demo.request.act(choice.action, matches[0].ref, choice.input);
    if (!result.verified) throw new NavigationStop("unverified");
  }

  async control(id: string, raw: unknown) {
    const input = command.parse(raw);
    const { revision, action } = input;
    const demo = this.active.get(id);
    if (!demo || demo.revision !== revision || demo.busy || demo.phase === "executing") throw new NavigationStop("blocked");
    const { ctx, session, request } = demo;
    if ((action === "tap" || action === "select") && demo.phase !== "recording") throw new NavigationStop("blocked");
    if (action === "move" || action === "scroll") {
      if (demo.phase !== "recording" || !request.motion) throw new NavigationStop("blocked");
      // Bound the queue even if a client floods the viewer. Motion never advances the lesson.
      if (!demo.moving) {
        demo.moving = request.motion(input.action === "scroll"
          ? { type: "scroll", dy: input.dy } : { type: "move", x: input.x, y: input.y });
        try {
          await demo.moving;
        } catch (error) {
          demo.fail(new NavigationStop("blocked"));
          throw error;
        } finally {
          demo.moving = undefined;
        }
      }
      return this.view(id);
    }
    // Invalidate simultaneous taps before yielding.
    demo.busy = true;
    demo.revision = randomUUID();
    try {
      if (demo.moving) await demo.moving;
      if (action === "discard") {
        request.endTeaching?.("discard");
        demo.fail(new NavigationStop("blocked"));
        return null;
      }
      await this.verify(ctx, session);
      if (action === "return") {
        request.endTeaching?.("return");
        demo.done("return");
        return null;
      }
      if (action === "start" && ["ready", "paused"].includes(demo.phase)) {
        demo.choices = await this.choices(demo);
        demo.phase = "recording";
      } else if ((action === "select" || action === "tap") && demo.phase === "recording") {
        let choice: Choice | undefined;
        if (input.action === "tap") {
          const hit = await request.hit?.(input.x, input.y);
          const matches = hit && demo.choices.filter((candidate) => same(hit, candidate));
          // Don't leave an older download selected if the owner just clicked a different item.
          demo.selected = undefined;
          if (matches?.length !== 1) return { ...this.view(id)!, missed: true };
          choice = matches[0];
        } else if (input.action === "select") choice = demo.choices.find((c) => c.ref === input.ref);
        if (!choice) throw new NavigationStop("blocked");
        if (choice.action === "download") demo.selected = choice;
        else {
          // Leave room for the first navigation and the final download in the 12-step workflow.
          if (demo.steps.length >= 10) throw new NavigationStop("blocked");
          demo.phase = "executing";
          await this.press(demo, choice);
          demo.steps.push(choice.name);
          demo.selected = undefined;
          demo.choices = await this.choices(demo);
          demo.phase = "recording";
        }
      } else if (action === "pause" && demo.phase === "recording") {
        demo.phase = "paused";
      } else if (action === "stop" && demo.selected && ["paused", "recording"].includes(demo.phase)) {
        demo.phase = "review";
      } else if (action === "confirm" && demo.phase === "review" && demo.selected) {
        demo.phase = "executing";
        await this.press(demo, demo.selected);
        if (!request.done()) throw new NavigationStop("unverified");
        demo.done("confirmed");
        return null;
      } else throw new NavigationStop("blocked");
      return this.view(id);
    } catch (error) {
      if (error instanceof BrowserError || demo.phase === "executing") {
        demo.fail(error instanceof Error ? error : new NavigationStop("blocked"));
      }
      throw error;
    } finally {
      demo.busy = false;
    }
  }
}
