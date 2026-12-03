import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editLoopUnavailable, IssueWorkspaces } from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { fakeGithub, ok, type ProcessCall } from "./fakes.test-support.ts";
import { intentLog } from "./intents.ts";
import { LocalProcess, LocalProcessLive, type ProcessResult } from "./process.ts";
import {
  checkEnv,
  editLoopCommands,
  editLoopCommand,
  editLoopSettings,
  loopFailed,
  localIssueWorkspacesLayer,
  workEnv,
} from "./workspace.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@e",
    },
  });

/** Whether this machine runs macOS checks: macOS, with a `docker` that reaches a container engine. */
const containers =
  process.platform === "darwin" &&
  spawnSync("docker", ["version", "--format", "{{.Server.Version}}"]).status === 0;

/** Whether `command` is an executable along this process's `PATH`. */
const onPath = (command: string) =>
  (process.env.PATH ?? "").split(":").some((d) => d !== "" && existsSync(join(d, command)));

/** The lockfile of a fixture repository whose one dependency comes from the npm registry. */
const FIXTURE_LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      is-number:
        specifier: 7.0.0
        version: 7.0.0

packages:

  is-number@7.0.0:
    resolution: {integrity: sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==}
    engines: {node: '>=0.12.0'}

snapshots:

  is-number@7.0.0: {}
`;

/**
 * A repository and a stand-in for `wt add`: `git fetch` is answered locally, and `wt add` makes a worktree in a
 * temporary directory, so the test reaches neither GitHub nor the real worktree root.
 */
const fixture = (
  claude: {
    readonly exitCode: number;
    readonly stdout: string;
    /** A shell command the stand-in for the loop runs with the loop's environment, its output the loop's result. */
    readonly script?: string;
  } = { exitCode: 0, stdout: "{}" },
  answer?: (call: ProcessCall) => ProcessResult | undefined,
) => {
  const root = mkdtempSync(join(tmpdir(), "fd-ws-"));
  const checkout = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", checkout]);
  writeFileSync(join(checkout, "a.txt"), "one\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", "init");
  git(checkout, "update-ref", "refs/remotes/origin/main", "HEAD");
  const calls: ProcessCall[] = [];
  const processes = Layer.effect(
    LocalProcess,
    Effect.gen(function* () {
      const live = yield* LocalProcess;
      return {
        run: (command, args, options) => {
          calls.push({ command, args, options });
          const answered = answer?.({ command, args, options });
          if (answered !== undefined) return Effect.succeed(answered);
          if (command === "git" && args[0] === "fetch")
            return Effect.succeed({ started: true, exitCode: 0, stdout: "", stderr: "" });
          if (command === "wt" && args[0] === "path")
            return Effect.succeed({
              started: true,
              exitCode: 0,
              stdout: `${join(root, String(args[1]))}\n`,
              stderr: "",
            });
          if (command === "wt") {
            const dir = join(root, String(args[1]));
            return Effect.map(
              live.run(
                "git",
                ["worktree", "add", "-q", "-b", String(args[3]), dir, String(args[4])],
                options,
              ),
              (r) => ({ ...r, stdout: `${dir}\n` }),
            );
          }
          if (command === "claude" && claude.script !== undefined)
            return Effect.map(live.run("sh", ["-c", claude.script], options), (r) => ({
              ...r,
              stdout: JSON.stringify({ result: `${r.stdout}${r.stderr}` }),
            }));
          if (command === "claude")
            return Effect.sync(() => {
              writeFileSync(join(options.cwd, "a.txt"), "two\n");
              return {
                started: true,
                exitCode: claude.exitCode,
                stdout: claude.stdout,
                stderr: "",
              };
            });
          return live.run(command, args, {
            ...options,
            env: {
              ...options.env,
              GIT_AUTHOR_NAME: "t",
              GIT_AUTHOR_EMAIL: "t@e",
              GIT_COMMITTER_NAME: "t",
              GIT_COMMITTER_EMAIL: "t@e",
            },
          });
        },
      };
    }),
  ).pipe(Layer.provide(LocalProcessLive));
  return { root, checkout, calls, processes };
};

describe("issue-pr's local workspace", () => {
  it("[FD-AGT-099] opens the worktree with wt add from the checkout, edits there, and commits a gated staged write as one pr.propose", async () => {
    const f = fixture();
    const log = intentLog();
    const github = fakeGithub(() => ({ status: 200, body: { default_branch: "main" } }));
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "claude-opus-5-5",
      env: { ...process.env, GH_TOKEN: "ghp_x" },
      intents: log,
    }).pipe(Layer.provide(Layer.merge(f.processes, github.layer)));
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-7",
          branch: "issue-7",
          branchPrefix: "issue-",
          checks: false,
          base: undefined,
        });
        yield* ws.edit("fix it", { shell: true });
        const changed = yield* ws.changedPaths();
        const manifest = yield* ws.stage({
          message: "fix: a\n\nCloses #7.",
          pr: { title: "fix: a", body: "Closes #7.", draft: true, labels: [] },
          push: true,
        });
        return { ws, changed, manifest };
      }).pipe(Effect.provide(layer)),
    );
    const wt = f.calls.find((c) => c.command === "wt" && c.args[0] === "add");
    expect(wt?.args).toEqual(["add", "issue-7", "-b", "issue-7", "origin/main"]);
    expect(wt?.options.cwd).toBe(f.checkout);
    expect(f.calls.find((c) => c.command === "claude")?.options.cwd).toBe(out.ws.dir);
    expect(out.changed).toEqual(["a.txt"]);
    expect(out.manifest.manifest.entries.map((e) => e.path)).toEqual(["a.txt"]);
    expect(git(out.ws.dir, "log", "-1", "--format=%s").trim()).toBe("fix: a");
    expect(log.intents).toHaveLength(1);
    expect(log.intents[0]).toMatchObject({
      key: "run:propose:0",
      kind: "pr.propose",
      payload: { branch: "issue-7", base: "main", draft: true },
    });
    expect((log.intents[0]?.payload as { head: string } | undefined)?.head).toBe(
      git(out.ws.dir, "rev-parse", "HEAD").trim(),
    );
  });

  it("[FD-AGT-110] keeps an unpushed change's commit on the local branch and records no pr.propose", async () => {
    const f = fixture();
    const log = intentLog();
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: log,
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-9",
          branch: "issue-9",
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        });
        yield* ws.edit("fix it", { shell: false });
        const staged = yield* ws.stage({
          message: "fix: a",
          pr: { title: "fix: a", body: "b", draft: true, labels: [] },
          push: false,
        });
        return { ws, staged };
      }).pipe(Effect.provide(layer)),
    );
    expect(git(out.ws.dir, "branch", "--show-current").trim()).toBe("issue-9");
    expect(git(out.ws.dir, "log", "-1", "--format=%s").trim()).toBe("fix: a");
    expect(out.staged.head).toBe(git(out.ws.dir, "rev-parse", "HEAD").trim());
    expect(log.intents).toEqual([]);
  });

  it("[FD-IFC-116] runs no hook and no fsmonitor command that the repository's git configuration names", async () => {
    const f = fixture();
    const marker = join(f.root, "ran");
    const hooks = join(f.root, "hooks");
    mkdirSync(hooks);
    const script = (name: string) =>
      writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> '${marker}'\n`, { mode: 0o755 });
    for (const name of ["post-checkout", "pre-commit", "prepare-commit-msg", "post-commit"])
      script(name);
    script("fsmonitor");
    git(f.checkout, "config", "core.hooksPath", hooks);
    git(f.checkout, "config", "core.fsmonitor", join(hooks, "fsmonitor"));
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: intentLog(),
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const dir = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-11",
          branch: "issue-11",
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        });
        yield* ws.edit("fix it", { shell: false });
        yield* ws.changedPaths();
        yield* ws.diff();
        yield* ws.stage({
          message: "fix: a",
          pr: { title: "fix: a", body: "b", draft: true, labels: [] },
          push: false,
        });
        return ws.dir;
      }).pipe(Effect.provide(layer)),
    );
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
    expect(git(dir, "log", "-1", "--format=%s").trim()).toBe("fix: a");
    // The same configuration runs its hooks for a git without the guard.
    git(
      dir,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "--no-verify",
      "-q",
      "-m",
      "x",
    );
    expect(readFileSync(marker, "utf8")).toContain("post-commit");
  }, 30_000);

  it("[FD-AGT-099] refuses a staged write the gate rejects, and commits nothing", async () => {
    const f = fixture();
    const log = intentLog();
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: log,
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-8",
          branch: "issue-8",
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        });
        writeFileSync(join(ws.dir, "package.json"), "{}\n");
        return yield* ws.stage({
          message: "m",
          pr: { title: "t", body: "b", draft: true, labels: [] },
          push: true,
        });
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain(
      "writeback: sensitive-not-opted-in",
    );
    expect(log.intents).toHaveLength(0);
  });

  it("[FD-AGT-099] reuses the worktree a failed execution left, with its edits, on the requested branch", async () => {
    const f = fixture();
    const layer = (log: ReturnType<typeof intentLog>) =>
      localIssueWorkspacesLayer({
        checkout: f.checkout,
        executionDir: join(f.root, "exec"),
        editLoop: "claude",
        editModel: "m",
        env: process.env,
        intents: log,
      }).pipe(
        Layer.provide(
          Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer),
        ),
      );
    const open = (branch: string) =>
      Effect.flatMap(IssueWorkspaces, (w) =>
        w.open({
          repository: "o/r",
          name: "issue-5",
          branch,
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        }),
      );
    const first = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* open("flare-dispatch/issue-5");
        writeFileSync(join(ws.dir, "a.txt"), "edited\n");
        return ws;
      }).pipe(Effect.provide(layer(intentLog()))),
    );
    expect(first.reused).toBe(false);
    const log = intentLog();
    const second = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* open("issue-5");
        const changed = yield* ws.changedPaths();
        yield* ws.stage({
          message: "fix: a",
          pr: { title: "fix: a", body: "b", draft: true, labels: [] },
          push: true,
        });
        return { ws, changed };
      }).pipe(Effect.provide(layer(log))),
    );
    expect(second.ws.reused).toBe(true);
    expect(second.ws.dir).toBe(first.dir);
    expect(second.changed).toEqual(["a.txt"]);
    expect(git(first.dir, "branch", "--show-current").trim()).toBe("issue-5");
    expect(log.intents[0]?.payload).toMatchObject({ branch: "issue-5" });
    expect(f.calls.filter((c) => c.command === "wt" && c.args[0] === "add")).toHaveLength(1);
  });

  it("[FD-AGT-107] opens revise mode on the pull request's head branch and stages on top of it", async () => {
    const f = fixture();
    // The pull request's head branch, one commit past main, as the remote holds it.
    git(f.checkout, "checkout", "-q", "-b", "flare-dispatch/issue-3");
    writeFileSync(join(f.checkout, "b.txt"), "pr\n");
    git(f.checkout, "add", "-A");
    git(f.checkout, "commit", "-q", "-m", "pr");
    const headSha = git(f.checkout, "rev-parse", "HEAD").trim();
    git(f.checkout, "update-ref", "refs/remotes/origin/flare-dispatch/issue-3", headSha);
    git(f.checkout, "checkout", "-q", "main");
    git(f.checkout, "branch", "-D", "flare-dispatch/issue-3");
    const log = intentLog();
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: log,
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const open = (sha: string) =>
      Effect.flatMap(IssueWorkspaces, (w) =>
        w.open({
          repository: "o/r",
          name: "issue-3",
          branch: "flare-dispatch/issue-3",
          branchPrefix: "flare-dispatch/issue-3",
          checks: false,
          base: "main",
          revise: { pull: 9, headSha: sha },
        }),
      );
    const moved = await Effect.runPromiseExit(open("0".repeat(40)).pipe(Effect.provide(layer)));
    expect(Exit.isFailure(moved) && JSON.stringify(moved.cause)).toContain("moved");
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* open(headSha);
        writeFileSync(join(ws.dir, "a.txt"), "fixed\n");
        const delta = yield* ws.changedPaths();
        const scope = yield* ws.changedPaths(ws.mergeBase);
        const staged = yield* ws.stage({
          message: "fix: a",
          pr: { title: "t", body: "b", draft: true, labels: [] },
          push: true,
        });
        return { ws, delta, scope, staged };
      }).pipe(Effect.provide(layer)),
    );
    expect(out.ws.baseCommit).toBe(headSha);
    expect(out.delta).toEqual(["a.txt"]);
    expect(out.scope).toEqual(["a.txt", "b.txt"]);
    expect(git(out.ws.dir, "rev-parse", "HEAD~1").trim()).toBe(headSha);
    expect(out.staged.head).toBe(git(out.ws.dir, "rev-parse", "HEAD").trim());
    expect(log.intents[0]?.payload).toMatchObject({ branch: "flare-dispatch/issue-3", pull: 9 });
  });

  it("[FD-AGT-099] gates the branch against the configured prefix", async () => {
    const f = fixture();
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: intentLog(),
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-9",
          branch: "issue-9",
          branchPrefix: "fix/",
          checks: false,
          base: "main",
        });
        writeFileSync(join(ws.dir, "a.txt"), "three\n");
        return yield* ws.stage({
          message: "m",
          pr: { title: "t", body: "b", draft: true, labels: [] },
          push: true,
        });
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain(
      "writeback: branch-invalid",
    );
  });

  it("[FD-AGT-116] runs an untrusted issue's edit loop restricted to the worktree, with file tools no rule widens", () => {
    expect(editLoopCommand("claude", "m", false)).toEqual([
      "claude",
      "-p",
      "--model",
      "m",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "Read,Edit,Write,Glob,Grep",
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "--disallowedTools",
      "WebFetch WebSearch Bash(git:*)",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
    expect(editLoopCommand("codex", "m", false)).toBeNull();
  });

  it("[FD-AGT-116] runs a trusted issue's edit loop restricted too, adding Bash held to exact check-runner commands", () => {
    const runner = "/state/executions/e1/bin/fd-check";
    const claude =
      editLoopCommand("claude", "claude-opus-5-5", true, undefined, {
        path: runner,
        names: ["install", "test"],
      }) ?? ([] as readonly string[]);
    expect(claude).toEqual([
      "claude",
      "-p",
      "--model",
      "claude-opus-5-5",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "Read,Edit,Write,Glob,Grep,Bash",
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "--allowedTools",
      `Bash(${runner}) Bash(${runner} install) Bash(${runner} test)`,
      "--disallowedTools",
      "WebFetch WebSearch Bash(git:*)",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
    expect(claude).not.toContain("--setting-sources");
  });

  it("[FD-AGT-116] allows the trusted loop no command that writes outside the worktree: no git, no wildcard, no argument but a check's name", () => {
    const runner = "/state/executions/e1/bin/fd-check";
    const rules = editLoopCommands(runner, ["install", "lint", "typecheck", "test"]);
    // `git diff --output=<path>` and `git log --output=<path>` write any path as the operator, so no git command is
    // allowed, and the argv denies git outright, since Claude Code approves a read-only command with no rule.
    expect(rules.join(" ")).not.toMatch(/\bgit\b/);
    const argv =
      editLoopCommand("claude", "m", true, undefined, { path: runner, names: ["test"] }) ??
      ([] as readonly string[]);
    expect(argv[argv.indexOf("--disallowedTools") + 1]?.split(" ")).toContain("Bash(git:*)");
    // No rule lets the loop's own shell run a package script or a build tool.
    expect(rules.join(" ")).not.toMatch(/pnpm|npm|cargo|node|npx|yarn|sh -c/);
    // Each rule is one exact command, so no argument, redirection or second command matches it.
    expect(rules.every((r) => !r.includes("*"))).toBe(true);
    expect(rules).toEqual([
      `Bash(${runner})`,
      `Bash(${runner} install)`,
      `Bash(${runner} lint)`,
      `Bash(${runner} typecheck)`,
      `Bash(${runner} test)`,
    ]);
  });

  it("[FD-AGT-116] starts a trusted issue's codex loop only where the operator ran the checks unsandboxed", () => {
    expect(editLoopCommand("codex", "m", true)).toBeNull();
    expect(editLoopCommand("codex", "m", true, undefined, undefined, true)?.slice(0, 2)).toEqual([
      "codex",
      "exec",
    ]);
  });

  it("[FD-AGT-116] gives the restricted loop the operator's API key helper as its only setting", async () => {
    expect(JSON.parse(editLoopSettings("op read secret"))).toEqual({
      apiKeyHelper: "op read secret",
    });
    const argv = editLoopCommand("claude", "m", false, "/x/edit-loop.settings.json") ?? [];
    expect(argv.slice(4, 7)).toEqual(["--restricted", "--settings", "/x/edit-loop.settings.json"]);
    expect(argv).not.toContain("--setting-sources");
    const f = fixture();
    const executionDir = join(f.root, "exec");
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir,
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: intentLog(),
      claudeApiKeyHelper: "op read secret",
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-12",
          branch: "issue-12",
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        });
        yield* ws.edit("fix it", { shell: false });
      }).pipe(Effect.provide(layer)),
    );
    const settings = join(executionDir, "edit-loop.settings.json");
    const call = f.calls.find((c) => c.command === "claude");
    expect(
      call?.args.slice(call.args.indexOf("--settings"), call.args.indexOf("--settings") + 2),
    ).toEqual(["--settings", settings]);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ apiKeyHelper: "op read secret" });
    expect(statSync(settings).mode & 0o777).toBe(0o600);
  }, 30_000);

  it("[FD-AGT-116] reads a loop whose result is an error, or that is not logged in, as unavailable", async () => {
    expect(
      loopFailed({
        exitCode: 1,
        stdout: JSON.stringify({ is_error: true, result: "Not logged in · Please run /login" }),
        stderr: "",
      }),
    ).toBe(true);
    expect(
      loopFailed({
        exitCode: 0,
        stdout: JSON.stringify({ is_error: true, result: "x" }),
        stderr: "",
      }),
    ).toBe(true);
    expect(loopFailed({ exitCode: 1, stdout: "", stderr: "Error: Not logged in" })).toBe(true);
    expect(
      loopFailed({
        exitCode: 0,
        stdout: JSON.stringify({ is_error: false, result: "Fixed the Not logged in banner." }),
        stderr: "",
      }),
    ).toBe(false);
    expect(loopFailed({ exitCode: 1, stdout: "edited", stderr: "" })).toBe(false);
    const f = fixture({
      exitCode: 1,
      stdout: JSON.stringify({ is_error: true, result: "Not logged in · Please run /login" }),
    });
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: intentLog(),
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const loop = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-13",
          branch: "issue-13",
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        });
        return yield* ws.edit("fix it", { shell: false });
      }).pipe(Effect.provide(layer)),
    );
    expect(loop).toMatchObject({ started: true, exitCode: 1, unavailable: true });
    expect(editLoopUnavailable(loop)).toBe(true);
  }, 30_000);

  it("[FD-IFC-112] keeps the GitHub token from the edit loop", () => {
    expect(workEnv({ GH_TOKEN: "x", GITHUB_TOKEN: "y", PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });

  it("[FD-IFC-114] gives a check the allowlisted variables alone, none naming a credential, CI=true and a HOME of its own", () => {
    expect(
      checkEnv(
        {
          PATH: "/usr/bin:/bin",
          HOME: "/Users/op",
          TMPDIR: "/var/tmp/x",
          LANG: "en_US.UTF-8",
          LC_ALL: "en_US.UTF-8",
          LC_CTYPE: "UTF-8",
          PNPM_HOME: "/Users/op/Library/pnpm",
          NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
          COREPACK_HOME: "/Users/op/.cache/corepack",
          COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
          COREPACK_NPM_TOKEN: "npm_x",
          COREPACK_NPM_PASSWORD: "p",
          GH_TOKEN: "ghp_x",
          GITHUB_TOKEN: "ghs_x",
          NPM_TOKEN: "npm_y",
          ANTHROPIC_API_KEY: "sk-x",
          AWS_ACCESS_KEY_ID: "AKIA",
          AWS_SECRET_ACCESS_KEY: "s",
          AWS_PROFILE: "prod",
          CLOUDFLARE_API_TOKEN: "cf",
          SSH_AUTH_SOCK: "/tmp/agent.sock",
          GIT_ASKPASS: "/usr/bin/askpass",
          XDG_CONFIG_HOME: "/Users/op/.config",
          NODE_OPTIONS: "--require /x.js",
          npm_config__authToken: "t",
          npm_config_userconfig: "/Users/op/.npmrc",
          CI: "false",
        },
        "/state/executions/e1/check-home",
      ),
    ).toEqual({
      PATH: "/usr/bin:/bin",
      TMPDIR: "/var/tmp/x",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
      COREPACK_HOME: "/Users/op/.cache/corepack",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      HOME: "/state/executions/e1/check-home",
      CI: "true",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
  });

  it("[FD-IFC-114] runs a check under the execution's own HOME, without the operator's variables", async () => {
    const f = fixture();
    const executionDir = join(f.root, "exec");
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir,
      editLoop: "claude",
      editModel: "m",
      env: { PATH: process.env.PATH, HOME: "/Users/op", GH_TOKEN: "ghp_x", SECRET_X: "s" },
      intents: intentLog(),
      unsandboxedChecks: true,
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-8",
          branch: "issue-8",
          branchPrefix: "issue-",
          checks: true,
          base: "main",
        });
        return yield* ws.run('test -d "$HOME" && printf %s "$HOME"', 60_000);
      }).pipe(Effect.provide(layer)),
    );
    const home = join(executionDir, "check-home");
    expect(r).toMatchObject({ exitCode: 0, stdout: home });
    const env = f.calls.find((c) => c.command === "sh")?.options.env ?? {};
    expect(env).toEqual({
      PATH: process.env.PATH,
      HOME: home,
      CI: "true",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
  });

  it("[FD-AGT-099] reports a reuse whose requested branch already exists as that conflict", async () => {
    const f = fixture();
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: intentLog(),
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const open = (branch: string) =>
      Effect.flatMap(IssueWorkspaces, (w) =>
        w.open({
          repository: "o/r",
          name: "issue-6",
          branch,
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        }),
      );
    await Effect.runPromise(open("old/issue-6").pipe(Effect.provide(layer)));
    git(f.checkout, "branch", "issue-6", "main");
    const exit = await Effect.runPromiseExit(open("issue-6").pipe(Effect.provide(layer)));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain(
      "the branch issue-6 already exists; the worktree issue-6 is on old/issue-6",
    );
  });

  it("[FD-AGT-100] reads a file at the base commit, not as the worktree holds it", async () => {
    const f = fixture();
    const layer = localIssueWorkspacesLayer({
      checkout: f.checkout,
      executionDir: join(f.root, "exec"),
      editLoop: "claude",
      editModel: "m",
      env: process.env,
      intents: intentLog(),
    }).pipe(
      Layer.provide(Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer)),
    );
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const ws = yield* (yield* IssueWorkspaces).open({
          repository: "o/r",
          name: "issue-11",
          branch: "issue-11",
          branchPrefix: "issue-",
          checks: false,
          base: "main",
        });
        writeFileSync(join(ws.dir, "a.txt"), "edited\n");
        return {
          base: yield* ws.readBase("a.txt"),
          now: yield* ws.read("a.txt"),
          none: yield* ws.readBase("b.txt"),
        };
      }).pipe(Effect.provide(layer)),
    );
    expect(read).toEqual({ base: "one\n", now: "edited\n", none: null });
  });

  describe("[FD-IFC-118] the check sandbox", () => {
    /** A workspace layer over the fixture, with the platform and env the test names. */
    const sandboxed = (
      f: ReturnType<typeof fixture>,
      platform: NodeJS.Platform,
      env: NodeJS.ProcessEnv = process.env,
    ) =>
      localIssueWorkspacesLayer({
        checkout: f.checkout,
        executionDir: join(f.root, "exec"),
        editLoop: "claude",
        editModel: "m",
        env,
        intents: intentLog(),
        platform,
      }).pipe(
        Layer.provide(
          Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer),
        ),
      );
    const openIssue = (n: number, checks: boolean) =>
      Effect.flatMap(IssueWorkspaces, (w) =>
        w.open({
          repository: "o/r",
          name: `issue-${n}`,
          branch: `issue-${n}`,
          branchPrefix: "issue-",
          checks,
          base: "main",
        }),
      );
    const failure = (exit: Exit.Exit<unknown, unknown>) =>
      Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "";

    it("[FD-IFC-118] fails a run that checks, naming the missing tool, and runs no check unsandboxed; an untrusted author's workspace opens as before", async () => {
      const f = fixture(undefined, (call) =>
        call.command === "bwrap"
          ? { started: false, exitCode: null, stdout: "", stderr: "spawn bwrap ENOENT" }
          : undefined,
      );
      const layer = sandboxed(f, "linux");
      const opened = await Effect.runPromiseExit(openIssue(20, true).pipe(Effect.provide(layer)));
      expect(failure(opened)).toContain(
        "check sandbox: bwrap is not available: spawn bwrap ENOENT; pass --unsandboxed-checks",
      );
      // No worktree was made for the failed run.
      expect(f.calls.some((c) => c.command === "wt" && c.args[0] === "add")).toBe(false);

      const untrusted = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const ws = yield* openIssue(21, false);
          return yield* ws.run("pnpm test", 60_000);
        }).pipe(Effect.provide(layer)),
      );
      expect(failure(untrusted)).toContain("check sandbox: bwrap is not available");
      expect(f.calls.some((c) => c.command === "sh")).toBe(false);

      const windows = await Effect.runPromiseExit(
        openIssue(22, true).pipe(Effect.provide(sandboxed(fixture(), "win32"))),
      );
      expect(failure(windows)).toContain("check sandbox: fd local has no check sandbox on win32");

      const noDocker = fixture(undefined, (call) =>
        call.command === "docker"
          ? { started: false, exitCode: null, stdout: "", stderr: "spawn docker ENOENT" }
          : undefined,
      );
      const mac = await Effect.runPromiseExit(
        openIssue(26, true).pipe(Effect.provide(sandboxed(noDocker, "darwin"))),
      );
      expect(failure(mac)).toContain(
        "check sandbox: docker is not available: spawn docker ENOENT; pass --unsandboxed-checks",
      );
    }, 30_000);

    it("[FD-AGT-116] fails a trusted run on the codex edit loop before it opens, unless the operator ran the checks unsandboxed", async () => {
      const codex = (unsandboxedChecks: boolean) => {
        const f = fixture(undefined, (call) => (call.command === "bwrap" ? ok() : undefined));
        return localIssueWorkspacesLayer({
          checkout: f.checkout,
          executionDir: join(f.root, "exec"),
          editLoop: "codex",
          editModel: "m",
          env: process.env,
          intents: intentLog(),
          platform: "linux",
          unsandboxedChecks,
        }).pipe(
          Layer.provide(
            Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer),
          ),
        );
      };
      const refused = await Effect.runPromiseExit(
        openIssue(30, true).pipe(Effect.provide(codex(false))),
      );
      expect(failure(refused)).toContain(
        "the codex edit loop runs its commands outside the check sandbox; use --edit-loop claude, or pass --unsandboxed-checks",
      );
      const allowed = await Effect.runPromiseExit(
        openIssue(31, true).pipe(Effect.provide(codex(true))),
      );
      expect(Exit.isSuccess(allowed)).toBe(true);
    });

    it("[FD-IFC-118] runs a Linux check under bwrap in its own network namespace, reaching the registry proxy alone", async () => {
      const f = fixture(undefined, (call) => (call.command === "bwrap" ? ok() : undefined));
      const env = { ...process.env, GH_TOKEN: "ghp_x", COREPACK_HOME: "/op/.cache/corepack" };
      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const ws = yield* openIssue(23, true);
          return { dir: ws.dir, r: yield* ws.run("pnpm test", 60_000) };
        }).pipe(Effect.provide(sandboxed(f, "linux", env))),
      );
      expect(out.r.exitCode).toBe(0);
      expect(f.calls.some((c) => c.command === "sh")).toBe(false);
      const [probe, check] = f.calls.filter((c) => c.command === "bwrap");
      // Whatever the check left running in its process group ends when it exits.
      expect(check?.options.reapGroup).toBe(true);
      expect(probe?.args).toEqual([
        "--unshare-all",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "true",
      ]);
      const args = check?.args ?? [];
      expect(args).toContain("--unshare-all");
      expect(args).not.toContain("--share-net");
      expect(args.slice(-3)).toEqual(["sh", "-c", "pnpm test"]);
      const binds = args.flatMap((a, i) => (a === "--bind" ? [`${args[i + 1]}`] : []));
      const home = join(f.root, "exec", "check-home");
      expect(binds).toEqual(expect.arrayContaining([out.dir, home]));
      expect(args.lastIndexOf(join(out.dir, ".git"))).toBeGreaterThan(args.indexOf(out.dir));
      // The proxy's socket directory is bound in for the check and removed after it.
      const socket = args[args.indexOf("-e") + 2] ?? "";
      expect(binds).toContain(join(socket, ".."));
      expect(existsSync(socket)).toBe(false);
      const checkEnvSeen = check?.options.env ?? {};
      expect(checkEnvSeen).toMatchObject({
        HOME: home,
        HTTPS_PROXY: "http://127.0.0.1:3128",
        CI: "true",
      });
      // The check's temporary directory is its own, bound in for the check and removed after it.
      const tmp = checkEnvSeen["TMPDIR"] ?? "";
      expect(binds).toContain(tmp);
      expect(tmp).not.toBe(process.env["TMPDIR"]);
      expect(existsSync(tmp)).toBe(false);
      expect(checkEnvSeen["GH_TOKEN"]).toBeUndefined();
      expect(checkEnvSeen["COREPACK_HOME"]).toBeUndefined();
    });

    /** The fixture repository: one registry dependency, and a test that also prints where it runs. */
    const registryFixture = (f: ReturnType<typeof fixture>) => {
      writeFileSync(
        join(f.checkout, "package.json"),
        `${JSON.stringify({
          name: "fixture",
          private: true,
          scripts: { test: 'node --test && uname -s && echo "HOME=$HOME"' },
          dependencies: { "is-number": "7.0.0" },
        })}\n`,
      );
      writeFileSync(join(f.checkout, "pnpm-lock.yaml"), FIXTURE_LOCK);
      writeFileSync(
        join(f.checkout, "number.test.mjs"),
        'import { test } from "node:test";\nimport assert from "node:assert";\nimport isNumber from "is-number";\ntest("a number", () => assert.ok(isNumber(5)));\n',
      );
      git(f.checkout, "add", "-A");
      git(f.checkout, "commit", "-q", "-m", "fixture");
      git(f.checkout, "update-ref", "refs/remotes/origin/main", "HEAD");
    };

    /** The check containers and run resources `docker` still lists for the names the calls used. */
    const leftovers = (calls: readonly ProcessCall[]) => {
      const names = calls.flatMap((c) =>
        c.command === "docker" && c.args[0] === "run"
          ? [String(c.args[c.args.indexOf("--name") + 1])]
          : [],
      );
      const run = /^fd-check-[0-9a-f]{8}/.exec(names[0] ?? "")?.[0] ?? "fd-check-none";
      const list = (...args: string[]) =>
        execFileSync("docker", args, { encoding: "utf8" })
          .split("\n")
          .filter((l) => l.startsWith(run));
      return {
        names,
        containers: list("ps", "--all", "--format", "{{.Names}}"),
        networks: list("network", "ls", "--format", "{{.Name}}"),
        volumes: list("volume", "ls", "--format", "{{.Name}}"),
      };
    };

    /** Whether `pid`'s environment holds `marker`, read as any process of the operator's can: `KERN_PROCARGS2`. */
    const procargsShows = (pid: number, marker: string) =>
      execFileSync(
        "python3",
        [
          "-c",
          [
            "import ctypes,sys",
            "libc=ctypes.CDLL(None)",
            "mib=(ctypes.c_int*3)(1,49,int(sys.argv[1]))",
            "size=ctypes.c_size_t(0)",
            "libc.sysctl(mib,3,None,ctypes.byref(size),None,0)",
            "buf=ctypes.create_string_buffer(size.value)",
            "libc.sysctl(mib,3,buf,ctypes.byref(size),None,0)",
            'sys.stdout.write("visible" if sys.argv[2].encode() in buf.raw[:size.value] else "hidden")',
          ].join("\n"),
          String(pid),
          marker,
        ],
        { encoding: "utf8" },
      ) === "visible";

    it.runIf(containers)(
      "[FD-IFC-118] confines a macOS check to its container: no process or loopback service of this machine, no host but the registries, nothing left after it",
      async () => {
        const f = fixture();
        // A process of the operator's whose environment holds a marker, and a service on this machine's loopback.
        const marker = `fd-probe-${randomBytes(6).toString("hex")}`;
        const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
          env: { ...process.env, FD_PROBE_MARKER: marker },
          stdio: "ignore",
        });
        const service = createHttpServer((_req, res) => res.end("host-service"));
        await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
        const port = (service.address() as AddressInfo).port;
        try {
          // Outside the container the marker is readable, so its absence inside is the container's doing.
          if (onPath("python3")) expect(procargsShows(holder.pid ?? 0, marker)).toBe(true);
          const script = [
            `echo "environ=$(grep -sl ${marker} /proc/[0-9]*/environ | wc -l)"`,
            `echo "processes=$(ls -d /proc/[0-9]* | wc -l)"`,
            `curl -fsS -m 5 -o /dev/null http://host.docker.internal:${port}/; echo "hostname=$?"`,
            `curl -fsS -m 5 --noproxy '*' -o /dev/null http://host.docker.internal:${port}/; echo "hostdirect=$?"`,
            `curl -sS -m 5 --noproxy '*' -o /dev/null https://1.1.1.1/; echo "direct=$?"`,
            `curl -sS -m 10 -o /dev/null https://example.com/; echo "other=$?"`,
            `echo x >> .git; echo "dotgit=$?"`,
            `echo x > /etc/planted; echo "root=$?"`,
            `echo x > own.txt; echo "worktree=$?"`,
            "sleep 300 & echo background=started",
          ].join("\n");
          const r = await Effect.runPromise(
            Effect.gen(function* () {
              const ws = yield* openIssue(27, true);
              const run = yield* ws.run(script, 120_000);
              return { run, left: leftovers(f.calls) };
            }).pipe(Effect.provide(sandboxed(f, "darwin"))),
          );
          const status = Object.fromEntries(
            [...r.run.stdout.matchAll(/^(\w+)=(\S+)$/gm)].map((m) => [m[1], m[2]]),
          );
          expect(status["environ"]).toBe("0");
          expect(Number(status["processes"])).toBeLessThan(10);
          expect(status["hostname"]).not.toBe("0");
          expect(status["hostdirect"]).not.toBe("0");
          expect(status["direct"]).not.toBe("0");
          expect(status["other"]).not.toBe("0");
          expect(status["dotgit"]).not.toBe("0");
          expect(status["root"]).not.toBe("0");
          expect(status["worktree"]).toBe("0");
          expect(status["background"]).toBe("started");
          expect(r.run.stdout).not.toContain("host-service");
          expect(r.run.stderr).toMatch(
            /The check sandbox refused a connection to http:\/\/host\.docker\.internal:\d+\/, example\.com:443; a check reaches only registry\.npmjs\.org:443\./,
          );
          // The check's container, its background process with it, is gone once the check returns.
          expect(r.left.names.filter((n) => n.includes("-run-"))).toHaveLength(1);
          expect(r.left.containers.filter((c) => c.includes("-run-"))).toEqual([]);
          // The run's proxy, networks and HOME volume are gone once the execution ends.
          const after = leftovers(f.calls);
          expect(after).toMatchObject({ containers: [], networks: [], volumes: [] });
        } finally {
          holder.kill("SIGKILL");
          service.close();
        }
      },
      300_000,
    );

    it.runIf(containers)(
      "[FD-IFC-118] installs a fixture repository's dependency from the registry and passes its test in a macOS check's container",
      async () => {
        const f = fixture();
        registryFixture(f);
        const out = await Effect.runPromise(
          Effect.gen(function* () {
            const ws = yield* openIssue(28, true);
            return yield* ws.run("pnpm install --frozen-lockfile && pnpm test", 600_000);
          }).pipe(Effect.provide(sandboxed(f, "darwin"))),
        );
        expect(out.exitCode, out.stderr).toBe(0);
        expect(out.stdout).toMatch(/[#ℹ] pass 1/);
        // pnpm's store is in the check's HOME, never beside the worktree.
        expect(out.stdout).not.toContain(".pnpm-store");
        expect(out.stdout).toContain("Linux");
        expect(out.stdout).toContain("HOME=/home/node");
      },
      600_000,
    );

    it.runIf(containers)(
      "[FD-AGT-116] runs a trusted edit loop's checks only through the runner, in the check's container",
      async () => {
        const runner = (root: string) => join(root, "exec", "bin", "fd-check");
        const root = mkdtempSync(join(tmpdir(), "fd-runner-"));
        const f = fixture({
          exitCode: 0,
          stdout: "",
          script: [
            `'${runner(root)}'; echo "all=$?"`,
            `'${runner(root)}' curl; echo "usage=$?"`,
            'echo "loop-home=$HOME"',
          ].join("\n"),
        });
        // The runner's path is under the execution's directory, which the stand-in for the loop names in advance.
        const layer = localIssueWorkspacesLayer({
          checkout: f.checkout,
          executionDir: join(root, "exec"),
          editLoop: "claude",
          editModel: "m",
          env: process.env,
          intents: intentLog(),
          platform: "darwin",
        }).pipe(
          Layer.provide(
            Layer.merge(f.processes, fakeGithub(() => ({ status: 200, body: {} })).layer),
          ),
        );
        registryFixture(f);
        const out = await Effect.runPromise(
          Effect.gen(function* () {
            const ws = yield* openIssue(29, true);
            return { runner: ws.checkRunner, loop: yield* ws.edit("fix it", { shell: true }) };
          }).pipe(Effect.provide(layer)),
        );
        expect(out.runner).toBe(runner(root));
        const output = out.loop.output ?? "";
        expect(output).toContain("$ pnpm install --frozen-lockfile");
        expect(output).toContain("$ pnpm test");
        expect(output).toMatch(/[#ℹ] pass 1/);
        expect(output).toContain("Linux");
        expect(output).toContain("HOME=/home/node");
        expect(output).toContain("all=0");
        expect(output).toContain("usage: fd-check [install | test]");
        expect(output).toContain("usage=2");
        // The loop itself keeps this machine's HOME; only the runner reaches the container.
        expect(output).toContain(`loop-home=${process.env["HOME"] ?? ""}`);
        const loopArgs = f.calls.find((c) => c.command === "claude")?.args ?? [];
        expect(loopArgs[loopArgs.indexOf("--allowedTools") + 1]).toBe(
          `Bash(${runner(root)}) Bash(${runner(root)} install) Bash(${runner(root)} test)`,
        );
        expect(existsSync(runner(root))).toBe(true);
      },
      600_000,
    );
  });
});
