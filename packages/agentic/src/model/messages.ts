// The Messages route of the model gateway (specs/model-gateway.md § Messages calls): a job's coding agent speaks the
// Anthropic Messages API to the control plane, which checks the request and routes it to Bedrock or AI Gateway.
// This module holds the request check, the Bedrock request and the relay of either upstream's stream with its usage.
import {
  callMaximum,
  clampMaxTokens,
  ModelCallFailed,
  usageCost,
  type HostedEntry,
} from "@fractalboxdev/mameko-gateway";
import type { ModelCallTier } from "@fractalboxdev/mameko-kernel";
import { Effect } from "effect";
import { fail, type BedrockRouteConfig } from "./routes.ts";
import { signRequest } from "./sigv4.ts";

/**
 * The model ids a Messages request may name, each the model of one tier (FD-MDL-071). A request names no other model, so
 * the registry decides which upstream model serves the tier and the job cannot pick one.
 */
export const MESSAGES_MODEL_TIERS: Readonly<Record<string, ModelCallTier>> = {
  "claude-sonnet-5-5": "transform",
  "claude-opus-5-5": "judgment",
};

/** The top-level fields a Messages request may carry; any other field is refused (FD-MDL-078). */
const REQUEST_FIELDS: ReadonlySet<string> = new Set([
  "model",
  "messages",
  "system",
  "max_tokens",
  "stream",
  "temperature",
  "top_p",
  "top_k",
  "stop_sequences",
  "tools",
  "tool_choice",
  "thinking",
  "metadata",
  "context_management",
  "output_config",
]);

/**
 * The fields a request may carry that the upstream request leaves out: the caller's `metadata`, which Bedrock does not
 * take, and the context-editing and effort settings that choose how the provider trims or budgets a call, not what the
 * call reaches.
 */
const UNFORWARDED_FIELDS = ["metadata", "context_management", "output_config"] as const;

/** Fields that name a provider-side reach beyond the gateway, with the reason each is refused. */
const REFUSED_FIELDS: Readonly<Record<string, string>> = {
  mcp_servers: "mcp_servers would reach a host around the egress proxy",
  container: "container references would reach provider-side code execution",
};

/** Server tools and their families, whose provider-side execution reaches the network or runs code (FD-MDL-078). */
const SERVER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "web_search",
  "web_fetch",
  "code_execution",
  "bash_code_execution",
  "text_editor_code_execution",
]);

const TOOL_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "input_schema",
  "cache_control",
  "type",
  "strict",
  "input_examples",
  "defer_loading",
]);

const TOOL_CHOICES: ReadonlySet<string> = new Set(["auto", "any", "tool", "none"]);

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The sources an image or document block may carry: bytes the request holds, never a URL or a stored file. */
const INLINE_SOURCES: ReadonlySet<string> = new Set(["base64", "text"]);

const checkSource = (block: Json, path: string): string | undefined => {
  const source = block["source"];
  if (
    !isObject(source) ||
    typeof source["type"] !== "string" ||
    !INLINE_SOURCES.has(source["type"])
  )
    return `${path} names a source that is not inline bytes`;
  if (block["type"] === "image" && source["type"] !== "base64")
    return `${path} names a source that is not inline bytes`;
  return undefined;
};

/** One content block of a message: the block types a coding agent sends, with inline sources alone. */
const checkBlock = (block: unknown, path: string, nested = false): string | undefined => {
  if (!isObject(block) || typeof block["type"] !== "string")
    return `${path} is not a content block`;
  if (Object.hasOwn(block, "file_id")) return `${path} references a stored file`;
  switch (block["type"]) {
    case "text":
    case "thinking":
    case "redacted_thinking":
      return undefined;
    case "tool_use":
      return nested ? `${path} is a ${block["type"]} block inside a tool result` : undefined;
    case "image":
    case "document":
      return checkSource(block, path);
    case "tool_result": {
      if (nested) return `${path} is a tool_result block inside a tool result`;
      const content = block["content"];
      if (content === undefined || typeof content === "string") return undefined;
      if (!Array.isArray(content)) return `${path}.content is neither text nor blocks`;
      for (const [i, inner] of content.entries()) {
        const refused = checkBlock(inner, `${path}.content[${i}]`, true);
        if (refused !== undefined) return refused;
      }
      return undefined;
    }
    default:
      return `${path} is a ${String(block["type"])} block, which reaches a provider-side tool or connector`;
  }
};

const checkContent = (content: unknown, path: string): string | undefined => {
  if (typeof content === "string") return undefined;
  if (!Array.isArray(content) || content.length === 0) return `${path} is neither text nor blocks`;
  for (const [i, block] of content.entries()) {
    const refused = checkBlock(block, `${path}[${i}]`);
    if (refused !== undefined) return refused;
  }
  return undefined;
};

const checkTool = (tool: unknown, path: string): string | undefined => {
  if (!isObject(tool)) return `${path} is not a tool`;
  for (const key of Object.keys(tool))
    if (!TOOL_FIELDS.has(key)) return `${path} carries the field ${key}`;
  if (tool["type"] !== undefined && tool["type"] !== "custom")
    return `${path} is a ${String(tool["type"])} tool, which runs at the provider`;
  const name = tool["name"];
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(name))
    return `${path} has no valid name`;
  if (SERVER_TOOL_NAMES.has(name)) return `${path} is named for the ${name} server tool`;
  if (!isObject(tool["input_schema"])) return `${path} has no input_schema`;
  return undefined;
};

export interface MessagesRequest {
  readonly model: string;
  readonly messages: readonly unknown[];
  readonly system?: unknown;
  readonly max_tokens: number;
  readonly stream?: boolean;
  readonly [field: string]: unknown;
}

export type MessagesCheck =
  | {
      readonly ok: true;
      readonly request: MessagesRequest;
      readonly tier: ModelCallTier;
      /** `max_tokens` clamped to the gateway's cap (MAMEKO-MDL-029). */
      readonly maxTokens: number;
      readonly stream: boolean;
    }
  | { readonly ok: false; readonly reason: string };

const refused = (reason: string): MessagesCheck => ({ ok: false, reason });

/**
 * Checks a Messages request against the closed shape a coding agent sends: a known model, text and tool blocks with
 * inline sources, custom tools, and none of the fields that reach a host or run code at the provider (FD-MDL-078).
 */
export const checkMessagesRequest = (json: unknown): MessagesCheck => {
  if (!isObject(json)) return refused("the body is not a Messages request");
  for (const key of Object.keys(json)) {
    const reason = REFUSED_FIELDS[key];
    if (reason !== undefined) return refused(reason);
    if (!REQUEST_FIELDS.has(key)) return refused(`the field ${key} is not accepted`);
  }
  const model = json["model"];
  const tier =
    typeof model === "string" && Object.hasOwn(MESSAGES_MODEL_TIERS, model)
      ? MESSAGES_MODEL_TIERS[model]
      : undefined;
  if (typeof model !== "string" || tier === undefined)
    return refused(`the model must be one of ${Object.keys(MESSAGES_MODEL_TIERS).join(", ")}`);
  const requested = json["max_tokens"];
  if (typeof requested !== "number" || !Number.isInteger(requested) || requested <= 0)
    return refused("max_tokens must be a positive integer");
  const messages = json["messages"];
  if (!Array.isArray(messages) || messages.length === 0)
    return refused("messages must not be empty");
  for (const [i, message] of messages.entries()) {
    if (!isObject(message) || (message["role"] !== "user" && message["role"] !== "assistant"))
      return refused(`messages[${i}] has no user or assistant role`);
    const reason = checkContent(message["content"], `messages[${i}].content`);
    if (reason !== undefined) return refused(reason);
  }
  const system = json["system"];
  if (system !== undefined) {
    if (Array.isArray(system)) {
      for (const [i, block] of system.entries())
        if (!isObject(block) || block["type"] !== "text")
          return refused(`system[${i}] is not a text block`);
    } else if (typeof system !== "string") return refused("system is neither text nor blocks");
  }
  const tools = json["tools"];
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return refused("tools is not a list");
    for (const [i, tool] of tools.entries()) {
      const reason = checkTool(tool, `tools[${i}]`);
      if (reason !== undefined) return refused(reason);
    }
  }
  const choice = json["tool_choice"];
  if (choice !== undefined && (!isObject(choice) || !TOOL_CHOICES.has(String(choice["type"]))))
    return refused("tool_choice names an unknown choice");
  const thinking = json["thinking"];
  if (
    thinking !== undefined &&
    (!isObject(thinking) || !["enabled", "disabled", "adaptive"].includes(String(thinking["type"])))
  )
    return refused("thinking names an unknown mode");
  const editing = json["context_management"];
  if (editing !== undefined) {
    const edits = isObject(editing) ? editing["edits"] : undefined;
    if (
      !isObject(editing) ||
      !Array.isArray(edits) ||
      !edits.every((e) => isObject(e) && /^clear_[a-z_]+_\d+$/.test(String(e["type"])))
    )
      return refused("context_management names an edit that is not a clear edit");
  }
  const output = json["output_config"];
  if (
    output !== undefined &&
    (!isObject(output) || Object.keys(output).some((k) => k !== "effort"))
  )
    return refused("output_config carries a field other than effort");
  const stream = json["stream"];
  if (stream !== undefined && typeof stream !== "boolean")
    return refused("stream is not a boolean");
  return {
    ok: true,
    request: json as unknown as MessagesRequest,
    tier,
    maxTokens: clampMaxTokens(requested),
    stream: stream === true,
  };
};

const BEDROCK_ANTHROPIC_VERSION = "bedrock-2023-05-31";

/**
 * The `InvokeModel` body of a checked request: the request without the fields Bedrock takes from the URL, the fields
 * Bedrock does not take (`UNFORWARDED_FIELDS`, `thinking` of type `adaptive` and a tool's `defer_loading`), and with its
 * `max_tokens` clamped.
 */
export const bedrockMessagesBody = (check: Extract<MessagesCheck, { ok: true }>): string => {
  const { model: _model, stream: _stream, ...forwarded } = check.request;
  const rest: Json = forwarded;
  for (const field of UNFORWARDED_FIELDS) delete rest[field];
  const thinking = rest["thinking"];
  if (isObject(thinking) && thinking["type"] === "adaptive") delete rest["thinking"];
  const tools = rest["tools"];
  return JSON.stringify({
    anthropic_version: BEDROCK_ANTHROPIC_VERSION,
    ...rest,
    ...(Array.isArray(tools)
      ? {
          tools: tools.map((tool) => {
            const { defer_loading: _deferred, ...kept } = tool as Json;
            return kept;
          }),
        }
      : {}),
    max_tokens: check.maxTokens,
  });
};

/**
 * A failed Bedrock Messages call and whether the request was never served: `released` is true for a failure before the
 * request left the control plane (the role's credentials or the signature) and for a non-2xx status, which Bedrock
 * answers before it generates. A transport error, an abort or a client disconnect leaves it false, since Bedrock may
 * already be generating (FD-MDL-080).
 */
export interface MessagesCallFailure {
  readonly failure: ModelCallFailed;
  readonly released: boolean;
  /** An AI Gateway refusal's HTTP status; its body remains unread. */
  readonly status?: number;
}

/**
 * Sends a Messages body to a `bedrock` entry's model, signed with SigV4 under the assumed role's credentials in the
 * control plane (FD-MDL-024): `InvokeModel`, or `InvokeModelWithResponseStream` for a streamed call. The response is
 * the upstream's, unread; a refusal by the upstream is `ModelCallFailed`.
 */
export const bedrockMessages = (
  config: BedrockRouteConfig,
  upstreamModel: string,
  body: string,
  stream: boolean,
  signal?: AbortSignal,
): Effect.Effect<Response, MessagesCallFailure> =>
  Effect.gen(function* () {
    const credentials = yield* config.credentials.pipe(
      Effect.mapError((failure): MessagesCallFailure => ({ failure, released: true })),
    );
    const host = `bedrock-runtime.${config.region}.amazonaws.com`;
    const model = encodeURIComponent(upstreamModel);
    const action = stream ? "invoke-with-response-stream" : "invoke";
    const headers = yield* Effect.promise(() =>
      signRequest({
        credentials,
        region: config.region,
        service: "bedrock",
        host,
        canonicalPath: `/model/${encodeURIComponent(model)}/${action}`,
        body,
        now: (config.now ?? (() => new Date()))(),
      }),
    );
    const response = yield* Effect.tryPromise({
      try: () =>
        config.fetch(`https://${host}/model/${model}/${action}`, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            accept: stream ? "application/vnd.amazon.eventstream" : "application/json",
          },
          body,
          redirect: "error",
          ...(signal === undefined ? {} : { signal }),
        }),
      catch: (cause): MessagesCallFailure => ({ failure: fail(String(cause)), released: false }),
    });
    if (!response.ok) {
      const text = yield* Effect.promise(() => response.text().catch(() => ""));
      return yield* Effect.fail<MessagesCallFailure>({
        failure: fail(`bedrock ${response.status}: ${text}`),
        released: true,
      });
    }
    return response;
  });

/**
 * The call maximum of a checked request in micro-USD: every byte of the request body priced as an input token, and the
 * clamped `max_tokens` as output (MAMEKO-MDL-025).
 */
export const messagesCallMaximum = (
  entry: HostedEntry,
  check: Extract<MessagesCheck, { ok: true }>,
  fallbackPriceUsdPerMTok?: number,
): number =>
  callMaximum(
    entry,
    {
      messages: [{ role: "user", content: JSON.stringify(check.request) }],
      maxTokens: check.maxTokens,
    },
    fallbackPriceUsdPerMTok,
  );

/** The cost of the usage a Messages answer reports, in micro-USD (MAMEKO-MDL-027). */
export const messagesCost = (
  entry: HostedEntry,
  usage: MessagesUsage,
  fallbackPriceUsdPerMTok?: number,
): number => usageCost(entry, usage, fallbackPriceUsdPerMTok);

/** The tokens a Messages answer reports, cache reads and writes counted as input. */
export interface MessagesUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value: unknown): number => (isCount(value) ? value : 0);

const inputOf = (usage: Json): number =>
  count(usage["input_tokens"]) +
  count(usage["cache_creation_input_tokens"]) +
  count(usage["cache_read_input_tokens"]);

/** The usage of a complete (non-streamed) answer; null where it reports none. */
export const messagesUsage = (answer: unknown): MessagesUsage | null => {
  const usage = isObject(answer) ? answer["usage"] : undefined;
  return isObject(usage) &&
    isCount(usage["input_tokens"]) &&
    isCount(usage["output_tokens"]) &&
    ["cache_creation_input_tokens", "cache_read_input_tokens"].every(
      (key) => usage[key] === undefined || isCount(usage[key]),
    )
    ? { inputTokens: inputOf(usage), outputTokens: count(usage["output_tokens"]) }
    : null;
};

/** How a relayed stream ended. */
export interface StreamOutcome {
  /** The usage the stream reported; null where it reported none. */
  readonly usage: MessagesUsage | null;
  /** Whether the answer reached `message_stop`; false for an upstream error, a cut stream or a client that left. */
  readonly complete: boolean;
}

const utf8 = new TextDecoder();
const encoder = new TextEncoder();

/** The largest event-stream frame the relay reads. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

interface Frame {
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: Uint8Array;
}

/** The string headers of one event-stream frame; other header value types are skipped by their length. */
const frameHeaders = (view: DataView, bytes: Uint8Array, start: number, end: number) => {
  const headers: Record<string, string> = {};
  let at = start;
  while (at < end) {
    const nameLength = view.getUint8(at);
    const name = utf8.decode(bytes.subarray(at + 1, at + 1 + nameLength));
    at += 1 + nameLength;
    const type = view.getUint8(at);
    at += 1;
    if (type === 7 || type === 6) {
      const length = view.getUint16(at);
      if (type === 7) headers[name] = utf8.decode(bytes.subarray(at + 2, at + 2 + length));
      at += 2 + length;
    } else {
      const widths: Readonly<Record<number, number>> = {
        0: 0,
        1: 0,
        2: 1,
        3: 2,
        4: 4,
        5: 8,
        8: 8,
        9: 16,
      };
      const width = widths[type];
      if (width === undefined) throw new Error("unknown event-stream header type");
      at += width;
    }
  }
  return headers;
};

/** The whole frames of `buffer`, and the bytes after them, which hold the start of the next frame. */
const takeFrames = (buffer: Uint8Array): { frames: Frame[]; rest: Uint8Array } => {
  const frames: Frame[] = [];
  let at = 0;
  while (buffer.length - at >= 12) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + at, buffer.length - at);
    const total = view.getUint32(0);
    const headersLength = view.getUint32(4);
    if (total < 16 + headersLength || total > MAX_FRAME_BYTES)
      throw new Error("event-stream frame length out of range");
    if (buffer.length - at < total) break;
    const frame = buffer.subarray(at, at + total);
    frames.push({
      headers: frameHeaders(
        new DataView(frame.buffer, frame.byteOffset, total),
        frame,
        12,
        12 + headersLength,
      ),
      payload: frame.subarray(12 + headersLength, total - 4),
    });
    at += total;
  }
  return { frames, rest: buffer.subarray(at) };
};

const sse = (event: string, data: string): Uint8Array =>
  encoder.encode(`event: ${event}\ndata: ${data}\n\n`);

/** An error event in the Messages API's shape. */
const errorEvent = (type: string, message: string): Uint8Array =>
  sse("error", JSON.stringify({ type: "error", error: { type, message } }));

const EXCEPTION_TYPES: Readonly<Record<string, string>> = {
  throttlingException: "rate_limit_error",
  validationException: "invalid_request_error",
  serviceUnavailableException: "overloaded_error",
};

/** The decoded Messages event of one `chunk` frame: Bedrock wraps each in `{"bytes": "<base64>"}`. */
const chunkEvent = (payload: Uint8Array): { text: string; event: Json } | undefined => {
  const wrapper = JSON.parse(utf8.decode(payload)) as unknown;
  const bytes = isObject(wrapper) ? wrapper["bytes"] : undefined;
  if (typeof bytes !== "string") return undefined;
  const text = utf8.decode(Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)));
  const event = JSON.parse(text) as unknown;
  return isObject(event) && typeof event["type"] === "string" ? { text, event } : undefined;
};

/** Whole SSE frames, including their original delimiters; UTF-8 is decoded only after a frame is complete. */
const takeSseFrames = (buffer: Uint8Array): { frames: Frame[]; rest: Uint8Array } => {
  const frames: Frame[] = [];
  let start = 0;
  let lineStart = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] !== 10) continue;
    if (i === lineStart || (i === lineStart + 1 && buffer[lineStart] === 13)) {
      if (i + 1 - start > MAX_FRAME_BYTES) throw new Error("SSE frame length out of range");
      frames.push({ headers: {}, payload: buffer.slice(start, i + 1) });
      start = i + 1;
    }
    lineStart = i + 1;
  }
  const rest = buffer.slice(start);
  if (rest.length > MAX_FRAME_BYTES) throw new Error("SSE frame length out of range");
  return { frames, rest };
};

const sseEvent = (payload: Uint8Array): { text: string; event: Json } | undefined => {
  const text = utf8
    .decode(payload)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (text === "") return undefined;
  const event: unknown = JSON.parse(text);
  if (!isObject(event) || typeof event["type"] !== "string")
    throw new Error("invalid Messages event");
  return { text, event };
};

/**
 * Relays Bedrock's binary frames or Anthropic's SSE as Messages server-sent events as each frame arrives, and
 * tallies the usage `message_start` and `message_delta` report. `onEnd` runs once, before the relayed stream closes: with
 * the outcome of a stream that reached `message_stop`, of one the upstream cut or failed, or of one the client cancelled.
 */
export const relayMessagesStream = (
  upstream: ReadableStream<Uint8Array>,
  onEnd: (outcome: StreamOutcome) => Promise<void>,
  format: "bedrock" | "sse" = "bedrock",
  signal?: AbortSignal,
  abort: () => void = () => undefined,
): ReadableStream<Uint8Array> => {
  const reader = upstream.getReader();
  let buffer: Uint8Array = new Uint8Array(0);
  const inputs: Json = {};
  let output = 0;
  let inputReported = false;
  let outputReported = false;
  let finalOutputReported = false;
  let invalidUsage = false;
  let stopped = false;
  let ended = false;
  let onAbort: (() => void) | undefined;
  const end = async (complete: boolean) => {
    if (ended) return;
    ended = true;
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    // A settlement that fails is logged: it must not turn a complete answer into an error event.
    await onEnd({
      usage:
        inputReported && outputReported && (!complete || finalOutputReported) && !invalidUsage
          ? { inputTokens: inputOf(inputs), outputTokens: output }
          : null,
      complete,
    }).catch((cause: unknown) => {
      console.warn("model call settlement failed", { detail: String(cause).slice(0, 300) });
    });
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        if (ended) return;
        abort();
        const settled = end(false);
        controller.close();
        void reader.cancel().catch(() => undefined);
        void settled;
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (ended) return;
          if (done) {
            const complete = stopped && buffer.length === 0;
            if (!complete)
              controller.enqueue(
                errorEvent("api_error", "the model stream ended before it completed"),
              );
            await end(complete);
            controller.close();
            return;
          }
          const joined = new Uint8Array(buffer.length + value.length);
          joined.set(buffer);
          joined.set(value, buffer.length);
          const taken = format === "sse" ? takeSseFrames(joined) : takeFrames(joined);
          buffer = taken.rest;
          let queued = false;
          for (const frame of taken.frames) {
            if (frame.headers[":message-type"] === "exception") {
              const type = EXCEPTION_TYPES[frame.headers[":exception-type"] ?? ""] ?? "api_error";
              // The stream ends with this one error event, whether or not the upstream closes cleanly after it.
              controller.enqueue(errorEvent(type, "the model stream failed"));
              await end(false);
              controller.close();
              await reader.cancel().catch(() => undefined);
              return;
            }
            const chunk = format === "sse" ? sseEvent(frame.payload) : chunkEvent(frame.payload);
            if (chunk === undefined) {
              if (format === "sse") {
                controller.enqueue(frame.payload);
                queued = true;
              }
              continue;
            }
            const { event } = chunk;
            if (event["type"] === "error") {
              const error = event["error"];
              const type =
                isObject(error) &&
                [
                  "api_error",
                  "overloaded_error",
                  "rate_limit_error",
                  "invalid_request_error",
                  "authentication_error",
                  "permission_error",
                ].includes(String(error["type"]))
                  ? String(error["type"])
                  : "api_error";
              controller.enqueue(errorEvent(type, "the model stream failed"));
              await end(false);
              controller.close();
              await reader.cancel().catch(() => undefined);
              return;
            }
            const usage =
              event["type"] === "message_start" && isObject(event["message"])
                ? event["message"]["usage"]
                : event["type"] === "message_delta"
                  ? event["usage"]
                  : undefined;
            if (isObject(usage)) {
              for (const key of [
                "input_tokens",
                "cache_creation_input_tokens",
                "cache_read_input_tokens",
              ])
                if (usage[key] !== undefined) {
                  if (!isCount(usage[key])) invalidUsage = true;
                  else inputs[key] = usage[key];
                }
              if (isCount(usage["input_tokens"])) inputReported = true;
              if (usage["output_tokens"] !== undefined) {
                if (!isCount(usage["output_tokens"])) invalidUsage = true;
                else {
                  outputReported = true;
                  if (event["type"] === "message_delta") finalOutputReported = true;
                  output = Math.max(output, usage["output_tokens"]);
                }
              }
            }
            if (event["type"] === "message_stop") stopped = true;
            controller.enqueue(
              format === "sse" ? frame.payload : sse(String(event["type"]), chunk.text),
            );
            queued = true;
          }
          if (queued) return;
        }
      } catch {
        if (ended) return;
        console.warn("model route failed", { reason: "bad-response" });
        controller.enqueue(errorEvent("api_error", "the model stream failed"));
        await end(false);
        controller.close();
        await reader.cancel().catch(() => undefined);
      }
    },
    async cancel(reason) {
      const settled = end(false);
      abort();
      await reader.cancel(reason).catch(() => undefined);
      await settled;
    },
  });
};
