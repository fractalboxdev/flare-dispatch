import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { LOCAL_AGENTIC_CATALOG } from "./catalog.ts";
import { fakeServices, payload, recorder } from "./fakes.test-support.ts";
import {
  checkCommands,
  commitType,
  issueBranch,
  IssueRead,
  IssueWorkspaces,
  issuePrompt,
  WorkspaceFailed,
  type IssueDetail,
} from "./issue-pr.ts";
import { issuePrRun } from "./runs.ts";
import { StageFailed } from "./services.ts";

const repo = { owner: "o", name: "r" };

const PACKAGE = JSON.stringify({
  scripts: { lint: "oxlint", typecheck: "tsc", test: "vitest", "rust:check": "cargo" },
});

const detail = (over: Partial<IssueDetail> = {}): IssueDetail => ({
  number: 7,
  title: "Add the windows process sandbox.",
  body: "The executor needs it.",
  state: "open",
  author: "m",
  authorAssociation: "MEMBER",
  labels: [],
  ...over,
});

interface Script {
  readonly issue?: IssueDetail;
  readonly open?: "fail";
  readonly edit?: { started: boolean; exitCode: number | null };
  readonly changed?: readonly string[];
  readonly failing?: string;
  readonly stage?: "refuse";
}

const run = (script: Script = {}) => {
  const rec = recorder();
  const log = {
    opened: [] as { name: string; branch: string }[],
    prompts: [] as string[],
    commands: [] as string[],
    staged: [] as { message: string; pr: { title: string; body: string; draft: boolean } }[],
  };
  const services = Layer.mergeAll(
    Layer.succeed(IssueRead, { issue: () => Effect.succeed(script.issue ?? detail()) }),
    Layer.succeed(IssueWorkspaces, {
      open: (input) =>
        script.open === "fail"
          ? Effect.fail(new WorkspaceFailed({ detail: "wt add exited 128" }))
          : Effect.sync(() => {
              log.opened.push({ name: input.name, branch: input.branch });
              return {
                dir: "/w",
                baseCommit: "b".repeat(40),
                edit: (prompt: string) =>
                  Effect.sync(() => {
                    log.prompts.push(prompt);
                    return script.edit ?? { started: true, exitCode: 0 };
                  }),
                run: (command: string) =>
                  Effect.sync(() => {
                    log.commands.push(command);
                    return {
                      exitCode: command === script.failing ? 1 : 0,
                      stdout: "",
                      stderr: "",
                    };
                  }),
                changedPaths: () => Effect.succeed(script.changed ?? ["packages/x/src/a.ts"]),
                read: (path: string) =>
                  Effect.succeed(
                    path === "package.json" ? PACKAGE : path === "pnpm-lock.yaml" ? "lock" : null,
                  ),
                stage: (input: {
                  message: string;
                  pr: { title: string; body: string; draft: boolean; labels: readonly string[] };
                }) =>
                  script.stage === "refuse"
                    ? Effect.fail(new StageFailed({ detail: "writeback: protected-path" }))
                    : Effect.sync(() => {
                        log.staged.push(input);
                        return {
                          branch: issueBranch(7),
                          baseBranch: "main",
                          baseCommit: "b".repeat(40),
                          message: input.message,
                          pr: { ...input.pr, labels: [...input.pr.labels] },
                          entries: [],
                        };
                      }),
              };
            }),
    }),
  );
  return Effect.runPromise(
    issuePrRun.workflow
      .execute(payload("issue-pr", { repo, issue: 7 }))
      .pipe(
        Effect.provide(
          Layer.provideMerge(issuePrRun.layer, Layer.merge(fakeServices(rec), services)),
        ),
      ),
  ).then((result) => ({ result, log }));
};

describe("issue-pr", () => {
  it("[FD-AGT-098] opens a worktree named for the issue on flare-dispatch/issue-<n>, runs the edit loop there, and stages a draft pull request that closes the issue", async () => {
    const { result, log } = await run();
    expect(result).toEqual({ _tag: "success" });
    expect(log.opened).toEqual([{ name: "issue-7", branch: "flare-dispatch/issue-7" }]);
    expect(log.prompts[0]).toContain("#7: Add the windows process sandbox.");
    expect(log.staged[0]?.message).toBe("feat: add the windows process sandbox\n\nCloses #7.");
    expect(log.staged[0]?.pr.draft).toBe(true);
    expect(log.staged[0]?.pr.body).toContain("Closes #7.");
  });

  it("[FD-AGT-100] runs an install, then the lint, typecheck and test scripts, and rust:check only when crates/ changed", async () => {
    expect((await run()).log.commands).toEqual([
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm test",
    ]);
    expect((await run({ changed: ["crates/kernel/src/lib.rs"] })).log.commands.at(-1)).toBe(
      "pnpm rust:check",
    );
    expect(checkCommands(JSON.stringify({ scripts: { test: "x" } }), false, [])).toEqual([
      "npm ci",
      "npm run test",
    ]);
    expect(checkCommands(null, true, [])).toEqual([]);
  });

  it("[FD-AGT-100] stages nothing when a check fails", async () => {
    const { result, log } = await run({ failing: "pnpm typecheck" });
    expect(result).toEqual({ _tag: "failure", reason: "verify: pnpm typecheck exited 1" });
    expect(log.commands).not.toContain("pnpm test");
    expect(log.staged).toHaveLength(0);
  });

  it("[FD-AGT-098] skips a closed issue, fails on an unavailable edit loop or an empty change, and names a refused staged write", async () => {
    expect((await run({ issue: detail({ state: "closed" }) })).result).toEqual({
      _tag: "skipped",
      detail: "not-applicable: issue-closed",
    });
    expect((await run({ edit: { started: false, exitCode: null } })).result).toEqual({
      _tag: "failure",
      reason: "infra: edit loop unavailable",
    });
    expect((await run({ changed: [] })).result).toEqual({ _tag: "failure", reason: "no-fix" });
    expect((await run({ stage: "refuse" })).result).toEqual({
      _tag: "failure",
      reason: "writeback: protected-path",
    });
    expect((await run({ open: "fail" })).result).toEqual({
      _tag: "failure",
      reason: "infra: workspace: wt add exited 128",
    });
  });

  it("[FD-AGT-006] marks an issue from outside the trusted members as untrusted data in the edit loop's prompt", () => {
    expect(issuePrompt(detail({ authorAssociation: "NONE" }), [])).toContain("<untrusted-data>");
    expect(issuePrompt(detail(), [])).toContain("<issue>");
    expect(commitType(["bug"])).toBe("fix");
    expect(commitType(["enhancement"])).toBe("feat");
  });

  it("is a local recipe declaring the edit loop and pr.propose under the flare-dispatch/ branch prefix", () => {
    const entry = LOCAL_AGENTIC_CATALOG["issue-pr"];
    expect(entry?.declaration.intentKinds).toEqual(["pr.propose"]);
    expect(entry?.declaration.writeback?.branch.startsWith("flare-dispatch/")).toBe(true);
    expect(entry?.declaration.dataClasses).toEqual({
      privateData: true,
      untrustedInput: true,
      outbound: false,
    });
  });
});
