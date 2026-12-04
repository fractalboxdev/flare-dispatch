import { readFileSync } from "node:fs";
import { join } from "node:path";
import { r2Presigner } from "@fractalboxdev/flare-dispatch-cache";
import { migratedD1 } from "@fractalboxdev/flare-dispatch-intake/testing";
import { buildProfile } from "@fractalboxdev/flare-dispatch-profile";
import { Effect } from "effect";
import { decide } from "@fractalboxdev/mameko-egress";
import { egressOutbound } from "@fractalboxdev/mameko-host-cloudflare/containers";
import {
  launchGrants,
  type ContainerLaunch,
  type LeaseGrant,
} from "@fractalboxdev/mameko-host-cloudflare";
import { describe, expect, it, vi } from "vitest";
import {
  cfApiEgressOutbound,
  cfApiRequestGrants,
  leaseDeployGrants,
  scriptDeployGrants,
} from "../src/cf-api-grants.ts";
import type { ControlPlaneEnv } from "../src/config.ts";
import { PoolController } from "../src/durable-objects.ts";
import { poolGrants, poolSettings } from "../src/pools.ts";

const ACCOUNT = "0".repeat(32);
const BASE = `/client/v4/accounts/${ACCOUNT}`;
const lease = {
  run: "worker-deploy",
  execution_id: "deploy-1",
  scope_id: "acme/app",
  epoch: 1,
  deadline_at: Date.now() + 60_000,
};
const fixture = async (repo = "acme/app", grants: readonly string[] = ["cf-api"]) => {
  const db = await migratedD1();
  await db
    .prepare(`insert into intake_records (execution_id, trigger, run, repo, sha, ref, inputs_json,
    class, labels_json, attempt, family_root, created_at)
    values (?, 'webhook', 'worker-deploy', ?, ?, 'refs/heads/main', ?, 'release', '[]', 1, ?, 0)`)
    .bind(
      lease.execution_id,
      repo,
      "a".repeat(40),
      JSON.stringify({
        repo: `https://github.com/${repo}.git`,
        sha: "a".repeat(40),
        ref: "refs/heads/main",
        scope: repo,
        branch: "main",
        entry: { command: "pnpm wrangler deploy", grants },
      }),
      lease.execution_id,
    )
    .run();
  return {
    DB: db,
    DEPLOY_API_TOKEN: "fixture-deploy-token",
    WORKER_DEPLOY_ACCOUNT_ID: ACCOUNT,
    WORKER_DEPLOY_SCRIPTS: { "acme/app": ["widgets", "widgets-docs"] },
  } as unknown as ControlPlaneEnv;
};

describe("repository deploy authority", () => {
  it("checks GitHub, registry, model and presigned R2 path shapes under the pinned egress decision", async () => {
    const grants = poolGrants({ PUBLIC_ORIGIN: "https://ci.example.com" });
    for (const [host, method, path] of [
      ["github.com", "GET", "/acme/app.git/info/refs?service=git-upload-pack"],
      ["api.github.com", "GET", "/repos/acme/app/pulls?state=open"],
      ["registry.npmjs.org", "GET", "/@scope/package/-/package-1.0.0.tgz"],
      ["registry.npmjs.org", "GET", "/@scope%2Fpackage"],
      ["ci.example.com", "POST", "/v1/model/v1/messages"],
    ]) {
      expect(
        decide(
          {
            scheme: "https",
            host: host!,
            method: method!,
            path: new URL(path!, "https://example.com").pathname,
            bodyBytes: 0,
            headers: [],
          },
          grants,
          "enforce",
        ),
        path,
      ).toMatchObject({ _tag: path!.includes("%2F") ? "Deny" : "Admit" });
    }
    const signer = r2Presigner(
      {
        accountId: ACCOUNT,
        bucket: "fixture-cache",
        accessKeyId: "fixture-access",
        secretAccessKey: "fixture-secret",
      },
      () => 0,
    );
    const signed = await Effect.runPromise(
      signer.presign({
        key: "cache/acme/app/deps:pnpm/key",
        method: "GET",
        length: null,
        expiresAt: 60_000,
      }),
    );
    let sent = false;
    const response = await egressOutbound(
      new Request(signed.url, { headers: { authorization: "fixture" } }),
      {
        grants: [],
        objectStoreHost: new URL(signed.url).hostname,
      },
      async (request) => {
        sent = true;
        expect(request.headers.has("authorization")).toBe(false);
        return new Response("ok");
      },
    );
    expect(response.status).toBe(200);
    expect(sent).toBe(true);
  });
  it("[FD-GATE-144] [FD-GATE-148] gives a listed repository exactly its script grants in setup and no static cf-api grant", async () => {
    const env = await fixture();
    expect(await leaseDeployGrants(env, lease)).toEqual({
      setup: ["widgets", "widgets-docs"].flatMap((script) =>
        [
          {
            pathPrefix: `${BASE}/workers/scripts/${script}`,
            methods: ["PUT"],
            credential: "Bearer fixture-deploy-token",
          },
          {
            pathPrefix: `${BASE}/workers/scripts/${script}/`,
            methods: ["GET", "HEAD"],
            credential: "Bearer fixture-deploy-token",
          },
          ...[
            ["versions", "POST"],
            ["deployments", "POST"],
            ["script-settings", "PATCH"],
            ["subdomain", "POST"],
            ["schedules", "PUT"],
            ["assets-upload-session", "POST"],
          ].map(([path, method]) => ({
            pathPrefix: `${BASE}/workers/scripts/${script}/${path}`,
            methods: [method],
            credential: "Bearer fixture-deploy-token",
          })),
          {
            pathPrefix: `${BASE}/workers/services/${script}`,
            methods: ["GET", "HEAD"],
            credential: "Bearer fixture-deploy-token",
          },
          {
            pathPrefix: `${BASE}/workers/subdomain`,
            methods: ["GET", "HEAD"],
            credential: "Bearer fixture-deploy-token",
          },
          ...[`${BASE}/workers/domains`, `${BASE}/workers/routes`, "/client/v4/zones"].map(
            (pathPrefix) => ({
              pathPrefix,
              methods: ["GET", "HEAD"],
              credential: "Bearer fixture-deploy-token",
            }),
          ),
          { pathPrefix: `${BASE}/workers/assets/upload`, methods: ["POST"] },
        ].map((grant) =>
          expect.objectContaining({ ...grant, name: "cf-api", host: "api.cloudflare.com" }),
        ),
      ),
      agent: [],
    });
    const settings = poolSettings(env, buildProfile("production"));
    expect(settings.grants.some((g) => g.host === "api.cloudflare.com")).toBe(false);
    expect(settings.mintedGrants).not.toContain("cf-api");
    expect(launchGrants(settings, "worker-deploy").setup.some((g) => g.name === "cf-api")).toBe(
      false,
    );
  });

  it("[FD-GATE-144] gives an unlisted repository, an ungranted manifest, another run and a tokenless deployment no cf-api credential", async () => {
    const env = await fixture("acme/other");
    const empty = { setup: [], agent: [] };
    expect(await leaseDeployGrants(env, { ...lease, scope_id: "acme/other" })).toEqual(empty);
    expect(await leaseDeployGrants(await fixture("acme/app", []), lease)).toEqual(empty);
    expect(await leaseDeployGrants(env, { ...lease, run: "check" })).toEqual(empty);
    expect(await leaseDeployGrants({ ...(await fixture()), DEPLOY_API_TOKEN: "" }, lease)).toEqual(
      empty,
    );
    expect(
      await leaseDeployGrants({ ...(await fixture()), WORKER_DEPLOY_SCRIPTS: undefined }, lease),
    ).toEqual(empty);
  });

  type RequestShape = { method: string; path: string; credential: "deploy" | "session" };
  const shapes = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures/wrangler-deploy-paths.json"), "utf8"),
  ) as Record<"common" | "hostnameReads" | "routes" | "customDomains", RequestShape[]>;
  const requestPath = (path: string) =>
    path
      .replaceAll("<account>", ACCOUNT)
      .replaceAll("<script>", "widgets")
      .replace("<version>", "version-1")
      .replace("<hash>", "a".repeat(32))
      .replace("<domain>", "domain-1")
      .replace("<zone>", "zone-1");

  it("[FD-GATE-148] admits a deploy with no routes and all hostname GET and HEAD reads", async () => {
    const grants = scriptDeployGrants(ACCOUNT, ["widgets"], "fixture-deploy-token");
    const paths = [
      ...shapes.common,
      ...shapes.hostnameReads.flatMap((entry) => [entry, { ...entry, method: "HEAD" }]),
    ];
    for (const entry of paths) {
      const path = requestPath(entry.path);
      expect(
        decide(
          {
            scheme: "https",
            host: "api.cloudflare.com",
            method: entry.method,
            path: new URL(path, "https://api.cloudflare.com").pathname,
            bodyBytes: 0,
            headers: ["authorization", "content-type", "user-agent", "metricsenabled"],
          },
          cfApiRequestGrants(grants, new URL(path, "https://api.cloudflare.com").pathname),
          "enforce",
        ),
        path,
      ).toEqual({
        _tag: "Admit",
        grant: "cf-api",
        credential: entry.credential === "deploy" ? "Bearer fixture-deploy-token" : undefined,
      });
      let authorization: string | null = null;
      const body = ["GET", "HEAD"].includes(entry.method) ? undefined : "fixture-upload";
      const request = new Request(`https://api.cloudflare.com${path}`, {
        method: entry.method,
        headers: {
          authorization: "Bearer fixture-session-jwt",
          metricsEnabled: "true",
          ...(body === undefined ? {} : { "content-length": String(body.length) }),
        },
        body,
      });
      expect(
        (
          await cfApiEgressOutbound(
            request,
            { grants, objectStoreHost: null },
            async (upstream) => {
              authorization = upstream.headers.get("authorization");
              if (body !== undefined) expect(await upstream.text()).toBe(body);
              return new Response("ok");
            },
          )
        ).status,
        path,
      ).toBe(200);
      expect(authorization, path).toBe(
        entry.credential === "deploy"
          ? "Bearer fixture-deploy-token"
          : "Bearer fixture-session-jwt",
      );
    }
  });

  it.each(["routes", "customDomains"] as const)(
    "[FD-GATE-148] refuses %s at the first hostname write with the reason in the job response",
    async (kind) => {
      const grants = scriptDeployGrants(ACCOUNT, ["widgets"], "fixture-deploy-token");
      const sequence = [...shapes.common, ...shapes.hostnameReads, ...shapes[kind]];
      const statuses: number[] = [];
      const sent: string[] = [];
      for (const entry of sequence) {
        const path = requestPath(entry.path);
        const response = await cfApiEgressOutbound(
          new Request(`https://api.cloudflare.com${path}`, {
            method: entry.method,
          }),
          { grants, objectStoreHost: null },
          async () => {
            sent.push(path);
            return new Response("ok");
          },
        );
        statuses.push(response.status);
        if (response.status === 403) {
          expect(await response.json()).toMatchObject({
            error: "egress_denied",
            reason: expect.stringContaining("operator-assigned"),
            errors: [{ message: expect.stringContaining("operator-assigned") }],
          });
          break;
        }
      }
      const beforeWrite = shapes.common.length + shapes.hostnameReads.length;
      expect(statuses).toEqual([...Array<number>(beforeWrite).fill(200), 403]);
      expect(sent).toHaveLength(beforeWrite);
    },
  );

  it("[FD-GATE-148] denies every hostname write method on script, account and zone paths", async () => {
    const grants = scriptDeployGrants(ACCOUNT, ["widgets"], "fixture-deploy-token");
    for (const entry of [...shapes.hostnameReads, ...shapes.routes, ...shapes.customDomains]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const path = requestPath(entry.path);
        const response = await cfApiEgressOutbound(
          new Request(`https://api.cloudflare.com${path}`, { method }),
          { grants, objectStoreHost: null },
          async () => {
            throw new Error("hostname write reaches upstream");
          },
        );
        expect(response.status, `${method} ${path}`).toBe(403);
      }
    }
  });

  it("[FD-GATE-148] admits zone route records and refuses unrelated zone reads before forwarding", async () => {
    const grants = scriptDeployGrants(ACCOUNT, ["widgets"], "fixture-deploy-token");
    const send = vi.fn(async () => new Response("ok"));
    for (const method of ["GET", "HEAD"]) {
      const path = "/client/v4/zones/zone-1/workers/routes/route-1";
      const response = await cfApiEgressOutbound(
        new Request(`https://api.cloudflare.com${path}`, { method }),
        { grants, objectStoreHost: null },
        send,
      );
      expect(response.status, `${method} ${path}`).toBe(200);
    }
    expect(send).toHaveBeenCalledTimes(2);
    send.mockClear();
    for (const path of [
      "/client/v4/zones/zone-1/dns_records",
      "/client/v4/zones/zone-1/settings",
      "/client/v4/zones/zone-1/workers/routes/route-1/extra",
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await cfApiEgressOutbound(
          new Request(`https://api.cloudflare.com${path}`, { method }),
          { grants, objectStoreHost: null },
          send,
        );
        expect(response.status, `${method} ${path}`).toBe(403);
      }
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("[FD-GATE-148] refuses neighbouring scripts, ambiguous paths, other accounts and unrelated API methods and resources", () => {
    const grants = scriptDeployGrants(ACCOUNT, ["widgets"], "fixture-deploy-token");
    const denied: readonly (readonly [string, string])[] = [
      ...[
        "widgetsx",
        "widgets/../other",
        "other",
        "widgets/%2e%2e/other",
        "widgets%2f..%2fother",
        "widgets;other",
        "widgets//versions",
      ].flatMap((script) =>
        ["GET", "POST", "PUT", "PATCH", "DELETE"].map(
          (method) => [method, `${BASE}/workers/scripts/${script}`] as const,
        ),
      ),
      ["DELETE", `${BASE}/workers/scripts/widgets`],
      ["GET", `${BASE}/workers/scripts/widgets`],
      ["POST", `${BASE}/workers/scripts/widgets`],
      ["GET", `${BASE}/workers/scripts`],
      ["GET", `${BASE}/workers/services/widgetsx`],
      ["PUT", `${BASE}/workers/services/widgets`],
      ["PUT", `${BASE}/workers/subdomain`],
      ["GET", `${BASE}/workers/assets/upload`],
      ["GET", `${BASE}/tokens`],
      ["GET", "/client/v4/user/tokens/verify"],
      ["PUT", `${BASE.replace(ACCOUNT, "1".repeat(32))}/workers/scripts/widgets`],
    ];
    for (const [method, path] of denied)
      expect(
        decide(
          {
            scheme: "https",
            host: "api.cloudflare.com",
            method,
            path,
            bodyBytes: 0,
            headers: ["authorization"],
          },
          cfApiRequestGrants(grants, path),
          "enforce",
        ),
        `${method} ${path}`,
      ).toMatchObject({ _tag: "Deny" });
  });

  it("[FD-GATE-149] rejects malformed configuration, a missing record, a mismatched scope and a failed record read", async () => {
    const env = await fixture();
    for (const scripts of [
      "not JSON",
      { "acme/app": ["widgets/../other"] },
      { "acme/app": ["flare-dispatch-docs"] },
    ])
      await expect(
        leaseDeployGrants({ ...env, WORKER_DEPLOY_SCRIPTS: scripts }, lease),
      ).rejects.toThrow();
    await expect(leaseDeployGrants(env, { ...lease, execution_id: "missing" })).rejects.toThrow();
    await expect(leaseDeployGrants(env, { ...lease, scope_id: "acme/other" })).rejects.toThrow();
    await env.DB.prepare("drop table intake_records").run();
    await expect(leaseDeployGrants(env, lease)).rejects.toThrow();
  });

  it("[FD-GATE-149] the controller launches with the hook's grants and routes a rejected hook through failed-launch without starting a Container", async () => {
    const env = await fixture();
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const launches: ContainerLaunch[] = [];
    const failures: LeaseGrant[] = [];
    const controller = Object.assign(Object.create(PoolController.prototype), {
      env: {
        ...env,
        MAMEKO_POOL_CONFIG: poolSettings(env, buildProfile("production")),
        MAMEKO_LAUNCH_SIGNING_KEY: await crypto.subtle.exportKey("jwk", pair.privateKey),
        RELEASE_POOL: {
          idFromName: (name: string) => name,
          get: () => ({
            launch: async (input: ContainerLaunch) => {
              launches.push(input);
              return { ok: true };
            },
          }),
        },
      },
      pool: "release",
      launchFailed: async (_pool: string, input: LeaseGrant) => {
        failures.push(input);
      },
    }) as { deliver(input: LeaseGrant): Promise<void> };
    await controller.deliver(lease as LeaseGrant);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.grants.setup.filter((g) => g.name === "cf-api")).toEqual(
      (await leaseDeployGrants(env, lease)).setup,
    );
    expect(failures).toEqual([]);
    await env.DB.prepare("drop table intake_records").run();
    await controller.deliver(lease as LeaseGrant);
    expect(launches).toHaveLength(1);
    expect(failures).toEqual([lease]);
  });
});
