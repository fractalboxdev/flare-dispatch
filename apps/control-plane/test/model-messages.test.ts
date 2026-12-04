// The control plane's Messages route, `POST /v1/model/v1/messages`: a job's coding agent under its model-lease token,
// routed to a `bedrock` entry, settled against the execution's model allowance in D1 and relayed event by event.
import { migratedD1 } from "@fractalboxdev/flare-dispatch-intake/testing";
import type { D1Statement } from "@fractalboxdev/mameko-host-cloudflare/d1";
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

/** The production catalogue supplies the execution's model allowance. */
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
    signal?: AbortSignal;
  } = {},
) =>
  modelGatewayFetch(
    new Request(`${ORIGIN}${MODEL_MESSAGES_PATH}?beta=true`, {
      method: options.method ?? "POST",
      signal: options.signal,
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
    // A call whose maximum alone exceeds the allowance reserves nothing.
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

const GATEWAY_ENTRY = {
  ...REGISTRY.transform,
  providerId: "anthropic",
  routeKind: "cloudflare-ai-gateway",
  providerPath: "anthropic/v1/messages",
  upstreamModel: "claude-example-upstream",
};
const GATEWAY_ENV = {
  BEDROCK_ACCESS_KEY_ID: undefined,
  BEDROCK_SECRET_ACCESS_KEY: undefined,
  MODEL_AI_GATEWAY_ACCOUNT_ID: "00000000000000000000000000000000",
  MODEL_AI_GATEWAY_ID: "example-gateway",
  AI_GATEWAY_TOKEN: "gateway-token",
  MODEL_REGISTRY: { anthropic: GATEWAY_ENTRY },
};
const gatewayPlane = (overrides: Partial<ModelGatewayEnv> = {}) =>
  plane({ ...GATEWAY_ENV, ...overrides });
const answer = () =>
  Response.json({
    type: "message",
    content: [{ type: "text", text: "edited" }],
    usage: { input_tokens: 200, output_tokens: 50 },
  });
const sseText = (events = ANSWER) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const gatewayFetch = (respond: (init: RequestInit) => Response | Promise<Response> = answer) => {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: (async (input: string | URL, init: RequestInit) => {
      calls.push({ url: String(input), init });
      return respond(init);
    }) as typeof globalThis.fetch,
  };
};

describe("Messages through AI Gateway", () => {
  it("[FD-MDL-088] releases a call aborted before send, including while the reservation awaits", async () => {
    for (const duringReservation of [false, true]) {
      const { env, db, spend } = await gatewayPlane();
      const abort = new AbortController();
      const fake = gatewayFetch();
      const pending: Promise<unknown>[] = [];
      let reserved!: () => void;
      const reservation = new Promise<void>((resolve) => {
        reserved = resolve;
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const wrap = (sql: string, statement: D1Statement): D1Statement => ({
        bind: (...values) => wrap(sql, statement.bind(...values)),
        run: () => statement.run(),
        all: async () => {
          const answer = await statement.all();
          if (sql.includes("insert into mameko_model_calls")) {
            reserved();
            await held;
          }
          return answer;
        },
      });
      const delayed = {
        ...env,
        DB: {
          prepare: (sql: string) => wrap(sql, db.prepare(sql)),
          batch: db.batch,
        },
      };
      if (!duringReservation) abort.abort();
      const result = send(duringReservation ? delayed : env, await token(), {
        fetch: fake.fetch,
        signal: abort.signal,
        waitUntil: (work) => void pending.push(work),
      });
      if (duringReservation) {
        await reservation;
        expect(await spend()).toEqual([{ max: expect.any(Number), settled: null }]);
        abort.abort();
        release();
      }
      expect((await result).status).toBe(503);
      expect(fake.calls).toEqual([]);
      expect(pending).toHaveLength(1);
      await Promise.all(pending);
      expect(await spend()).toEqual([{ max: expect.any(Number), settled: 0 }]);
    }
  });

  it("[FD-MDL-088] charges the maximum for a complete stream missing final cumulative output usage", async () => {
    const events = [
      ANSWER[0]!,
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ];
    for (const provider of ["bedrock", "gateway"]) {
      const { env, spend } = provider === "bedrock" ? await plane() : await gatewayPlane();
      const fake =
        provider === "bedrock"
          ? aws(
              () =>
                new Response(
                  new ReadableStream({
                    start(controller) {
                      for (const event of events) controller.enqueue(chunk(event));
                      controller.close();
                    },
                  }),
                ),
            )
          : gatewayFetch(
              () =>
                new Response(
                  events
                    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
                    .join(""),
                ),
            );
      const pending: Promise<unknown>[] = [];
      const response = await send(env, await token(), {
        body: { ...BODY, stream: true },
        fetch: fake.fetch,
        waitUntil: (work) => void pending.push(work),
      });
      const text = await response.text();
      expect(text).toContain("event: message_stop");
      expect(text).not.toContain("event: error");
      expect(pending).toHaveLength(1);
      await Promise.all(pending);
      const [row] = await spend();
      expect(row!.settled).toBe(row!.max);
    }
  });

  it("[FD-MDL-088] refuses an exhausted allowance before fetch", async () => {
    const { env, spend } = await gatewayPlane();
    const fake = gatewayFetch();
    const response = await send(env, await token(), {
      body: { ...BODY, system: "x".repeat(3 * 1024 * 1024) },
      fetch: fake.fetch,
    });
    expect(response.status).toBe(402);
    expect(fake.calls).toEqual([]);
    expect(await spend()).toEqual([]);
  });

  it("[FD-MDL-088] propagates a request abort before response headers and settles under waitUntil", async () => {
    const { env, spend } = await gatewayPlane();
    const abort = new AbortController();
    let started!: () => void;
    const called = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fake = gatewayFetch(
      (init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
          started();
        }),
    );
    const pending: Promise<unknown>[] = [];
    const result = send(env, await token(), {
      fetch: fake.fetch,
      signal: abort.signal,
      waitUntil: (work) => void pending.push(work),
    });
    await called;
    abort.abort();
    expect((await result).status).toBe(503);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const [row] = await spend();
    expect(row!.settled).toBe(row!.max);
  });

  it("[FD-MDL-084] [FD-MDL-085] [FD-MDL-086] [FD-MDL-087] sends only the gateway credential and allowed headers to the fixed provider endpoint, with the checked body", async () => {
    const { env, spend } = await gatewayPlane();
    const pending: Promise<unknown>[] = [];
    const fake = gatewayFetch(async () => {
      expect(await spend()).toEqual([{ max: expect.any(Number), settled: null }]);
      return answer();
    });
    const response = await send(env, await token(), {
      body: {
        ...BODY,
        max_tokens: 32_000,
        metadata: { user_id: "caller" },
        thinking: { type: "adaptive" },
      },
      headers: {
        "x-api-key": "client-provider-key",
        cookie: "session=caller",
        "x-lease-token": "caller",
        "cf-aig-authorization": "Bearer caller",
        "cf-aig-collect-log": "true",
        "cf-aig-skip-cache": "false",
        "cf-aig-request-timeout": "1",
        "cf-aig-byok-alias": "caller",
        "anthropic-version": "caller-version",
        "anthropic-beta":
          "interleaved-thinking-2025-05-14,files-api-2025-04-14,mcp-client-2025-04-04,code-execution-2025-05-22,web-fetch-2025-09-10,unknown",
      },
      fetch: fake.fetch,
      waitUntil: (work) => void pending.push(work),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ content: [{ text: "edited" }] });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.url).toBe(
      "https://gateway.ai.cloudflare.com/v1/00000000000000000000000000000000/example-gateway/anthropic/v1/messages",
    );
    expect(Object.fromEntries(new Headers(fake.calls[0]!.init.headers))).toEqual({
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "interleaved-thinking-2025-05-14",
      "cf-aig-authorization": "Bearer gateway-token",
      "cf-aig-collect-log": "false",
      "cf-aig-skip-cache": "true",
      "cf-aig-request-timeout": "120000",
    });
    expect(fake.calls[0]!.init.redirect).toBe("manual");
    expect(JSON.parse(String(fake.calls[0]!.init.body))).toEqual({
      ...BODY,
      model: GATEWAY_ENTRY.upstreamModel,
      max_tokens: 8192,
      thinking: { type: "adaptive" },
    });
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(await spend()).toEqual([{ max: expect.any(Number), settled: 250 }]);
  });

  it("[FD-MDL-084] refuses an unavailable gateway, invalid ids and a different provider path before reserving or sending", async () => {
    for (const override of [
      { AI_GATEWAY_TOKEN: undefined },
      { AI_GATEWAY_TOKEN: "" },
      { MODEL_AI_GATEWAY_ID: undefined },
      { MODEL_AI_GATEWAY_ID: "" },
      { MODEL_AI_GATEWAY_ACCOUNT_ID: undefined },
      { MODEL_AI_GATEWAY_ACCOUNT_ID: "x/../y" },
      { MODEL_AI_GATEWAY_ID: "example/anthropic" },
      { MODEL_AI_GATEWAY_ID: "../example" },
      { MODEL_AI_GATEWAY_ID: "example?x=1" },
      { MODEL_AI_GATEWAY_ID: "example%2fother" },
      {
        MODEL_REGISTRY: { wrong: { ...GATEWAY_ENTRY, providerPath: "anthropic/v1/messages?x=1" } },
      },
      { MODEL_REGISTRY: { wrong: { ...GATEWAY_ENTRY, providerPath: undefined } } },
      { MODEL_REGISTRY: { wrong: { ...GATEWAY_ENTRY, upstreamModel: "" } } },
      { MODEL_REGISTRY: { wrong: { ...GATEWAY_ENTRY, api: "decide" } } },
    ]) {
      const { env, spend } = await gatewayPlane(override);
      const fake = gatewayFetch();
      expect((await send(env, await token(), { fetch: fake.fetch })).status).toBe(503);
      expect(fake.calls).toEqual([]);
      expect(await spend()).toEqual([]);
    }
  });

  it("[FD-MDL-079] [FD-MDL-084] selects the first available entry in registry order with Bedrock present, skipping decide, other tiers and other provider paths", async () => {
    for (const gatewayFirst of [true, false]) {
      const { env } = await plane({
        ...GATEWAY_ENV,
        BEDROCK_ACCESS_KEY_ID: BEDROCK_ENV.BEDROCK_ACCESS_KEY_ID,
        BEDROCK_SECRET_ACCESS_KEY: BEDROCK_ENV.BEDROCK_SECRET_ACCESS_KEY,
        MODEL_REGISTRY: {
          decide: { ...GATEWAY_ENTRY, api: "decide" },
          otherTier: { ...GATEWAY_ENTRY, serves: ["judgment"] },
          otherPath: { ...GATEWAY_ENTRY, providerPath: "compat/chat/completions" },
          ...(gatewayFirst
            ? { gateway: GATEWAY_ENTRY, bedrock: REGISTRY.transform }
            : { bedrock: REGISTRY.transform, gateway: GATEWAY_ENTRY }),
        },
      });
      const urls: string[] = [];
      const bedrock = aws();
      const fake = (async (input: string | URL, init?: RequestInit) => {
        urls.push(String(input));
        return String(input).includes("gateway.ai.cloudflare.com")
          ? answer()
          : bedrock.fetch(input, init);
      }) as typeof globalThis.fetch;
      expect((await send(env, await token(), { fetch: fake })).status).toBe(200);
      expect(urls[0]).toContain(gatewayFirst ? "gateway.ai.cloudflare.com" : "sts.");
      expect(urls.some((url) => url.includes("gateway.ai.cloudflare.com"))).toBe(gatewayFirst);
    }
    const { env } = await plane({
      ...GATEWAY_ENV,
      MODEL_REGISTRY: { bedrock: REGISTRY.transform, gateway: GATEWAY_ENTRY },
    });
    const fake = gatewayFetch();
    expect((await send(env, await token(), { fetch: fake.fetch })).status).toBe(200);
    expect(fake.calls[0]!.url).toContain("gateway.ai.cloudflare.com");
  });

  it("[FD-MDL-085] drops every beta outside the fixed allowlist", async () => {
    const { env } = await gatewayPlane();
    const fake = gatewayFetch();
    await send(env, await token(), {
      headers: {
        "anthropic-beta": "files-api-2025-04-14,mcp-client-2025-04-04,code-execution-2025-05-22",
      },
      fetch: fake.fetch,
    });
    expect(new Headers(fake.calls[0]!.init.headers).has("anthropic-beta")).toBe(false);
  });

  it("[FD-MDL-088] relays fragmented SSE frames unchanged and settles cumulative usage, including cached input, under waitUntil", async () => {
    const { env, spend } = await gatewayPlane();
    const text = sseText()
      .replace(
        '"input_tokens":200',
        '"input_tokens":200,"cache_creation_input_tokens":20,"cache_read_input_tokens":30',
      )
      .replace('"edited"', '"édité"')
      .replaceAll("\n", "\r\n");
    const bytes = encoder.encode(text);
    const fake = gatewayFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
              controller.close();
            },
          }),
        ),
    );
    const pending: Promise<unknown>[] = [];
    const response = await send(env, await token(), {
      body: { ...BODY, stream: true },
      fetch: fake.fetch,
      waitUntil: (work) => void pending.push(work),
    });
    expect(await response.text()).toBe(text);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(await spend()).toEqual([{ max: expect.any(Number), settled: 300 }]);
  });

  it("[FD-MDL-088] releases non-2xx responses without reading or echoing provider bodies", async () => {
    for (const status of [400, 401, 403, 429, 500, 529]) {
      const { env, spend } = await gatewayPlane();
      let read = false;
      const fake = gatewayFetch(
        () =>
          new Response(
            new ReadableStream(
              {
                pull() {
                  read = true;
                },
              },
              { highWaterMark: 0 },
            ),
            { status },
          ),
      );
      const pending: Promise<unknown>[] = [];
      const response = await send(env, await token(), {
        fetch: fake.fetch,
        waitUntil: (work) => void pending.push(work),
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({
        type: "error",
        error: { message: `unavailable: upstream status ${status}` },
      });
      expect(read).toBe(false);
      expect(pending).toHaveLength(1);
      expect(await spend()).toEqual([{ max: expect.any(Number), settled: 0 }]);
    }
  });

  it("[FD-MDL-088] charges the maximum for transport failure and abort, and releases a failure before fetch", async () => {
    for (const reason of [
      new TypeError("connection reset"),
      new DOMException("aborted", "AbortError"),
    ]) {
      const { env, spend } = await gatewayPlane();
      const fake = gatewayFetch(() => Promise.reject(reason));
      expect((await send(env, await token(), { fetch: fake.fetch })).status).toBe(503);
      const [row] = await spend();
      expect(row!.settled).toBe(row!.max);
    }
    const { env, spend } = await gatewayPlane({ AI_GATEWAY_TOKEN: "invalid\nheader" });
    const fake = gatewayFetch();
    expect((await send(env, await token(), { fetch: fake.fetch })).status).toBe(503);
    expect(fake.calls).toEqual([]);
    expect(await spend()).toEqual([{ max: expect.any(Number), settled: 0 }]);
  });

  it("[FD-MDL-088] sends the first event before completion and aborts and settles once when the client disconnects", async () => {
    const { env, spend } = await gatewayPlane();
    let cancelled = false;
    const fake = gatewayFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sseText([ANSWER[0]!])));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    const pending: Promise<unknown>[] = [];
    const response = await send(env, await token(), {
      body: { ...BODY, stream: true },
      fetch: fake.fetch,
      waitUntil: (work) => void pending.push(work),
    });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: message_start");
    expect((await spend())[0]!.settled).toBeNull();
    await reader.cancel();
    expect(fake.calls[0]!.init.signal!.aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const [row] = await spend();
    expect(row!.settled).toBe(row!.max);
  });

  it("[FD-MDL-088] settles at maximum on a request abort while the upstream stream is idle", async () => {
    const { env, spend } = await gatewayPlane();
    const abort = new AbortController();
    const fake = gatewayFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sseText([ANSWER[0]!])));
            },
          }),
        ),
    );
    const pending: Promise<unknown>[] = [];
    const response = await send(env, await token(), {
      body: { ...BODY, stream: true },
      fetch: fake.fetch,
      signal: abort.signal,
      waitUntil: (work) => void pending.push(work),
    });
    const reader = response.body!.getReader();
    await reader.read();
    abort.abort();
    await Promise.all(pending);
    expect(pending).toHaveLength(1);
    const [row] = await spend();
    expect(row!.settled).toBe(row!.max);
  });

  it("[FD-MDL-088] charges the maximum for missing usage, a truncated stream and a sanitized upstream error event", async () => {
    for (const response of [
      Response.json({ content: [] }),
      new Response(sseText([ANSWER[0]!])),
      new Response(
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"provider-private-detail"}}\n\n',
      ),
    ]) {
      const { env, spend } = await gatewayPlane();
      const fake = gatewayFetch(() => response);
      const result = await send(env, await token(), {
        body: { ...BODY, stream: !response.headers.get("content-type")?.includes("json") },
        fetch: fake.fetch,
      });
      const text = await result.text();
      expect(text).not.toContain("provider-private-detail");
      if (text.includes("event:")) expect(text.match(/event: error/g)).toHaveLength(1);
      const [row] = await spend();
      expect(row!.settled).toBe(row!.max);
    }
  });
});
