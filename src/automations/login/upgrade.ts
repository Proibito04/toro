import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";

interface Route {
  /** False = the path does not exist now */
  active: () => boolean;
  connect: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

const routed = new WeakMap<Server, Map<string, Route>>();

/** Adds a WebSocket path. The phone's and the desktop's viewer share one server and one listener. */
export function routeUpgrade(app: FastifyInstance, path: string, route: Route): void {
  const server = app.server as Server & { shouldUpgradeCallback?: (req: IncomingMessage) => boolean };
  const known = routed.get(server);
  if (known) return void known.set(path, route);
  const routes = new Map([[path, route]]);
  routed.set(server, routes);
  const find = (req: IncomingMessage) => {
    const found = routes.get(req.url?.split("?")[0] ?? "");
    return found?.active() ? found : undefined;
  };
  // Node stops answering every request with an Upgrade header as soon as someone listens for one
  server.shouldUpgradeCallback = (req) => find(req) !== undefined || server.listenerCount("upgrade") > 1;
  server.on("upgrade", (req, socket, head) => {
    const found = find(req);
    if (found) found.connect(req, socket, head);
    else if (server.listenerCount("upgrade") === 1) refuseUpgrade(socket, 404);
  });
}

export function refuseUpgrade(socket: Duplex, status: number): void {
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
