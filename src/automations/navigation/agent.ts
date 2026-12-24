import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { BrowserSession, Execution } from "../contracts.js";
import { isOwnerPause } from "../dispatcher.js";
import { BrowserError } from "../browser/errors.js";
import { PARAMS, type Param } from "../learning/workflow.js";
import { siteAccountOf } from "./owner.js";
import { NavigationBudget, NavigationStop, accountKey, type Mode } from "./budget.js";

export type Control = {
  ref: string;
  role: string;
  name: string;
  action: string;
  input?: Param;
};
export interface Recovery {
  mode: Mode;
  endTeaching?(reason: "return" | "discard"): void;
  snapshot(): Promise<{ state: string; controls: Control[] }>;
  act(action: string, ref: string, input?: string): Promise<{ verified: boolean; artifact?: string }>;
  done(): boolean;
}
type Grant = {
  ctx: Execution;
  session: BrowserSession;
  request: Recovery;
  boundary: () => Promise<void>;
  epoch?: () => number;
  event: (step: string, outcome: "attempted" | "verified" | "blocked") => void;
};
const proposal = z
  .object({
    action: z.enum(["navigate", "click", "fill", "select", "scroll", "wait", "download", "request_login", "close"]),
    ref: z.string().uuid().optional(),
    input: z.enum(PARAMS).optional(),
    tokens: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();
export interface Navigator {
  propose(controls: readonly Control[], signal: AbortSignal, previous?: string): Promise<z.infer<typeof proposal>>;
}

const actions = ["snapshot", ...proposal.shape.action.options];
const allowed = new Set(actions.map((a) => "browser_" + a));
const target = z.object({ ref: z.string().uuid(), input: proposal.shape.input }).strict();
const empty = z.object({}).strict();
const targetRequired = (name: string) => !["snapshot", "close", "request_login"].includes(name);
const safeLabel = (label: string) =>
  /^[\p{L} '’_-]{1,60}$/u.test(label) &&
  !/password|otp|codice|secret|token|cookie|ignore|prompt|credenzial|accesso/i.test(label);

function siteAccountScope(parameters: Record<string, unknown>): string {
  const ref = siteAccountOf(parameters);
  if (!ref) throw new NavigationStop("blocked");
  return accountKey(ref.siteId, ref.account);
}

/** A private MCP server for one worker claim. The linked transport is the caller capability.
 * There is no bearer string in any prompt and no bridge to general Toro tools or stdio. */
export async function connectRecovery(grant: Grant, budget: NavigationBudget, now = Date.now) {
  const { ctx, session, request } = grant;
  const id = ctx.run.id;
  const scope = siteAccountScope(ctx.config.parameters);
  const origin = session.origin;
  const epoch = grant.epoch?.();
  let expires = now() + 60_000;
  let revoked = false;
  let pending = false;
  const refs = new Map<string, { control: Control; state: string }>();
  const revoke = () => {
    revoked = true;
    refs.clear();
  };
  ctx.signal.addEventListener("abort", revoke, { once: true });
  const check = () => {
    ctx.guard();
    if (
      revoked ||
      epoch !== grant.epoch?.() ||
      ctx.signal.aborted ||
      now() >= expires ||
      ctx.run.id !== id ||
      session.origin !== origin ||
      scope !== siteAccountScope(ctx.config.parameters)
    ) {
      revoke();
      throw new NavigationStop("blocked");
    }
  };
  async function verify() {
    check();
    const status = await session.check();
    check();
    if (status !== "signed_in") {
      revoke();
      throw new BrowserError(status === "login" ? "login_required" : "account_mismatch");
    }
  }
  async function invoke(name: string, args: unknown) {
    if (!allowed.has(name) || pending) throw new NavigationStop("blocked");
    pending = true;
    try {
      check();
      const action = name.slice("browser_".length);
      const input = targetRequired(action) ? target.parse(args) : (empty.parse(args), undefined);
      await grant.boundary();
      check();
      return await budget.charge(id, request.mode, "tool", async () => {
        await verify();
        grant.event(name, "attempted");
        if (action === "close") {
          revoke();
          return { closed: true };
        }
        if (action === "request_login") {
          // A model cannot manufacture an authentication challenge. verify() checked the provider.
          return { required: false };
        }
        const snapshot = await request.snapshot();
        check();
        if (action === "snapshot") {
          refs.clear();
          const controls: Control[] = [];
          for (const control of snapshot.controls.slice(0, 40)) {
            if (
              !safeLabel(control.name) ||
              !/^(button|link|combobox|textbox|option|region|route|condition)$/.test(control.role) ||
              !allowed.has("browser_" + control.action) ||
              !targetRequired(control.action)
            )
              continue;
            const { name, role, action, input } = control;
            if (input !== undefined && !PARAMS.includes(input)) continue;
            const ref = randomUUID();
            refs.set(ref, { control, state: snapshot.state });
            controls.push({ ref, name, role, action, ...(input && { input }) });
          }
          return { controls };
        }
        const bound = refs.get(input!.ref);
        refs.clear();
        if (
          !bound ||
          bound.state !== snapshot.state ||
          action !== bound.control.action ||
          ["select", "fill"].includes(action) !== Boolean(input?.input) ||
          bound.control.input !== input?.input
        )
          throw new NavigationStop("blocked");
        const matches = snapshot.controls.filter(
          (c) =>
            c.role === bound.control.role &&
            c.name === bound.control.name &&
            c.action === action &&
            c.input === bound.control.input,
        );
        if (matches.length !== 1) throw new NavigationStop("blocked");
        check();
        const result = await request.act(action, matches[0].ref, input?.input);
        check();
        // State and labels stay inside the adapter. Never persist its transient references.
        budget.progress(
          id,
          snapshot.state,
          JSON.stringify([action, bound.control.role, bound.control.name]),
          result.verified,
        );
        grant.event(name, result.verified ? "verified" : "blocked");
        if (!result.verified && action === "download") throw new NavigationStop("unverified");
        return { verified: result.verified, ...(result.verified && result.artifact ? { artifact: randomUUID() } : {}) };
      });
    } finally {
      pending = false;
    }
  }

  const server = new Server({ name: "toro-browser", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: actions.map((action) => ({
      name: "browser_" + action,
      inputSchema: {
        type: "object" as const,
        additionalProperties: false,
        properties: targetRequired(action)
          ? {
              ref: { type: "string" },
              ...(["select", "fill"].includes(action) ? { input: { enum: [...PARAMS] } } : {}),
            }
          : {},
        required: targetRequired(action) ? ["ref"] : [],
      },
    })),
  }));
  let failure: Error | undefined;
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const data = await invoke(params.name, params.arguments ?? {});
      return { content: [{ type: "text", text: JSON.stringify(data) }] };
    } catch (error) {
      failure =
        isOwnerPause(error) || error instanceof BrowserError || error instanceof NavigationStop
          ? error
          : new NavigationStop("blocked");
      revoke();
      return { isError: true, content: [{ type: "text", text: "browser_action_refused" }] };
    }
  });
  const client = new Client({ name: "toro-recovery", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return {
    client,
    revoke,
    async call(action: string, args: Record<string, string> = {}) {
      const result = await client.callTool({ name: "browser_" + action, arguments: args }, undefined, {
        signal: ctx.signal,
        timeout: 60_000,
      });
      if (result.isError) throw failure ?? new NavigationStop("blocked");
      if (action === "close") return {};
      check();
      // Renew only after a successful authenticated MCP round trip.
      expires = now() + 60_000;
      return JSON.parse((result.content as Array<{ text: string }>)[0].text) as { controls?: Control[] };
    },
    async close() {
      revoke();
      ctx.signal.removeEventListener("abort", revoke);
      await Promise.allSettled([client.close(), server.close()]);
    },
  };
}

export async function recover(grant: Grant, budget: NavigationBudget, agent?: Navigator) {
  const { ctx, request } = grant;
  const id = ctx.run.id;
  const scope = siteAccountScope(ctx.config.parameters);
  if (!agent) throw new NavigationStop("agent_unavailable");
  if (request.mode === "repair" && budget.suspended(scope)) throw new NavigationStop("repair_suspended");
  const release = budget.acquire(id, request.mode, ctx.token);
  let link: Awaited<ReturnType<typeof connectRecovery>> | undefined;
  try {
    link = await connectRecovery(grant, budget);
    let previous: string | undefined;
    while (!request.done()) {
      const { controls } = await link.call("snapshot");
      if (!controls?.length) throw new NavigationStop("blocked");
      const next = await budget.charge(
        id,
        request.mode,
        "model",
        async () => {
          try {
            return proposal.parse(await agent.propose(controls, ctx.signal, previous));
          } catch {
            throw new NavigationStop("agent_unavailable");
          }
        },
        (result) => result.tokens,
      );
      if (next.action === "close") throw new NavigationStop("blocked");
      previous = next.action;
      await link.call(next.action, {
        ...(next.ref ? { ref: next.ref } : {}),
        ...(next.input ? { input: next.input } : {}),
      });
    }
    budget.resolve(id);
  } finally {
    await link?.close();
    release();
    if (request.mode === "repair") budget.repair(scope, id, request.done());
  }
}
