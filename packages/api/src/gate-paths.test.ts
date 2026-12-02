// The gate checks the identity against the route the router serves, found the way the router finds it: case,
// percent-encoding, `;` and trailing slashes never move a request onto a route with a weaker surface, and the executions
// listing answers nothing to an identity its surface does not admit (FD-IFC-102).
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import { actionsClaims, makeHarness, record } from "./api.test-support.ts";
import { CurrentIdentity } from "./identity.ts";
import { routerGroup } from "./router.ts";
import { listedRepository } from "./routes/executions.ts";

/** A handler that names the identity it was served to. */
const served = Effect.map(CurrentIdentity, (identity) =>
  HttpServerResponse.text(`served to ${identity._tag}`),
);

/** An operator-only static route beside `/v1/executions/:id`, whose surface admits an Actions token. */
const stats = routerGroup(
  "stats",
  [
    {
      method: "GET",
      path: "/v1/executions/stats",
      surface: { _tag: "Access", group: "operators" },
    },
  ],
  HttpRouter.add("GET", "/v1/executions/stats", served) as never,
);

/** One path whose `GET` admits an Actions token and whose `POST` admits an operator alone. */
const split = routerGroup(
  "split",
  [
    { method: "GET", path: "/v1/probe/:id", surface: { _tag: "AccessOrActions" } },
    { method: "POST", path: "/v1/probe/:id", surface: { _tag: "Access", group: "operators" } },
  ],
  Layer.mergeAll(
    HttpRouter.add("GET", "/v1/probe/:id", served),
    HttpRouter.add("POST", "/v1/probe/:id", served),
  ) as never,
);

describe("the gate's route matching", () => {
  it("[FD-IFC-102] an Actions token reaches no listing through a path the router cuts at `;`", async () => {
    const h = await makeHarness();
    h.doubles.executions.set(
      "01JPRIVATE00000000000000000",
      record({ execution_id: "01JPRIVATE00000000000000000", repository: "victim/private-repo" }),
    );
    const token = await h.actions.sign(actionsClaims("attacker/anything"));
    const headers = { authorization: `Bearer ${token}` };
    for (const path of [
      "/v1/executions",
      "/v1/executions/;",
      "/v1/executions/;repository=victim%2Fprivate-repo&limit=1",
      "/v1/executions/;?repository=victim%2Fprivate-repo",
      "/v1/executions/",
    ]) {
      const response = await h.fetch(path, { headers });
      expect(response.status, path).toBe(401);
      expect(await response.text(), path).not.toContain("victim/private-repo");
    }
  });

  it("[FD-IFC-102] case, percent-encoding and `;` never move a request onto the surface of a neighbouring route", async () => {
    const h = await makeHarness([stats]);
    const headers = {
      authorization: `Bearer ${await h.actions.sign(actionsClaims("attacker/anything"))}`,
    };
    for (const path of [
      "/v1/executions/stats",
      "/v1/executions/STATS",
      "/v1/executions/%73tats",
      "/v1/executions/stats;",
      "/v1/executions/stats/",
      "/V1/executions/stats",
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await h.fetch(path, { method, headers });
        expect(response.status, `${method} ${path}`).not.toBe(200);
        expect(await response.text(), `${method} ${path}`).not.toContain("served to");
      }
    }
  });

  it("[FD-IFC-102] checks the identity against the surface of the route the request's method selects", async () => {
    const h = await makeHarness([split]);
    const headers = {
      authorization: `Bearer ${await h.actions.sign(actionsClaims("attacker/anything"))}`,
    };
    expect((await h.fetch("/v1/probe/x", { method: "POST", headers })).status).toBe(401);
    expect(await (await h.fetch("/v1/probe/x", { headers })).text()).toBe("served to Actions");
  });

  it("[FD-IFC-102] the listing forbids any identity but an Access identity or a lease", async () => {
    const as = (identity: unknown) =>
      Effect.runPromise(
        Effect.result(
          listedRepository(undefined).pipe(
            Effect.provideService(CurrentIdentity, identity as never),
          ),
        ),
      );
    expect((await as({ _tag: "Actions", repository: "attacker/anything" }))._tag).toBe("Failure");
    expect((await as({ _tag: "Unidentified" }))._tag).toBe("Failure");
    expect((await as({ _tag: "Access", id: "op@example.com", claims: {} }))._tag).toBe("Success");
  });
});
