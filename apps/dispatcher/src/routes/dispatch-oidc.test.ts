import { beforeAll, describe, expect, it } from "vitest";
import { handleRequest } from "../router";
import { sign } from "../hmac";
import { makeFakeEnv, makeFakeKv, makeFakeR2, makeFakeWorkflow } from "../test-helpers";
import {
  installOidcFixture,
  invalidOidcAuthorization,
  oidcAuthorization,
} from "../testing/github-oidc";

beforeAll(installOidcFixture);
const body = (repo = "owner/test-repo") => ({
  run: "offload-test",
  github: { repo, sha: "a".repeat(40) },
  inputs: { repo, sha: "a".repeat(40), command: "pnpm test" },
});
const fixture = () => {
  const workflow = makeFakeWorkflow(),
    kv = makeFakeKv();
  const env = makeFakeEnv({
    hmacSecret: "fixture-hmac",
    workflow,
    storage: makeFakeR2(),
    idempotencyKv: kv.binding,
  });
  return { env, workflow, kv };
};
const post = async (payload = body(), authorization?: string, hmac = "fixture-hmac") => {
  return postRaw(JSON.stringify(payload), authorization, hmac);
};
const postRaw = async (raw: string, authorization?: string, hmac = "fixture-hmac") => {
  return new Request("https://dispatcher.example/v1/dispatch/offload-test", {
    method: "POST",
    body: raw,
    headers: {
      "X-FlareDispatch-Signature": await sign(hmac, new TextEncoder().encode(raw)),
      "Idempotency-Key": "same-caller-key",
      ...(authorization === undefined ? {} : { authorization }),
    },
  });
};

describe("dispatch OIDC repository binding through the HTTP router", () => {
  it.each(["missing", "malformed", "signature"] as const)(
    "refuses %s identity before parsing a malformed body",
    async (reason) => {
      const f = fixture();
      const authorization =
        reason === "missing"
          ? undefined
          : reason === "malformed"
            ? "Bearer invalid"
            : await invalidOidcAuthorization("owner/test-repo");
      for (const raw of ["not JSON", "{}"]) {
        const response = await handleRequest(await postRaw(raw, authorization), f.env);
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized", reason: `oidc_${reason}` });
      }
      expect(f.workflow.calls).toHaveLength(0);
      expect(f.kv.store.size).toBe(0);
    },
  );
  it("returns body validation errors only after authenticating the caller", async () => {
    const f = fixture();
    const authorization = await oidcAuthorization("owner/test-repo");
    for (const raw of ["not JSON", "{}"])
      expect((await handleRequest(await postRaw(raw, authorization), f.env)).status).toBe(400);
    expect(f.workflow.calls).toHaveLength(0);
  });
  it("accepts both signatures and dispatches exactly the authenticated repository", async () => {
    const f = fixture();
    const response = await handleRequest(
      await post(body(), await oidcAuthorization("owner/test-repo")),
      f.env,
    );
    expect(response.status).toBe(202);
    expect(f.workflow.calls).toHaveLength(1);
    expect(f.workflow.calls[0]?.params).toMatchObject({ github: { repo: "owner/test-repo" } });
  });
  it.each([undefined, "Bearer invalid"])(
    "refuses absent or malformed identity with no side effects",
    async (authorization) => {
      const f = fixture();
      const response = await handleRequest(await post(body(), authorization), f.env);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: "unauthorized",
        reason: authorization === undefined ? "oidc_missing" : "oidc_malformed",
      });
      expect(f.workflow.calls).toHaveLength(0);
      expect(f.kv.store.size).toBe(0);
    },
  );
  it("refuses another repository even with the correct shared HMAC", async () => {
    const f = fixture();
    const token = await oidcAuthorization("other/repository");
    const response = await handleRequest(await post(body(), token), f.env);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized", reason: "oidc_repository" });
    expect(f.workflow.calls).toHaveLength(0);
    expect(f.kv.store.size).toBe(0);
  });
  it("refuses a substituted run-input repository", async () => {
    const f = fixture(),
      payload = body();
    payload.inputs.repo = "other/repository";
    expect(
      (await handleRequest(await post(payload, await oidcAuthorization("owner/test-repo")), f.env))
        .status,
    ).toBe(401);
    expect(f.workflow.calls).toHaveLength(0);
  });
  it("requires HMAC even with a valid OIDC token", async () => {
    const f = fixture();
    expect(
      (
        await handleRequest(
          await post(body(), await oidcAuthorization("owner/test-repo"), "wrong"),
          f.env,
        )
      ).status,
    ).toBe(401);
    expect(f.workflow.calls).toHaveLength(0);
  });
  it("namespaces the same caller idempotency key by repository", async () => {
    const f = fixture();
    const responses = [];
    for (const repo of ["owner/test-repo", "other/repository"])
      responses.push(
        await handleRequest(await post(body(repo), await oidcAuthorization(repo)), f.env),
      );
    expect(responses.map((response) => response.status)).toEqual([202, 202]);
    expect(f.workflow.calls).toHaveLength(2);
    expect(f.workflow.calls[0]?.id).not.toBe(f.workflow.calls[1]?.id);
  });
});
