import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { ApiServerDeps } from "./server.js";
import { mobileDecision } from "./decisions.routes.js";
import { dashboardSessions } from "./dashboard-session.js";
import { PrivateOrigin } from "../automations/login/access.js";

const root = fileURLToPath(new URL("../../web/build/", import.meta.url));
const types: Record<string, string> = {
  ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2",
  ".svg": "image/svg+xml", ".json": "application/json", ".html": "text/html", ".txt": "text/plain",
};
const shells = ["/", "/attivita", "/accessi", "/richieste", "/procedure"];
const assets = ["/_app/*", "/brand/*", "/robots.txt"];

export function registerDashboard(app: FastifyInstance, deps: ApiServerDeps) {
  const { config } = deps;
  const sessions = dashboardSessions(app, config.TORO_API_KEY ?? "", config.TORO_PRIVATE_URL ?? "", {
    days: config.TORO_DASHBOARD_SESSION_DAYS,
  });
  const { origin: privateOrigin } = new PrivateOrigin(config.TORO_PRIVATE_URL ?? "");
  for (const path of [...shells, ...assets]) {
    app.get(path, async (req, reply) => {
      const shell = shells.includes(path);
      reply.headers({
        "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin", "X-Robots-Tag": "noindex",
        "Cache-Control": path === "/_app/*" && req.url.startsWith("/_app/immutable/") ? "public,max-age=31536000,immutable" : "no-store",
      });
      if (shell && req.url.includes("?")) return reply.code(400).send();
      if (shell && !sessions.origin(req.raw, true)) {
        return reply.code(403).type("text/plain").send("Use localhost or Toro's private HTTPS address.");
      }
      const file = shell ? "index.html" : req.url.split("?")[0].slice(1);
      const type = types[extname(file)];
      if (!type || !/^(?:[\w.-]+\/)*[\w.-]+$/.test(file) || file.includes("..")) return reply.code(404).send();
      try {
        const content = await readFile(join(root, file));
        // SvelteKit hashes the inline bootstrap in its generated CSP meta tag.
        const hashes = shell ? content.toString().match(/'sha256-[a-zA-Z0-9+/]+=*'/g) ?? [] : [];
        reply.header("Content-Security-Policy", `default-src 'self'; script-src 'self' ${hashes.join(" ")}; `
          + "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; "
          + "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
        return reply.type(type).send(content);
      } catch {
        if (shell) return reply.code(503).type("text/plain").send("Build the Toro dashboard with bun run build:web.");
        return reply.code(404).send();
      }
    });
  }
  app.get("/api/dashboard/overview", async () => ({
    automations: !!deps.automations,
    checklists: !!deps.automations && !!deps.workflowMonitor,
    supervision: !!deps.supervision,
    tasks: !!deps.browserChat,
    learning: !!deps.logins && config.TORO_AUTOMATION_LEARNING,
    t3: !!deps.t3Service,
    privateOrigin,
    projects: deps.codexService.listProjects().length,
    emailAccounts: deps.emailService.listAccounts().length,
    tools: deps.toolRegistry.listTools().filter(tool => !tool.brainOnly).length + deps.toolRegistry.listExternalTools().length,
  }));
  app.get("/api/dashboard/decisions", async () =>
    deps.approvalService.listPendingActions(200).map(row => mobileDecision(deps, row)));

  // Only dashboard requests opt into the session. Existing API clients keep their own credentials.
  return (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    const route = req.routeOptions.url ?? "";
    if (shells.includes(route) || assets.includes(route) || route === "/api/dashboard/session" ||
      route.startsWith("/accessi/api/") || route.startsWith("/attivita/api/")) return true;
    if (req.headers["x-toro-dashboard"] !== "1" && !route.startsWith("/api/dashboard/")) return false;
    if (!route.startsWith("/api/") && route !== "/openapi.json" && route !== "/health") return false;
    reply.header("Cache-Control", "no-store");
    if (!sessions.find(req.raw) || !config.TORO_API_KEY) {
      reply.code(401).send({ error: "Sign in to Toro again." });
      return true;
    }
    // Preserve all per-route privacy and owner checks, including the private network requirement.
    req.raw.headers.authorization = "Bearer " + config.TORO_API_KEY;
    return true;
  };
}
