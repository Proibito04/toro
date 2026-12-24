export interface StructuredCompletionParams {
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  schemaName: string;
  model?: string;
  timeoutMs?: number;
  /** Directory the model runs in (read-only). Project mode points this at the project root. */
  cwd?: string;
  /** Images to show the model alongside the prompt. */
  imagePaths?: string[];
  /**
   * The prompt quotes text written by strangers (emails): the model gets no tools at all, so
   * instructions hidden in it cannot read files or reach anything on this machine.
   */
  untrusted?: boolean;
  /** Optional abort signal to cancel an in-flight completion. */
  signal?: AbortSignal;
}

export interface AiProvider {
  readonly name: string;
  completeStructured<T>(params: StructuredCompletionParams): Promise<T>;
  healthCheck(): Promise<{ ok: boolean; details: string }>;
}

/** Accept a JSON value, or a single JSON object surrounded by explanatory text. */
export function parseStructuredOutput<T>(raw: string, failure: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    const object = raw.match(/\{[\s\S]*\}/)?.[0];
    if (object && object !== raw) {
      try {
        return JSON.parse(object) as T;
      } catch {
        // Both forms were invalid. Report the provider-specific diagnostic below.
      }
    }
    throw new Error(failure);
  }
}
