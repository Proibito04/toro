import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { EmailAccountRow } from "../src/db/schema.js";
import { RealEmailTransportAdapter } from "../src/services/email.service.js";

/** Just enough IMAP for imapflow to log in, search, fetch and idle on one mailbox. */
async function imapServer(mails: Array<{ uid: number; source: string }>) {
  const idle = new Set<() => void>();
  const sockets = new Set<net.Socket>();
  const commands: string[] = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    let idleTag = "";
    let buffer = "";
    const say = (...lines: string[]) => socket.write(lines.map((l) => `${l}\r\n`).join(""));
    const announce = () => say(`* ${mails.length} EXISTS`);
    say("* OK [CAPABILITY IMAP4rev1 IDLE UIDPLUS] ready");
    socket.on("close", () => { idle.delete(announce); sockets.delete(socket); });
    socket.on("data", (data) => {
      buffer += data.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line === "DONE") {
          idle.delete(announce);
          say(`${idleTag} OK done`);
          continue;
        }
        const [tag, ...rest] = line.split(" ");
        const command = rest.join(" ");
        commands.push(command);
        if (/^LOGIN/i.test(command)) say(`${tag} OK [CAPABILITY IMAP4rev1 IDLE UIDPLUS] in`);
        else if (/^CAPABILITY/i.test(command)) say("* CAPABILITY IMAP4rev1 IDLE UIDPLUS", `${tag} OK`);
        else if (/^(LIST|LSUB)/i.test(command)) say('* LIST (\\HasNoChildren) "/" "INBOX"', `${tag} OK`);
        else if (/^(SELECT|EXAMINE)/i.test(command)) {
          say("* FLAGS (\\Seen)", `* ${mails.length} EXISTS`, "* OK [UIDVALIDITY 7] ok",
            `* OK [UIDNEXT ${(mails.at(-1)?.uid ?? 0) + 1}] ok`, `${tag} OK [READ-ONLY] open`);
        } else if (/^UID SEARCH HEADER/i.test(command)) {
          const id = /"?(<[^>]+>)"?$/.exec(command)?.[1];
          say(`* SEARCH ${mails.filter((m) => m.source.includes(`Message-ID: ${id}`)).map((m) => m.uid).join(" ")}`, `${tag} OK`);
        } else if (/^UID SEARCH/i.test(command)) {
          const from = Number(/UID (\d+):\*/i.exec(command)?.[1]);
          // As the RFC says: "*" is the last message, so the range always matches it
          const hits = mails.filter((m) => m.uid >= from || m === mails.at(-1)).map((m) => m.uid);
          say(`* SEARCH ${hits.join(" ")}`, `${tag} OK`);
        } else if (/^UID FETCH/i.test(command)) {
          const wanted = new Set(command.split(" ")[2].split(",").flatMap((part) => {
            const [a, b = a] = part.split(":").map(Number);
            return Array.from({ length: b - a + 1 }, (_, i) => a + i);
          }));
          mails.forEach(({ uid, source }, i) => {
            if (!wanted.has(uid)) return;
            const id = /^Message-ID: (.+)$/m.exec(source)?.[1].trim();
            const env = `("Mon, 21 Dec 2026 10:00:00 +0000" "Plan" (("Ada" NIL "ada" "friends.test")) NIL NIL (("Me" NIL "me" "example.test")) NIL NIL NIL "${id}")`;
            socket.write(`* ${i + 1} FETCH (UID ${uid} FLAGS () INTERNALDATE "21-Dec-2026 10:00:05 +0000" ENVELOPE ${env} BODY[]<0> {${Buffer.byteLength(source)}}\r\n${source})\r\n`);
          });
          say(`${tag} OK`);
        } else if (/^IDLE/i.test(command)) {
          idleTag = tag;
          idle.add(announce);
          say("+ idling");
        } else if (/^LOGOUT/i.test(command)) {
          say("* BYE", `${tag} OK`);
          socket.end();
        } else say(`${tag} OK`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    commands, idle, sockets,
    push(mail: { uid: number; source: string }) {
      mails.push(mail);
      for (const announce of idle) announce();
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const mail = (uid: number, extra = "") => ({
  uid,
  source: `From: Ada <ada@friends.test>\r\nTo: me@example.test\r\nSubject: Plan\r\nMessage-ID: <m${uid}@friends.test>\r\n${extra}\r\nMail number ${uid}\r\n`,
});
const account = (port: number) => ({
  id: "acct", slug: "home", emailAddress: "me@example.test", imapHost: "127.0.0.1", imapPort: port, imapSecure: false,
  smtpHost: "127.0.0.1", smtpPort: 1, smtpSecure: false, username: "me", password: "x",
}) as EmailAccountRow;

describe("IMAP listener connection", () => {
  let server: Awaited<ReturnType<typeof imapServer>>;
  afterEach(() => server.close());
  const transport = new RealEmailTransportAdapter();

  it("starts at the end, then returns only what is new, a few at a time", async () => {
    server = await imapServer([mail(4), mail(9)]);
    const acct = account(server.port);
    const [first] = await transport.fetchNewMail(acct, [{ mailbox: "INBOX", cursor: null }], 10);
    expect(first).toEqual({ mailbox: "INBOX", cursor: { uidValidity: "7", lastUid: 9 }, messages: [], more: false });

    server.push(mail(10, "List-Id: <news.friends.test>\r\nReferences: <a@x>\r\n <b@x>\r\n"));
    server.push(mail(11));
    const [batch] = await transport.fetchNewMail(acct, [{ mailbox: "INBOX", cursor: first.cursor }], 1);
    expect(batch).toMatchObject({ cursor: { lastUid: 10 }, more: true });
    expect(batch.messages).toHaveLength(1);
    expect(batch.messages[0]).toMatchObject({
      uid: 10, messageId: "<m10@friends.test>", fromAddr: "Ada <ada@friends.test>", subject: "Plan",
      textBody: "Mail number 10", receivedAt: "2026-12-21T10:00:05.000Z",
      headers: { listId: "<news.friends.test>", references: "<a@x> <b@x>" },
    });
    const [last] = await transport.fetchNewMail(acct, [{ mailbox: "INBOX", cursor: batch.cursor }], 10);
    expect(last.messages.map((m) => m.uid)).toEqual([11]);
    // Nothing new: "12:*" would match 11 again
    const [none] = await transport.fetchNewMail(acct, [{ mailbox: "INBOX", cursor: last.cursor }], 10);
    expect(none).toEqual({ mailbox: "INBOX", cursor: last.cursor, messages: [], more: false });
    // Another mailbox under the same name: its numbers mean nothing here
    const [rebuilt] = await transport.fetchNewMail(acct, [{ mailbox: "INBOX", cursor: { uidValidity: "6", lastUid: 2 } }], 10);
    expect(rebuilt).toMatchObject({ cursor: { uidValidity: "7", lastUid: 11 }, messages: [] });
    // Looking must never mark his mail as read
    expect(server.commands.filter((c) => /^(SELECT|STORE|UID STORE)/i.test(c))).toEqual([]);
    expect(server.commands.filter((c) => /BODY\[/i.test(c))).toEqual([]);
  });

  it("hears about new mail at once and notices when the connection drops", async () => {
    server = await imapServer([mail(1)]);
    let heard = 0;
    const watch = await transport.watchMailbox(account(server.port), "INBOX", () => heard++);
    await expect.poll(() => server.idle.size, { timeout: 2000 }).toBe(1);
    server.push(mail(2));
    await expect.poll(() => heard, { timeout: 2000 }).toBe(1);
    for (const socket of server.sockets) socket.destroy();
    await watch.closed;
  });

  it("marks emails as read by who they are, not by a number that may have changed", async () => {
    server = await imapServer([mail(1), mail(9)]);
    await transport.setReadFlags(account(server.port), [
      { mailbox: "INBOX", uid: 4, messageId: "<m9@friends.test>", isRead: true },
      { mailbox: "INBOX", uid: 5, messageId: "<gone@friends.test>", isRead: true },
      { mailbox: "INBOX", uid: 1, messageId: null, isRead: false },
    ]);
    expect(server.commands.filter((c) => /^UID STORE/i.test(c))).toEqual([
      "UID STORE 9 +FLAGS (\\Seen)", "UID STORE 1 -FLAGS (\\Seen)",
    ]);
    expect(server.commands.some((c) => /^SELECT/i.test(c))).toBe(true);
  });

  it("reports a server it cannot reach", async () => {
    server = await imapServer([]);
    const { port } = server;
    await server.close();
    await expect(transport.watchMailbox(account(port), "INBOX", () => undefined)).rejects.toThrow();
    server = await imapServer([]);
  });
});
