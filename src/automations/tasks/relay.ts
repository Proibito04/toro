import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export interface Relay {
  port: number;
  /** Drops every open connection. What the browser sends next can only leave on a new one. */
  fresh(): Promise<void>;
  close(): Promise<void>;
}

/**
 * A loopback TCP relay to one checked address. It never looks inside: TLS runs from Chromium to the site.
 *
 * Chromium sends a request again by itself, POST included, when a connection it had already used breaks before the
 * answer. Request routing sees one request while the site gets several. Only a new connection prevents that, and
 * Chromium offers no other way to ask for one.
 */
export async function startRelay(address: string, port: number): Promise<Relay> {
  const open = new Set<Socket>();
  const server = createServer((inner) => {
    const outer = connect({ host: address, port });
    for (const [socket, other] of [[inner, outer], [outer, inner]]) {
      open.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        open.delete(socket);
        other.destroy();
      });
      socket.pipe(other);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const drop = () => { for (const socket of open) socket.destroy(); };
  return {
    port: (server.address() as AddressInfo).port,
    async fresh() {
      drop();
      await sleep(50);
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      drop();
    }),
  };
}
