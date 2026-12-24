import { parseStructuredOutput } from "./ai-provider.js";
import { childEnvironment } from "../utils/child-env.js";
import { execFile } from "node:child_process";
import { spawnWorker, terminateWorker } from "../utils/child-process.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { AppConfig } from "../config/env.js";
import type { Logger } from "../utils/logger.js";
import type { AiProvider, StructuredCompletionParams } from "./ai-provider.js";

const execFileAsync = promisify(execFile);

/**
 * Always off: a completion only returns JSON, Toro does the acting. With `apps` on, Codex reaches the
 * ChatGPT connectors (Toro's own MCP server among them) and does the job itself inside the call,
 * skipping approvals and running into the timeout.
 */
const ACTING_FEATURES = [
  "apps", "plugins", "browser_use", "browser_use_external", "computer_use", "in_app_browser", "multi_agent",
  "hooks", "image_generation", "goals", "sleep_tool",
];

/** Also off when the model reads text written by strangers. Project mode needs them to read the code. */
const LOCAL_FEATURES = ["shell_tool", "unified_exec", "view_image"];

export class CodexCliProvider implements AiProvider {
  readonly name = "codex-cli-subscription";
  private knownFeatures: Promise<Set<string>> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger
  ) {}

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const { stdout } = await execFileAsync(this.config.CODEX_BIN, ["--version"], {
        timeout: 5000, env: childEnvironment(),
      });
      const ver = stdout.trim() || "codex CLI available";
      const modelInfo = this.config.CODEX_BRAIN_MODEL || "codex-default";
      const effortInfo = this.config.CODEX_BRAIN_REASONING_EFFORT || "codex-default";
      return { ok: true, details: `${ver} (brain=${modelInfo}, effort=${effortInfo})` };
    } catch (err) {
      return {
        ok: false,
        details: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async completeStructured<T>(params: StructuredCompletionParams): Promise<T> {
    if (params.signal?.aborted) {
      throw new Error("Request cancelled.");
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-codex-"));
    const id = crypto.randomBytes(4).toString("hex");
    const safeSchemaName = params.schemaName.replace(/[^a-zA-Z0-9._-]+/g, "_") || "schema";
    const schemaPath = path.join(tmpDir, `${safeSchemaName}-${id}.schema.json`);
    const outPath = path.join(tmpDir, `${safeSchemaName}-${id}.out.json`);

    try {
      fs.writeFileSync(schemaPath, JSON.stringify(params.jsonSchema, null, 2), "utf8");

      // `--image` takes several values; keeping it before the other flags ends the list.
      const imageArgs = (params.imagePaths ?? []).flatMap((p) => ["--image", p]);
      const runCwd = params.cwd && fs.existsSync(params.cwd) ? params.cwd : os.tmpdir();

      const args = [
        "exec",
        ...imageArgs,
        "-C",
        runCwd,
        "--ephemeral",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "--color",
        "never",
        "--output-schema",
        schemaPath,
        "-o",
        outPath,
      ];

      const model = params.model ?? this.config.CODEX_BRAIN_MODEL;
      if (model) {
        args.push("-m", model);
      }
      if (this.config.CODEX_BRAIN_REASONING_EFFORT) {
        args.push("-c", `model_reasoning_effort=${this.config.CODEX_BRAIN_REASONING_EFFORT}`);
      }
      args.push(...(await this.toolLimits(params.untrusted ?? false, params.signal)));
      args.push("-");

      const combinedPrompt = [
        "=== SYSTEM INSTRUCTIONS ===",
        params.systemPrompt.trim(),
        "",
        "=== USER REQUEST & CONTEXT ===",
        params.userPrompt.trim(),
        "",
        "Return ONLY valid JSON conforming strictly to the provided output schema.",
      ].join("\n");

      const timeoutMs = params.timeoutMs ?? 120_000;
      const { stdout, stderr, exitCode, timedOut, aborted } = await this.spawnCodex(
        args,
        combinedPrompt,
        timeoutMs,
        runCwd,
        params.signal
      );

      if (aborted) {
        throw new Error("Request cancelled.");
      }

      if (timedOut) {
        const secs = Math.round(timeoutMs / 1000);
        throw new Error(`Codex CLI timed out after ${secs}s.`);
      }

      if (exitCode !== 0) {
        throw new Error(
          `Codex CLI structured completion failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`
        );
      }

      let rawJson = "";
      if (fs.existsSync(outPath)) {
        rawJson = fs.readFileSync(outPath, "utf8").trim();
      }
      if (!rawJson) {
        rawJson = stdout.trim();
      }
      if (!rawJson) {
        throw new Error("Codex CLI returned empty structured output");
      }

      return parseStructuredOutput<T>(rawJson, `Failed to parse Codex JSON output: ${rawJson.slice(0, 300)}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * Flags that keep Codex from acting on its own. It refuses flags it does not know, so only features
   * this version has are listed. Fails closed: untrusted text never runs with a shell.
   */
  private async toolLimits(untrusted: boolean, signal?: AbortSignal): Promise<string[]> {
    const known = await this.awaitWithSignal(this.listFeatures(), signal);
    if (untrusted && !known.has("shell_tool")) {
      throw new Error("This Codex version cannot run without tools, so it does not read emails (update it).");
    }
    const off = untrusted ? [...ACTING_FEATURES, ...LOCAL_FEATURES] : ACTING_FEATURES;
    return [
      ...(untrusted ? ["--ignore-user-config"] : []),
      "-c",
      "agents.enabled=false",
      ...off.filter((name) => known.has(name)).flatMap((name) => ["--disable", name]),
    ];
  }

  private awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new Error("Request cancelled."));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error("Request cancelled."));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  }

  private listFeatures(): Promise<Set<string>> {
    this.knownFeatures ??= execFileAsync(this.config.CODEX_BIN, ["features", "list"], { timeout: 15_000, env: childEnvironment() })
      .then(({ stdout }) => new Set(stdout.split("\n").map((line) => line.trim().split(/\s+/)[0]).filter(Boolean)))
      .catch((err) => {
        this.knownFeatures = null;
        throw new Error(`Could not list the Codex features: ${err instanceof Error ? err.message : String(err)}`);
      });
    return this.knownFeatures;
  }

  private spawnCodex(
    args: string[],
    stdinText: string,
    timeoutMs: number,
    cwd: string,
    signal?: AbortSignal
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
    timedOut: boolean;
    aborted: boolean;
  }> {
    if (signal?.aborted) {
      return Promise.resolve({ stdout: "", stderr: "Aborted", exitCode: 1, timedOut: false, aborted: true });
    }

    return new Promise((resolve, reject) => {
      const child = spawnWorker(this.config.CODEX_BIN, args, cwd);

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let terminating = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;

      const terminateChild = (reason: "timeout" | "abort") => {
        if (settled || terminating) return;
        terminating = true;
        clearTimeout(timer);
        if (reason === "timeout") {
          timedOut = true;
          stderr += `\nTimed out after ${timeoutMs}ms`;
        } else {
          aborted = true;
          stderr += "\nCancelled by user";
        }
        killTimer = terminateWorker(child, () => {
          if (!settled) {
            settled = true;
            cleanup();
            resolve({ stdout, stderr, exitCode: 1, timedOut, aborted });
          }
        });
      };

      const onAbort = () => terminateChild("abort");

      const timer = setTimeout(() => terminateChild("timeout"), timeoutMs);
      timer.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (!settled) stdout += chunk;
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (!settled) stderr += chunk;
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.logger.error({ err }, "Failed spawning codex CLI");
        reject(err);
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ stdout, stderr, exitCode: code ?? 1, timedOut, aborted });
      });

      // Codex may stop before it has read everything. Its exit code and stderr say why.
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdinText);
    });
  }
}
