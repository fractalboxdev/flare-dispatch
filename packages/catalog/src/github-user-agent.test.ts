// The catalog's repository read carries a User-Agent (FD-GH-108): GitHub refuses a request without one, and a Worker's
// `fetch` sends none.
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { GithubRead, githubReadLayer } from "./github-read.ts";

describe("the GitHub User-Agent", () => {
  it("[FD-GH-108] the catalog's repository read carries it", async () => {
    const agents: (string | null)[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const agent = new Headers(init?.headers).get("user-agent");
      agents.push(agent);
      return agent === null
        ? new Response("Request forbidden by administrative rules.", { status: 403 })
        : Response.json({ object: { sha: "a".repeat(40), type: "commit" } });
    }) as typeof globalThis.fetch;
    const head = await Effect.runPromise(
      Effect.flatMap(GithubRead, (g) => g.branchHead("o/r", "main")).pipe(
        Effect.provide(githubReadLayer({ apiBase: "https://api.github.com", fetch })),
      ),
    );
    expect(head).toBe("a".repeat(40));
    expect(agents).toEqual(["flare-dispatch"]);
  });
});
