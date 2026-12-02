// The local model route: each `ModelClient` call as one headless Claude Code process (`claude -p`) with no tools and no
// MCP server, from an empty working directory under safe mode so no project or user instructions load; or, where
// `ANTHROPIC_API_KEY` is set, one Messages API request (specs/model-gateway.md § Local route).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoCredentialInRequest,
  ModelCallError,
  ModelClient,
  type ModelRequest,
  type Tier,
} from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Layer, Schema } from "effect";
import { LocalProcess } from "./process.ts";

/** The model each tier routes to, unless `FD_MODEL_TRANSFORM` or `FD_MODEL_JUDGMENT` names another (FD-MDL-071). */
export const DEFAULT_TIER_MODELS: Readonly<Record<Tier, string>> = {
  transform: "claude-sonnet-5-5",
  judgment: "claude-opus-5-5",
};

export const tierModels = (env: NodeJS.ProcessEnv): Readonly<Record<Tier, string>> => ({
  transform: env["FD_MODEL_TRANSFORM"] ?? DEFAULT_TIER_MODELS.transform,
  judgment: env["FD_MODEL_JUDGMENT"] ?? DEFAULT_TIER_MODELS.judgment,
});

/** One call's timeout: 10 min. */
export const MODEL_TIMEOUT_MS = 600_000;

/** The arguments of one headless call: print mode, safe mode, no tools, no MCP server, no session kept. */
export const claudeArgs = (model: string, system: string): readonly string[] => [
  "-p",
  "--safe-mode",
  "--tools",
  "",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--output-format",
  "json",
  "--model",
  model,
  "--system-prompt",
  system,
];

/** The non-system messages as one prompt: a lone user message as is, a longer exchange with each turn's role. */
export const promptOf = (request: ModelRequest) => {
  const turns = request.messages.filter((m) => m.role !== "system");
  return turns.length === 1
    ? (turns[0]?.content ?? "")
    : turns.map((m) => `${m.role === "user" ? "User" : "Assistant"}:\n${m.content}`).join("\n\n");
};

const systemOf = (request: ModelRequest) =>
  request.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

const ClaudeResult = Schema.Struct({
  is_error: Schema.optionalKey(Schema.Boolean),
  result: Schema.optionalKey(Schema.String),
  api_error_status: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  subtype: Schema.optionalKey(Schema.String),
});
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(ClaudeResult));

const failureKind = (status: string, text: string): ModelCallError["kind"] =>
  status === "429" || /rate[ _-]?limit|usage limit|overloaded/i.test(text)
    ? "rate-limited"
    : /prompt is too long|context window|context length|too many tokens/i.test(text)
      ? "context-overflow"
      : status === "401" || status === "403" || /refus/i.test(text)
        ? "refused"
        : "unavailable";

/**
 * The completion a `claude -p --output-format json` process answered: its `result` on success; a `ModelCallError`
 * whose kind follows the reported status and text otherwise. A process that did not start is `unavailable`.
 */
export const claudeOutcome = (r: {
  readonly started: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}): string | ModelCallError => {
  if (!r.started)
    return new ModelCallError({ kind: "unavailable", detail: `claude did not start: ${r.stderr}` });
  const decoded = decodeResult(r.stdout.trim());
  if (decoded._tag === "None")
    return new ModelCallError({
      kind: failureKind("", `${r.stdout} ${r.stderr}`),
      detail: `claude exited ${r.exitCode ?? "on a signal"}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`,
    });
  const out = decoded.value;
  if (out.is_error === true || r.exitCode !== 0) {
    const text = out.result ?? out.subtype ?? r.stderr;
    return new ModelCallError({
      kind: failureKind(String(out.api_error_status ?? ""), text),
      detail: text.slice(0, 300),
    });
  }
  return out.result ?? "";
};

export interface ClaudeCodeModelConfig {
  readonly models: Readonly<Record<Tier, string>>;
  /** The `claude` executable; `claude` on PATH by default. */
  readonly command?: string;
  /** Credentials local mode holds, such as the GitHub token; a request carrying one is refused before it leaves. */
  readonly forbidden: readonly string[];
  /** The environment of each process. */
  readonly env: NodeJS.ProcessEnv;
}

/**
 * `ModelClient` over headless Claude Code: one `claude -p` process per call, from a fresh empty directory that is
 * removed after, with the request's system message as the system prompt and the rest on stdin. A request that carries a
 * held credential is `refused` and starts no process (FD-AGT-011). `maxTokens` has no flag and is not passed.
 */
export const claudeCodeModelLayer = (
  config: ClaudeCodeModelConfig,
): Layer.Layer<ModelClient, never, LocalProcess> =>
  Layer.effect(
    ModelClient,
    Effect.gen(function* () {
      const processes = yield* LocalProcess;
      return {
        complete: (request) =>
          Effect.gen(function* () {
            const leak = assertNoCredentialInRequest(request.messages, config.forbidden);
            if (leak !== null)
              return yield* new ModelCallError({
                kind: "refused",
                detail: `credential in message ${leak.message}`,
              });
            const r = yield* Effect.acquireUseRelease(
              Effect.promise(() => mkdtemp(join(tmpdir(), "fd-model-"))),
              (cwd) =>
                processes.run(
                  config.command ?? "claude",
                  claudeArgs(config.models[request.tier], systemOf(request)),
                  { cwd, timeoutMs: MODEL_TIMEOUT_MS, stdin: promptOf(request), env: config.env },
                ),
              (cwd) => Effect.promise(() => rm(cwd, { recursive: true, force: true })),
            );
            const outcome = claudeOutcome(r);
            return typeof outcome === "string" ? outcome : yield* outcome;
          }),
      };
    }),
  );

export interface MessagesApiModelConfig {
  readonly models: Readonly<Record<Tier, string>>;
  readonly apiKey: string;
  readonly forbidden: readonly string[];
  readonly fetch: typeof globalThis.fetch;
}

/** The `max_tokens` of a request that names none. */
export const DEFAULT_MAX_TOKENS = 16_000;

export const MESSAGES_URL = "https://api.anthropic.com/v1/messages";

const MessagesAnswer = Schema.Struct({
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
  ),
  stop_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeMessages = Schema.decodeUnknownOption(Schema.fromJsonString(MessagesAnswer));

/** A Messages API answer as a completion, or the failure kind its status and body name. */
export const messagesOutcome = (status: number, text: string): string | ModelCallError => {
  if (status === 429 || status === 529)
    return new ModelCallError({ kind: "rate-limited", detail: text.slice(0, 300) });
  if (status >= 400)
    return new ModelCallError({
      kind: failureKind(String(status), text),
      detail: text.slice(0, 300),
    });
  const decoded = decodeMessages(text);
  if (decoded._tag === "None")
    return new ModelCallError({
      kind: "unavailable",
      detail: "the Messages API answered no message",
    });
  if (decoded.value.stop_reason === "refusal")
    return new ModelCallError({ kind: "refused", detail: "stop_reason refusal" });
  return decoded.value.content
    .flatMap((b) => (b.type === "text" && b.text !== undefined ? [b.text] : []))
    .join("");
};

/** `ModelClient` over the Messages API with the operator's `ANTHROPIC_API_KEY`, one request per call. */
export const messagesApiModelLayer = (config: MessagesApiModelConfig): Layer.Layer<ModelClient> =>
  Layer.succeed(ModelClient, {
    complete: (request) =>
      Effect.gen(function* () {
        const leak = assertNoCredentialInRequest(request.messages, config.forbidden);
        if (leak !== null)
          return yield* new ModelCallError({
            kind: "refused",
            detail: `credential in message ${leak.message}`,
          });
        const { status, text } = yield* Effect.tryPromise({
          try: async () => {
            const response = await config.fetch(MESSAGES_URL, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-api-key": config.apiKey,
                "anthropic-version": "2023-06-01",
              },
              body: JSON.stringify({
                model: config.models[request.tier],
                max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
                system: systemOf(request),
                messages: request.messages
                  .filter((m) => m.role !== "system")
                  .map((m) => ({ role: m.role, content: m.content })),
              }),
            });
            return { status: response.status, text: await response.text() };
          },
          catch: (cause) =>
            new ModelCallError({ kind: "unavailable", detail: String(cause).slice(0, 300) }),
        });
        const outcome = messagesOutcome(status, text);
        return typeof outcome === "string" ? outcome : yield* outcome;
      }),
  });
