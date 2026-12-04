// Messages requests under the deployed Worker's compatibility settings and the workerd fetch implementation.
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseJsonc } from "@fractalboxdev/flare-dispatch-ops";
import { runD1Migrations, type D1Like } from "@fractalboxdev/mameko-host-cloudflare/d1";
import { build } from "esbuild";
import { Miniflare, Response as MfResponse, type Request as MfRequest } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signModelLeaseToken } from "../src/model-gateway.ts";
import { wasmModules, workerdBuild } from "./workerd-bundle.ts";

const SECRET = "model-lease-runtime-test";
const EXECUTION = "01MSGRUNTIME00000000000001";
const REPO = "acme/app";
const BODY = JSON.stringify({
  model: "claude-sonnet-5-5",
  max_tokens: 100,
  messages: [{ role: "user", content: "edit" }],
});
const template = parseJsonc(readFileSync(join(import.meta.dirname, "../wrangler.jsonc"), "utf8"));
let script: string;
const previousRuntime = process.env["MINIFLARE_WORKERD_PATH"];

beforeAll(async () => {
  // This runtime implements incoming disconnect signals under the template's explicit compatibility flag.
  process.env["MINIFLARE_WORKERD_PATH"] = (
    createRequire(import.meta.url)("workerd") as { default: string }
  ).default;
  const bundled = await build({
    entryPoints: [join(import.meta.dirname, "fixtures/messages-worker.ts")],
    bundle: true,
    format: "esm",
    platform: "browser",
    ...workerdBuild,
    write: false,
    external: ["cloudflare:*"],
  });
  script = bundled.outputFiles[0]!.text;
}, 120_000);

afterAll(() => {
  if (previousRuntime === undefined) delete process.env["MINIFLARE_WORKERD_PATH"];
  else process.env["MINIFLARE_WORKERD_PATH"] = previousRuntime;
});

const plane = async (outboundService: (request: MfRequest) => Promise<MfResponse>) => {
  const mf = new Miniflare({
    modules: [{ type: "ESModule", path: "worker.js", contents: script }, ...wasmModules()],
    compatibilityDate: String(template["compatibility_date"]),
    compatibilityFlags: (template["compatibility_flags"] ?? []) as string[],
    unsafeDirectSockets: [{ entrypoint: "default" }],
    d1Databases: { DB: "messages-runtime" },
    bindings: {
      DEPLOYMENT: "production",
      MODEL_LEASE_SECRET: SECRET,
      POLICY_RULES: { [REPO]: [{ match: {}, confidentiality: "non-confidential" }] },
      MODEL_AI_GATEWAY_ACCOUNT_ID: "00000000000000000000000000000000",
      MODEL_AI_GATEWAY_ID: "example-gateway",
      AI_GATEWAY_TOKEN: "gateway-test-token",
      MODEL_REGISTRY: {
        anthropic: {
          providerId: "anthropic",
          routeKind: "cloudflare-ai-gateway",
          providerPath: "anthropic/v1/messages",
          upstreamModel: "claude-example-upstream",
          serves: ["transform"],
          inputPriceMicroUsdPerMTok: 1_000_000,
          outputPriceMicroUsdPerMTok: 1_000_000,
        },
      },
    },
    outboundService,
  });
  await mf.ready;
  // The direct socket carries the client's disconnect to the Worker without a simulator proxy request.
  const url = await mf.unsafeGetDirectURL();
  const db = (await mf.getD1Database("DB")) as unknown as D1Like;
  await runD1Migrations(db);
  await db
    .prepare(
      "insert into mameko_executions (id, scope_id, run, class, status, enqueued_at, deadline_at) values (?, ?, 'pr-review', 'interactive', 'running', ?, ?)",
    )
    .bind(EXECUTION, REPO, Date.now(), Date.now() + 60_000)
    .run();
  await db
    .prepare("insert into mameko_placements (execution_id, state, epoch) values (?, 'leased', 1)")
    .bind(EXECUTION)
    .run();
  const token = await signModelLeaseToken(SECRET, {
    executionId: EXECUTION,
    epoch: 1,
    expiresAt: Date.now() + 60_000,
  });
  return { mf, url, db, token };
};

describe("Messages on the Workers runtime", () => {
  it("[FD-MDL-088] settles at maximum after an HTTP client disconnects before upstream response headers", async () => {
    let started!: () => void;
    const called = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: (response: MfResponse) => void;
    const held = new Promise<MfResponse>((resolve) => {
      release = resolve;
    });
    const { mf, db, token, url } = await plane(async () => {
      started();
      return held;
    });
    const client = httpRequest(new URL("/v1/model/v1/messages", url).href, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
    client.on("error", () => undefined);
    try {
      client.end(BODY);
      await called;
      const reserved = await db
        .prepare(
          "select max_micro_usd as max, settled_micro_usd as settled from mameko_model_calls",
        )
        .all();
      expect(reserved.results).toEqual([{ max: expect.any(Number), settled: null }]);
      const closed = new Promise<void>((resolve) => client.once("close", resolve));
      // A TCP reset closes both directions even when the HTTP request body is already complete.
      client.socket!.resetAndDestroy();
      await closed;
      await expect
        .poll(
          async () =>
            (await db.prepare("select settled_micro_usd as settled from mameko_model_calls").all())
              .results,
          { timeout: 20_000 },
        )
        .toEqual([{ settled: (reserved.results[0] as { max: number }).max }]);
    } finally {
      client.destroy();
      release(MfResponse.json({ type: "message", usage: { input_tokens: 20, output_tokens: 5 } }));
      await mf.dispose();
    }
  });

  it("[FD-MDL-084] sends a nonredirected request and refuses a redirect without forwarding gateway credentials", async () => {
    for (const redirected of [false, true]) {
      const calls: string[] = [];
      const { mf, db, token } = await plane(async (request) => {
        calls.push(request.url);
        return redirected
          ? new MfResponse("private provider detail", {
              status: 302,
              headers: { location: "https://other.example.com/messages" },
            })
          : MfResponse.json({ type: "message", usage: { input_tokens: 20, output_tokens: 5 } });
      });
      try {
        const response = await mf.dispatchFetch("http://plane/v1/model/v1/messages", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: BODY,
        });
        expect(response.status).toBe(redirected ? 503 : 200);
        expect(await response.text()).not.toContain("private provider detail");
        expect(calls).toEqual([
          "https://gateway.ai.cloudflare.com/v1/00000000000000000000000000000000/example-gateway/anthropic/v1/messages",
        ]);
        const rows = await db
          .prepare("select settled_micro_usd as settled from mameko_model_calls")
          .all();
        expect(rows.results).toEqual([{ settled: redirected ? 0 : 25 }]);
      } finally {
        await mf.dispose();
      }
    }
  });
});
