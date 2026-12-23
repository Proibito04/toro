import { WebSocket } from "ws";
import { z } from "zod";
import type { BrowserSession, ViewerInput } from "../contracts.js";

/** The longest valid message is 64 escaped characters */
export const MAX_INPUT_BYTES = 1024;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
/** Inputs the page has not taken yet */
const MAX_PENDING_INPUTS = 32;
const HEARTBEAT_MS = 10_000;

const position = z.number().min(0).max(1);
const viewerInput: z.ZodType<ViewerInput> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("move"), x: position, y: position }).strict(),
  z.object({ type: z.literal("tap"), x: position, y: position }).strict(),
  z.object({ type: z.literal("scroll"), dy: z.number().int().min(-800).max(800) }).strict(),
  // Control characters would be keys outside the list below
  z.object({ type: z.literal("text"), text: z.string().min(1).max(64).regex(/^[^\p{Cc}\p{Cs}\u2028\u2029]+$/u) }).strict(),
  z.object({ type: z.literal("key"), key: z.enum(["Enter", "Tab", "Backspace", "ArrowUp", "ArrowDown"]) }).strict(),
]);

export function parseInput(raw: string): ViewerInput | null {
  try {
    return viewerInput.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** What a socket closes with, and why */
export type CloseReason = readonly [number, string];

/**
 * One phone or desktop page looking at the sign-in page. Frames out, input in, both bounded. Input
 * can be a password: it is never logged, stored or echoed in an error.
 */
export class Viewer {
  /** False = nothing more reaches the page or the phone, even if the socket is still closing */
  open = true;
  /** The code we closed with, once the other side has answered it. Null = lost, or closed by its owner */
  told: number | null = null;
  private shown = false;
  private closedWith: number | null = null;
  private pending = 0;
  private motion?: Extract<ViewerInput, { type: "move" }>;
  private inputs: Promise<void> = Promise.resolve();
  private readonly stream: Promise<() => Promise<void>>;
  private halting: Promise<void> | null = null;
  private sending = false;
  private next: Buffer | null = null;
  private answered = true;
  private beatAt = Date.now();

  constructor(
    private readonly socket: WebSocket,
    private readonly session: BrowserSession,
    /** Asked right before each input: the sign-in may have ended while it was queued */
    private readonly mayAct: () => boolean,
    /** Gets the code the socket ended with */
    onGone: (code: number) => void,
    /** Asked for every frame: a reason ends the view before the frame leaves */
    private readonly refusal: () => CloseReason | null = () => null
  ) {
    socket.on("message", (data, isBinary) => this.receive(isBinary ? "" : data.toString()));
    socket.on("pong", () => {
      this.answered = true;
    });
    // ws closes the socket after an error, for example a message over the limit
    socket.on("error", () => undefined);
    socket.on("close", (code) => {
      if (code !== 1006) this.told = this.closedWith;
      void this.halt().catch(() => undefined);
      onGone(code);
    });
    this.stream = Promise.resolve().then(() => session.view((jpeg) => this.send(jpeg)));
    this.stream.catch(() => this.close(1011, "screen_unavailable"));
  }

  /** Stops input and frames at once. Resolves when the page has finished the input it was given. */
  halt(): Promise<void> {
    this.open = false;
    this.motion = undefined;
    this.next = null;
    this.halting ??= Promise.all([this.inputs, this.stream.then((stop) => stop(), () => undefined)]).then(() => undefined);
    return this.halting;
  }

  close(code: number, reason: string): void {
    void this.halt().catch(() => undefined);
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.closedWith = code;
    this.socket.close(code, reason);
  }

  /** Drops a viewer that vanished without closing. */
  beat(): void {
    if (Date.now() - this.beatAt < HEARTBEAT_MS || this.socket.readyState !== WebSocket.OPEN) return;
    this.beatAt = Date.now();
    if (!this.answered) return this.socket.terminate();
    this.answered = false;
    this.socket.ping();
  }

  private receive(raw: string): void {
    if (!this.open) return;
    const event = parseInput(raw);
    if (!event) return this.close(1008, "invalid_input");
    // Nobody can aim at a page they have not seen
    if (!this.shown) return;
    // Keep only the newest queued pointer position between clicks or keystrokes. Never
    // change the position of an event already being delivered to the remote browser.
    if (event.type === "move" && this.motion) {
      this.motion.x = event.x;
      this.motion.y = event.y;
      return;
    }
    this.motion = event.type === "move" ? event : undefined;
    if (this.pending >= MAX_PENDING_INPUTS) return this.close(1008, "too_much_input");
    this.pending++;
    this.inputs = this.inputs
      .then(async () => {
        if (this.motion === event) this.motion = undefined;
        if (this.open && this.mayAct()) await this.session.input(event);
      })
      .catch(() => this.close(1011, "input_failed"))
      .finally(() => {
        this.pending--;
      });
  }

  /** A slow viewer skips frames: at most one is on its way and one, the newest, waits. */
  private send(jpeg: Buffer): void {
    if (!this.open || this.socket.readyState !== WebSocket.OPEN) return;
    if (jpeg.length > MAX_FRAME_BYTES || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return;
    const refusal = this.refusal();
    if (refusal) return this.close(...refusal);
    if (this.sending) {
      this.next = jpeg;
      return;
    }
    this.sending = true;
    this.shown = true;
    this.socket.send(jpeg, { binary: true }, () => {
      this.sending = false;
      const next = this.next;
      this.next = null;
      if (next) this.send(next);
    });
  }
}
