// FlareDispatch Dispatcher — cross-site write refusal, driven through the
// router so it covers every route, the deploy console's POST first.

import { describe, expect, it } from "vitest";
import { handleRequest } from "./router";
import { makeFakeEnv, makeFakeR2, makeFakeWorkflow } from "./test-helpers";

const ORIGIN = "https://dispatcher.example";
const ACCESS_COOKIE = "CF_Authorization=header.payload.signature";

const env = () =>
  makeFakeEnv({
    hmacSecret: "cross-site-tests-secret",
    workflow: makeFakeWorkflow(),
    storage: makeFakeR2(),
  });

const post = (path: string, headers: Record<string, string>) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: "env=production",
  });

const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

describe("cookie-bearing writes from another site", () => {
  it.each([
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
    ["a foreign Origin", { origin: "https://attacker.example" }],
    ["an opaque Origin (a sandboxed page)", { origin: "null" }],
    ["a sibling subdomain Origin", { origin: "https://evil.dispatcher.example" }],
  ])("refuses POST /deploy carrying the Access cookie and %s", async (_label, headers) => {
    const res = await handleRequest(post("/deploy", { cookie: ACCESS_COOKIE, ...headers }), env());
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("cross_site_request");
  });

  it("refuses any unsafe method, not only POST", async () => {
    const res = await handleRequest(
      new Request(`${ORIGIN}/v1/artifacts/x/y`, {
        method: "DELETE",
        headers: { cookie: ACCESS_COOKIE, "sec-fetch-site": "cross-site" },
      }),
      env(),
    );
    expect(await errorOf(res)).toBe("cross_site_request");
  });
});

describe("requests the guard lets through", () => {
  it("a same-origin POST from the dispatcher's own page reaches the deploy gate", async () => {
    const res = await handleRequest(
      post("/deploy", { cookie: ACCESS_COOKIE, "sec-fetch-site": "same-origin", origin: ORIGIN }),
      env(),
    );
    // The fake env configures no deploy Access app: the gate, not the guard, answers.
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toBe("access_not_configured");
  });

  it("a cookieless token caller is unaffected, whatever its Origin", async () => {
    const res = await handleRequest(
      new Request(`${ORIGIN}/v1/admin/events/wf-1`, {
        method: "POST",
        headers: {
          authorization: "Bearer not-the-token",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
        },
        body: "{}",
      }),
      env(),
    );
    expect(await errorOf(res)).not.toBe("cross_site_request");
  });

  it("a cross-site GET carrying the cookie is unaffected (navigation)", async () => {
    const res = await handleRequest(
      new Request(`${ORIGIN}/health`, {
        headers: { cookie: ACCESS_COOKIE, "sec-fetch-site": "cross-site" },
      }),
      env(),
    );
    expect(res.status).toBe(200);
  });
});
