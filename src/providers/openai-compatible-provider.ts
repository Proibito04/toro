import type { AppConfig } from "../config/env.js";
import type { Logger } from "../utils/logger.js";
import type { AiProvider, StructuredCompletionParams } from "./ai-provider.js";

/**
 * Lightweight OpenAI-compatible HTTP AiProvider using Node's built-in fetch.
 * Activated only when STYLE_API_URL is configured (supports OpenAI, Gemini OpenAI-compat,
 * OpenRouter, or a local Ollama/vLLM box over Tailscale). Otherwise Toro uses CodexCliProvider.
 */
export class OpenAICompatibleProvider implements AiProvider {
  readonly name = "openai-compatible-http";

  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly apiKey: string | undefined,
    private readonly logger: Logger
  ) {}

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    return {
      ok: Boolean(this.baseUrl && this.model),
      details: `${this.baseUrl} (model=${this.model})`,
    };
  }

  async completeStructured<T>(params: StructuredCompletionParams): Promise<T> {
    const endpoint = this.baseUrl.endsWith("/chat/completions")
      ? this.baseUrl
      : `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`;

    const controller = new AbortController();
    const timeoutMs = params.timeoutMs ?? 45_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: params.model ?? this.model,
          temperature: 0.4,
          response_format: {
            type: "json_schema",
            json_schema: {
              name: params.schemaName,
              strict: true,
              schema: params.jsonSchema,
            },
          },
          messages: [
            { role: "system", content: params.systemPrompt },
            {
              role: "user",
              content: `${params.userPrompt}\n\nReturn ONLY valid JSON matching the schema.`,
            },
          ],
        }),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Style API HTTP ${res.status}: ${body.slice(0, 300)}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const raw = json.choices?.[0]?.message?.content?.trim() ?? "";
      if (!raw) throw new Error("Style API returned empty content");

      try {
        return JSON.parse(raw) as T;
      } catch {
        const match = raw.match(/\{[\s\S]*\}/);
        if (match) return JSON.parse(match[0]) as T;
        throw new Error(`Failed parsing Style API JSON: ${raw.slice(0, 200)}`);
      }
    } catch (err) {
      this.logger.warn({ err, endpoint }, "OpenAI-compatible style provider call failed");
      throw err;
    } finally {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

/** Picks the configured style AiProvider: defaults to Toro's CodexCliProvider unless STYLE_API_URL is set. */
export function resolveStyleAiProvider(
  config: AppConfig,
  defaultAiProvider: AiProvider,
  logger: Logger
): AiProvider {
  if (
    (config.STYLE_PROVIDER === "openai_compat" || config.STYLE_PROVIDER === "auto") &&
    config.STYLE_API_URL
  ) {
    return new OpenAICompatibleProvider(
      config.STYLE_API_URL,
      config.STYLE_MODEL || "gpt-4.1-mini",
      config.STYLE_API_KEY,
      logger
    );
  }
  return defaultAiProvider;
}
