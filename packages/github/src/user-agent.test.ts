// Every request FlareDispatch sends to GitHub's REST API carries a User-Agent (FD-GH-103): GitHub answers a request
// without one `403` with a plain-text body, and a Worker's `fetch` sends none.
import { generateKeyPairSync } from "node:crypto";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { GithubApp, githubAppLayer, tokenFromApp } from "./app.ts";
import { GITHUB_USER_AGENT, restRequest } from "./client.ts";

const NOW = 1_800_000_000_000;
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

/** A GitHub that refuses a request without a User-Agent, as the real API does, and records each agent it saw. */
const strictGithub = (agents: (string | null)[]) =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const agent = new Headers(init?.headers).get("user-agent");
    agents.push(agent);
    if (agent === null)
      return new Response("Request forbidden by administrative rules.", { status: 403 });
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/access_tokens"))
      return Response.json(
        { token: "ghs_1", expires_at: new Date(NOW + 3_600_000).toISOString() },
        { status: 201 },
      );
    if (path.includes("/git/ref/heads/"))
      return Response.json({ object: { sha: "a".repeat(40), type: "commit" } });
    return Response.json({ id: 1 });
  }) as typeof fetch;

describe("the GitHub User-Agent", () => {
  it("[FD-GH-103] the App's token request and the REST client's request both carry it", async () => {
    const agents: (string | null)[] = [];
    const fetch = strictGithub(agents);
    const body = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const app = yield* GithubApp;
        const request = restRequest(
          {
            fetch,
            token: tokenFromApp(app),
          },
          { permit: () => Effect.succeed({ _tag: "go" }), observe: () => Effect.void } as never,
        );
        return yield* request<{ id: number }>(7, "GET", "/repos/o/r");
      }).pipe(
        Effect.provide(githubAppLayer({ appId: "123", privateKeyPem: PEM, fetch })),
        Effect.provide(TestClock.layer()),
      ),
    );
    expect(body).toEqual({ id: 1 });
    expect(agents.length).toBeGreaterThanOrEqual(2);
    expect(agents.every((a) => a === GITHUB_USER_AGENT)).toBe(true);
  });
});
