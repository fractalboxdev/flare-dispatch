import { ModelCallFailed } from "@fractalboxdev/mameko-gateway";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  bedrockMessages,
  bedrockMessagesBody,
  checkMessagesRequest,
  messagesUsage,
  relayMessagesStream,
  type MessagesCheck,
  type StreamOutcome,
} from "./messages.ts";

const REQUEST = {
  model: "claude-sonnet-5-5",
  max_tokens: 32_000,
  stream: true,
  system: [{ type: "text", text: "edit the checkout" }],
  messages: [{ role: "user", content: [{ type: "text", text: "fix the bug" }] }],
  tools: [{ name: "Read", description: "read", input_schema: { type: "object" } }],
};

const accepted = (request: unknown): Extract<MessagesCheck, { ok: true }> => {
  const check = checkMessagesRequest(request);
  if (!check.ok) throw new Error(check.reason);
  return check;
};

describe("the Messages request check", () => {
  it("[FD-MDL-078] accepts the request a coding agent sends and takes its tier from the model", () => {
    expect(accepted(REQUEST)).toMatchObject({ tier: "transform", stream: true });
    expect(accepted({ ...REQUEST, model: "claude-opus-5-5", stream: undefined })).toMatchObject({
      tier: "judgment",
      stream: false,
    });
    expect(
      accepted({
        ...REQUEST,
        messages: [
          { role: "user", content: "fix it" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t1",
                content: [
                  { type: "text", text: "text" },
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: "AA" },
                  },
                ],
              },
            ],
          },
        ],
        thinking: { type: "adaptive", display: "omitted" },
        context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
        output_config: { effort: "medium" },
        metadata: { user_id: "x" },
      }).ok,
    ).toBe(true);
  });

  it("[FD-MDL-078] refuses a model outside the tier models, including an inherited property name", () => {
    for (const model of ["claude-haiku-4-5", "gpt-5", "constructor", "__proto__", undefined])
      expect(checkMessagesRequest({ ...REQUEST, model })).toMatchObject({ ok: false });
  });

  it("[FD-MDL-078] refuses every provider-side tool, connector, container and file reference", () => {
    const refusals: readonly (readonly [string, unknown])[] = [
      ["web_search tool", { tools: [{ type: "web_search_20250305", name: "web_search" }] }],
      ["web_fetch tool", { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }],
      [
        "code_execution tool",
        { tools: [{ type: "code_execution_20250522", name: "code_execution" }] },
      ],
      ["bash tool", { tools: [{ type: "bash_20250124", name: "bash" }] }],
      ["mcp toolset", { tools: [{ type: "mcp_toolset", mcp_server_name: "x" }] }],
      [
        "custom tool named for a server tool",
        { tools: [{ name: "web_fetch", input_schema: { type: "object" } }] },
      ],
      [
        "tool with an unknown field",
        { tools: [{ name: "a", input_schema: {}, allowed_callers: [] }] },
      ],
      ["mcp_servers", { mcp_servers: [{ type: "url", url: "https://example.com", name: "x" }] }],
      ["container", { container: "container_abc" }],
      ["service_tier", { service_tier: "auto" }],
      ["unknown field", { betas: ["files-api-2025-04-14"] }],
      [
        "server_tool_use block",
        {
          messages: [
            {
              role: "assistant",
              content: [{ type: "server_tool_use", id: "s", name: "web_search", input: {} }],
            },
          ],
        },
      ],
      [
        "mcp_tool_use block",
        {
          messages: [
            {
              role: "assistant",
              content: [{ type: "mcp_tool_use", id: "s", name: "x", server_name: "y", input: {} }],
            },
          ],
        },
      ],
      [
        "web_search_tool_result block",
        {
          messages: [
            {
              role: "user",
              content: [{ type: "web_search_tool_result", tool_use_id: "s", content: [] }],
            },
          ],
        },
      ],
      [
        "container_upload block",
        {
          messages: [{ role: "user", content: [{ type: "container_upload", file_id: "file_1" }] }],
        },
      ],
      [
        "image by URL",
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
              ],
            },
          ],
        },
      ],
      [
        "document by file id",
        {
          messages: [
            {
              role: "user",
              content: [{ type: "document", source: { type: "file", file_id: "file_1" } }],
            },
          ],
        },
      ],
      [
        "document by URL",
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "document", source: { type: "url", url: "https://example.com/a.pdf" } },
              ],
            },
          ],
        },
      ],
      [
        "block with a file_id",
        { messages: [{ role: "user", content: [{ type: "text", text: "x", file_id: "file_1" }] }] },
      ],
      [
        "tool result holding a URL image",
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "t",
                  content: [
                    { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
      [
        "system block that is not text",
        { system: [{ type: "image", source: { type: "base64", data: "" } }] },
      ],
      [
        "context edit that is not a clear edit",
        { context_management: { edits: [{ type: "compact_20260112" }] } },
      ],
    ];
    for (const [name, patch] of refusals)
      expect(checkMessagesRequest({ ...REQUEST, ...(patch as object) }), name).toMatchObject({
        ok: false,
      });
  });

  it("[FD-MDL-078] refuses a body that is not a request: no messages, a bad role, a bad max_tokens", () => {
    for (const patch of [
      { messages: [] },
      { messages: [{ role: "system", content: "x" }] },
      { messages: [{ role: "user", content: [] }] },
      { max_tokens: 0 },
      { max_tokens: "1000" },
      { stream: "yes" },
      { tool_choice: { type: "server" } },
      { thinking: { type: "summarized" } },
    ])
      expect(checkMessagesRequest({ ...REQUEST, ...patch })).toMatchObject({ ok: false });
    expect(checkMessagesRequest(null)).toMatchObject({ ok: false });
    expect(checkMessagesRequest([])).toMatchObject({ ok: false });
  });

  it("[FD-MDL-082] clamps max_tokens to the gateway's cap", () => {
    expect(accepted(REQUEST).maxTokens).toBe(8192);
    expect(accepted({ ...REQUEST, max_tokens: 100 }).maxTokens).toBe(100);
  });

  it("[FD-MDL-079] sends Bedrock the request without the model, the stream flag and the fields it does not take", () => {
    const body = JSON.parse(
      bedrockMessagesBody(
        accepted({
          ...REQUEST,
          metadata: { user_id: "device" },
          thinking: { type: "adaptive" },
          output_config: { effort: "medium" },
          context_management: { edits: [{ type: "clear_thinking_20251015" }] },
          tools: [{ name: "Read", input_schema: {}, defer_loading: true }],
        }),
      ),
    ) as Record<string, unknown>;
    expect(body).toEqual({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 8192,
      system: REQUEST.system,
      messages: REQUEST.messages,
      tools: [{ name: "Read", input_schema: {} }],
    });
    expect(
      JSON.parse(
        bedrockMessagesBody(
          accepted({ ...REQUEST, thinking: { type: "enabled", budget_tokens: 1024 } }),
        ),
      ).thinking,
    ).toEqual({ type: "enabled", budget_tokens: 1024 });
  });
});

/** One event-stream frame, with the CRC fields zeroed: the relay reads lengths and headers alone. */
const frame = (headers: Record<string, string>, payload: string): Uint8Array => {
  const encoder = new TextEncoder();
  const h = Object.entries(headers).flatMap(([name, value]) => {
    const n = encoder.encode(name);
    const v = encoder.encode(value);
    return [n.length, ...n, 7, v.length >> 8, v.length & 255, ...v];
  });
  const p = encoder.encode(payload);
  const total = 12 + h.length + p.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, h.length);
  out.set(h, 12);
  out.set(p, 12 + h.length);
  return out;
};

/** A Bedrock `chunk` frame: the Messages event as base64 under `bytes`. */
const chunk = (event: object): Uint8Array =>
  frame(
    { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
    JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") }),
  );

const streamOf = (parts: readonly Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });

const concat = (frames: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
};

const relay = async (parts: readonly Uint8Array[]) => {
  const outcomes: StreamOutcome[] = [];
  const stream = relayMessagesStream(streamOf(parts), async (o) => {
    outcomes.push(o);
  });
  return { text: await new Response(stream).text(), outcomes };
};

const ANSWER = [
  {
    type: "message_start",
    message: {
      id: "m",
      role: "assistant",
      usage: { input_tokens: 120, cache_read_input_tokens: 30, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "héllo" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } },
  { type: "message_stop" },
];

describe("the Messages stream relay", () => {
  it("[FD-MDL-081] relays each Bedrock event as a server-sent event, whole frames or split across reads", async () => {
    const bytes = concat(ANSWER.map(chunk));
    const expected = ANSWER.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    const whole = await relay(ANSWER.map(chunk));
    expect(whole.text).toBe(expected);
    // Split at every offset: frames arrive in pieces the relay joins.
    for (const at of [1, 7, 13, 50, bytes.length - 3]) {
      const split = await relay([bytes.subarray(0, at), bytes.subarray(at)]);
      expect(split.text).toBe(expected);
    }
  });

  it("[FD-MDL-081] reports the usage of a completed stream, cache reads counted as input", async () => {
    const { outcomes } = await relay(ANSWER.map(chunk));
    expect(outcomes).toEqual([{ usage: { inputTokens: 150, outputTokens: 42 }, complete: true }]);
  });

  it("[FD-MDL-081] ends a stream the upstream cut with an error event and an incomplete outcome", async () => {
    const { text, outcomes } = await relay(ANSWER.slice(0, 3).map(chunk));
    expect(text).toContain("event: content_block_delta");
    expect(text).toContain('event: error\ndata: {"type":"error","error":{"type":"api_error"');
    expect(outcomes).toEqual([{ usage: { inputTokens: 150, outputTokens: 1 }, complete: false }]);
  });

  it("[FD-MDL-081] relays an upstream exception as an error event of the Messages API's type", async () => {
    const exception = frame(
      { ":message-type": "exception", ":exception-type": "throttlingException" },
      '{"message":"slow down"}',
    );
    const { text, outcomes } = await relay([chunk(ANSWER[0]!), exception]);
    expect(text).toContain('"type":"rate_limit_error"');
    expect(text.match(/event: error/g)).toHaveLength(1);
    expect(text).not.toContain("slow down");
    expect(outcomes[0]?.complete).toBe(false);
  });

  it("[FD-MDL-081] logs a settlement that throws after message_stop and relays the complete answer with no error event", async () => {
    const stream = relayMessagesStream(streamOf(ANSWER.map(chunk)), () =>
      Promise.reject(new Error("d1 unavailable")),
    );
    const text = await new Response(stream).text();
    expect(text).toContain("event: message_stop");
    expect(text).not.toContain("event: error");
  });

  it("[FD-MDL-081] ends an unreadable frame with an error event instead of relaying it", async () => {
    const { text, outcomes } = await relay([new Uint8Array(12).fill(255)]);
    expect(text).toContain("event: error");
    expect(outcomes).toEqual([{ usage: null, complete: false }]);
  });

  it("[FD-MDL-081] reports a client that cancels the stream as incomplete, once", async () => {
    const outcomes: StreamOutcome[] = [];
    let cancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk(ANSWER[0]!));
      },
      cancel() {
        cancelled = true;
      },
    });
    const reader = relayMessagesStream(upstream, async (o) => {
      outcomes.push(o);
    }).getReader();
    await reader.read();
    await reader.cancel();
    expect(cancelled).toBe(true);
    expect(outcomes).toEqual([{ usage: { inputTokens: 150, outputTokens: 1 }, complete: false }]);
  });
});

describe("a complete Messages answer", () => {
  it("[FD-MDL-080] reports the usage its body states, none where it states none", () => {
    expect(
      messagesUsage({
        usage: { input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 7 },
      }),
    ).toEqual({ inputTokens: 7, outputTokens: 7 });
    expect(messagesUsage({ content: [] })).toBeNull();
    expect(messagesUsage("text")).toBeNull();
    expect(messagesUsage({ usage: {} })).toBeNull();
    expect(messagesUsage({ usage: { input_tokens: 5 } })).toBeNull();
    expect(messagesUsage({ usage: { input_tokens: 5, output_tokens: -1 } })).toBeNull();
  });
});

describe("the Bedrock Messages call", () => {
  it("[FD-MDL-079] signs InvokeModelWithResponseStream for a streamed call and InvokeModel otherwise, and fails an upstream refusal", async () => {
    const calls: { url: string; accept: string | null }[] = [];
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), accept: new Headers(init?.headers).get("accept") });
      return String(input).endsWith("/invoke")
        ? new Response("too many requests", { status: 429 })
        : new Response("ok");
    }) as typeof globalThis.fetch;
    const config = {
      region: "eu-west-1",
      credentials: Effect.succeed({ accessKeyId: "a", secretAccessKey: "b", sessionToken: "c" }),
      fetch,
    };
    const streamed = await Effect.runPromise(
      bedrockMessages(config, "anthropic.model:0", "{}", true),
    );
    expect(streamed.ok).toBe(true);
    expect(calls[0]).toEqual({
      url: "https://bedrock-runtime.eu-west-1.amazonaws.com/model/anthropic.model%3A0/invoke-with-response-stream",
      accept: "application/vnd.amazon.eventstream",
    });
    const refused = await Effect.runPromise(
      Effect.flip(bedrockMessages(config, "anthropic.model:0", "{}", false)),
    );
    expect(refused).toMatchObject({
      failure: { _tag: "ModelCallFailed", reason: "rate-limited" },
      released: true,
    });
    const dropped = await Effect.runPromise(
      Effect.flip(
        bedrockMessages(
          {
            ...config,
            fetch: (() => Promise.reject(new Error("aborted"))) as typeof globalThis.fetch,
          },
          "m",
          "{}",
          true,
        ),
      ),
    );
    expect(dropped.released).toBe(false);
    const unsigned = await Effect.runPromise(
      Effect.flip(
        bedrockMessages(
          { ...config, credentials: Effect.fail(new ModelCallFailed({ reason: "auth-failed" })) },
          "m",
          "{}",
          true,
        ),
      ),
    );
    expect(unsigned.released).toBe(true);
  });
});
