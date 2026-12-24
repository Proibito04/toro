/**
 * Talks to one T3 Code server over MCP (`<url>/mcp`), the interface T3 supports for outside agents.
 *
 * It uses MCP protocol 2026-07-28 instead of the MCP SDK (which stops at 2025-11-25): T3 serves its
 * event feed only on the newer one. That protocol has no session handshake: every request names the
 * protocol in `_meta` and repeats the method and target in the Mcp-Method and Mcp-Name headers.
 */

const PROTOCOL_VERSION = "2026-07-28";

export type T3ErrorKind = "unreachable" | "signed_out" | "refused";

export class T3Error extends Error {
  /** What Toro's REST API answers */
  readonly statusCode: number;

  constructor(
    message: string,
    readonly kind: T3ErrorKind,
    /** T3's own failure code, such as `thread_not_found` */
    readonly code?: string
  ) {
    super(message);
    this.name = "T3Error";
    this.statusCode = kind !== "refused" ? 503 : code === "thread_not_found" ? 404 : 400;
  }
}

export interface T3Environment {
  environmentId: string;
  serverVersion: string;
}

export interface T3ClientOptions {
  /** Origin of the T3 server, without a trailing slash */
  url: string;
  /** Read for every request, so a new sign-in works without a restart. Throws when there is none. */
  accessToken: () => string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

export type T3EventName = "thread.run_settled" | "thread.needs_input" | "thread.input_resolved";

export interface T3EventPage {
  events: Array<{ data: Json }>;
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

export class T3Client {
  private nextId = 0;

  constructor(private readonly options: T3ClientOptions) {}

  /** Public: answers without a sign-in, so it tells "T3 is down" from "Toro is signed out". */
  async environment(): Promise<T3Environment> {
    const res = await t3Fetch(this.options, "/.well-known/t3/environment", { headers: { accept: "application/json" } });
    const environment = parseJson(await readT3Body(this.options, res));
    if (!res.ok || typeof environment !== "object" || environment === null || Array.isArray(environment)) {
      throw new T3Error(`T3 answered with error ${res.status}`, "unreachable");
    }
    return environment as T3Environment;
  }

  /** Calls one of T3's MCP tools and returns its structured result. */
  async callTool<T>(name: string, args: Json = {}): Promise<T> {
    const result = await this.request("tools/call", { name, arguments: args }, name);
    const text = (result.content as Array<{ type: string; text?: string }> | undefined)?.find((c) => c.type === "text")?.text;
    const data = result.structuredContent ?? parseJson(text);
    if (result.isError) {
      const failure = (parseJson(text) ?? data) as { code?: string; message?: string } | undefined;
      // T3's own text sends the reader to tools that Toro does not offer
      if (failure?.code === "thread_not_found") throw new T3Error("T3 does not have this thread", "refused", failure.code);
      throw new T3Error(failure?.message ?? text ?? `T3 could not run ${name}`, "refused", failure?.code);
    }
    if (data === undefined) throw new T3Error(`T3 sent no result for ${name}`, "refused");
    return data as T;
  }

  async pollEvents(name: T3EventName, cursor: string | null): Promise<T3EventPage> {
    return (await this.request("events/poll", { name, arguments: {}, cursor }, name)) as unknown as T3EventPage;
  }

  private async request(method: string, params: Json, target: string): Promise<Json> {
    const id = ++this.nextId;
    const res = await t3Fetch(this.options, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.accessToken()}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": method,
        "mcp-name": target,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "toro", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    if (res.status === 401) {
      await res.body?.cancel();
      throw new T3Error("T3 no longer accepts Toro's sign-in. On the server run: npm run cli -- t3 connect", "signed_out");
    }
    const body = await readT3Body(this.options, res);
    const reply = messages(res.headers.get("content-type") ?? "", body).find((m) => m.id === id) as
      | { result?: Json; error?: { message?: string } }
      | undefined;
    if (reply?.error) throw new T3Error(reply.error.message ?? `T3 refused ${method}`, "refused");
    if (!res.ok || !reply?.result) {
      throw new T3Error(`T3 answered with error ${res.status}`, res.status >= 500 ? "unreachable" : "refused");
    }
    return reply.result;
  }
}

/** Never follows a redirect: the sign-in must not reach another address. */
export async function t3Fetch(
  options: { url: string; fetchImpl?: typeof fetch; timeoutMs?: number },
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  try {
    return await (options.fetchImpl ?? fetch)(`${options.url}${path}`, {
      ...init,
      redirect: "error",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  } catch (err) {
    throw unreachable(options, err);
  }
}

/** The connection can also fail, or time out, after the headers arrived. */
export async function readT3Body(options: { url: string }, res: Response): Promise<string> {
  return res.text().catch((err) => { throw unreachable(options, err); });
}

function unreachable({ url }: { url: string }, err: unknown): T3Error {
  const timedOut = err instanceof Error && err.name === "TimeoutError";
  return new T3Error(timedOut ? "T3 did not answer in time" : `T3 is not running at ${url}`, "unreachable");
}

function messages(contentType: string, body: string): Json[] {
  const parts = contentType.includes("text/event-stream")
    ? body.split(/\r?\n\r?\n/).map((event) =>
        event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n"))
    : [body];
  return parts.map(parseJson).filter((m): m is Json => typeof m === "object" && m !== null);
}

export function parseJson(text: string | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
