import {
  NEUTRAL_PR_REVIEW_MARKER,
  PR_REVIEW_MARKER,
  TRIAGE_ISSUES_MARKER,
} from "@fractalboxdev/flare-dispatch-agentic";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { applyWrites, describeWrite, planWrites, previewWrites, type Write } from "./applier.ts";
import { fakeGithub, fakeProcesses, ok } from "./fakes.test-support.ts";
import type { LocalIntent } from "./intents.ts";
import { LocalProcess, LocalProcessLive } from "./process.ts";

const repo = { owner: "o", name: "r" };
const reviewInput = {
  repo,
  number: 9,
  baseSha: "a".repeat(40),
  headSha: "c".repeat(40),
  draft: false,
  labels: [],
  authorLogin: "member",
  authorAssociation: "MEMBER",
  forkHead: false,
  maxDiffChars: 10000,
};
const plan = (recipe: string, intents: readonly LocalIntent[], input?: unknown) =>
  Effect.runPromiseExit(planWrites(recipe, "o/r", intents, input));
const planned = async (recipe: string, intents: readonly LocalIntent[], input?: unknown) => {
  const exit = await plan(recipe, intents, input);
  if (Exit.isFailure(exit)) throw new Error("plan refused");
  return exit.value;
};

/** The configuration a process's `GIT_CONFIG_*` variables set. */
const gitConfigOf = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Array.from({ length: Number(env["GIT_CONFIG_COUNT"] ?? 0) }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]),
  );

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
        payload: {
          repo,
          issue_number: 9,
          marker: NEUTRAL_PR_REVIEW_MARKER,
          body: "## Review: comment",
        },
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
    expect(writes[0]).toMatchObject({
      _tag: "Review",
      pull: 9,
      commitId: "c".repeat(40),
      marker: NEUTRAL_PR_REVIEW_MARKER,
    });
    expect((writes[0] as { body: string }).body).toContain("Reviewed at `ccccccc`.");
    const signed = await planned(
      "pr-review",
      [
        {
          key: "run:comment:0",
          kind: "comment",
          payload: { repo, issue_number: 9, marker: PR_REVIEW_MARKER, body: "b" },
        },
      ],
      reviewInput,
    );
    expect(signed[0]?._tag).toBe("Review");
    expect((writes[0] as { body: string }).body).toContain("- **warning** `a.ts:3` t: m");
  });

  it("[FD-IFC-110] lists each finding once: annotations the review comment already shows are not repeated", async () => {
    const comment = [
      "## Review: comment",
      "",
      "- **warning** `a.ts:3` Shown title: m (`pr-review/security`)",
      "",
      NEUTRAL_PR_REVIEW_MARKER,
    ].join("\n");
    const annotation = (path: string, line: number, title: string) => ({
      path,
      start_line: line,
      annotation_level: "warning",
      title,
      message: "m",
    });
    const writes = await planned("pr-review", [
      {
        key: "run:comment:0",
        kind: "comment",
        payload: { repo, issue_number: 9, marker: NEUTRAL_PR_REVIEW_MARKER, body: comment },
      },
      {
        key: "run:annotate:0",
        kind: "check.annotations",
        payload: {
          head_sha: "c".repeat(40),
          title: "pr-review: comment",
          summary: "2 findings",
          annotations: [annotation("a.ts", 3, "Shown title"), annotation("b.ts", 7, "Only here")],
        },
      },
    ]);
    const body = (writes[0] as { body: string }).body;
    expect(body.match(/Shown title/g)).toHaveLength(1);
    expect(body).toContain("### More findings");
    expect(body).toContain("`b.ts:7` Only here");
    expect(body).not.toContain("### pr-review: comment");
  });

  it("[FD-IFC-110] pins a clean review to the saved input's head without annotations", async () => {
    const writes = await planned(
      "pr-review",
      [
        {
          key: "run:comment:0",
          kind: "comment",
          payload: {
            repo,
            issue_number: 9,
            marker: NEUTRAL_PR_REVIEW_MARKER,
            body: "## Review: approve",
          },
        },
      ],
      reviewInput,
    );
    expect(writes[0]).toMatchObject({ commitId: reviewInput.headSha });
    expect((writes[0] as { body: string }).body).toContain("Reviewed at `ccccccc`.");
    const github = fakeGithub((c) =>
      c.path === "/user"
        ? { status: 200, body: { login: "me" } }
        : c.method === "GET"
          ? { status: 200, body: [] }
          : { status: 201, body: { html_url: "https://example.invalid/review/1" } },
    );
    await apply(writes, github);
    expect(github.calls.at(-1)?.body).toMatchObject({ commit_id: reviewInput.headSha });
  });

  it("[FD-IFC-110] refuses a review whose saved head and annotations disagree", async () => {
    const exit = await plan(
      "pr-review",
      [
        {
          key: "run:comment:0",
          kind: "comment",
          payload: { repo, issue_number: 9, marker: NEUTRAL_PR_REVIEW_MARKER, body: "b" },
        },
        {
          key: "run:annotate:0",
          kind: "check.annotations",
          payload: { head_sha: "d".repeat(40), title: "t", summary: "s", annotations: [] },
        },
      ],
      reviewInput,
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("[FD-IFC-110] refuses a review with no recorded commit instead of targeting the current head", async () => {
    const exit = await plan("pr-review", [
      {
        key: "run:comment:0",
        kind: "comment",
        payload: { repo, issue_number: 9, marker: NEUTRAL_PR_REVIEW_MARKER, body: "b" },
      },
    ]);
    expect(Exit.isFailure(exit)).toBe(true);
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

  it("[FD-IFC-109] applies a journal recorded before its input was kept: the branch is the default issue-<n> of its worktree", async () => {
    const intent = (branch: string, worktree: string): LocalIntent => ({
      key: "run:propose:0",
      kind: "pr.propose",
      payload: {
        repo,
        worktree,
        branch,
        base: "main",
        head: "c".repeat(40),
        title: "t",
        body: "b",
        draft: true,
        labels: [],
      },
    });
    // The record `fd local` wrote for issue-pr #244 before it kept the input: no input, worktree issue-244.
    expect(await planned("issue-pr", [intent("issue-244", "/home/u/wt/r/issue-244")])).toHaveLength(
      1,
    );
    expect(
      Exit.isFailure(await plan("issue-pr", [intent("issue-245", "/home/u/wt/r/issue-244")])),
    ).toBe(true);
    expect(
      Exit.isFailure(await plan("issue-pr", [intent("issue-244", "/home/u/wt/r/other")])),
    ).toBe(true);
    // An input without `branchPrefix` takes the default prefix.
    expect(
      await planned("issue-pr", [intent("issue-244", "/w")], { repo, issue: 244 }),
    ).toHaveLength(1);
  });

  it("[FD-IFC-109] plans a pr.propose only onto the branch the execution's input names", async () => {
    const payload = (branch: string) => ({
      repo,
      worktree: "/w",
      branch,
      base: "main",
      head: "a".repeat(40),
      title: "t",
      body: "b",
      draft: true,
      labels: [],
    });
    const intent = (branch: string): LocalIntent => ({
      key: "run:propose:0",
      kind: "pr.propose",
      payload: payload(branch),
    });
    const input = { repo, issue: 7 };
    expect(Exit.isFailure(await plan("issue-pr", [intent("-x")], input))).toBe(true);
    expect(Exit.isFailure(await plan("issue-pr", [intent("main")], input))).toBe(true);
    // Another recipe's journal proposes no branch.
    expect(Exit.isFailure(await plan("next-steps", [intent("issue-7")], input))).toBe(true);
    expect(await planned("issue-pr", [intent("issue-7")], input)).toHaveLength(1);
    expect(
      await planned("issue-pr", [intent("fix/issue-7")], { ...input, branchPrefix: "fix/issue-" }),
    ).toHaveLength(1);
  });

  it("[FD-IFC-115] makes no write for an execution that keeps its branch local, and refuses any other intent of it", async () => {
    const payload = {
      repo,
      worktree: "/w/issue-7",
      branch: "issue-7",
      base: "main",
      from: "b".repeat(40),
      head: "c".repeat(40),
      paths: ["src/a.ts"],
      title: "t",
      body: "b",
    };
    const kept: LocalIntent = { key: "run:keep:0", kind: "branch.local", payload };
    const input = { repo, issue: 7, allowUntrustedAuthor: true };
    expect(await planned("issue-pr", [kept], input)).toEqual([]);
    const propose: LocalIntent = {
      key: "run:propose:0",
      kind: "pr.propose",
      payload: { ...payload, draft: true, labels: [] },
    };
    const refused = await plan("issue-pr", [kept, propose], input);
    expect(Exit.isFailure(refused)).toBe(true);
    expect(JSON.stringify(refused)).toContain("keeps its branch local");
    const comment: LocalIntent = {
      key: "run:revision:0",
      kind: "comment",
      payload: { repo, issue_number: 12, body: "b", marker: "<!-- revision: issue-pr -->" },
    };
    expect(Exit.isFailure(await plan("issue-pr", [comment, kept], input))).toBe(true);
    expect(
      Exit.isFailure(await plan("issue-pr", [{ ...kept, payload: { branch: "issue-7" } }], input)),
    ).toBe(true);
    for (const over of [{ head: "HEAD" }, { from: "c".repeat(39) }, { branch: "-x" }])
      expect(
        Exit.isFailure(
          await plan("issue-pr", [{ ...kept, payload: { ...payload, ...over } }], input),
        ),
      ).toBe(true);
  });
});

describe("the local applier", () => {
  it("[FD-IFC-117] re-reads an issue-pr execution's issue and pushes or posts nothing for an untrusted author, whatever its intents hold", async () => {
    const input = { repo, issue: 7 };
    const writes = await planned(
      "issue-pr",
      [
        {
          key: "run:propose:0",
          kind: "pr.propose",
          payload: {
            repo,
            worktree: "/w/issue-7",
            branch: "issue-7",
            base: "main",
            head: "a".repeat(40),
            title: "t",
            body: "b",
            draft: true,
            labels: [],
          },
        },
      ],
      input,
    );
    expect(writes).toMatchObject([
      { _tag: "ProposePr", authorOf: { repository: "o/r", issue: 7 } },
    ]);
    const answering = (association: string) =>
      fakeGithub((c) =>
        c.method === "GET" && c.path === "/repos/o/r/issues/7"
          ? { status: 200, body: { number: 7, author_association: association } }
          : c.path.includes("/branches/")
            ? 404
            : c.method === "GET"
              ? { status: 200, body: [] }
              : { status: 201, body: { number: 11, html_url: "https://h/pull/11" } },
      );
    const untrusted = answering("NONE");
    const refused = await apply(writes, untrusted);
    expect(Exit.isFailure(refused.exit) && JSON.stringify(refused.exit.cause)).toContain(
      "the author of o/r#7 is NONE",
    );
    expect(refused.processes.calls).toHaveLength(0);
    expect(untrusted.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /repos/o/r/issues/7",
    ]);
    const trusted = await apply(writes, answering("MEMBER"));
    expect(Exit.isSuccess(trusted.exit)).toBe(true);
    expect(trusted.processes.calls.map((c) => c.args[0])).toEqual(["push"]);

    const comment = await planned(
      "issue-pr",
      [
        {
          key: "run:revision:0",
          kind: "comment",
          payload: { repo, issue_number: 12, body: "b", marker: "<!-- revision: issue-pr -->" },
        },
      ],
      { ...input, revise: 12 },
    );
    const outsider = answering("CONTRIBUTOR");
    expect(Exit.isFailure((await apply(comment, outsider)).exit)).toBe(true);
    expect(outsider.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(
      Exit.isFailure(
        await plan("issue-pr", [
          { key: "run:revision:0", kind: "comment", payload: { issue_number: 12, body: "b" } },
        ]),
      ),
    ).toBe(true);
  });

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
      marker: "<!-- next-step: t -->",
    };
    const found = fakeGithub((c) =>
      c.path === "/user"
        ? { status: 200, body: { login: "me" } }
        : {
            status: 200,
            body: [
              {
                number: 5,
                body: "x <!-- next-step: t -->",
                html_url: "https://h/5",
                user: { login: "me" },
              },
            ],
          },
    );
    const { exit } = await apply([write], found);
    expect(exit).toEqual(
      Exit.succeed([{ write: describeWrite(write), outcome: "exists https://h/5" }]),
    );
    expect(found.calls.some((c) => c.method === "POST")).toBe(false);

    // An issue someone else opened with the same marker answers nothing.
    const fresh = fakeGithub((c) =>
      c.path === "/user"
        ? { status: 200, body: { login: "me" } }
        : c.method === "GET"
          ? {
              status: 200,
              body: [
                {
                  number: 9,
                  body: "<!-- next-step: t -->",
                  html_url: "https://h/9",
                  user: { login: "other" },
                },
              ],
            }
          : { status: 201, body: { html_url: "https://h/6" } },
    );
    await apply([write], fresh);
    expect(fresh.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/repos/o/r/issues",
      body: { title: "t", labels: ["triage:next-step"] },
    });
  });

  it("[FD-IFC-109] [FD-IFC-112] [FD-IFC-116] pushes the branch with the token in git's environment, never its arguments, with no hook, then opens a draft pull request", async () => {
    const write: Write = {
      _tag: "ProposePr",
      repository: "o/r",
      worktree: "/w",
      branch: "issue-7",
      base: "main",
      head: "a".repeat(40),
      title: "t",
      body: "Closes #7.",
      draft: true,
      labels: [],
      pull: undefined,
    };
    const github = fakeGithub((c) =>
      c.path.includes("/branches/")
        ? 404
        : c.method === "GET"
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
      "--no-verify",
      "https://github.com/o/r.git",
      `${"a".repeat(40)}:refs/heads/issue-7`,
    ]);
    expect(push?.args.join(" ")).not.toContain("ghp_");
    expect(push?.options.env?.["GIT_CONFIG_VALUE_0"]).toMatch(/^AUTHORIZATION: basic /);
    expect(gitConfigOf(push?.options.env ?? {})).toMatchObject({
      "core.hooksPath": "/dev/null",
      "core.fsmonitor": "false",
    });
    expect(github.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/repos/o/r/pulls",
      body: { head: "issue-7", base: "main", draft: true },
    });
  });

  it("[FD-IFC-109] pushes nothing onto the base branch or a protected branch", async () => {
    const write = (branch: string): Write => ({
      _tag: "ProposePr",
      repository: "o/r",
      worktree: "/w",
      branch,
      base: "main",
      head: "a".repeat(40),
      title: "t",
      body: "b",
      draft: true,
      labels: [],
      pull: undefined,
    });
    const onBase = await apply(
      [write("main")],
      fakeGithub(() => 404),
    );
    expect(Exit.isFailure(onBase.exit)).toBe(true);
    expect(onBase.processes.calls).toHaveLength(0);
    const guarded = await apply(
      [write("issue-7")],
      fakeGithub((c) =>
        c.path.includes("/branches/") ? { status: 200, body: { protected: true } } : 404,
      ),
    );
    expect(Exit.isFailure(guarded.exit) && JSON.stringify(guarded.exit.cause)).toContain(
      "is protected",
    );
    expect(guarded.processes.calls).toHaveLength(0);
  });

  it("[FD-IFC-112] never executes a repository's pre-push hook during an authenticated push", async () => {
    const root = mkdtempSync(join(tmpdir(), "fd-push-hook-"));
    const checkout = join(root, "checkout");
    const remote = join(root, "remote.git");
    const git = (args: readonly string[], cwd = checkout) =>
      execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    try {
      mkdirSync(checkout);
      git(["init", "--bare", remote], root);
      git(["init"]);
      writeFileSync(join(checkout, "README"), "fixture\n");
      git(["add", "README"]);
      git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
      ]);
      mkdirSync(join(checkout, ".husky"));
      const hook = join(checkout, ".husky", "pre-push");
      writeFileSync(hook, "#!/bin/sh\nprintf reached > hook-ran\n");
      chmodSync(hook, 0o755);
      git(["config", "core.hooksPath", ".husky"]);
      const github = fakeGithub((c) =>
        c.path.includes("/branches/")
          ? 404
          : c.method === "GET"
            ? { status: 200, body: [] }
            : { status: 201, body: { number: 11, html_url: "https://example.invalid/pull/11" } },
      );
      const processes = Layer.effect(
        LocalProcess,
        Effect.gen(function* () {
          const real = yield* LocalProcess;
          return {
            run: (command, args, options) =>
              real.run(
                command,
                args.map((arg) => (arg === "https://github.com/o/r.git" ? remote : arg)),
                options,
              ),
          };
        }),
      ).pipe(Layer.provide(LocalProcessLive));
      const write: Write = {
        _tag: "ProposePr",
        repository: "o/r",
        worktree: checkout,
        branch: "issue-7",
        base: "main",
        head: git(["rev-parse", "HEAD"]).trim(),
        title: "t",
        body: "b",
        draft: true,
        labels: [],
        pull: undefined,
      };
      const exit = await Effect.runPromiseExit(
        applyWrites([write], {}).pipe(Effect.provide(Layer.merge(github.layer, processes))),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(existsSync(join(checkout, "hook-ran"))).toBe(false);
      expect(git(["--git-dir", remote, "rev-parse", "refs/heads/issue-7"]).trim()).toBe(write.head);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("[FD-IFC-109] a marker that is not the recipe's marks nothing, so it cannot suppress an issue", async () => {
    const { recipeMarker } = await import("./applier.ts");
    expect(recipeMarker("x <!-- anything --> <!-- next-step: a-b -->")).toBe(
      "<!-- next-step: a-b -->",
    );
    expect(recipeMarker("x <!-- anything -->")).toBeUndefined();
  });

  it("an answer outside the expected shape fails the write, never the process", async () => {
    const github = fakeGithub((c) =>
      c.path === "/user"
        ? { status: 200, body: { login: "me" } }
        : { status: 200, body: { not: "a list" } },
    );
    const { exit } = await apply(
      [{ _tag: "Comment", repository: "o/r", issue: 3, body: "b", marker: "<!-- m -->" }],
      github,
    );
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("ApplyFailed");
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).not.toContain("Die");
  });

  it("[FD-AGT-107] plans a revise push only for the pull request the input names, and applies it onto that pull request's head", async () => {
    const intent = (pull: number | undefined): LocalIntent => ({
      key: "run:propose:0",
      kind: "pr.propose",
      payload: {
        repo,
        worktree: "/w/issue-7",
        branch: "flare-dispatch/issue-7",
        base: "main",
        head: "e".repeat(40),
        title: "t",
        body: "Refs #7.",
        draft: true,
        labels: [],
        ...(pull === undefined ? {} : { pull }),
      },
    });
    const input = { repo, issue: 7, revise: 245 };
    expect(Exit.isFailure(await plan("issue-pr", [intent(246)], input))).toBe(true);
    expect(Exit.isFailure(await plan("issue-pr", [intent(undefined)], input))).toBe(true);
    expect(Exit.isFailure(await plan("issue-pr", [intent(245)], { repo, issue: 7 }))).toBe(true);
    const writes = await planned("issue-pr", [intent(245)], input);
    expect(describeWrite(writes[0] as Write)).toBe(
      "push flare-dispatch/issue-7 to eeeeeee, fast-forward, and update the body of o/r#245",
    );

    const pullAt = (ref: string) =>
      fakeGithub((c) =>
        c.path === "/repos/o/r/pulls/245" && c.method === "GET"
          ? { status: 200, body: { state: "open", head: { ref, repo: { full_name: "o/r" } } } }
          : c.path === "/repos/o/r/issues/7"
            ? { status: 200, body: { author_association: "MEMBER" } }
            : c.path.includes("/branches/")
              ? 404
              : { status: 200, body: { html_url: "https://h/pull/245" } },
      );
    const ok = pullAt("flare-dispatch/issue-7");
    const applied = await apply(writes, ok);
    expect(applied.exit).toEqual(
      Exit.succeed([
        {
          write: describeWrite(writes[0] as Write),
          outcome: "pushed eeeeeee and updated https://h/pull/245",
        },
      ]),
    );
    expect(applied.processes.calls[0]?.args).toEqual([
      "push",
      "--no-verify",
      "https://github.com/o/r.git",
      `${"e".repeat(40)}:refs/heads/flare-dispatch/issue-7`,
    ]);
    expect(ok.calls.at(-1)).toEqual({
      method: "PATCH",
      path: "/repos/o/r/pulls/245",
      body: { body: "Refs #7." },
    });

    const moved = await apply(writes, pullAt("someone-else"));
    expect(Exit.isFailure(moved.exit)).toBe(true);
    expect(moved.processes.calls).toHaveLength(0);
  });

  const review: Write = {
    _tag: "Review",
    repository: "o/r",
    pull: 9,
    commitId: "c".repeat(40),
    body: "b",
    marker: NEUTRAL_PR_REVIEW_MARKER,
  };
  const reviewsWith = (earlier: readonly unknown[]) =>
    fakeGithub((c) =>
      c.path === "/user"
        ? { status: 200, body: { login: "me" } }
        : c.method === "GET"
          ? { status: 200, body: earlier }
          : { status: 200, body: { html_url: "u" } },
    );

  it("[FD-IFC-110] posts the review as COMMENT on the reviewed commit when no earlier review carries its marker", async () => {
    const github = reviewsWith([
      { id: 1, body: `x ${NEUTRAL_PR_REVIEW_MARKER}`, user: { login: "other" } },
    ]);
    await apply([review], github);
    expect(github.calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/repos/o/r/pulls/9/reviews",
      body: {
        event: "COMMENT",
        commit_id: "c".repeat(40),
        body: `b\n\n${NEUTRAL_PR_REVIEW_MARKER}`,
      },
    });
  });

  it("[FD-IFC-110] updates the token user's earlier review carrying the marker in place, and previews that without writing", async () => {
    const earlier = [
      {
        id: 5,
        body: `old ${NEUTRAL_PR_REVIEW_MARKER}`,
        user: { login: "me" },
        commit_id: "d".repeat(40),
      },
    ];
    const preview = reviewsWith(earlier);
    const previewed = await Effect.runPromise(
      previewWrites([review]).pipe(Effect.provide(preview.layer)),
    );
    expect(previewed[0]?.outcome).toBe("updates review 5 (at ddddddd) in place");
    expect(preview.calls.every((c) => c.method === "GET")).toBe(true);

    const github = reviewsWith(earlier);
    await apply([review], github);
    expect(github.calls.at(-1)).toMatchObject({
      method: "PUT",
      path: "/repos/o/r/pulls/9/reviews/5",
    });
    expect(github.calls.some((c) => c.method === "POST")).toBe(false);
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
