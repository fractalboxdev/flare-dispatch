import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { InstallationDirectory } from "./directory.ts";
import { installationQuotaLayer } from "./rate-limit.ts";
import {
  canWrite,
  GithubRead,
  githubReadLayer,
  ISSUE_EVENT_PAGES,
  type GithubReadError,
} from "./read.ts";

const REPO = "acme/app";

/** The read Layer over a stand-in whose answer for each request URL `answer` gives. */
const reader = (answer: (url: URL) => Response, urls: string[] = []) =>
  githubReadLayer({
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      urls.push(`${url.pathname}${url.search}`);
      return answer(url);
    }) as typeof fetch,
    token: () => Effect.succeed("t"),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        installationQuotaLayer(),
        Layer.succeed(InstallationDirectory, { installationFor: () => Effect.succeed(7) }),
      ),
    ),
  );

const json = (body: unknown) => new Response(JSON.stringify(body));
const run = <A>(
  read: (g: GithubRead["Service"]) => Effect.Effect<A, GithubReadError>,
  layer: ReturnType<typeof reader>,
) => Effect.runPromise(Effect.result(Effect.flatMap(GithubRead, read).pipe(Effect.provide(layer))));

const event = (id: number, label = "triage:fix-pending") => ({
  id,
  event: "labeled",
  created_at: "2026-11-04T11:00:00Z",
  actor: { login: "maintainer" },
  label: { name: label },
});

describe("issue reads", () => {
  it("[FD-AGT-138] follows the event pages to the short one and keeps only the labeled events, oldest first", async () => {
    const urls: string[] = [];
    const page = (n: number) =>
      n === 1
        ? Array.from({ length: 100 }, (_, i) =>
            i % 2 === 0 ? event(i + 1) : { ...event(i + 1), event: "unlabeled" },
          )
        : [event(500, "fix-ok")];
    const layer = reader((url) => json(page(Number(url.searchParams.get("page")))), urls);
    const read = await run((g) => g.labeledEvents(REPO, 7), layer);
    expect(read._tag).toBe("Success");
    if (read._tag !== "Success") return;
    expect(read.success).toHaveLength(51);
    expect(read.success.at(-1)).toMatchObject({ id: 500, label: "fix-ok", actor: "maintainer" });
    expect(urls.map((u) => new URL(`http://x${u}`).searchParams.get("page"))).toEqual(["1", "2"]);
  });

  it("[FD-AGT-138] fails the read when the timeline runs past the page cap, never answering the pages it read", async () => {
    const urls: string[] = [];
    const layer = reader(() => json(Array.from({ length: 100 }, (_, i) => event(i + 1))), urls);
    const read = await run((g) => g.labeledEvents(REPO, 7), layer);
    expect(read._tag).toBe("Failure");
    expect(urls).toHaveLength(ISSUE_EVENT_PAGES);
  });

  it("[FD-AGT-138] fails the read when a page answers an error or a body outside the shape", async () => {
    const error = await run(
      (g) => g.labeledEvents(REPO, 7),
      reader(() => new Response("{}", { status: 502 })),
    );
    expect(error._tag).toBe("Failure");
    const shape = await run(
      (g) => g.labeledEvents(REPO, 7),
      reader(() => json({ events: [] })),
    );
    expect(shape._tag).toBe("Failure");
  });

  it("[FD-AGT-134] reads one page of the labelled issues oldest first, leaving out pull requests, and reports the last page", async () => {
    const urls: string[] = [];
    const issue = (number: number, extra: object = {}) => ({
      number,
      title: "t",
      body: null,
      author_association: "MEMBER",
      updated_at: "2026-11-04T10:00:00Z",
      labels: [{ name: "triage:fix-pending" }],
      ...extra,
    });
    const layer = reader(
      (url) =>
        json(
          url.searchParams.get("page") === "2"
            ? [issue(200)]
            : Array.from({ length: 100 }, (_, i) => issue(i, i === 0 ? { pull_request: {} } : {})),
        ),
      urls,
    );
    const first = await run((g) => g.labelledIssues(REPO, "triage:fix-pending", 1), layer);
    expect(first._tag).toBe("Success");
    if (first._tag !== "Success") return;
    expect(first.success.last).toBe(false);
    expect(first.success.issues).toHaveLength(99);
    expect(first.success.issues[0]).toEqual({
      number: 1,
      authorAssociation: "MEMBER",
      updatedAt: "2026-11-04T10:00:00Z",
      title: "t",
      body: "",
      labels: ["triage:fix-pending"],
    });
    const second = await run((g) => g.labelledIssues(REPO, "triage:fix-pending", 2), layer);
    expect(second).toMatchObject({ _tag: "Success", success: { last: true } });
    expect(urls.every((u) => u.includes("direction=asc"))).toBe(true);
    expect(urls.map((u) => new URL(`http://x${u}`).searchParams.get("page"))).toEqual(["1", "2"]);
  });

  it("[FD-AGT-135] counts write, maintain and admin as write access, and read, which GitHub reports for the triage role, as none", () => {
    expect(["admin", "maintain", "write", "read", "none"].map((p) => canWrite(p as never))).toEqual(
      [true, true, true, false, false],
    );
  });
});
