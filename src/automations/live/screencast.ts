import type { Frame as BrowserFrame, Page } from "playwright";
import { VIEW } from "../browser/display.js";
import { BrowserError } from "../browser/errors.js";

interface Frame {
  data: string;
  sessionId: number;
}

const FIRST_FRAME_MS = 5_000;

/**
 * Attach only to this page, via the existing Playwright pipe. Chromium supplies JPEGs on changes.
 * Acknowledge even discarded frames: otherwise the renderer eventually stops sending. Coalesce
 * before decoding or doing any asynchronous privacy checks. Viewer separately bounds socket writes.
 */
export async function screencast(
  page: Page,
  send: (frame: Buffer) => void,
  allowed: () => boolean | Promise<boolean>,
): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page).catch(() => {
    throw new BrowserError("viewer_unavailable");
  });
  let firstFrame!: (displayed: boolean) => void;
  const started = new Promise<boolean>((resolve) => { firstFrame = resolve; });
  let stopping: Promise<void> | undefined;
  let previous: Buffer | undefined;
  let queued: string | undefined;
  let working = false;
  let due = 0;
  let timer: NodeJS.Timeout | undefined;
  let documentId = 0;

  // Never authorize an old picture with the state of a newer document.
  const navigated = (target: BrowserFrame) => {
    if (target !== page.mainFrame()) return;
    documentId++;
    queued = previous = undefined;
  };

  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    firstFrame(false);
    clearTimeout(timer);
    queued = previous = undefined;
    page.off("close", stop);
    page.off("framenavigated", navigated);
    cdp.off("Page.screencastFrame", frame);
    stopping = cdp.send("Page.stopScreencast").catch(() => undefined)
      .then(() => cdp.detach()).catch(() => undefined);
    return stopping;
  };

  const drain = async () => {
    if (stopping || working || !queued) return;
    if (Date.now() < due) {
      timer ??= setTimeout(() => { timer = undefined; void drain(); }, due - Date.now());
      return;
    }
    working = true;
    const source = documentId;
    const jpeg = Buffer.from(queued, "base64");
    queued = undefined;
    due = Date.now() + Math.ceil(1_000 / VIEW.fps);
    try {
      if (jpeg.length > VIEW.maxFrameBytes || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return;
      if ((previous && previous.equals(jpeg)) || !await allowed() || stopping || source !== documentId) return;
      send(jpeg);
      previous = jpeg;
      firstFrame(true);
    } catch {
      void stop();
    } finally {
      working = false;
      void drain();
    }
  };

  const frame = ({ data, sessionId }: Frame) => {
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => stop());
    if (stopping || data.length > 4 * Math.ceil(VIEW.maxFrameBytes / 3)) return;
    queued = data;
    void drain();
  };
  page.once("close", stop);
  page.on("framenavigated", navigated);
  cdp.on("Page.screencastFrame", frame);
  const timeout = setTimeout(() => firstFrame(false), FIRST_FRAME_MS);
  try {
    // The timeout also applies if Chromium never acknowledges the start command.
    void cdp.send("Page.startScreencast", {
      format: "jpeg", quality: 72, maxWidth: VIEW.width, maxHeight: VIEW.height, everyNthFrame: 1,
    }).catch(() => firstFrame(false));
    if (await started) return stop;
  } catch {
    // Drop protocol errors that may refer to a page or its data.
  } finally {
    clearTimeout(timeout);
  }
  await stop();
  throw new BrowserError("viewer_unavailable");
}
