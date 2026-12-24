import { childEnvironment } from "../utils/child-env.js";
import { writePrivateFile } from "../utils/private-file.js";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import type { Logger } from "../utils/logger.js";
import type { ApprovalService } from "../services/approval.service.js";

const serverConfigEntrySchema = z.object({
  enabled: z.boolean().default(true),
  transport: z.enum(["stdio", "http"]).optional(),
  prefix: z.string().optional(),
  // Stdio transport fields
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).default({}),
  cwd: z.string().optional(),
  // Streamable HTTP transport fields
  url: z.string().optional(),
  headers: z.record(z.string()).default({}),
  // Tool filtering & safety gates
  allowTools: z.array(z.string()).default([]),
  denyTools: z.array(z.string()).default([]),
  requireApprovalTools: z.array(z.string()).default([]),
});

const mcpServersFileSchema = z.object({
  mcpServers: z.record(serverConfigEntrySchema).default({}),
});

export type ExternalMcpServerConfig = z.infer<typeof serverConfigEntrySchema>;
export type McpServersFile = z.infer<typeof mcpServersFileSchema>;

export interface ExternalMcpTool {
  fullName: string; // e.g. calendar__list_events
  serverName: string;
  originalName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  requireApproval: boolean;
}

export interface ExternalMcpServerStatus {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  status: "connected" | "disabled" | "error";
  toolCount: number;
  tools: string[];
  error?: string;
}

interface Connection {
  client: Client;
  transport: Transport;
  ended: boolean;
}

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

export type ExternalTransportFactory = (
  name: string,
  cfg: ExternalMcpServerConfig
) => { transportType: "stdio" | "http"; transport: Transport };

function sanitizePrefix(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "") || "mcp";
}

function defaultTransportFactory(
  name: string,
  cfg: ExternalMcpServerConfig
): { transportType: "stdio" | "http"; transport: Transport } {
  const transportType: "stdio" | "http" =
    cfg.transport ?? (cfg.url ? "http" : "stdio");

  if (transportType === "http") {
    if (!cfg.url) {
      throw new Error(`External MCP server "${name}" uses http transport but has no "url"`);
    }
    const transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
      requestInit: Object.keys(cfg.headers).length > 0 ? { headers: cfg.headers } : undefined,
    });
    return { transportType, transport };
  }

  if (!cfg.command) {
    throw new Error(`External MCP server "${name}" uses stdio transport but has no "command"`);
  }

  const mergedEnv = childEnvironment();
  Object.assign(mergedEnv, cfg.env);

  const transport = new StdioClientTransport({
    command: cfg.command,
    args: cfg.args,
    env: mergedEnv,
    cwd: cfg.cwd,
    // A pipe that nobody reads fills up, and the server then hangs on its next log line
    stderr: "ignore",
  });
  return { transportType, transport };
}

export class McpHubService {
  private readonly connected = new Map<string, Connection>();
  /** Connections on their way, so that a stop does not have to wait for a server that does not answer */
  private readonly opening = new Set<Connection>();
  /** What each server was started with, also after it ended on its own */
  private readonly configs = new Map<string, ExternalMcpServerConfig>();
  private readonly toolsByFullName = new Map<string, ExternalMcpTool>();
  private readonly statuses = new Map<string, ExternalMcpServerStatus>();
  private lastChange: Promise<unknown> = Promise.resolve();
  private generation = 0;

  constructor(
    private readonly configPath: string,
    private readonly logger: Logger,
    private readonly approvalService?: ApprovalService,
    private readonly transportFactory: ExternalTransportFactory = defaultTransportFactory
  ) {
    if (this.approvalService) {
      this.approvalService.registerHandler("external_mcp_tool", async (payload) => {
        const fullName = String(payload.fullName ?? "");
        const args = (payload.args as Record<string, unknown>) ?? {};
        return this.callToolDirect(fullName, args);
      });
    }
  }

  loadConfigFile(): McpServersFile {
    if (!fs.existsSync(this.configPath)) {
      return { mcpServers: {} };
    }
    const raw = fs.readFileSync(this.configPath, "utf8");
    const json = JSON.parse(raw);
    return mcpServersFileSchema.parse(json);
  }

  saveConfigFile(file: McpServersFile): void {
    // Configurations can contain tokens. Keep a configured symlink in place
    // and replace its target atomically. A broken link must not be overwritten.
    const target = fs.lstatSync(this.configPath, { throwIfNoEntry: false })?.isSymbolicLink()
      ? fs.realpathSync(this.configPath) : this.configPath;
    writePrivateFile(target, `${JSON.stringify(file, null, 2)}\n`);
  }

  async addServerConfig(name: string, entry: Partial<ExternalMcpServerConfig>): Promise<void> {
    const file = this.loadConfigFile();
    file.mcpServers[name] = serverConfigEntrySchema.parse(entry);
    this.saveConfigFile(file);
    await this.reload();
  }

  async removeServerConfig(name: string): Promise<boolean> {
    const file = this.loadConfigFile();
    if (!Object.hasOwn(file.mcpServers, name)) return false;
    delete file.mcpServers[name];
    this.saveConfigFile(file);
    await this.reload();
    return true;
  }

  /** One at a time: two together would connect every server twice and lose one of the connections. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const done = this.lastChange.then(change);
    this.lastChange = done.catch(() => undefined);
    return done;
  }

  async start(): Promise<void> {
    await this.reload();
  }

  reload(): Promise<ExternalMcpServerStatus[]> {
    const generation = this.generation;
    return this.inTurn(async () => {
      await this.disconnectAll();
      if (generation === this.generation) await this.connectAll(generation);
      return this.listServers();
    });
  }

  async stop(): Promise<void> {
    this.generation++;
    const stopped = this.inTurn(() => this.disconnectAll());
    await Promise.all([...this.opening].map((connection) => this.disconnect(connection)));
    await stopped;
  }

  private async connectAll(generation: number): Promise<void> {
    let parsed: McpServersFile;
    try {
      parsed = this.loadConfigFile();
    } catch (err) {
      this.logger.error({ err, configPath: this.configPath }, "Failed reading mcp-servers.json");
      return;
    }

    const entries = Object.entries(parsed.mcpServers);
    if (entries.length === 0) {
      this.logger.debug({ configPath: this.configPath }, "No external MCP servers configured");
      return;
    }

    // Bound startup memory on the Pi. File order decides which server owns a duplicate name.
    const parallel = 3;
    for (let i = 0; i < entries.length && generation === this.generation; i += parallel) {
      const batch = entries.slice(i, i + parallel);
      const opened = await Promise.all(batch.map(([name, cfg]) => this.open(name, cfg)));
      batch.forEach(([name, cfg], index) => this.register(name, cfg, opened[index]));
    }
  }

  private async disconnectAll(): Promise<void> {
    const connections = [...this.connected.values()];
    // Cleared first: a connection that ends here did not end on its own
    this.connected.clear();
    this.configs.clear();
    this.toolsByFullName.clear();
    this.statuses.clear();
    for (const connection of connections) await this.disconnect(connection);
  }

  listServers(): ExternalMcpServerStatus[] {
    return [...this.statuses.values()];
  }

  listAggregatedTools(): ExternalMcpTool[] {
    return [...this.toolsByFullName.values()];
  }

  getTool(fullName: string): ExternalMcpTool | undefined {
    return this.toolsByFullName.get(fullName);
  }

  async callToolDirect(fullName: string, args: Record<string, unknown>): Promise<unknown> {
    const known = this.toolsByFullName.get(fullName);
    // A server that ended is started again before the call. A call that was already on its way is never repeated.
    if (known && !this.connected.has(known.serverName)) {
      const cfg = this.configs.get(known.serverName);
      await this.reconnect(known.serverName);
      if (this.configs.get(known.serverName) !== cfg || this.getTool(fullName)?.serverName !== known.serverName) {
        throw new Error("The external MCP configuration changed. Review the tool again.");
      }
    }
    const tool = this.toolsByFullName.get(fullName);
    if (!tool) {
      throw new Error(`External MCP tool not found: ${fullName}`);
    }
    const server = this.connected.get(tool.serverName);
    if (!server) {
      throw new Error(`External MCP server "${tool.serverName}" is not connected: ${this.statuses.get(tool.serverName)?.error ?? "unknown error"}`);
    }

    const res = await server.client.callTool({
      name: tool.originalName,
      arguments: args,
    });

    if (res.isError) {
      const errText = this.extractContentText(res.content);
      throw new Error(errText || `External tool ${fullName} returned an error`);
    }

    const text = this.extractContentText(res.content);
    if (text) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return res.content;
  }

  private reconnect(name: string): Promise<void> {
    const generation = this.generation;
    return this.inTurn(async () => {
      if (generation !== this.generation) return;
      const cfg = this.configs.get(name);
      if (cfg && !this.connected.has(name)) this.register(name, cfg, await this.open(name, cfg));
    });
  }

  private async disconnect({ client, transport }: Connection): Promise<void> {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }

  private async listAllTools(client: Client) {
    const tools = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) break;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return tools;
  }

  /** Null for a server that is switched off, an error for one that cannot be used. */
  private async open(
    name: string, cfg: ExternalMcpServerConfig
  ): Promise<{ connection: Connection; transportType: "stdio" | "http"; listed: ListedTool[] } | { error: unknown } | null> {
    if (!cfg.enabled) return null;
    let connection: Connection | undefined;
    try {
      const { transportType, transport } = this.transportFactory(name, cfg);
      const client = new Client({
        name: `toro-hub-${name}`,
        version: "0.1.0",
      });
      const opened: Connection = { client, transport, ended: false };
      connection = opened;
      client.onclose = () => {
        opened.ended = true;
        this.markEnded(name, opened);
      };
      this.opening.add(opened);
      await client.connect(transport);
      return { connection: opened, transportType, listed: await this.listAllTools(client) };
    } catch (error) {
      if (connection) await this.disconnect(connection);
      return { error };
    } finally {
      if (connection) this.opening.delete(connection);
    }
  }

  private register(name: string, cfg: ExternalMcpServerConfig, opened: Awaited<ReturnType<McpHubService["open"]>>): void {
    const transport: "stdio" | "http" = cfg.transport ?? (cfg.url ? "http" : "stdio");
    if (!opened) {
      this.statuses.set(name, { name, transport, enabled: false, status: "disabled", toolCount: 0, tools: [] });
      return;
    }
    if ("error" in opened) {
      const { error: err } = opened;
      this.logger.error({ err, server: name }, "Failed connecting external MCP server");
      this.statuses.set(name, {
        name, transport, enabled: true, status: "error", toolCount: 0, tools: [],
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const { connection, listed, transportType } = opened;
    const prefix = sanitizePrefix(cfg.prefix ?? name);
    const allowSet = cfg.allowTools.length > 0 ? new Set(cfg.allowTools) : null;
    const denySet = new Set(cfg.denyTools);
    const approvalSet = new Set(cfg.requireApprovalTools);
    const approveAll = approvalSet.has("*");

    // After a restart these are the ones from before
    for (const [fullName, tool] of this.toolsByFullName) if (tool.serverName === name) this.toolsByFullName.delete(fullName);
    const tools: ExternalMcpTool[] = [];
    const taken: string[] = [];
    for (const t of listed) {
      if (allowSet && !allowSet.has(t.name)) continue;
      if (denySet.has(t.name)) continue;

      const fullName = `${prefix}__${t.name}`;
      // Replacing it would send the call to another server, and drop the approval the first one asks for
      if (this.toolsByFullName.has(fullName)) {
        taken.push(fullName);
        continue;
      }
      const extTool: ExternalMcpTool = {
        fullName,
        serverName: name,
        originalName: t.name,
        description: `[${name}] ${t.description ?? t.name}`,
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
          type: "object",
          properties: {},
        },
        requireApproval: approveAll || approvalSet.has(t.name),
      };
      tools.push(extTool);
      this.toolsByFullName.set(fullName, extTool);
    }

    this.configs.set(name, cfg);
    this.connected.set(name, connection);
    this.statuses.set(name, {
      name,
      transport: transportType,
      enabled: true,
      status: "connected",
      toolCount: tools.length,
      tools: tools.map((t) => t.fullName),
      ...(taken.length ? { error: `Not offered, another server uses the same name: ${taken.join(", ")}. Set a different "prefix".` } : {}),
    });
    if (taken.length) this.logger.warn({ server: name, tools: taken }, "External MCP tools with a name already in use");
    this.logger.info(
      { server: name, transport: transportType, tools: tools.length },
      "Connected external MCP server to Toro Hub"
    );
    // It may have ended while the others were still connecting
    if (connection.ended) this.markEnded(name, connection);
  }

  /** The server stopped by itself. Its tools stay on offer: the next call starts it again. */
  private markEnded(name: string, connection: Connection): void {
    if (this.connected.get(name) !== connection) return;
    this.connected.delete(name);
    const status = this.statuses.get(name);
    if (status) this.statuses.set(name, { ...status, status: "error", error: "The server ended. It starts again when one of its tools is used." });
    this.logger.warn({ server: name }, "External MCP server ended");
  }

  private extractContentText(content: unknown): string {
    if (!Array.isArray(content)) return "";
    return content
      .map((item) => {
        if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
          return item.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
}
