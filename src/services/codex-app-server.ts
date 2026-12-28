import { once } from "node:events";
import WebSocket, { type RawData } from "ws";

export interface CodexThread {
  id: string;
  source: string;
  cwd: string;
  status: { type: string };
  name: string | null;
  preview: string;
  createdAt: number;
  updatedAt: number;
  forkedFromId: string | null;
}

interface Item {
  type: string;
  text?: string;
  command?: string;
  content?: Array<{ type: string; text?: string }>;
}

interface Turn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error?: { message: string } | null;
  items: Item[];
  durationMs: number | null;
}

interface Notification {
  method: string;
  params: { threadId?: string; turnId?: string; turn?: Turn; item?: Item };
}

export interface TurnSummary {
  id: string;
  status: Turn["status"];
  prompt: string;
  responseText: string;
  durationMs: number | null;
}

function summarizeTurn(turn: Turn): TurnSummary {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const prompt = items
    .filter((i) => i.type === "userMessage")
    .flatMap((i) => i.content ?? [])
    .map((c) => c.type === "text" ? c.text : "[" + c.type + "]")
    .join("\n");
  const answer = items.findLast((i) => i.type === "agentMessage")?.text;
  return {
    id: turn.id,
    status: turn.status,
    durationMs: turn.durationMs,
    prompt,
    responseText: turn.error?.message || answer || "",
  };
}

/** A short-lived client of the same local daemon used by Codex Remote Control. */
export class CodexAppServer {
  private sequence = 0;
  private readonly pending = new Map<number, (error: Error | null, result?: unknown) => void>();
  private onNotification?: (event: Notification) => void;
  private onDisconnect?: (error: Error) => void;
  private isDisconnected = false;

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (data: RawData) => {
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        this.disconnected(new Error("Invalid message from Codex app server"));
        socket.terminate();
        return;
      }
      if (!message || typeof message !== "object") return;
      // The daemon may broadcast approval requests. Only a human client should answer them.
      if (message.method) {
        if (message.id == null) this.onNotification?.(message);
        return;
      }
      const rpcError = message.error
        ? new Error(typeof message.error.message === "string" ? message.error.message : JSON.stringify(message.error))
        : null;
      this.pending.get(message.id)?.(rpcError, message.result);
    });
    socket.on("error", (error) => this.disconnected(error));
    socket.on("close", () => this.disconnected(new Error("Codex app server disconnected")));
  }

  private disconnected(error: Error): void {
    if (this.isDisconnected) return;
    this.isDisconnected = true;
    const inflight = [...this.pending.values()];
    this.pending.clear();
    for (const finish of inflight) finish(error);
    this.onDisconnect?.(error);
  }

  static async connect(socketPath: string): Promise<CodexAppServer> {
    const socket = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 2500 });
    const server = new CodexAppServer(socket);
    try {
      await once(socket, "open");
      await server.request("initialize", {
        clientInfo: { name: "toro", title: "Toro", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      socket.send(JSON.stringify({ method: "initialized", params: {} }));
      return server;
    } catch (err) {
      socket.terminate();
      throw err;
    }
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close();
    else if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate();
  }

  private request<T>(method: string, params: object): Promise<T> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Codex app server disconnected"));
    }
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const finish = (error: Error | null, result?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result as T);
      };
      const timer = setTimeout(() => finish(new Error(`Codex ${method} timed out`)), 15000);
      timer.unref?.();
      this.pending.set(id, finish);
      try {
        this.socket.send(JSON.stringify({ id, method, params }), (err) => {
          if (err) finish(err);
        });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async list(filter: { cwd?: string[]; includedThreadIds?: string[]; limit: number; exec?: boolean }) {
    const { exec, ...params } = filter;
    const result = await this.request<{ data: CodexThread[] }>("thread/list", {
      ...params,
      sortKey: "updated_at",
      currentAccountOnly: true,
      ...(exec ? { sourceKinds: ["exec"] } : {}),
    });
    return result.data;
  }

  async lookup(id: string, cwd: string): Promise<CodexThread | null> {
    const threads = await this.list({ includedThreadIds: [id], limit: 1 });
    return threads.find((t) => t.id === id && t.cwd === cwd) ?? null;
  }

  async recentTurns(threadId: string, limit = 3): Promise<TurnSummary[]> {
    const { data } = await this.request<{ data: Turn[] }>("thread/turns/list", {
      threadId, limit, sortDirection: "desc", itemsView: "summary", deferImages: true,
    });
    return data.map(summarizeTurn);
  }

  async open(options: {
    threadId?: string;
    cwd: string;
    sandbox?: string;
    model?: string;
  }): Promise<CodexThread> {
    const { threadId, cwd, ...settings } = options;
    const result = await this.request<{ thread: CodexThread }>(
      threadId ? "thread/resume" : "thread/start",
      {
        ...(threadId ? { threadId, excludeTurns: true } : { cwd }),
        ...settings,
        ...(settings.sandbox ? { approvalPolicy: "never" } : {}),
      }
    );
    return result.thread;
  }

  async fork(threadId: string): Promise<CodexThread> {
    const { thread } = await this.request<{ thread: CodexThread }>("thread/fork", {
      threadId, excludeTurns: true,
    });
    return thread;
  }

  async rename(threadId: string, title: string): Promise<void> {
    const name = `Toro · ${title.replace(/\s+/g, " ").trim().slice(0, 100)}`;
    await this.request("thread/name/set", { threadId, name });
  }

  async interrupt(threadId: string, turnId: string): Promise<void> {
    await this.request("turn/interrupt", { threadId, turnId });
  }

  async runTurn(options: {
    threadId: string;
    prompt: string;
    images: string[];
    model?: string;
    signal: AbortSignal;
    onProgress: (event: string) => void;
  }): Promise<string> {
    const { threadId, signal } = options;
    signal.throwIfAborted();
    let cancel: (() => void) | undefined;
    try {
      // Notifications can arrive in the same socket read as the turn/start response.
      const queued: Notification[] = [];
      this.onNotification = (event) => {
        if (event.params?.threadId === threadId && ["item/completed", "turn/completed"].includes(event.method)) {
          queued.push(event);
        }
      };
      const { turn } = await this.request<{ turn: Turn }>("turn/start", {
        threadId, model: options.model,
        input: [
          ...options.images.map((path) => ({ type: "localImage", path })),
          { type: "text", text: options.prompt, text_elements: [] },
        ],
      });

      let answer = "";
      return await new Promise<string>((resolve, reject) => {
        let settled = false;
        const settleResolve = (value: string) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const settleReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const emitProgress = (text: string) => {
          if (settled) return;
          try {
            options.onProgress(text);
          } catch {
            // Never let a progress listener break the WebSocket reader loop.
          }
        };
        const finish = (completed: Turn) => {
          if (settled || completed.id !== turn.id) return;
          if (completed.status === "completed") {
            settleResolve(summarizeTurn(completed).responseText || answer);
          } else {
            settleReject(new Error(completed.error?.message ?? `Codex turn ${completed.status}`));
          }
        };
        this.onDisconnect = settleReject;
        this.onNotification = ({ method, params }) => {
          if (settled || params?.threadId !== threadId) return;
          if (method === "turn/completed" && params.turn) return finish(params.turn);
          if (method !== "item/completed" || params.turnId !== turn.id) return;
          const item = params.item;
          if (item?.type === "agentMessage" && item.text) answer = item.text;
          if (item?.type === "commandExecution" && item.command) {
            emitProgress(`cmd: ${item.command.slice(0, 120)}`);
          }
          if (item?.type === "fileChange") emitProgress("Editing files…");
        };
        cancel = () => {
          if (settled) return;
          void this.interrupt(threadId, turn.id).then(() => settleReject(signal.reason), settleReject);
        };
        if (signal.aborted) cancel();
        else signal.addEventListener("abort", cancel, { once: true });
        for (const event of queued) {
          if (settled) break;
          this.onNotification(event);
        }
        if (!settled && turn.status !== "inProgress") finish(turn);
        if (!settled && this.socket.readyState !== WebSocket.OPEN) {
          settleReject(new Error("Codex app server disconnected"));
        }
      });
    } finally {
      if (cancel) signal.removeEventListener("abort", cancel);
      this.onNotification = undefined;
      this.onDisconnect = undefined;
    }
  }
}
