// The control plane's Messages route, `POST /v1/model/v1/messages`: a job's coding agent under its model-lease token,
// routed to a `bedrock` entry, settled against the execution's model allowance in D1 and relayed event by event.
import { migratedD1 } from "@fractalboxdev/flare-dispatch-intake/testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { MODEL_MESSAGES_PATH } from "../src/cloud-lease.ts";
import { revokeLeaseCredentials } from "../src/lease.ts";
import {
  modelGatewayFetch,
  signModelLeaseToken,
  type ModelGatewayEnv,
} from "../src/model-gateway.ts";

const SECRET = "model-lease-secret";
const ORIGIN = "https://ci.example.com";
const NOW = Date.UTC(2026, 10, 15, 12);
const DEADLINE = NOW + 30 * 60_000;
const EXECUTION = "01JMSG00000000000000000001";
const REPO = "acme/app";
const REGION = "eu-west-1";
const ROLE = "arn:aws:iam::000000000000:role/example";

/** `pr-review` carries a model allowance of 0.5 USD in the production catalogue. */
const REGISTRY = {
  transform: {
    providerId: "bedrock",
    routeKind: "bedrock",
    serves: ["transform"],
    upstreamModel: "anthropic.transform:0",
    inputPriceMicroUsdPerMTok: 1_000_000,
    outputPriceMicroUsdPerMTok: 1_000_000,
  },
  judgment: {
    providerId: "bedrock",
    routeKind: "bedrock",
    serves: ["judgment"],
    upstreamModel: "anthropic.judgment:0",
    inputPriceMicroUsdPerMTok: 1_000_000,
    outputPriceMicroUsdPerMTok: 1_000_000,
  },
};

const BEDROCK_ENV = {
  MODEL_REGISTRY: REGISTRY,
  MODEL_BEDROCK_REGION: REGION,
  MODEL_BEDROCK_ROLE_ARN: ROLE,
  BEDROCK_ACCESS_KEY_ID: "AKIABASEEXAMPLE",
  BEDROCK_SECRET_ACCESS_KEY: "base-secret",
};

const plane = async (overrides: Partial<ModelGatewayEnv> = {}, status = "running") => {
  const db = await migratedD1();
  await db
    .prepare(
      `insert into mameko_executions (id, scope_id, run, class, status, enqueued_at, deadline_at)
       values (?, ?, 'pr-review', 'interactive', ?, ?, ?)`,
    )
    .bind(EXECUTION, REPO, status, NOW - 60_000, DEADLINE)
    .run();
  await db
    .prepare(
      "insert into mameko_placements (execution_id, state, epoch, executor_id) values (?, 'leased', 1, null)",
    )
    .bind(EXECUTION)
    .run();
  const env: ModelGatewayEnv = {
    DB: db,
    DEPLOYMENT: "production",
    MODEL_LEASE_SECRET: SECRET,
    POLICY_RULES: { [REPO]: [{ match: {}, confidentiality: "non-confidential" }] },
    ...BEDROCK_ENV,
    ...overrides,
  };
  const spend = async () =>
    (
      await db
        .prepare(
          "select max_micro_usd as max, settled_micro_usd as settled from mameko_model_calls where execution_id = ?",
        )
        .bind(EXECUTION)
        .all()
    ).results as { max: number; settled: number | null }[];
  return { db, env, spend };
};

const token = (scope: { epoch?: number; expiresAt?: number } = {}) =>
  signModelLeaseToken(SECRET, {
    executionId: EXECUTION,
    epoch: scope.epoch ?? 1,
    expiresAt: scope.expiresAt ?? DEADLINE,
  });

const encoder = new TextEncoder();

/** One event-stream frame with its CRC fields zeroed. */
const frame = (headers: Record<string, string>, payload: string): Uint8Array => {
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

const chunk = (event: object): Uint8Array =>
  frame(
    { ":event-type": "chunk", ":message-type": "event" },
    JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") }),
  );

const ANSWER = [
  {
    type: "message_start",
    message: { id: "m", role: "assistant", usage: { input_tokens: 200, output_tokens: 1 } },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "edited" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } },
  { type: "message_stop" },
];

/** STS answering `AssumeRole`, and the Bedrock runtime answering as `bedrock` says. */
const aws = (
  bedrock: (url: URL, body: string) => Response | Promise<Response> = () =>
    Response.json({
      id: "m",
      content: [{ type: "text", text: "edited" }],
      usage: { input_tokens: 200, output_tokens: 50 },
    }),
) => {
  const calls: { service: string; path: string; body: string }[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = String(init?.body ?? "");
    if (url.host === `sts.${REGION}.amazonaws.com`) {
      calls.push({ service: "sts", path: url.pathname, body });
      return new Response(
        `<AssumeRoleResponse><AssumeRoleResult><Credentials>
           <AccessKeyId>ASIAEXAMPLE</AccessKeyId><SecretAccessKey>secret</SecretAccessKey>
           <SessionToken>session</SessionToken>
           <Expiration>${new Date(Date.now() + 3600_000).toISOString()}</Expiration>
         </Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      );
    }
    calls.push({ service: "bedrock", path: url.pathname, body });
    return bedrock(url, body);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
};

const BODY = {
  model: "claude-sonnet-5-5",
  max_tokens: 4000,
  stream: false,
  messages: [{ role: "user", content: [{ type: "text", text: "fix the bug" }] }],
  tools: [{ name: "Edit", input_schema: { type: "object" } }],
};

const send = (
  env: ModelGatewayEnv,
  bearer: string | null,
  options: {
    body?: unknown;
    raw?: string;
    method?: string;
    headers?: Record<string, string>;
    fetch?: typeof globalThis.fetch;
    waitUntil?: (work: Promise<unknown>) => void;
  } = {},
) =>
  modelGatewayFetch(
    new Request(`${ORIGIN}${MODEL_MESSAGES_PATH}?beta=true`, {
      method: options.method ?? "POST",
      headers: {
        "content-type": "application/json",
        ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
        ...options.headers,
      },
      ...((options.method ?? "POST") === "POST"
        ? { body: options.raw ?? JSON.stringify(options.body ?? BODY) }
        : {}),
    }),
    env,
    NOW,
    options.fetch,
    options.waitUntil,
  ) as Promise<Response>;

const error = async (response: Response) =>
  (await response.json()) as { type: string; error: { type: string; message: string } };

describe("the Messages route", () => {
  it("[FD-MDL-077] serves the Messages path under the model prefix and refuses any other method", async () => {
    expect(MODEL_MESSAGES_PATH).toBe("/v1/model/v1/messages");
    const { env } = await plane();
    const response = await send(env, await token(), { method: "GET" });
    expect(response.status).toBe(405);
    expect((await error(response)).type).toBe("error");
    const other = (await modelGatewayFetch(
      new Request(`${ORIGIN}/v1/model/v1/messages/count_tokens`, { method: "POST", body: "{}" }),
      env,
      NOW,
    )) as Response;
    expect(other.status).toBe(404);
  });

  it("[FD-MDL-077] answers 401 in the Messages error shape before it reads the body, for no token, a forged token or an expired one", async () => {
    const { env, spend } = await plane();
    const fake = aws();
    const forged = await signModelLeaseToken("another-secret", {
      executionId: EXECUTION,
      epoch: 1,
      expiresAt: DEADLINE,
    });
    for (const bearer of [null, forged, "not-a-token", await token({ expiresAt: NOW })]) {
      // The body is no JSON at all: the token check answers before any read of it.
      const response = await send(env, bearer, { raw: "{", fetch: fake.fetch });
      expect(response.status).toBe(401);
      expect(await error(response)).toMatchObject({
        type: "error",
        error: {
          type: "authentication_error",
          message: expect.stringContaining("unauthenticated"),
        },
      });
    }
    expect(fake.calls).toEqual([]);
    expect(await spend()).toEqual([]);
  });

  it("[FD-MDL-077] answers 401 lease_stale for another epoch, a terminal execution and revoked credentials, with no upstream request", async () => {
    const fake = aws();
    const { env } = await plane();
    expect((await send(env, await token({ epoch: 2 }), { fetch: fake.fetch })).status).toBe(401);
    const ended = await plane({}, "success");
    const response = await send(ended.env, await token(), { fetch: fake.fetch });
    expect(await error(response)).toMatchObject({
      error: { message: "lease_stale: execution is terminal" },
    });
    const revoked = await plane();
    await Effect.runPromise(revokeLeaseCredentials(revoked.db, EXECUTION, 1, NOW));
    expect(
      await error(await send(revoked.env, await token(), { fetch: fake.fetch })),
    ).toMatchObject({
      error: { message: "lease_stale: token revoked" },
    });
    expect(fake.calls).toEqual([]);
  });

  it("[FD-MDL-078] refuses a request that names a provider-side tool, connector or file with 400 before any reservation or upstream request", async () => {
    const { env, spend } = await plane();
    const fake = aws();
    for (const patch of [
      { tools: [{ type: "web_search_20250305", name: "web_search" }] },
      { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] },
      { tools: [{ type: "code_execution_20250522", name: "code_execution" }] },
      { mcp_servers: [{ type: "url", url: "https://example.com", name: "x" }] },
      { container: "container_1" },
      {
        messages: [
          { role: "user", content: [{ type: "document", source: { type: "file", file_id: "f" } }] },
        ],
      },
      { model: "claude-haiku-4-5" },
    ]) {
      const response = await send(env, await token(), {
        body: { ...BODY, ...patch },
        fetch: fake.fetch,
      });
      expect(response.status).toBe(400);
      expect(await error(response)).toMatchObject({
        error: {
          type: "invalid_request_error",
          message: expect.stringContaining("model_request_invalid"),
        },
      });
    }
    expect(fake.calls).toEqual([]);
    expect(await spend()).toEqual([]);
  });

  it("[FD-MDL-082] answers 413 for a body over the size cap, by its length or by its bytes", async () => {
    const { env } = await plane();
    const fake = aws();
    const declared = await send(env, await token(), {
      headers: { "content-length": String(4 * 1024 * 1024 + 1) },
      raw: "{}",
      fetch: fake.fetch,
    });
    expect(declared.status).toBe(413);
    const large = await send(env, await token(), {
      body: { ...BODY, system: "x".repeat(4 * 1024 * 1024) },
      fetch: fake.fetch,
    });
    expect(large.status).toBe(413);
    expect((await error(large)).error.type).toBe("request_too_large");
    expect(fake.calls).toEqual([]);
  });

  it("[FD-MDL-079] sends the checked request to the bedrock entry of its tier, signed in the control plane, and relays the answer", async () => {
    const { env } = await plane();
    const fake = aws();
    const judgment = await send(env, await token(), {
      body: { ...BODY, model: "claude-opus-5-5" },
      fetch: fake.fetch,
    });
    expect(judgment.status).toBe(200);
    expect(await judgment.json()).toMatchObject({ content: [{ text: "edited" }] });
    const transform = await send(env, await token(), { fetch: fake.fetch });
    expect(transform.status).toBe(200);
    const upstream = fake.calls.filter((c) => c.service === "bedrock");
    expect(upstream.map((c) => c.path)).toEqual([
      "/model/anthropic.judgment%3A0/invoke",
      "/model/anthropic.transform%3A0/invoke",
    ]);
    expect(JSON.parse(upstream[1]!.body)).toEqual({
      anthropic_version: "bedrock-2023-05-31",
      max_tokens: 4000,
      messages: BODY.messages,
      tools: BODY.tools,
    });
  });

  it("[FD-MDL-079] refuses a call of a repository that is not non-confidential with 403 model_route_refused", async () => {
    const { env, spend } = await plane({ POLICY_RULES: undefined });
    const fake = aws();
    const response = await send(env, await token(), { fetch: fake.fetch });
    expect(response.status).toBe(403);
    expect((await error(response)).error.message).toContain("model_route_refused");
    expect(fake.calls).toEqual([]);
    expect(await spend()).toEqual([]);
  });

  it("[FD-MDL-079] answers 503 where the deploy holds no bedrock route or no bedrock entry that serves the tier", async () => {
    const fake = aws();
    const noRoute = await plane({ BEDROCK_ACCESS_KEY_ID: undefined });
    expect((await send(noRoute.env, await token(), { fetch: fake.fetch })).status).toBe(503);
    const noEntry = await plane({
      MODEL_REGISTRY: {
        small: { ...REGISTRY.transform, routeKind: "workers-ai", upstreamModel: "@cf/x" },
      },
    });
    const response = await send(noEntry.env, await token(), { fetch: fake.fetch });
    expect(response.status).toBe(503);
    expect(fake.calls).toEqual([]);
  });

  it("[FD-MDL-080] reserves the call maximum, settles at the reported usage, and records the call against the execution", async () => {
    const { env, spend } = await plane();
    let reservedDuringCall: { max: number; settled: number | null }[] = [];
    const fake = aws(async () => {
      reservedDuringCall = await spend();
      return Response.json({ usage: { input_tokens: 200, output_tokens: 50 } });
    });
    expect((await send(env, await token(), { fetch: fake.fetch })).status).toBe(200);
    // The whole request body priced as input at 1 micro-USD per token, and the 4,000 output tokens the request allows.
    expect(reservedDuringCall).toEqual([{ max: expect.any(Number), settled: null }]);
    expect(reservedDuringCall[0]!.max).toBeGreaterThan(4000);
    expect(await spend()).toEqual([{ max: reservedDuringCall[0]!.max, settled: 250 }]);
  });

  it("[FD-MDL-080] settles at the call maximum where the answer reports no usage, at 0 where the upstream fails before any byte, and refuses an exhausted allowance with 402", async () => {
    const quiet = await plane();
    const none = aws(() => Response.json({ content: [] }));
    expect((await send(quiet.env, await token(), { fetch: none.fetch })).status).toBe(200);
    const [row] = await quiet.spend();
    expect(row!.settled).toBe(row!.max);

    const throttled = await plane();
    const failing = aws(() => Response.json({ message: "Too many requests" }, { status: 429 }));
    const response = await send(throttled.env, await token(), { fetch: failing.fetch });
    expect(response.status).toBe(429);
    expect((await error(response)).error.type).toBe("rate_limit_error");
    const [failed] = await throttled.spend();
    // Nothing was generated, so the reservation is released.
    expect(failed!.settled).toBe(0);

    const spent = await plane();
    // 0.5 USD is the allowance: a call whose maximum alone exceeds it reserves nothing.
    const huge = await send(spent.env, await token(), {
      body: { ...BODY, system: "x".repeat(3 * 1024 * 1024) },
      fetch: aws().fetch,
    });
    expect(huge.status).toBe(402);
    expect((await error(huge)).error.message).toContain("allowance_exhausted");
    expect(await spent.spend()).toEqual([]);
  });

  it("[FD-MDL-081] relays a streamed answer event by event, and settles at its usage once the stream ends", async () => {
    const { env, spend } = await plane();
    const fake = aws(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const event of ANSWER) controller.enqueue(chunk(event));
              controller.close();
            },
          }),
        ),
    );
    const response = await send(env, await token(), {
      body: { ...BODY, stream: true },
      fetch: fake.fetch,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const text = await response.text();
    expect(text).toBe(
      ANSWER.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    );
    expect(fake.calls.find((c) => c.service === "bedrock")?.path).toBe(
      "/model/anthropic.transform%3A0/invoke-with-response-stream",
    );
    expect(await spend()).toEqual([{ max: expect.any(Number), settled: 250 }]);
  });

  it("[FD-MDL-081] sends the first event before the upstream finishes, and settles at the call maximum for a stream the client abandons", async () => {
    const { env, spend } = await plane();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = aws(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              controller.enqueue(chunk(ANSWER[0]!));
              await held;
            },
          }),
        ),
    );
    const response = await send(env, await token(), {
      body: { ...BODY, stream: true },
      fetch: fake.fetch,
    });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("event: message_start");
    expect((await spend())[0]!.settled).toBeNull();
    await reader.cancel();
    release();
    const [row] = await spend();
    expect(row!.settled).toBe(row!.max);
  });

  it("[FD-MDL-081] ends a stream the upstream cut with an error event and settles at the call maximum", async () => {
    const { env, spend } = await plane();
    const fake = aws(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk(ANSWER[0]!));
              controller.close();
            },
          }),
        ),
    );
    const response = await send(env, await token(), {
      body: { ...BODY, stream: true },
      fetch: fake.fetch,
    });
    expect(await response.text()).toContain("event: error");
    const [row] = await spend();
    expect(row!.settled).toBe(row!.max);
  });

  it("[FD-MDL-080] charges the call maximum for a transport error or an abort, which may leave the upstream generating, and nothing for an STS failure before the request", async () => {
    const dropped = await plane();
    const reject = (async (input: string | URL, init?: RequestInit) => {
      if (new URL(String(input)).host.startsWith("sts."))
        return aws().fetch(input, init as RequestInit);
      throw new TypeError("connection reset");
    }) as unknown as typeof globalThis.fetch;
    expect((await send(dropped.env, await token(), { fetch: reject })).status).toBe(503);
    const [row] = await dropped.spend();
    expect(row!.settled).toBe(row!.max);

    const aborted = await plane();
    const abort = new AbortController();
    const hung = (async (input: string | URL, init?: RequestInit) => {
      if (new URL(String(input)).host.startsWith("sts."))
        return aws().fetch(input, init as RequestInit);
      abort.abort();
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof globalThis.fetch;
    await send(aborted.env, await token(), { fetch: hung });
    const [cut] = await aborted.spend();
    expect(cut!.settled).toBe(cut!.max);

    const unsigned = await plane();
    const denied = (async () =>
      new Response("<Error><Code>AccessDenied</Code></Error>", {
        status: 403,
      })) as unknown as typeof globalThis.fetch;
    expect((await send(unsigned.env, await token(), { fetch: denied })).status).toBe(503);
    const [free] = await unsigned.spend();
    expect(free!.settled).toBe(0);
  });

  it("[FD-MDL-082] stops reading a body with no declared length at the size cap", async () => {
    const { env } = await plane();
    const fake = aws();
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
      },
    });
    const response = await modelGatewayFetch(
      new Request(`${ORIGIN}${MODEL_MESSAGES_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${await token()}` },
        body: endless,
        duplex: "half",
      } as RequestInit),
      env,
      NOW,
      fake.fetch,
    );
    expect(response!.status).toBe(413);
    expect(pulled).toBeLessThan(12);
    expect(fake.calls).toEqual([]);
  });

  it("[FD-MDL-081] registers the settlement of a streamed call with waitUntil, so a disconnect leaves no reservation open", async () => {
    const { env, spend } = await plane();
    const pending: Promise<unknown>[] = [];
    const fake = aws(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(chunk(ANSWER[0]!));
            },
          }),
        ),
    );
    const response = await send(env, await token(), {
      body: { ...BODY, stream: true },
      fetch: fake.fetch,
      waitUntil: (work) => void pending.push(work),
    });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const [row] = await spend();
    expect(row!.settled).toBe(row!.max);
  });

  it("[FD-MDL-083] answers every refusal with the Messages API's error shape and status", async () => {
    const { env } = await plane();
    const response = await send(env, await token(), { raw: "not json" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "model_request_invalid: the body is not JSON",
      },
      request_id: expect.any(String),
    });
  });
});
