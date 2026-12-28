import net from "node:net";
import { ImapFlow } from "imapflow";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Automation, Execution, RunStore } from "../src/automations/contracts.js";
import { AutomationMail } from "../src/automations/mail.js";
import { createDatabase } from "../src/db/client.js";
import type { EmailAccountRow } from "../src/db/schema.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService, MAX_ORIGINAL_BYTES, RealEmailTransportAdapter } from "../src/services/email.service.js";
import { createLogger } from "../src/utils/logger.js";

interface Mail { uid: number; source: string; size?: number }

/** Just enough IMAP to log in, search and fetch. `mute` answers nothing from that command on. */
async function imapServer(mails: Mail[], options: { uidValidity?: number; mute?: RegExp } = {}) {
  const sockets = new Set<net.Socket>();
  const commands: string[] = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    let muted = Boolean(options.mute?.test("CONNECT"));
    const say = (...lines: string[]) => socket.write(lines.map((line) => `${line}\r\n`).join(""));
    if (!muted) say("* OK [CAPABILITY IMAP4rev1 UIDPLUS] ready");
    socket.on("data", (data) => {
      buffer += data.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const [tag, ...rest] = buffer.slice(0, end).split(" ");
        buffer = buffer.slice(end + 2);
        const command = rest.join(" ");
        commands.push(command);
        muted ||= Boolean(options.mute?.test(command));
        if (muted) continue;
        if (/^LOGIN/i.test(command)) say(`${tag} OK [CAPABILITY IMAP4rev1 UIDPLUS] in`);
        else if (/^CAPABILITY/i.test(command)) say("* CAPABILITY IMAP4rev1 UIDPLUS", `${tag} OK`);
        else if (/^(LIST|LSUB)/i.test(command)) say('* LIST (\\HasNoChildren) "/" "INBOX"', `${tag} OK`);
        else if (/^(SELECT|EXAMINE)/i.test(command)) {
          say("* FLAGS (\\Seen)", `* ${mails.length} EXISTS`, `* OK [UIDVALIDITY ${options.uidValidity ?? 7}] ok`,
            `* OK [UIDNEXT ${(mails.at(-1)?.uid ?? 0) + 1}] ok`, `${tag} OK [READ-ONLY] open`);
        } else if (/^UID SEARCH/i.test(command)) say(`* SEARCH ${mails.map((mail) => mail.uid).join(" ")}`, `${tag} OK`);
        else if (/^UID FETCH/i.test(command)) {
          mails.forEach(({ uid, source, size }, i) => {
            if (String(uid) !== command.split(" ")[2]) return;
            const id = /^Message-ID: (.+)$/m.exec(source)![1].trim();
            const env = `("Mon, 21 Dec 2026 10:00:00 +0000" "Order" (("Shop" NIL "orders" "shop.example")) NIL NIL (("Me" NIL "me" "example.test")) NIL NIL NIL "${id}")`;
            const limit = Number(/<0\.(\d+)>/.exec(command)?.[1]);
            const body = limit ? ` BODY[]<0> {${Math.min(limit, source.length)}}\r\n${source.slice(0, limit)}` : "";
            say(`* ${i + 1} FETCH (UID ${uid} FLAGS () RFC822.SIZE ${size ?? source.length} INTERNALDATE "21-Dec-2026 10:00:05 +0000" ENVELOPE ${env}${body})`);
          });
          say(`${tag} OK`);
        } else if (/^LOGOUT/i.test(command)) {
          say("* BYE", `${tag} OK`);
          socket.end();
        } else say(`${tag} OK`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    mails, commands, sockets, options,
    port: (server.address() as net.AddressInfo).port,
    fetches: () => commands.filter((command) => /^UID FETCH/i.test(command)),
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const PDF = "%PDF-1.7 synthetic order";
const AUTH = "Authentication-Results: mx.example.test;\r\n dmarc=pass header.from=shop.example";
const FORGED = AUTH.replace("dmarc=pass", "dmarc=fail");
const RECEIVED = "Received: from out.shop.example by mx.example.test; Mon, 21 Dec 2026 10:00:00 +0000";
const order = (uid: number, trace = [AUTH, RECEIVED]): Mail => ({
  uid,
  source: [
    ...trace, "From: Shop <orders@shop.example>", "To: me@example.test", "Subject: Order", `Message-ID: <order-${uid}@shop.example>`,
    "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "",
    "--b", "Content-Type: text/plain", "", "Your order is attached.",
    "--b", 'Content-Type: application/pdf; name="order.pdf"', 'Content-Disposition: attachment; filename="order.pdf"',
    "Content-Transfer-Encoding: base64", "", Buffer.from(PDF).toString("base64"), "--b--", "",
  ].join("\r\n"),
});
const account = (port: number) => ({
  id: "acct", slug: "home", emailAddress: "me@example.test", imapHost: "127.0.0.1", imapPort: port, imapSecure: false,
  smtpHost: "127.0.0.1", smtpPort: 1, smtpSecure: false, username: "me", password: "x",
}) as EmailAccountRow;
const ref = (uid = 5) => ({ mailbox: "INBOX", uidValidity: "7", uid, messageId: `<order-${uid}@shop.example>` });

describe("reading an email again over IMAP", () => {
  let server: Awaited<ReturnType<typeof imapServer>>;
  afterEach(() => server.close());
  const transport = new RealEmailTransportAdapter();
  const read = (wanted = ref(), signal: AbortSignal = AbortSignal.timeout(5000)) =>
    transport.fetchOriginal(account(server.port), wanted, signal);

  it("checks which email it is before downloading it, and leaves it unread", async () => {
    server = await imapServer([order(4), order(5)]);
    const mail = await read();
    expect(mail).toMatchObject({
      uid: 5, messageId: "<order-5@shop.example>", fromAddr: "Shop <orders@shop.example>",
      headers: { authenticationResults: "mx.example.test; dmarc=pass header.from=shop.example" },
      attachments: [{ filename: "order.pdf", contentType: "application/pdf", content: Buffer.from(PDF) }],
    });
    expect(mail.authBelowReceived).toBeUndefined();
    const [probe, download, ...others] = server.fetches();
    expect(probe).not.toMatch(/BODY/i);
    expect(download).toContain(`BODY.PEEK[]<0.${MAX_ORIGINAL_BYTES + 1}>`);
    expect(others).toEqual([]);
    expect(server.commands.filter((command) => /^(SELECT|STORE|UID STORE)/i.test(command))).toEqual([]);
  });

  it("notices a sender check that stands below the receiving server's own line", async () => {
    server = await imapServer([order(5, [RECEIVED, AUTH])]);
    expect((await read()).authBelowReceived).toBe(true);
  });

  it.each([
    ["a rebuilt mailbox", "mailbox_changed", { uidValidity: 8 }, {}, 0],
    ["an email that is gone", "mail_missing", {}, { uid: 6 }, 1],
    ["another email under the same number", "mail_changed", {}, { messageId: "<expected@shop.example>" }, 1],
  ])("downloads nothing from %s", async (_name, code, options, wanted, fetches) => {
    server = await imapServer([order(5)], options);
    await expect(read({ ...ref(), ...wanted })).rejects.toMatchObject({ name: "MailRefused", code });
    expect(server.fetches()).toHaveLength(fetches);
    expect(server.fetches().join()).not.toMatch(/BODY/i);
  });

  it("refuses an email that is too large, also when the server says it is small", async () => {
    server = await imapServer([{ ...order(5), size: MAX_ORIGINAL_BYTES + 1 }]);
    await expect(read()).rejects.toMatchObject({ code: "mail_too_large" });
    expect(server.fetches()).toHaveLength(1);
    const { uid, source } = order(5);
    server.mails[0] = { uid, source: source + "x".repeat(MAX_ORIGINAL_BYTES), size: 1000 };
    await expect(read()).rejects.toMatchObject({ code: "mail_too_large" });
  });

  it.each([["while connecting", /CONNECT/], ["at login", /^LOGIN/], ["during the download", /BODY\.PEEK/], ["at logout", /^LOGOUT/]])(
    "does not wait for a server that goes silent %s", async (_name, mute) => {
      server = await imapServer([order(5)], { mute });
      const started = Date.now();
      const result = await read(ref(), AbortSignal.timeout(400)).catch((err: unknown) => err);
      // Before the logout everything is already here
      if (String(mute).includes("LOGOUT")) expect(result).toHaveProperty("attachments");
      else expect(result).toMatchObject({ name: "TimeoutError" });
      expect(Date.now() - started).toBeLessThan(3000);
      await expect.poll(() => server.sockets.size).toBe(0);
    });

  it("does not wait for a TLS handshake that never ends", async () => {
    server = await imapServer([], { mute: /CONNECT/ });
    const reading = transport.fetchOriginal({ ...account(server.port), imapSecure: true }, ref(), AbortSignal.timeout(300));
    await expect(reading).rejects.toMatchObject({ name: "TimeoutError" });
    await expect.poll(() => server.sockets.size).toBe(0);
  });

  it("reports a lost connection as something to try again, not as a refusal", async () => {
    server = await imapServer([order(5)], { mute: /BODY\.PEEK/ });
    const reading = read().catch((err: unknown) => err);
    await expect.poll(() => server.fetches().length).toBe(2);
    for (const socket of server.sockets) socket.destroy();
    const during = await reading;
    // Closed between two commands, imapflow answers as if the email was not there
    const { fetchOne } = ImapFlow.prototype;
    const spy = vi.spyOn(ImapFlow.prototype, "fetchOne").mockImplementationOnce(function (this: ImapFlow, ...args) {
      this.close();
      return fetchOne.apply(this, args);
    });
    const between = await read().catch((err: unknown) => err);
    spy.mockRestore();
    for (const err of [during, between]) {
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toHaveProperty("name", "MailRefused");
    }
  });

  it("goes from a new email back to its original, with a real mail client in between", async () => {
    server = await imapServer([order(4)]);
    const database = createDatabase(":memory:");
    try {
      const emails = new EmailService(database, new ApprovalService(database), createLogger("silent"));
      emails.addAccount({ ...account(server.port), smtpUsername: null, smtpPassword: null });
      emails.setListening("home", true);
      const config = {
        id: "auto_1", revision: 1, enabled: true, retired: false, handler: "heartbeat", mode: "live", parameters: {},
        trigger: { kind: "mail", account: "home", filter: { field: "from", op: "is", value: "@shop.example" } },
      } as unknown as Automation;
      const events: Array<{ eventKey: string; review?: string }> = [];
      const mail = new AutomationMail(database, {
        list: () => [config],
        admit: (_id: string, _revision: number, eventKey: string, options: { review?: string }) => events.push({ eventKey, review: options.review }),
      } as unknown as RunStore, emails);
      mail.start();
      await emails.collectNewMail("home");
      expect(events).toEqual([]);

      server.mails.push(order(5));
      await emails.collectNewMail("home");
      server.mails.push(order(6, [FORGED, RECEIVED]));
      await emails.collectNewMail("home");
      expect(events.map((event) => event.review)).toEqual([undefined, "unverified_sender"]);

      const ctx = (eventKey: string) => ({
        config, run: { eventKey, preview: false }, signal: new AbortController().signal, guard: () => undefined,
      }) as unknown as Execution;
      expect(await mail.fetchTriggeredMail(ctx(events[0].eventKey))).toMatchObject({
        uid: 5, messageId: "<order-5@shop.example>", attachments: [{ filename: "order.pdf", content: Buffer.from(PDF) }],
      });
      await expect(mail.fetchTriggeredMail(ctx(events[1].eventKey))).rejects.toMatchObject({ code: "unverified_sender" });

      // The server rebuilt the mailbox: UID 5 no longer names that email
      const fetched = server.fetches().length;
      server.options.uidValidity = 8;
      await expect(mail.fetchTriggeredMail(ctx(events[0].eventKey))).rejects.toMatchObject({ code: "mailbox_changed" });
      expect(server.fetches()).toHaveLength(fetched);
    } finally {
      database.close();
    }
  });
});
