import { IssueRead } from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { fakeGithub, fakeProcesses, ok } from "./fakes.test-support.ts";
import {
  githubIssueReadLayer,
  prReviewInputFor,
  REQUEST_AI_REVIEW,
  reviewCheckout,
} from "./github-reads.ts";

const pull = (over: Record<string, unknown> = {}) => ({
  number: 9,
  draft: true,
  state: "open",
  labels: [{ name: "area:executor" }],
  user: { login: "dev" },
  author_association: "MEMBER",
  head: { sha: "c".repeat(40), repo: { full_name: "o/r" } },
  base: { sha: "a".repeat(40), repo: { full_name: "o/r" } },
  ...over,
});

describe("pr-review on fd local", () => {
  it("[FD-IFC-111] builds the input from the pull request's record and reviews a draft as though it asked for review", async () => {
    const github = fakeGithub(() => ({ status: 200, body: pull() }));
    const input = await Effect.runPromise(
      prReviewInputFor({ owner: "o", name: "r" }, 9, {}).pipe(Effect.provide(github.layer)),
    );
    expect(github.calls[0]?.path).toBe("/repos/o/r/pulls/9");
    expect(input).toMatchObject({
      number: 9,
      baseSha: "a".repeat(40),
      headSha: "c".repeat(40),
      draft: true,
      labels: ["area:executor", REQUEST_AI_REVIEW],
      authorAssociation: "MEMBER",
      forkHead: false,
    });
    const fork = await Effect.runPromise(
      prReviewInputFor({ owner: "o", name: "r" }, 9, { maxDiffChars: 10 }).pipe(
        Effect.provide(
          fakeGithub(() => ({
            status: 200,
            body: pull({ draft: false, head: { sha: "c".repeat(40), repo: { full_name: "x/r" } } }),
          })).layer,
        ),
      ),
    );
    expect(fork).toMatchObject({ forkHead: true, labels: ["area:executor"], maxDiffChars: 10 });
  });

  it("[FD-IFC-111] reads the diff in a detached worktree at the head, fetched with the token, and removes it after", async () => {
    const processes = fakeProcesses((c) => (c.command === "wt" ? ok("/wt/r/pr-review-9\n") : ok()));
    const dir = await Effect.runPromise(
      Effect.scoped(
        reviewCheckout({
          checkout: "/c",
          repository: "o/r",
          number: 9,
          baseSha: "a".repeat(40),
          headSha: "c".repeat(40),
          name: "pr-review-9",
          env: {},
        }),
      ).pipe(Effect.provide(Layer.merge(processes.layer, fakeGithub(() => 500).layer))),
    );
    expect(dir).toBe("/wt/r/pr-review-9");
    expect(processes.calls.map((c) => [c.command, ...c.args.slice(0, 2)])).toEqual([
      ["git", "fetch", "--no-tags"],
      ["wt", "add", "pr-review-9"],
      ["git", "worktree", "remove"],
    ]);
    expect(processes.calls[1]?.args).toEqual(["add", "pr-review-9", "--detach", "c".repeat(40)]);
    expect(processes.calls[0]?.options.env?.["GIT_CONFIG_KEY_0"]).toBe(
      "http.https://github.com/.extraheader",
    );
  });

  it("[FD-IFC-116] fetches, adds and removes the review worktree with no hook and no fsmonitor", async () => {
    const processes = fakeProcesses((c) => (c.command === "wt" ? ok("/wt/r/pr-review-9\n") : ok()));
    await Effect.runPromise(
      Effect.scoped(
        reviewCheckout({
          checkout: "/c",
          repository: "o/r",
          number: 9,
          baseSha: "a".repeat(40),
          headSha: "c".repeat(40),
          name: "pr-review-9",
          env: {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "core.hooksPath",
            GIT_CONFIG_VALUE_0: ".h",
          },
        }),
      ).pipe(Effect.provide(Layer.merge(processes.layer, fakeGithub(() => 500).layer))),
    );
    for (const call of processes.calls) {
      const env = call.options.env ?? {};
      const config = Array.from({ length: Number(env["GIT_CONFIG_COUNT"]) }, (_, i) => [
        env[`GIT_CONFIG_KEY_${i}`],
        env[`GIT_CONFIG_VALUE_${i}`],
      ]);
      expect(config, call.command).toContainEqual(["core.hooksPath", "/dev/null"]);
      expect(config, call.command).toContainEqual(["core.fsmonitor", "false"]);
      expect(config, call.command).not.toContainEqual(["core.hooksPath", ".h"]);
    }
  });

  it("reads one issue fresh from GitHub and refuses a pull request's number", async () => {
    const issue = {
      number: 7,
      title: "t",
      body: null,
      state: "open",
      user: { login: "m" },
      author_association: "MEMBER",
      labels: ["bug"],
    };
    const read = (body: unknown) =>
      Effect.runPromiseExit(
        IssueRead.use((r) => r.issue("o/r", 7)).pipe(
          Effect.provide(githubIssueReadLayer),
          Effect.provide(fakeGithub(() => ({ status: 200, body })).layer),
        ),
      );
    expect(await read(issue)).toEqual(
      Exit.succeed({
        number: 7,
        title: "t",
        body: "",
        state: "open",
        author: "m",
        authorAssociation: "MEMBER",
        labels: ["bug"],
      }),
    );
    expect(Exit.isFailure(await read({ ...issue, pull_request: {} }))).toBe(true);
  });
});
