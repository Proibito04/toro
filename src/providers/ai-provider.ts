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
  /** Optional abort signal to cancel an in-flight completion. */
  signal?: AbortSignal;
}

export interface AiProvider {
  readonly name: string;
  completeStructured<T>(params: StructuredCompletionParams): Promise<T>;
  healthCheck(): Promise<{ ok: boolean; details: string }>;
}
