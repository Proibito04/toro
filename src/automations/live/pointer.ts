import type { Page } from "playwright";
import { VIEW } from "../browser/display.js";
import { BrowserError } from "../browser/errors.js";
import type { PointerMotion, ViewerInput } from "../contracts.js";

type PointerInput = PointerMotion | Extract<ViewerInput, { type: "tap" }>;

/** Kiosk contexts use the entire virtual display. Emulated contexts report a CSS viewport. */
export function position(page: Page, x: number, y: number) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    throw new BrowserError("input_rejected");
  }
  const { width, height } = page.viewportSize() ?? VIEW;
  return { x: Math.min(width - 1, x * width), y: Math.min(height - 1, y * height) };
}

export async function pointer(page: Page, event: PointerInput): Promise<void> {
  if (event.type === "scroll") {
    if (!Number.isFinite(event.dy)) throw new BrowserError("input_rejected");
    return page.mouse.wheel(0, Math.max(-VIEW.height, Math.min(VIEW.height, event.dy)));
  }
  const { x, y } = position(page, event.x, event.y);
  return event.type === "move" ? page.mouse.move(x, y) : page.mouse.click(x, y);
}
