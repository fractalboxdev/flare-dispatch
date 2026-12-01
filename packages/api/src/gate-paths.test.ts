// The gate checks the identity against the route the router serves: a path the router would cut at `;` is refused, and
// the executions listing answers nothing to an identity its surface does not admit (FD-IFC-102).
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { actionsClaims, makeHarness, record } from "./api.test-support.ts";
import { CurrentIdentity } from "./identity.ts";
import { listedRepository } from "./routes/executions.ts";

describe("the gate's route matching", () => {
  it("[FD-IFC-102] refuses a path the router would cut at `;`, so an Actions token reaches no listing through `get`'s surface", async () => {
    const h = await makeHarness();
    h.doubles.executions.set(
      "01JPRIVATE00000000000000000",
      record({ execution_id: "01JPRIVATE00000000000000000", repository: "victim/private-repo" }),
    );
    const token = await h.actions.sign(actionsClaims("attacker/anything"));
    const headers = { authorization: `Bearer ${token}` };
    expect((await h.fetch("/v1/executions", { headers })).status).toBe(401);
    for (const path of [
      "/v1/executions/;",
      "/v1/executions/;repository=victim%2Fprivate-repo&limit=1",
      "/v1/executions/;?repository=victim%2Fprivate-repo",
    ]) {
      const response = await h.fetch(path, { headers });
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain("victim/private-repo");
    }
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
    const actions = await as({ _tag: "Actions", repository: "attacker/anything" });
    expect(actions._tag).toBe("Failure");
    const unidentified = await as({ _tag: "Unidentified" });
    expect(unidentified._tag).toBe("Failure");
    const access = await as({ _tag: "Access", id: "op@example.com", claims: {} });
    expect(access._tag).toBe("Success");
  });
});
