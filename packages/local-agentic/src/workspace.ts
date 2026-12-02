// `issue-pr`'s workspace on this machine: a worktree of the repository's canonical checkout made by `wt add`, the edit
// loop as a headless coding agent with edit tools in that worktree, the repository's checks there, and a staged write
// that passes `stagedWriteGate` before it is committed on the branch (specs/runs/agentic.md § `issue-pr`).
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStagedWrite } from "@fractalboxdev/flare-dispatch-agentic/executor";
import {
  CHECK_TIMEOUT_MS,
  checkCommands,
  checkName,
  IssueWorkspaces,
  LOCAL_AGENTIC_CATALOG,
  refusalReason,
  StageFailed,
  stagedWriteGate,
  WorkspaceFailed,
  type IssueWorkspace,
  type Manifest,
  type StoredBlob,
} from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Layer } from "effect";
import { gitEnv, GithubApi, gitTokenEnv, httpsRemote } from "./github.ts";
import { appendIntent, type IntentLog } from "./intents.ts";
import { LocalProcess, processDetail } from "./process.ts";
import {
  checkRunNames,
  containerEnv,
  DEFAULT_CHECK_IMAGE,
  dockerCli,
  probeDocker,
  runCheckContainer,
  startCheckRun,
  stopCheckRun,
  type CheckRunNames,
} from "./check-container.ts";
import { checkRunner } from "./check-runner.ts";
import {
  BWRAP_PROXY_PORT,
  bubblewrapCommand,
  probeBubblewrap,
  refusedNote,
  registryHosts,
  registryProxy,
  SandboxUnavailable,
  sandboxEnv,
  sandboxKind,
  sandboxPolicy,
  type SandboxKind,
} from "./sandbox.ts";

/** A check sandbox that cannot start, as the workspace failure that fails the run `infra: workspace: …`. */
const sandboxFailed = (e: SandboxUnavailable) =>
  new WorkspaceFailed({
    detail: `check sandbox: ${e.detail}; pass --unsandboxed-checks to run the checks without one`,
  });

/** The coding agent the edit loop runs. */
export type EditLoopKind = "claude" | "codex";

/** The edit loop's timeout: 45 min. */
export const EDIT_LOOP_TIMEOUT_MS = 2_700_000;

/** What the edit loop never has: the web tools, and `git` in its shell, which Claude Code would otherwise approve read-only. */
export const EDIT_LOOP_DENIED = ["WebFetch", "WebSearch", "Bash(git:*)"] as const;

/** File tools: what the edit loop always has. */
export const EDIT_LOOP_FILE_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"] as const;

/**
 * The commands the edit loop may run where the issue's author is trusted: the check runner at `runner` alone or with one
 * of the check `names`, each an exact command, so no argument, redirection or second command rides along. The runner
 * runs the checks in the check sandbox. Claude Code approves a read-only command with no rule, so `git`, whose
 * `--output` writes any path, is denied outright by `EDIT_LOOP_DENIED`.
 */
export const editLoopCommands = (runner: string, names: readonly string[]) => [
  `Bash(${runner})`,
  ...names.map((name) => `Bash(${runner} ${name})`),
];

/**
 * The edit loop's command. Claude Code runs in print mode, restricted: it reads no user, project or local settings file,
 * so no operator `additionalDirectories`, plugin or hook and no `.claude/` file in the worktree applies; its file tools
 * reach the worktree alone; and it needs a person to approve a write to git or tool configuration, which print mode
 * denies (FD-AGT-116). Edits in the worktree are accepted; no file tool is allowed by a rule, so none reaches beyond it.
 * `Bash` is added only with `shell`, held to `editLoopCommands(runner.path, runner.names)`. `settings` names the file of
 * `editLoopSettings`, read under restricted mode as the only settings. It loads no MCP server and has no web tool. Codex
 * cannot be held to file tools or to the runner: its own sandbox runs any command with the whole disk readable, so it
 * runs `exec` only with `shell` and only where the operator passed `--unsandboxed-checks` (`unsandboxed`); otherwise the
 * loop does not start. Both read the prompt on stdin.
 */
export const editLoopCommand = (
  kind: EditLoopKind,
  model: string,
  shell: boolean,
  settings?: string,
  runner: { readonly path: string; readonly names: readonly string[] } = {
    path: "fd-check",
    names: [],
  },
  unsandboxed = false,
): readonly [string, ...string[]] | null =>
  kind === "claude"
    ? [
        "claude",
        "-p",
        "--model",
        model,
        "--restricted",
        ...(settings === undefined ? [] : ["--settings", settings]),
        "--strict-mcp-config",
        "--tools",
        [...EDIT_LOOP_FILE_TOOLS, ...(shell ? ["Bash"] : [])].join(","),
        "--permission-mode",
        "acceptEdits",
        "--permission-prompts",
        "none",
        ...(shell ? ["--allowedTools", editLoopCommands(runner.path, runner.names).join(" ")] : []),
        "--disallowedTools",
        EDIT_LOOP_DENIED.join(" "),
        "--no-session-persistence",
        "--output-format",
        "json",
      ]
    : shell && unsandboxed
      ? ["codex", "exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "-"]
      : null;

/**
 * The only settings the restricted edit loop reads: the operator's API key helper, so an operator whose Claude Code
 * authenticates through one keeps it; no permission, directory or plugin of the operator's settings applies (FD-AGT-116).
 */
export const editLoopSettings = (apiKeyHelper: string) => JSON.stringify({ apiKeyHelper });

/**
 * Whether the loop reported that it could not work: Claude Code's JSON result marks an error, as a missing or rejected
 * credential does, or a loop that exited non-zero says it is not logged in (FD-AGT-116).
 */
export const loopFailed = (r: {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}): boolean => {
  try {
    if ((JSON.parse(r.stdout) as { is_error?: unknown } | null)?.is_error === true) return true;
  } catch {
    // Codex prints text.
  }
  return r.exitCode !== 0 && /not logged in/i.test(`${r.stdout}\n${r.stderr}`);
};

/** Characters of the edit loop's report an execution keeps. */
const LOOP_REPORT_MAX = 20_000;

/** The edit loop's final report: Claude Code's `result` field where its stdout is that JSON, else the stdout tail. */
export const loopReport = (stdout: string): string => {
  let text = stdout;
  try {
    const parsed = JSON.parse(stdout) as { result?: unknown };
    if (typeof parsed.result === "string") text = parsed.result;
  } catch {
    // Codex prints text; its tail is the report.
  }
  return text.length <= LOOP_REPORT_MAX ? text : text.slice(-LOOP_REPORT_MAX);
};

/** The variables the edit loop and git never receive: the GitHub token stays with local mode. */
const WITHHELD = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"] as const;

export const workEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const out = { ...env };
  for (const k of WITHHELD) delete out[k];
  return out;
};

/** The operator's variables a check receives by name: the search path, temporary files, locale and trusted CAs. */
const CHECK_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "TMPDIR",
  "LANG",
  "NODE_EXTRA_CA_CERTS",
]);

/** The prefixes of the operator's variables a check receives: the locale categories and Corepack's settings. */
const CHECK_ENV_PREFIXES = ["LC_", "COREPACK_"] as const;

/** A variable name that marks a credential; such a variable never reaches a check, whatever its prefix. */
const CREDENTIAL_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|KEY/i;

/**
 * The environment of one of the repository's checks: the allowlisted variables of the operator's environment, none
 * whose name marks a credential, with `CI=true`, `HOME` at `home`, a directory under the execution's, and git reading
 * no system or global configuration, so no configuration or credential file in the operator's home reaches the check.
 * `PNPM_HOME` is not passed, so pnpm installs no global binary into the operator's (FD-IFC-114).
 */
export const checkEnv = (env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || CREDENTIAL_NAME.test(key)) continue;
    if (CHECK_ENV_KEYS.has(key) || CHECK_ENV_PREFIXES.some((p) => key.startsWith(p)))
      out[key] = value;
  }
  return {
    ...out,
    HOME: home,
    CI: "true",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
};

export interface LocalWorkspaceConfig {
  /** The repository's canonical checkout, where `wt add` runs. */
  readonly checkout: string;
  /**
   * `--unsandboxed-checks`: a trusted author's checks run as the operator with the environment of FD-IFC-114 alone,
   * outside the sandbox of FD-IFC-118. Absent, every check runs sandboxed or not at all.
   */
  readonly unsandboxedChecks?: boolean | undefined;
  /** The platform whose sandbox the checks run in; this process's by default. */
  readonly platform?: NodeJS.Platform;
  /** `--check-image`: the image a macOS check runs in; `DEFAULT_CHECK_IMAGE` when absent. */
  readonly checkImage?: string | undefined;
  /** The execution's directory under the state directory; the staged write's blobs go under it. */
  readonly executionDir: string;
  readonly editLoop: EditLoopKind;
  /** The model of the Claude Code edit loop. */
  readonly editModel: string;
  readonly env: NodeJS.ProcessEnv;
  /** Where the `pr.propose` the staged write records goes. */
  readonly intents: IntentLog;
  /** The command Claude Code runs for an API key, the only setting the restricted edit loop reads (FD-AGT-116). */
  readonly claudeApiKeyHelper?: string | undefined;
}

const NUL = String.fromCharCode(0);
const nul = (out: string) => out.split(NUL).filter((p) => p !== "");

/**
 * `IssueWorkspaces` on this machine. `open` fetches the base branch from GitHub over HTTPS with the token, then runs
 * `wt add <name> -b <branch> origin/<base>` in the canonical checkout, so the worktree lands under the worktree root,
 * never inside the checkout. A failed execution leaves its worktree and uncommitted edits in place; a rerun for the same
 * issue reuses that worktree, renames its branch to the requested one, and gates against its merge-base with the base
 * branch (FD-AGT-099). `stage` builds the staged write against the branch's base commit, runs `stagedWriteGate`
 * with the recipe's `writeback` block as model-authored, commits the worktree on the branch only when the gate accepts,
 * and records one `pr.propose` intent for the applier unless the change stays on the local branch (FD-AGT-110).
 */
export const localIssueWorkspacesLayer = (
  config: LocalWorkspaceConfig,
): Layer.Layer<IssueWorkspaces, never, LocalProcess | GithubApi> =>
  Layer.effect(
    IssueWorkspaces,
    Effect.gen(function* () {
      const processes = yield* LocalProcess;
      const github = yield* GithubApi;
      const work = workEnv(config.env);
      // Every git and wt in the worktree runs with no hook and no fsmonitor (FD-IFC-116).
      const gitWork = gitEnv(work);
      const checkHome = join(config.executionDir, "check-home");
      /** The check runner a trusted author's edit loop runs the checks through (FD-AGT-116). */
      const runnerPath = join(config.executionDir, "bin", "fd-check");
      const platform = config.platform ?? process.platform;
      const sandbox = config.unsandboxedChecks === true ? null : sandboxKind(platform);
      const docker = dockerCli(processes, work);
      const checkImage = config.checkImage ?? DEFAULT_CHECK_IMAGE;
      /**
       * Whether the check sandbox starts on this machine, probed once: a missing tool fails the run naming it, never
       * runs a check unsandboxed; it always holds where the operator passed `--unsandboxed-checks` (FD-IFC-118).
       */
      const sandboxReady: Effect.Effect<void, WorkspaceFailed> = yield* Effect.cached(
        (config.unsandboxedChecks === true
          ? Effect.void
          : sandbox === null
            ? Effect.fail(
                new SandboxUnavailable({ detail: `fd local has no check sandbox on ${platform}` }),
              )
            : sandbox === "docker"
              ? probeDocker(docker)
              : probeBubblewrap(processes, config.env)
        ).pipe(Effect.mapError(sandboxFailed)),
      );
      // The macOS check runs, one per set of registries, end with this layer, so no network, container or volume of
      // theirs outlives the execution.
      const started: CheckRunNames[] = [];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(started, (names) => stopCheckRun(docker, names), { discard: true }),
      );
      const runs = new Map<string, Effect.Effect<CheckRunNames, SandboxUnavailable>>();
      let checks = 0;
      const checkRun = (registries: readonly string[]) =>
        Effect.gen(function* () {
          const key = registries.join(" ");
          let run = runs.get(key);
          if (run === undefined) {
            run = yield* Effect.cached(
              Effect.suspend(() => {
                const names = checkRunNames(randomBytes(4).toString("hex"));
                started.push(names);
                return Effect.as(startCheckRun(docker, names, checkImage, registries), names);
              }),
            );
            runs.set(key, run);
          }
          return yield* run;
        });
      /**
       * The `--settings` file of a Claude Code loop the operator gave an API key helper: written once, holding that
       * helper alone; undefined without one, null when it cannot be written (FD-AGT-116).
       */
      const settingsPath = join(config.executionDir, "edit-loop.settings.json");
      const helper = config.editLoop === "claude" ? config.claudeApiKeyHelper : undefined;
      const editSettings: Effect.Effect<string | undefined | null> =
        helper === undefined
          ? Effect.succeed(undefined)
          : yield* Effect.cached(
              Effect.tryPromise(async () => {
                await mkdir(config.executionDir, { recursive: true });
                await writeFile(settingsPath, editLoopSettings(helper), { mode: 0o600 });
                return settingsPath;
              }).pipe(
                Effect.catch((e) =>
                  Effect.as(
                    Effect.logWarning("issue-pr: the edit loop's settings were not written", {
                      detail: String(e),
                    }),
                    null,
                  ),
                ),
              ),
            );
      const git = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = gitWork) =>
        processes.run("git", args, { cwd, timeoutMs: 600_000, env });
      const gitOk = (cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) =>
        Effect.flatMap(git(cwd, args, env), (r) =>
          r.exitCode === 0
            ? Effect.succeed(r.stdout)
            : Effect.fail(
                new WorkspaceFailed({
                  detail: `git ${args[0]} exited ${r.exitCode}: ${processDetail(r)}`,
                }),
              ),
        );

      const commonDir = (cwd: string) =>
        Effect.map(git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), (r) =>
          r.exitCode === 0 ? r.stdout.trim() : null,
        );
      /**
       * The worktree `wt path <name>` names, where it exists and belongs to the canonical checkout's repository; null
       * otherwise, so `wt add` makes a new one.
       */
      const earlierWorktree = (name: string) =>
        Effect.gen(function* () {
          const named = yield* processes.run("wt", ["path", name], {
            cwd: config.checkout,
            timeoutMs: 60_000,
            env: gitWork,
          });
          const path = named.stdout.trim().split("\n").at(-1)?.trim() ?? "";
          if (named.exitCode !== 0 || path === "" || !existsSync(path)) return null;
          const [mine, theirs] = [yield* commonDir(path), yield* commonDir(config.checkout)];
          return mine !== null && mine === theirs ? path : null;
        });

      /** One check in the sandbox `kind` (FD-IFC-118). */
      const sandboxedRun = (
        kind: SandboxKind,
        dir: string,
        command: string,
        timeoutMs: number,
        context: {
          readonly gitDirs: Effect.Effect<readonly string[]>;
          readonly registries: Effect.Effect<readonly string[]>;
        },
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const registries = yield* context.registries;
            const env = checkEnv(config.env, checkHome);
            if (kind === "docker") {
              const names = yield* checkRun(registries);
              checks += 1;
              return yield* runCheckContainer(docker, {
                names,
                name: `${names.check}${checks}`,
                image: checkImage,
                worktree: dir,
                env: containerEnv(env, names.proxy),
                command,
                timeoutMs,
                registries,
              });
            }
            const scratch = (prefix: string) =>
              Effect.acquireRelease(
                Effect.promise(() => mkdtemp(join(tmpdir(), prefix))),
                (d) => Effect.promise(() => rm(d, { recursive: true, force: true })),
              );
            // The check's own temporary directory: under this machine's, so a Unix socket's path in it stays short.
            const tmp = yield* scratch("fd-check-");
            // A Linux check reaches the proxy through a Unix socket, the only way out of its network namespace.
            const proxyDir = yield* scratch("fd-proxy-");
            const socket = join(proxyDir, "s");
            const proxy = yield* registryProxy(registries, socket, process.execPath);
            const policy = sandboxPolicy({
              worktree: dir,
              home: checkHome,
              tmp,
              gitDirs: yield* context.gitDirs,
              env: config.env,
              execPath: process.execPath,
              proxyDir,
            });
            const [bwrap, ...args] = bubblewrapCommand(
              policy,
              dir,
              command,
              socket,
              process.execPath,
            );
            const r = yield* processes.run(bwrap, args, {
              cwd: dir,
              timeoutMs,
              env: sandboxEnv(env, tmp, `http://127.0.0.1:${BWRAP_PROXY_PORT}`),
              reapGroup: true,
            });
            if (!r.started)
              return yield* new SandboxUnavailable({
                detail: `bwrap did not start: ${processDetail(r)}`,
              });
            return {
              exitCode: r.exitCode,
              stdout: r.stdout,
              stderr: `${r.stderr}${refusedNote(proxy.refused(), registries)}`,
            };
          }),
        ).pipe(Effect.mapError(sandboxFailed));

      return {
        open: (input) =>
          Effect.gen(function* () {
            // A workspace that runs checks fails before it opens where its sandbox cannot start, or where its edit loop,
            // Codex, would run commands outside it.
            if (input.checks) {
              yield* sandboxReady;
              if (config.editLoop === "codex" && config.unsandboxedChecks !== true)
                return yield* new WorkspaceFailed({
                  detail:
                    "the codex edit loop runs its commands outside the check sandbox; use --edit-loop claude, or pass --unsandboxed-checks",
                });
            }
            const base =
              input.base ??
              (yield* github.request("GET", `/repos/${input.repository}`).pipe(
                Effect.map((r) =>
                  String((r.body as { default_branch?: unknown }).default_branch ?? "main"),
                ),
                Effect.mapError(
                  (e) => new WorkspaceFailed({ detail: `GET repository: ${e.status} ${e.detail}` }),
                ),
              ));
            yield* gitOk(
              config.checkout,
              [
                "fetch",
                "--no-tags",
                httpsRemote(input.repository),
                `+refs/heads/${base}:refs/remotes/origin/${base}`,
                ...(input.revise === undefined
                  ? []
                  : [`+refs/heads/${input.branch}:refs/remotes/origin/${input.branch}`]),
              ],
              gitTokenEnv(work, github.token),
            );
            const earlier = yield* earlierWorktree(input.name);
            let dir: string;
            let baseCommit: string;
            let mergeBase: string;
            if (input.revise !== undefined) {
              const revise = input.revise;
              const remote = (yield* gitOk(config.checkout, [
                "rev-parse",
                `origin/${input.branch}`,
              ])).trim();
              if (remote !== revise.headSha)
                return yield* new WorkspaceFailed({
                  detail: `the head of #${revise.pull} moved from ${revise.headSha.slice(0, 7)} to ${remote.slice(0, 7)}`,
                });
              // A local branch or worktree must hold the pull request's head, so the push stays fast-forward.
              const holdsHead = (cwd: string, ref: string) =>
                Effect.map(
                  git(cwd, ["merge-base", "--is-ancestor", revise.headSha, ref]),
                  (x) => x.exitCode === 0,
                );
              if (earlier !== null) {
                dir = earlier;
                const current = (yield* gitOk(dir, ["branch", "--show-current"])).trim();
                if (current !== input.branch || !(yield* holdsHead(dir, "HEAD")))
                  return yield* new WorkspaceFailed({
                    detail: `the worktree ${input.name} is on ${current}, not on ${input.branch} at or after ${revise.headSha.slice(0, 7)}`,
                  });
              } else {
                const local = yield* git(config.checkout, [
                  "show-ref",
                  "--verify",
                  "--quiet",
                  `refs/heads/${input.branch}`,
                ]);
                if (
                  local.exitCode === 0 &&
                  !(yield* holdsHead(config.checkout, `refs/heads/${input.branch}`))
                )
                  return yield* new WorkspaceFailed({
                    detail: `the local branch ${input.branch} does not hold ${revise.headSha.slice(0, 7)}`,
                  });
                const added = yield* processes.run(
                  "wt",
                  local.exitCode === 0
                    ? ["add", input.name, input.branch]
                    : ["add", input.name, "-b", input.branch, `origin/${input.branch}`],
                  { cwd: config.checkout, timeoutMs: 600_000, env: gitWork },
                );
                dir = added.stdout.trim().split("\n").at(-1)?.trim() ?? "";
                if (added.exitCode !== 0 || dir === "")
                  return yield* new WorkspaceFailed({
                    detail: `wt add ${input.name} exited ${added.exitCode ?? "unstarted"}: ${processDetail(added)}`,
                  });
              }
              // The staged write and its gate cover everything the push adds over the pull request's head.
              baseCommit = revise.headSha;
              mergeBase = (yield* gitOk(dir, [
                "merge-base",
                revise.headSha,
                `origin/${base}`,
              ])).trim();
            } else if (earlier !== null) {
              // A rerun continues in the worktree an earlier execution left, edits included, on the requested branch.
              dir = earlier;
              const current = (yield* gitOk(dir, ["branch", "--show-current"])).trim();
              if (current !== input.branch) {
                const taken = yield* git(dir, [
                  "show-ref",
                  "--verify",
                  "--quiet",
                  `refs/heads/${input.branch}`,
                ]);
                if (taken.exitCode === 0)
                  return yield* new WorkspaceFailed({
                    detail: `the branch ${input.branch} already exists; the worktree ${input.name} is on ${current}`,
                  });
                yield* gitOk(dir, ["branch", "-m", input.branch]);
              }
              baseCommit = (yield* gitOk(dir, ["merge-base", "HEAD", `origin/${base}`])).trim();
              mergeBase = baseCommit;
            } else {
              const added = yield* processes.run(
                "wt",
                ["add", input.name, "-b", input.branch, `origin/${base}`],
                { cwd: config.checkout, timeoutMs: 600_000, env: gitWork },
              );
              dir = added.stdout.trim().split("\n").at(-1)?.trim() ?? "";
              if (added.exitCode !== 0 || dir === "")
                return yield* new WorkspaceFailed({
                  detail: `wt add ${input.name} exited ${added.exitCode ?? "unstarted"}: ${processDetail(added)}`,
                });
              baseCommit = (yield* gitOk(dir, ["rev-parse", "HEAD"])).trim();
              mergeBase = baseCommit;
            }

            // What a sandboxed check reads of git and reaches of the network, read once per workspace.
            const checkContext = {
              gitDirs: yield* Effect.cached(
                Effect.map(
                  git(dir, [
                    "rev-parse",
                    "--path-format=absolute",
                    "--git-dir",
                    "--git-common-dir",
                  ]),
                  (r) =>
                    r.exitCode === 0 ? r.stdout.split("\n").flatMap((l) => l.trim() || []) : [],
                ),
              ),
              registries: yield* Effect.cached(
                Effect.map(git(dir, ["show", `${baseCommit}:.npmrc`]), (r) =>
                  registryHosts(r.exitCode === 0 ? r.stdout : null),
                ),
              ),
            };

            const runCheck = (command: string, timeoutMs: number) =>
              Effect.gen(function* () {
                yield* sandboxReady;
                // A failed mkdir leaves HOME unwritable, which fails the check, never widens its environment.
                yield* Effect.promise(() =>
                  mkdir(checkHome, { recursive: true }).then(
                    () => undefined,
                    () => undefined,
                  ),
                );
                if (sandbox !== null)
                  return yield* sandboxedRun(sandbox, dir, command, timeoutMs, checkContext);
                // Only `--unsandboxed-checks` reaches here: `sandboxReady` fails every other run without a sandbox.
                const r = yield* processes.run("sh", ["-c", command], {
                  cwd: dir,
                  timeoutMs,
                  env: checkEnv(config.env, checkHome),
                });
                return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
              });
            /** The checks the edit loop's runner serves: the base commit's, `rust:check` included where it is defined. */
            const loopChecks = Effect.gen(function* () {
              const show = (path: string) =>
                Effect.map(git(dir, ["show", `${baseCommit}:${path}`]), (r) =>
                  r.exitCode === 0 ? r.stdout : null,
                );
              return checkCommands(
                yield* show("package.json"),
                (yield* show("pnpm-lock.yaml")) !== null,
                ["crates/"],
              );
            });

            const workspace: IssueWorkspace = {
              dir,
              baseCommit,
              reused: earlier !== null,
              mergeBase,
              checkRunner: runnerPath,
              edit: (prompt, options) =>
                Effect.gen(function* () {
                  const settings = yield* editSettings;
                  if (settings === null) return { started: false, exitCode: null };
                  const checks = options.shell ? yield* loopChecks : [];
                  const argv = editLoopCommand(
                    config.editLoop,
                    config.editModel,
                    options.shell,
                    settings,
                    { path: runnerPath, names: [...new Set(checks.map(checkName))] },
                    config.unsandboxedChecks === true,
                  );
                  if (argv === null) {
                    yield* Effect.logWarning(
                      options.shell
                        ? "issue-pr: the codex edit loop runs commands outside the check sandbox; it starts only with --unsandboxed-checks"
                        : "issue-pr: the codex edit loop needs a shell; this issue allows none",
                    );
                    return { started: false, exitCode: null };
                  }
                  const [command, ...args] = argv;
                  const loop = processes.run(command, args, {
                    cwd: dir,
                    timeoutMs: EDIT_LOOP_TIMEOUT_MS,
                    stdin: prompt,
                    // The loop's own git commands carry the same guard.
                    env: gitWork,
                  });
                  // With a shell, the loop runs the checks only through the runner, served while the loop runs.
                  const r = options.shell
                    ? yield* Effect.scoped(
                        Effect.flatMap(
                          checkRunner({
                            path: runnerPath,
                            execPath: process.execPath,
                            checks,
                            run: (c) => runCheck(c, CHECK_TIMEOUT_MS),
                          }),
                          () => loop,
                        ),
                      )
                    : yield* loop;
                  return {
                    started: r.started,
                    exitCode: r.exitCode,
                    output: loopReport(r.stdout),
                    ...(r.started && loopFailed(r) ? { unavailable: true } : {}),
                  };
                }),
              run: runCheck,
              diff: (from = baseCommit) =>
                Effect.gen(function* () {
                  // Untracked files enter the diff as intent-to-add; the staged write's commit adds them in full.
                  yield* git(dir, ["add", "-A", "--intent-to-add"]);
                  const r = yield* git(dir, ["diff", "--no-color", "--no-ext-diff", from, "--"]);
                  return r.stdout;
                }),
              changedPaths: (from = baseCommit) =>
                Effect.gen(function* () {
                  const changed = yield* git(dir, [
                    "diff",
                    "--name-only",
                    "-z",
                    "--no-renames",
                    from,
                    "--",
                  ]);
                  const untracked = yield* git(dir, [
                    "ls-files",
                    "--others",
                    "--exclude-standard",
                    "-z",
                  ]);
                  return [...new Set([...nul(changed.stdout), ...nul(untracked.stdout)])].sort();
                }),
              readBase: (path) =>
                Effect.map(git(dir, ["show", `${baseCommit}:${path}`]), (r) =>
                  r.exitCode === 0 ? r.stdout : null,
                ),
              read: (path) =>
                Effect.promise(() => readFile(join(dir, path), "utf8").catch(() => null)),
              stage: (stageInput) =>
                Effect.gen(function* () {
                  const stagingDir = join(config.executionDir, "staging");
                  const { manifest } = yield* buildStagedWrite({
                    checkout: dir,
                    baseCommit,
                    stagingDir,
                    branch: input.branch,
                    baseBranch: base,
                    message: stageInput.message,
                    pr: stageInput.pr,
                  }).pipe(
                    Effect.mapError((e) => new StageFailed({ detail: `${e.step}: ${e.detail}` })),
                  );
                  const writeback = LOCAL_AGENTIC_CATALOG["issue-pr"]?.declaration.writeback;
                  if (writeback === undefined)
                    return yield* new StageFailed({
                      detail: "issue-pr declares no writeback block",
                    });
                  const blobs = yield* storedBlobs(stagingDir, manifest);
                  const baseTexts = new Map<string, string | null>();
                  for (const e of manifest.entries) {
                    const shown = yield* git(dir, ["show", `${baseCommit}:${e.path}`]);
                    baseTexts.set(
                      e.path,
                      shown.exitCode === 0 && !shown.stdout.includes(NUL) ? shown.stdout : null,
                    );
                  }
                  const verdict = stagedWriteGate(
                    manifest,
                    { ...writeback, branchPrefix: input.branchPrefix },
                    true,
                    {
                      blobs,
                      baseText: (path) => baseTexts.get(path) ?? null,
                      issuedCredentials: [github.token],
                      githubHost: "github.com",
                    },
                  );
                  if (verdict._tag === "reject")
                    return yield* new StageFailed({ detail: refusalReason(verdict.reasons) });
                  const commit = (args: readonly string[]) =>
                    gitOk(dir, args).pipe(
                      Effect.mapError((e) => new StageFailed({ detail: e.detail })),
                    );
                  yield* commit(["add", "-A"]);
                  // A reused worktree whose change an earlier execution already committed has nothing new to commit.
                  const staged = yield* git(dir, ["diff", "--cached", "--quiet"]);
                  if (staged.exitCode !== 0)
                    yield* commit(["commit", "--no-verify", "-q", "-m", stageInput.message]);
                  const head = (yield* commit(["rev-parse", "HEAD"])).trim();
                  // An untrusted author's commit stays on the local branch: no pr.propose (FD-AGT-110).
                  if (!stageInput.push) return { manifest, head };
                  appendIntent(config.intents, "propose", "pr.propose", {
                    repo: repoOf(input.repository),
                    worktree: dir,
                    branch: input.branch,
                    base,
                    head,
                    title: manifest.pr.title,
                    body: manifest.pr.body,
                    draft: manifest.pr.draft,
                    labels: manifest.pr.labels,
                    message: manifest.message,
                    entries: manifest.entries,
                    ...(input.revise === undefined ? {} : { pull: input.revise.pull }),
                  });
                  return { manifest, head };
                }),
            };
            return workspace;
          }),
      };
    }),
  );

const repoOf = (repository: string) => {
  const [owner = "", name = ""] = repository.split("/");
  return { owner, name };
};

/** The staged write's blobs as the gate reads them, from `<stagingDir>/blobs/<digest>`. */
const storedBlobs = (stagingDir: string, manifest: Manifest) =>
  Effect.forEach(manifest.entries, (e) =>
    Effect.tryPromise({
      try: async (): Promise<StoredBlob> => {
        const bytes = await readFile(join(stagingDir, "blobs", e.digest));
        const text = bytes.includes(0) ? null : new TextDecoder().decode(bytes);
        return { path: e.path, digest: e.digest, size: bytes.length, text };
      },
      catch: (cause) => new StageFailed({ detail: `blob ${e.path}: ${String(cause)}` }),
    }),
  );
