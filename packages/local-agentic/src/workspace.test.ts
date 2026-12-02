import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { editLoopUnavailable, IssueWorkspaces } from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { fakeGithub, ok, type ProcessCall } from "./fakes.test-support.ts";
import { intentLog } from "./intents.ts";
import { LocalProcess, LocalProcessLive, type ProcessResult } from "./process.ts";
import {
  checkEnv,
  EDIT_LOOP_COMMANDS,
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

/** Whether this machine starts a macOS sandbox: false off macOS, and inside one, which cannot start another. */
const seatbelt =
  process.platform === "darwin" &&
  spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])
    .status === 0;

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
  claude: { readonly exitCode: number; readonly stdout: string } = { exitCode: 0, stdout: "{}" },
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
      "WebFetch WebSearch",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
    expect(editLoopCommand("codex", "m", false)).toBeNull();
  });

  it("[FD-AGT-116] runs a trusted issue's edit loop restricted too, adding Bash held to the check commands", () => {
    const claude = editLoopCommand("claude", "claude-opus-5-5", true) ?? ([] as readonly string[]);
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
      EDIT_LOOP_COMMANDS.join(" "),
      "--disallowedTools",
      "WebFetch WebSearch",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
    expect(claude).not.toContain("--setting-sources");
    expect(EDIT_LOOP_COMMANDS.every((c) => c.startsWith("Bash("))).toBe(true);
    expect(editLoopCommand("codex", "m", true)?.slice(0, 2)).toEqual(["codex", "exec"]);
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

    /** A path outside every path the sandbox opens, holding a file and a listening Unix socket. */
    const outside = async () => {
      const dir = mkdtempSync(join(tmpdir(), "fd-outside-"));
      writeFileSync(join(dir, "secret"), "s3cret\n");
      const socket = join(dir, "agent.sock");
      const server = createServer((c) => c.end());
      await new Promise<void>((r) => server.listen(socket, r));
      return { dir, socket, close: () => server.close() };
    };

    const connectScript = (socket: string) =>
      `node -e 'require("net").connect(process.argv[1]).on("connect",()=>process.exit(0)).on("error",(e)=>{console.log(e.code);process.exit(3)})' '${socket}'`;

    it.runIf(seatbelt)(
      "[FD-IFC-118] denies a macOS check the operator's home, a file outside its paths, launchctl and an agent socket",
      async () => {
        const f = fixture();
        const out = await outside();
        const agent = execFileSync("launchctl", ["getenv", "SSH_AUTH_SOCK"], {
          encoding: "utf8",
        }).trim();
        try {
          // The same reads and connection succeed outside the sandbox, so a denial below is the sandbox's.
          expect(readFileSync(join(out.dir, "secret"), "utf8")).toBe("s3cret\n");
          expect(
            execFileSync("sh", ["-c", `${connectScript(out.socket)}; echo $?`])
              .toString()
              .trim(),
          ).toBe("0");
          const script = [
            `cat '${join(out.dir, "secret")}'; echo "secret=$?"`,
            `ls '${homedir()}' >/dev/null; echo "home=$?"`,
            `launchctl getenv SSH_AUTH_SOCK; echo "launchctl=$?"`,
            `${connectScript(out.socket)}; echo "socket=$?"`,
            ...(agent !== "" && existsSync(agent)
              ? [`${connectScript(agent)}; echo "agent=$?"`]
              : []),
            `echo x > '${join(out.dir, "written")}'; echo "outside=$?"`,
            `echo x > own.txt; echo "worktree=$?"`,
            `echo x >> .git; echo "dotgit=$?"`,
            `git status --porcelain >/dev/null; echo "git=$?"`,
          ].join("\n");
          const r = await Effect.runPromise(
            Effect.gen(function* () {
              const ws = yield* openIssue(24, true);
              return yield* ws.run(script, 120_000);
            }).pipe(Effect.provide(sandboxed(f, "darwin"))),
          );
          const status = Object.fromEntries(
            [...r.stdout.matchAll(/^(\w+)=(\d+)$/gm)].map((m) => [m[1], Number(m[2])]),
          );
          expect(status["secret"]).not.toBe(0);
          expect(status["home"]).not.toBe(0);
          expect(status["launchctl"]).toBe(126);
          expect(status["socket"]).toBe(3);
          if (agent !== "" && existsSync(agent)) expect(status["agent"]).toBe(3);
          expect(status["outside"]).not.toBe(0);
          expect(status["worktree"]).toBe(0);
          expect(status["dotgit"]).not.toBe(0);
          expect(status["git"]).toBe(0);
          expect(r.stdout).toContain("EPERM");
          expect(r.stdout).not.toContain("s3cret");
          expect(r.stderr).toContain("Operation not permitted");
          expect(existsSync(join(out.dir, "written"))).toBe(false);
        } finally {
          out.close();
        }
      },
      180_000,
    );

    it.runIf(seatbelt && onPath("pnpm"))(
      "[FD-IFC-118] installs a fixture repository's dependency from the registry and passes its test on macOS, refusing any other host",
      async () => {
        const f = fixture();
        writeFileSync(
          join(f.checkout, "package.json"),
          `${JSON.stringify({
            name: "fixture",
            private: true,
            scripts: { test: "node --test" },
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
        const out = await Effect.runPromise(
          Effect.gen(function* () {
            const ws = yield* openIssue(25, true);
            return {
              install: yield* ws.run("pnpm install --frozen-lockfile", 300_000),
              test: yield* ws.run("pnpm test", 120_000),
              other: yield* ws.run("curl -sS -m 20 -o /dev/null https://example.com/", 60_000),
            };
          }).pipe(Effect.provide(sandboxed(f, "darwin"))),
        );
        expect(out.install, out.install.stderr).toMatchObject({ exitCode: 0 });
        expect(out.test.exitCode, out.test.stderr).toBe(0);
        expect(out.test.stdout).toContain("# pass 1");
        expect(out.other.exitCode).not.toBe(0);
        expect(out.other.stderr).toContain(
          "The check sandbox refused a connection to example.com:443; a check reaches only registry.npmjs.org:443.",
        );
      },
      400_000,
    );
  });
});
