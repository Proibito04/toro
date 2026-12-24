import { childEnvironment } from "../utils/child-env.js";
import fs from "node:fs";
import path from "node:path";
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

interface ConnectedServer {
  name: string;
  config: ExternalMcpServerConfig;
  transportType: "stdio" | "http";
  client: Client;
  transport: Transport;
  tools: ExternalMcpTool[];
}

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
    stderr: "pipe",
  });
  return { transportType, transport };
}

export class McpHubService {
  private readonly connected = new Map<string, ConnectedServer>();
  private readonly toolsByFullName = new Map<string, ExternalMcpTool>();
  private readonly statuses = new Map<string, ExternalMcpServerStatus>();
  private lastReload: Promise<unknown> = Promise.resolve();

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
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(this.configPath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  }

  async addServerConfig(name: string, entry: Partial<ExternalMcpServerConfig>): Promise<void> {
    const file = this.loadConfigFile();
    file.mcpServers[name] = serverConfigEntrySchema.parse(entry);
    this.saveConfigFile(file);
    await this.reload();
  }

  async removeServerConfig(name: string): Promise<boolean> {
    const file = this.loadConfigFile();
    if (!(name in file.mcpServers)) return false;
    delete file.mcpServers[name];
    this.saveConfigFile(file);
    await this.reload();
    return true;
  }

  async start(): Promise<void> {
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

    for (const [name, cfg] of entries) {
      await this.connectServer(name, cfg);
    }
  }

  /** One at a time: two together would connect every server twice and lose one of the connections. */
  reload(): Promise<ExternalMcpServerStatus[]> {
    const reloaded = this.lastReload.then(async () => {
      await this.stop();
      await this.start();
      return this.listServers();
    });
    this.lastReload = reloaded.catch(() => undefined);
    return reloaded;
  }

  async stop(): Promise<void> {
    for (const srv of this.connected.values()) await this.disconnect(srv);
    this.connected.clear();
    this.toolsByFullName.clear();
    this.statuses.clear();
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
    const tool = this.toolsByFullName.get(fullName);
    if (!tool) {
      throw new Error(`External MCP tool not found: ${fullName}`);
    }
    const server = this.connected.get(tool.serverName);
    if (!server) {
      throw new Error(`External MCP server "${tool.serverName}" is not connected`);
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

  private async disconnect({ client, transport }: Pick<ConnectedServer, "client" | "transport">): Promise<void> {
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

  private async connectServer(name: string, cfg: ExternalMcpServerConfig): Promise<void> {
    const inferredTransport: "stdio" | "http" = cfg.transport ?? (cfg.url ? "http" : "stdio");

    if (!cfg.enabled) {
      this.statuses.set(name, {
        name,
        transport: inferredTransport,
        enabled: false,
        status: "disabled",
        toolCount: 0,
        tools: [],
      });
      return;
    }

    let opened: Pick<ConnectedServer, "client" | "transport"> | undefined;
    try {
      const { transportType, transport } = this.transportFactory(name, cfg);
      const client = new Client({
        name: `toro-hub-${name}`,
        version: "0.1.0",
      });
      opened = { client, transport };

      await client.connect(transport);
      const listed = await this.listAllTools(client);

      const prefix = sanitizePrefix(cfg.prefix ?? name);
      const allowSet = cfg.allowTools.length > 0 ? new Set(cfg.allowTools) : null;
      const denySet = new Set(cfg.denyTools);
      const approvalSet = new Set(cfg.requireApprovalTools);
      const approveAll = approvalSet.has("*");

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

      this.connected.set(name, {
        name,
        config: cfg,
        transportType,
        client,
        transport,
        tools,
      });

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
    } catch (err) {
      if (opened) await this.disconnect(opened);
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.error({ err, server: name }, "Failed connecting external MCP server");
      this.statuses.set(name, {
        name,
        transport: inferredTransport,
        enabled: true,
        status: "error",
        toolCount: 0,
        tools: [],
        error: errMsg,
      });
    }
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
