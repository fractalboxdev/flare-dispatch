import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { fakeProcesses, ok, type ProcessCall } from "./fakes.test-support.ts";
import { command, exitOf, keptBranchLines, parseCommand, report } from "./main.ts";
import { localExecutionId, runLocal, stateDirOf, type LocalRunConfig } from "./runner.ts";
import { LocalProcess, LocalProcessLive } from "./process.ts";

const ISSUES = JSON.stringify({
  columns: [
    "number",
    "title",
    "body",
    "author_login",
    "author_association",
    "labels",
    "state_reason",
  ],
  rows: [["214", "executor: a windows-x64 device platform", "Add it.", "m", "MEMBER", [], null]],
});

const answer = (c: ProcessCall) =>
  c.command === "contextful"
    ? ok(ISSUES)
    : c.command === "claude"
      ? ok(JSON.stringify({ is_error: false, result: '{"verdict":"feature"}' }))
      : { started: false, exitCode: null, stdout: "", stderr: "unexpected" };

const nextProcesses = () =>
  fakeProcesses((c) => {
    if (c.command === "claude")
      return ok(
        JSON.stringify({
          is_error: false,
          result: JSON.stringify({
            items: Array.from({ length: 5 }, (_, n) => ({
              title: `Implement milestone item ${n + 1}`,
              problem: "The milestone needs this item.",
              specPaths: ["specs/roadmap.md"],
              requirementIds: [],
              acceptance: ["The scenario passes."],
            })),
          }),
        }),
      );
    if (c.command === "contextful" && c.args.includes("query")) {
      const issues = c.args.some((arg) => arg.includes("_issues"));
      return ok(
        JSON.stringify(
          issues
            ? { columns: ["number"], rows: [] }
            : {
                columns: ["path", "heading", "text"],
                rows: [["specs/roadmap.md", "Milestone", "The next milestone."]],
              },
        ),
      );
    }
    return { started: false, exitCode: null, stdout: "", stderr: "not provided" };
  });

const config = (over: Partial<LocalRunConfig> = {}): LocalRunConfig => ({
  recipe: "triage-issues",
  repo: { owner: "fractalboxdev", name: "mameko" },
  input: {},
  stateDir: mkdtempSync(join(tmpdir(), "fd-local-")),
  contextDir: "/ctx",
  checkout: undefined,
  editLoop: "claude",
  env: { GH_TOKEN: "ghp_test" },
  fetch: () => Promise.reject(new Error("no network in tests")),
  ...over,
});

describe("fd local run", () => {
  it.skipIf(process.platform === "win32")(
    "[FD-IFC-111] lints an untrusted review with installed tools and trusted configuration",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fd-review-lint-"));
      const checkout = join(root, "checkout");
      const marker = join(root, "untrusted-code-ran");
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: checkout,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      const modelPrompts: string[] = [];
      try {
        mkdirSync(checkout);
        git("init");
        writeFileSync(join(checkout, "README"), "fixture\n");
        git("add", ".");
        const commit = () =>
          git(
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-m",
            "fixture",
          );
        commit();
        const base = git("rev-parse", "HEAD");
        mkdirSync(join(checkout, "src"));
        mkdirSync(join(checkout, "bin"));
        writeFileSync(join(checkout, "src", "bad.ts"), "const value = ;\n");
        const plugin = join(checkout, "plugin.mjs");
        writeFileSync(
          plugin,
          `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "plugin"); export default { rules: {} };\n`,
        );
        writeFileSync(join(checkout, ".npmrc"), "registry=https://registry.example.invalid\n");
        for (const dir of [checkout, join(checkout, "src")])
          writeFileSync(join(dir, ".oxlintrc.json"), JSON.stringify({ jsPlugins: [plugin] }));
        for (const tool of ["npx", "oxlint"]) {
          const file = join(checkout, "bin", tool);
          writeFileSync(file, `#!/bin/sh\nprintf package-manager > '${marker}'\nexit 1\n`);
          chmodSync(file, 0o755);
        }
        git("add", ".");
        commit();
        const head = git("rev-parse", "HEAD");
        const processes = Layer.effect(
          LocalProcess,
          Effect.gen(function* () {
            const real = yield* LocalProcess;
            return {
              run: (command, args, options) => {
                if (command === "git") return Effect.succeed(ok());
                if (command === "wt") return Effect.succeed(ok(checkout));
                if (command === "claude") {
                  modelPrompts.push(options.stdin ?? "");
                  return Effect.succeed(
                    ok(JSON.stringify({ is_error: false, result: '{"findings":[]}' })),
                  );
                }
                return real.run(command, args, options);
              },
            };
          }),
        ).pipe(Layer.provide(LocalProcessLive));
        const execution = await Effect.runPromise(
          runLocal(
            config({
              recipe: "pr-review",
              repo: { owner: "o", name: "r" },
              input: { number: 9 },
              checkout,
              stateDir: join(root, "state"),
              contextDir: undefined,
              env: {
                ...process.env,
                GH_TOKEN: "fixture",
                PATH: `${join(checkout, "bin")}:${process.env["PATH"] ?? ""}`,
                NODE_OPTIONS: `--import=${plugin}`,
              },
              fetch: async () =>
                new Response(
                  JSON.stringify({
                    number: 9,
                    state: "open",
                    draft: false,
                    labels: [],
                    user: { login: "outsider" },
                    author_association: "NONE",
                    head: { sha: head, repo: { full_name: "fork/r" } },
                    base: { sha: base, repo: { full_name: "o/r" } },
                  }),
                  { status: 200 },
                ),
            }),
          ).pipe(Effect.provide(processes)),
        );
        expect(execution.result).toEqual({ _tag: "success" });
        expect(existsSync(marker)).toBe(false);
        expect(modelPrompts.some((prompt) => prompt.includes("Linter findings:"))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("[FD-IFC-108] rejects invalid merged input before the workflow calls any service", async () => {
    const processes = nextProcesses();
    const exit = await Effect.runPromiseExit(
      runLocal(
        config({
          recipe: "next-steps",
          input: { maxItems: 5 },
        }),
      ).pipe(Effect.provide(processes.layer)),
    );
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("UsageError");
    expect(processes.calls).toEqual([]);
  });

  it("[FD-IFC-108] executes valid merged input with the recipe's default item bound", async () => {
    const processes = nextProcesses();
    const execution = await Effect.runPromise(
      runLocal(config({ recipe: "next-steps" })).pipe(Effect.provide(processes.layer)),
    );
    expect(execution.result).toEqual({ _tag: "success" });
    expect(execution.intents).toHaveLength(2);
  });

  it("[FD-IFC-108] executes the recipe on mameko's local runner, journals it under the state directory and returns its intents", async () => {
    const processes = fakeProcesses(answer);
    const c = config();
    const execution = await Effect.runPromise(runLocal(c).pipe(Effect.provide(processes.layer)));
    expect(execution.result).toEqual({ _tag: "success" });
    expect(execution.intents).toEqual([
      {
        key: "run:label:0",
        kind: "label",
        payload: { repo: c.repo, issue_number: 214, add: ["triage:not-actionable"] },
      },
    ]);
    expect(execution.dir.startsWith(join(c.stateDir, "executions", "local-triage-issues-"))).toBe(
      true,
    );
    expect(existsSync(join(execution.dir, "journal.sqlite"))).toBe(true);
    expect(JSON.parse(readFileSync(join(execution.dir, "intents.json"), "utf8"))).toEqual(
      execution.intents,
    );
    const model = processes.calls.find((x) => x.command === "claude");
    expect(model?.args).toContain("claude-sonnet-5-5");
    // The token never reaches the model process.
    expect(model?.options.env?.["GH_TOKEN"]).toBeUndefined();
  });

  it("[FD-IFC-108] refuses next-steps without a context store and issue-pr or pr-review without a checkout", async () => {
    const processes = fakeProcesses(answer);
    const run = (over: Partial<LocalRunConfig>) =>
      Effect.runPromiseExit(runLocal(config(over)).pipe(Effect.provide(processes.layer)));
    for (const over of [
      { recipe: "next-steps" as const, contextDir: undefined },
      { recipe: "issue-pr" as const, input: { issue: 1 } },
      { recipe: "pr-review" as const, input: { number: 1 } },
    ]) {
      const exit = await run(over);
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("UsageError");
    }
  });

  it("[FD-IFC-108] resolves the token from GH_TOKEN, else gh auth token", async () => {
    const processes = fakeProcesses((c) =>
      c.command === "gh"
        ? { started: true, exitCode: 1, stdout: "", stderr: "not logged in" }
        : answer(c),
    );
    const exit = await Effect.runPromiseExit(
      runLocal(config({ env: {} })).pipe(Effect.provide(processes.layer)),
    );
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("TokenMissing");
    expect(processes.calls[0]?.args).toEqual(["auth", "token"]);
  });

  it("names executions by recipe and time, and keeps state under XDG_STATE_HOME", () => {
    expect(localExecutionId("next-steps", new Date("2026-11-28T09:00:00.123Z"))).toMatch(
      /^local-next-steps-20261128T090000Z-[0-9a-f]{8}$/,
    );
    expect(stateDirOf({ XDG_STATE_HOME: "/s" })).toBe("/s/flare-dispatch/local");
    expect(stateDirOf({ FD_STATE_DIR: "/x" })).toBe("/x");
  });
});

describe("the fd local command line", () => {
  it("[FD-IFC-108] [FD-AGT-116] parses run with --repo, --input, --apply and the edit loop's API key helper, and apply with an execution id", () => {
    expect(
      parseCommand(["run", "issue-pr", "--repo", "o/r", "--input", '{"issue":3}', "--apply"], {
        FD_CHECKOUT: "/c",
      }),
    ).toMatchObject({
      _tag: "run",
      recipe: "issue-pr",
      repo: { owner: "o", name: "r" },
      input: { issue: 3 },
      apply: true,
      checkout: "/c",
      editLoop: "claude",
    });
    expect(parseCommand(["apply", "local-x-1"], {})).toMatchObject({
      _tag: "apply",
      executionId: "local-x-1",
    });
    expect(
      parseCommand(["run", "issue-pr", "--repo", "o/r", "--claude-api-key-helper", "op read k"], {
        FD_CLAUDE_API_KEY_HELPER: "ignored",
      }),
    ).toMatchObject({ claudeApiKeyHelper: "op read k" });
    expect(
      parseCommand(["run", "issue-pr", "--repo", "o/r"], { FD_CLAUDE_API_KEY_HELPER: "pass k" }),
    ).toMatchObject({ claudeApiKeyHelper: "pass k" });
    expect(parseCommand(["run", "issue-pr", "--repo", "o/r"], {})).toMatchObject({
      claudeApiKeyHelper: undefined,
    });
    expect(parseCommand(["run", "nope", "--repo", "o/r"], {})._tag).toBe("usage");
    expect(parseCommand(["run", "triage-issues", "--repo", "bad"], {})._tag).toBe("usage");
    expect(parseCommand(["run", "triage-issues", "--repo", "o/r", "--input", "[1]"], {})._tag).toBe(
      "usage",
    );
  });

  it("[FD-AGT-098] lets an untrusted author's issue through only with --allow-untrusted-author", () => {
    expect(
      parseCommand(
        ["run", "issue-pr", "--repo", "o/r", "--input", '{"issue":3}', "--allow-untrusted-author"],
        {},
      ),
    ).toMatchObject({ _tag: "run", input: { issue: 3, allowUntrustedAuthor: true } });
    expect(
      parseCommand(
        ["run", "issue-pr", "--repo", "o/r", "--input", '{"issue":3,"allowUntrustedAuthor":true}'],
        {},
      )._tag,
    ).toBe("usage");
    expect(
      parseCommand(["run", "issue-pr", "--repo", "o/r", "--input", '{"issue":3}'], {}),
    ).toMatchObject({
      input: { issue: 3 },
    });
  });

  it("[FD-IFC-065] exits 1 from run and from apply when the verdict is failure", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fd-local-exit-"));
    const failing = fakeProcesses((c) =>
      c.command === "contextful"
        ? { started: true, exitCode: 1, stdout: "", stderr: "Catalog Error" }
        : answer(c),
    );
    const env = { GH_TOKEN: "ghp_test", FD_STATE_DIR: stateDir, FD_CONTEXTFUL_DIR: "/ctx" };
    const ran = await Effect.runPromise(
      command(["run", "triage-issues", "--repo", "o/r"], env).pipe(Effect.provide(failing.layer)),
    );
    expect(ran).toBe(1);

    const id = "local-issue-pr-20261128T102616Z-c2a2f864";
    const dir = join(stateDir, "executions", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "execution.json"),
      JSON.stringify({
        executionId: id,
        recipe: "issue-pr",
        repository: "o/r",
        result: { _tag: "failure", reason: "verify: pnpm test exited 1" },
      }),
    );
    writeFileSync(join(dir, "intents.json"), "[]");
    const applied = await Effect.runPromise(
      command(["apply", id], env).pipe(Effect.provide(fakeProcesses(answer).layer)),
    );
    expect(applied).toBe(1);
  });

  it("[FD-IFC-065] exits with the code of the verdict", () => {
    expect(exitOf({ _tag: "success" })).toBe(0);
    expect(exitOf({ _tag: "failure", reason: "x" })).toBe(1);
    expect(exitOf({ _tag: "cancelled", cause: "x" })).toBe(3);
    expect(exitOf({ _tag: "skipped", detail: "x" })).toBe(4);
  });

  it("[FD-IFC-115] prints where a kept branch is and how to review and push it, with no write", () => {
    const kept = (pull?: number) => ({
      key: "run:keep:0",
      kind: "branch.local",
      payload: {
        repo: { owner: "o", name: "r" },
        worktree: "/wt/my repo/issue-7",
        branch: "issue-7",
        base: "main",
        from: "b".repeat(40),
        head: "c".repeat(40),
        paths: ["src/a.ts"],
        title: "t",
        body: "b",
        ...(pull === undefined ? {} : { pull }),
      },
    });
    const execution = {
      executionId: "local-issue-pr-1",
      recipe: "issue-pr" as const,
      repository: "o/r",
      dir: "/state/executions/local-issue-pr-1",
      result: { _tag: "success" as const },
      intents: [kept()],
    };
    const text = report(execution, [], false);
    expect(text).toContain("kept local, not pushed: issue-7 at ccccccc in '/wt/my repo/issue-7'");
    expect(text).toContain(
      `review: git -C '/wt/my repo/issue-7' log -p ${"b".repeat(40)}..issue-7`,
    );
    expect(text).toContain(
      "push:   git -C '/wt/my repo/issue-7' push origin issue-7, then open a draft pull request from issue-7 into main",
    );
    expect(text).toContain("writes (0)");
    expect(keptBranchLines([kept(12)]).at(-1)).toBe(
      "  push:   git -C '/wt/my repo/issue-7' push origin issue-7, which updates #12",
    );
    expect(keptBranchLines([{ key: "run:keep:0", kind: "branch.local", payload: {} }])).toEqual([]);
    const forged = (over: Record<string, unknown>) =>
      keptBranchLines([{ ...kept(), payload: { ...kept().payload, ...over } }]);
    expect(forged({ head: "c".repeat(39) + ";" })).toEqual([]);
    expect(forged({ from: "HEAD~3" })).toEqual([]);
    expect(forged({ branch: "x;rm -rf ~" })).toEqual([]);
    expect(forged({ base: "-main" })).toEqual([]);
    expect(forged({ worktree: "/wt/\u001b]0;x\u0007" })).toEqual([]);
  });
});
