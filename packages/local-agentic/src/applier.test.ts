import { PR_REVIEW_MARKER, TRIAGE_ISSUES_MARKER } from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { applyWrites, describeWrite, planWrites, type Write } from "./applier.ts";
import { fakeGithub, fakeProcesses, ok } from "./fakes.test-support.ts";
import type { LocalIntent } from "./intents.ts";

const repo = { owner: "o", name: "r" };
const plan = (recipe: string, intents: readonly LocalIntent[]) =>
  Effect.runPromiseExit(planWrites(recipe, "o/r", intents));
const planned = async (recipe: string, intents: readonly LocalIntent[]) => {
  const exit = await plan(recipe, intents);
  if (Exit.isFailure(exit)) throw new Error("plan refused");
  return exit.value;
};

const apply = (writes: readonly Write[], github: ReturnType<typeof fakeGithub>, push = ok()) => {
  const processes = fakeProcesses(() => push);
  return Effect.runPromiseExit(
    applyWrites(writes, {}).pipe(Effect.provide(Layer.merge(github.layer, processes.layer))),
  ).then((exit) => ({ exit, processes }));
};

describe("the local applier's plan", () => {
  it("[FD-IFC-109] maps triage-issues' intents to labels, a marked comment and a duplicate close", async () => {
    const writes = await planned("triage-issues", [
      {
        key: "run:label:0",
        kind: "label",
        payload: { repo, issue_number: 3, add: ["triage:needs-repro"] },
      },
      {
        key: "run:comment:0",
        kind: "comment",
        payload: { repo, issue_number: 3, marker: TRIAGE_ISSUES_MARKER, body: "b" },
      },
      { key: "run:close:0", kind: "issue", payload: { repo, number: 4, close_as_duplicate_of: 2 } },
    ]);
    expect(writes.map(describeWrite)).toEqual([
      "label o/r#3 +triage:needs-repro",
      "comment o/r#3 (updated in place by its marker)",
      "close o/r#4 as a duplicate of #2",
    ]);
  });

  it("[FD-IFC-110] posts pr-review's marked comment as one COMMENT review that folds in its annotations", async () => {
    const writes = await planned("pr-review", [
      {
        key: "run:comment:0",
        kind: "comment",
        payload: { repo, issue_number: 9, marker: PR_REVIEW_MARKER, body: "## review" },
      },
      {
        key: "run:annotate:0",
        kind: "check.annotations",
        payload: {
          head_sha: "c".repeat(40),
          title: "pr-review: comment",
          summary: "1 findings",
          annotations: [
            { path: "a.ts", start_line: 3, annotation_level: "warning", title: "t", message: "m" },
          ],
        },
      },
    ]);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ _tag: "Review", pull: 9, commitId: "c".repeat(40) });
    expect((writes[0] as { body: string }).body).toContain("- **warning** `a.ts:3` t: m");
  });

  it("[FD-IFC-109] refuses the whole plan on a kind with no local write, or a check run outside pr-review", async () => {
    expect(
      Exit.isFailure(await plan("x", [{ key: "run:a:0", kind: "release.publish", payload: {} }])),
    ).toBe(true);
    expect(
      Exit.isFailure(
        await plan("x", [
          {
            key: "run:a:0",
            kind: "check.annotations",
            payload: { head_sha: "a", title: "", summary: "", annotations: [] },
          },
        ]),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(await plan("x", [{ key: "run:a:0", kind: "label", payload: { nope: 1 } }])),
    ).toBe(true);
  });

  it("[FD-IFC-109] refuses a pr.propose whose branch is outside flare-dispatch/", async () => {
    const payload = {
      repo,
      worktree: "/w",
      branch: "main",
      base: "main",
      head: "a".repeat(40),
      title: "t",
      body: "b",
      draft: true,
      labels: [],
    };
    expect(
      Exit.isFailure(
        await plan("issue-pr", [{ key: "run:propose:0", kind: "pr.propose", payload }]),
      ),
    ).toBe(true);
  });
});

describe("the local applier", () => {
  it("[FD-IFC-109] updates the token user's comment carrying the marker in place, and creates one otherwise", async () => {
    const write: Write = {
      _tag: "Comment",
      repository: "o/r",
      issue: 3,
      body: "new",
      marker: "<!-- m -->",
    };
    const existing = fakeGithub((c) =>
      c.path === "/user"
        ? { status: 200, body: { login: "me" } }
        : c.method === "GET"
          ? {
              status: 200,
              body: [
                { id: 1, body: "old <!-- m -->", user: { login: "other" } },
                { id: 2, body: "old <!-- m -->", user: { login: "me" } },
              ],
            }
          : { status: 200, body: { html_url: "u" } },
    );
    await apply([write], existing);
    expect(existing.calls.at(-1)).toMatchObject({
      method: "PATCH",
      path: "/repos/o/r/issues/comments/2",
      body: { body: "new\n\n<!-- m -->" },
    });

    const none = fakeGithub((c) =>
      c.path === "/user"
        ? { status: 200, body: { login: "me" } }
        : c.method === "GET"
          ? { status: 200, body: [] }
          : { status: 201, body: { html_url: "u" } },
    );
    await apply([write], none);
    expect(none.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/repos/o/r/issues/3/comments",
    });
  });

  it("[FD-IFC-109] opens an issue unless an open issue already carries its marker", async () => {
    const write: Write = {
      _tag: "CreateIssue",
      repository: "o/r",
      title: "t",
      body: "b\n<!-- next-step: t -->",
      labels: ["triage:next-step"],
    };
    const found = fakeGithub(() => ({
      status: 200,
      body: [{ number: 5, body: "x <!-- next-step: t -->", html_url: "https://h/5" }],
    }));
    const { exit } = await apply([write], found);
    expect(exit).toEqual(
      Exit.succeed([{ write: describeWrite(write), outcome: "exists https://h/5" }]),
    );
    expect(found.calls.some((c) => c.method === "POST")).toBe(false);

    const fresh = fakeGithub((c) =>
      c.method === "GET"
        ? { status: 200, body: [] }
        : { status: 201, body: { html_url: "https://h/6" } },
    );
    await apply([write], fresh);
    expect(fresh.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/repos/o/r/issues",
      body: { title: "t", labels: ["triage:next-step"] },
    });
  });

  it("[FD-IFC-109] [FD-IFC-112] pushes the branch with the token in git's environment, never its arguments, then opens a draft pull request", async () => {
    const write: Write = {
      _tag: "ProposePr",
      repository: "o/r",
      worktree: "/w",
      branch: "flare-dispatch/issue-7",
      base: "main",
      head: "a".repeat(40),
      title: "t",
      body: "Closes #7.",
      draft: true,
      labels: [],
    };
    const github = fakeGithub((c) =>
      c.method === "GET"
        ? { status: 200, body: [] }
        : { status: 201, body: { number: 11, html_url: "https://h/pull/11" } },
    );
    const { exit, processes } = await apply([write], github);
    expect(exit).toEqual(
      Exit.succeed([{ write: describeWrite(write), outcome: "opened https://h/pull/11" }]),
    );
    const push = processes.calls[0];
    expect(push?.args).toEqual([
      "push",
      "--force",
      "https://github.com/o/r.git",
      `${"a".repeat(40)}:refs/heads/flare-dispatch/issue-7`,
    ]);
    expect(push?.args.join(" ")).not.toContain("ghp_");
    expect(push?.options.env?.["GIT_CONFIG_VALUE_0"]).toMatch(/^AUTHORIZATION: basic /);
    expect(github.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/repos/o/r/pulls",
      body: { head: "flare-dispatch/issue-7", base: "main", draft: true },
    });
  });

  it("[FD-IFC-110] posts the review as COMMENT on the reviewed commit", async () => {
    const github = fakeGithub(() => ({ status: 200, body: { html_url: "u" } }));
    await apply(
      [{ _tag: "Review", repository: "o/r", pull: 9, commitId: "c".repeat(40), body: "b" }],
      github,
    );
    expect(github.calls[0]).toMatchObject({
      method: "POST",
      path: "/repos/o/r/pulls/9/reviews",
      body: { event: "COMMENT", commit_id: "c".repeat(40) },
    });
  });

  it("stops at the first failed write", async () => {
    const github = fakeGithub(() => 403);
    const { exit } = await apply(
      [
        { _tag: "Labels", repository: "o/r", issue: 1, add: ["a"], remove: [] },
        { _tag: "Labels", repository: "o/r", issue: 2, add: ["a"], remove: [] },
      ],
      github,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(github.calls).toHaveLength(1);
  });
});
