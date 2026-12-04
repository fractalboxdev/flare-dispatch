// `issue-pr` on a Container: the issue read in the setup egress phase and served from a file in the agent phase, and the
// workspace over the checkout the device executor placed in the job sandbox, with the edit loop, the repository's
// checks and the staged write bound to it (specs/runs/agentic.md § `issue-pr`, FD-AGT-131 to FD-AGT-135). They import
// Node APIs, so only the executor entry exports them.
import { dirname, join } from "node:path";
import { Effect, Layer, Match, Schema } from "effect";
import { workspaceFiles } from "../workspace-files.ts";
import { stagedWriteGate } from "../staged-write/gate.ts";
import {
  buildStagedWrite,
  sha256Hex,
  uploadStagedWrite,
  type ArtifactSink,
} from "../staged-write/build.ts";
import {
  BRANCH_PREFIX,
  refusalReason,
  type Manifest,
  type StoredBlob,
} from "../staged-write/manifest.ts";
import { sandboxEnv, runProcess, type ProcessRun } from "./executor-layers.ts";
import { AGENTIC_CATALOG } from "./catalog.ts";
import {
  CHECK_TIMEOUT_MS,
  checkCommands,
  checkName,
  IssueRead,
  IssueWorkspaces,
  RevisionRead,
  WorkspaceFailed,
  type IssueDetail,
  type IssueWorkspace,
} from "./issue-pr.ts";
import { ReadFailed } from "./spec-drift-pr.ts";
import { StageFailed } from "./services.ts";

// ---- The issue read ------------------------------------------------------------------------------------------------

const IssueResponse = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  state: Schema.Literals(["open", "closed"]),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  author_association: Schema.String,
  labels: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ name: Schema.String })])),
  pull_request: Schema.optionalKey(Schema.Unknown),
});
const decodeIssueResponse = Schema.decodeUnknownSync(IssueResponse);

const IssueDetailRecord = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  author: Schema.String,
  authorAssociation: Schema.String,
  labels: Schema.Array(Schema.String),
});

/** The issue file: the issue as the setup phase read it, or the read's failure. */
const IssueFile = Schema.Union([
  Schema.TaggedStruct("Read", {
    repository: Schema.String,
    issue: IssueDetailRecord,
  }),
  Schema.TaggedStruct("Unread", {
    repository: Schema.String,
    number: Schema.Number,
    detail: Schema.String,
  }),
]);
type IssueFile = typeof IssueFile.Type;
const decodeIssueFile = Schema.decodeUnknownEffect(Schema.fromJsonString(IssueFile));

/** The issue file could not be written to the scratch directory. */
export class IssueFileUnwritable extends Schema.TaggedError<IssueFileUnwritable>()(
  "IssueFileUnwritable",
  { detail: Schema.String },
) {}

/**
 * One issue through GitHub's REST API. A request that fails, an answer other than 200, a number that names a pull
 * request and a body outside the shape each reject.
 */
const fetchIssue = async (
  fetch: typeof globalThis.fetch,
  repository: string,
  number: number,
): Promise<IssueDetail> => {
  const path = `/repos/${repository}/issues/${number}`;
  const response = await fetch(`https://api.github.com${path}`, {
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (response.status !== 200) throw new Error(`GET ${path} answered ${response.status}`);
  const i = decodeIssueResponse(await response.json());
  if (i.pull_request !== undefined) throw new Error(`#${number} is a pull request`);
  return {
    number: i.number,
    title: i.title,
    body: i.body ?? "",
    state: i.state,
    author: i.user?.login ?? "ghost",
    authorAssociation: i.author_association,
    labels: i.labels.map((l) => (typeof l === "string" ? l : l.name)),
  };
};

/** `IssueRead` over GitHub's REST issue route through the egress proxy. */
export const githubIssueReadLayer = (fetch: typeof globalThis.fetch): Layer.Layer<IssueRead> =>
  Layer.succeed(IssueRead, {
    issue: (repository, number) =>
      Effect.tryPromise({
        try: () => fetchIssue(fetch, repository, number),
        catch: (cause) => new ReadFailed({ source: "issue", detail: String(cause).slice(0, 200) }),
      }),
  });

/**
 * Reads one issue while the setup grants hold, and writes it, or the read's failure, to `file`. The run's agent phase
 * reaches no GitHub host, so its `IssueRead` is `issueFileReadLayer` over this file (FD-AGT-131).
 */
export const prefetchIssue = (
  repository: string,
  number: number,
  file: string,
  fetch: typeof globalThis.fetch,
): Effect.Effect<void, IssueFileUnwritable> =>
  Effect.gen(function* () {
    const record = yield* Effect.tryPromise({
      try: async (): Promise<IssueFile> => ({
        _tag: "Read",
        repository,
        issue: await fetchIssue(fetch, repository, number),
      }),
      catch: (cause) => String(cause).slice(0, 200),
    }).pipe(
      Effect.catch((detail) =>
        Effect.succeed<IssueFile>({ _tag: "Unread", repository, number, detail }),
      ),
    );
    yield* Effect.tryPromise({
      try: () => workspaceFiles(dirname(file)).write(file, JSON.stringify(record)),
      catch: (cause) => new IssueFileUnwritable({ detail: String(cause) }),
    });
  });

/**
 * `IssueRead` over the issue file `prefetchIssue` wrote: the issue it holds for the repository and number it names. A
 * setup read that failed, a file for another issue and a file that is missing or does not decode each fail the read.
 */
export const issueFileReadLayer = (file: string): Layer.Layer<IssueRead> =>
  Layer.succeed(IssueRead, {
    issue: (repository, number) =>
      Effect.gen(function* () {
        const failed = (detail: string) => new ReadFailed({ source: "issue", detail });
        const text = yield* Effect.tryPromise({
          try: () =>
            workspaceFiles(dirname(file))
              .read(file)
              .then((b) => b.toString("utf8")),
          catch: (cause) => failed(String(cause).slice(0, 200)),
        });
        const record = yield* decodeIssueFile(text).pipe(
          Effect.mapError(() => failed("the issue file does not decode")),
        );
        return yield* Match.value(record).pipe(
          Match.tagsExhaustive({
            Read: ({ repository: held, issue }) =>
              held === repository && issue.number === number
                ? Effect.succeed<IssueDetail>({ ...issue, labels: [...issue.labels] })
                : Effect.fail(failed(`the issue file holds ${held}#${issue.number}`)),
            Unread: ({ detail }) => Effect.fail(failed(detail)),
          }),
        );
      }),
  });

/** A Container serves no revise mode: the pull request and its review are not read, so every read fails. */
export const revisionUnservedLayer: Layer.Layer<RevisionRead> = Layer.succeed(RevisionRead, {
  pull: () =>
    Effect.fail(new ReadFailed({ source: "revise", detail: "revise mode is not served here" })),
  review: () =>
    Effect.fail(new ReadFailed({ source: "revise", detail: "revise mode is not served here" })),
});

// ---- The workspace -------------------------------------------------------------------------------------------------

/** The flag the edit-loop command receives where the issue's author is untrusted: file tools alone, no shell. */
export const NO_SHELL_FLAG = "--no-shell";

/**
 * The variable that names the commands a trusted author's edit loop may run: a JSON list of exact commands, each the
 * check runner alone or with one check's name, as `fd local` allows under FD-AGT-116. The loop gives its shell no
 * other command and none where the variable is unset (FD-IFC-120).
 */
export const EDIT_LOOP_COMMANDS_ENV = "FD_EDIT_LOOP_COMMANDS";

/** The edit loop's timeout: 45 min. */
const EDIT_LOOP_TIMEOUT_MS = 2_700_000;
const GIT_TIMEOUT_MS = 120_000;

/** The artifact an untrusted author's change is kept in; nothing of it is proposed (FD-AGT-131). */
export const UNTRUSTED_CHANGE_ARTIFACT = "issue-pr.change.diff";

export interface CloudIssueWorkspaceConfig {
  readonly process?: ProcessRun;
  /** The checkout the device executor placed in the job sandbox, at `baseCommit`. */
  readonly checkout: string;
  readonly baseCommit: string;
  /** The staged write's workspace directory beside the editable checkout. */
  readonly stagingDir: string;
  /** A workspace directory beside the editable checkout for the check runner. */
  readonly scratchDir: string;
  /** The edit loop's command; an untrusted author's issue appends `NO_SHELL_FLAG`. */
  readonly editLoop: readonly [string, ...string[]];
  readonly editLoopTimeoutMs?: number;
  /** The runner's environment; the loop, the checks and git inherit only its allowlisted variables. */
  readonly env: NodeJS.ProcessEnv;
  readonly artifacts: ArtifactSink;
}

const nul = (out: string) => out.split("\0").filter((p) => p !== "");

/** The commands the loop's shell may run: the runner alone, and the runner with each check's name. */
export const editLoopCommands = (runner: string, checks: readonly string[]): readonly string[] => [
  runner,
  ...[...new Set(checks.map(checkName))].map((name) => `${runner} ${name}`),
];

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The check runner script: with no argument it runs each check in order and stops at the first failure, and with a
 * check's name it runs that one. The commands come from the base commit's package manifest, never the worktree's
 * (FD-AGT-100). The Container is the sandbox the checks run in.
 */
export const checkRunnerScript = (checkout: string, commands: readonly string[]): string =>
  [
    "#!/bin/sh",
    `cd ${shellQuote(checkout)} || exit 1`,
    'case "$1" in',
    '  "")',
    ...commands.map((c) => `    ${c} || exit $?`),
    "    ;;",
    ...commands.flatMap((c) => [`  ${shellQuote(checkName(c))})`, `    ${c}`, "    ;;"]),
    '  *) echo "unknown check: $1" >&2; exit 2 ;;',
    "esac",
    "",
  ].join("\n");

const storedBlobs = (stagingDir: string, manifest: Manifest) =>
  Effect.forEach(manifest.entries, (e) =>
    Effect.tryPromise({
      try: async (): Promise<StoredBlob> => {
        const bytes = await workspaceFiles(dirname(stagingDir)).read(
          join(stagingDir, "blobs", e.digest),
        );
        const text = bytes.includes(0) ? null : new TextDecoder().decode(bytes);
        return { path: e.path, digest: e.digest, size: bytes.length, text };
      },
      catch: (cause) => new StageFailed({ detail: `blob ${e.path}: ${String(cause)}` }),
    }),
  );

/**
 * `IssueWorkspaces` over the checkout of the job sandbox. The branch is a name in the staged write alone, so no local
 * branch exists; the edit loop is the image's coding-agent command, which an untrusted author's issue starts with
 * `NO_SHELL_FLAG`; the checks run in the Container, from the base commit's package manifest, only where the issue's
 * author is trusted; the staged write passes `stagedWriteGate` and, for a trusted author, is uploaded for the control
 * plane's `pr.propose`. An untrusted author's change is kept as the `issue-pr.change.diff` artifact and uploads no
 * staged write, so nothing of it is proposed (FD-AGT-110, FD-AGT-131). Revise mode is not served.
 */
export const cloudIssueWorkspacesLayer = (
  config: CloudIssueWorkspaceConfig,
): Layer.Layer<IssueWorkspaces> => {
  const env = sandboxEnv(config.env, { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" });
  const process = config.process ?? runProcess;
  const git = (args: readonly string[]) =>
    process("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: config.checkout,
      timeoutMs: GIT_TIMEOUT_MS,
      env,
    });
  const show = (path: string) =>
    Effect.map(git(["show", `${config.baseCommit}:${path}`]), (r) =>
      r.started && r.exitCode === 0 ? r.stdout : null,
    );
  return Layer.succeed(IssueWorkspaces, {
    open: (input) =>
      Effect.gen(function* () {
        if (input.revise !== undefined)
          return yield* new WorkspaceFailed({ detail: "revise mode is not served on a Container" });
        const base = input.base ?? "main";
        // The control plane's drain accepts a staged write only on a branch under `flare-dispatch/` (FD-AGT-133).
        const branch = `${BRANCH_PREFIX}${input.name}`;
        const manifestText = yield* show("package.json");
        const lock = (yield* show("pnpm-lock.yaml")) !== null;
        const checks = input.checks ? checkCommands(manifestText, lock, ["crates/"]) : [];
        const runner = join(config.scratchDir, "fd-check");
        if (input.checks)
          yield* Effect.tryPromise({
            try: async () => {
              const files = workspaceFiles(dirname(config.scratchDir));
              await files.directory(config.scratchDir);
              await files.write(runner, checkRunnerScript(config.checkout, checks), {
                mode: 0o755,
                exclusive: true,
              });
            },
            catch: (cause) => new WorkspaceFailed({ detail: `check runner: ${String(cause)}` }),
          });

        const workspace: IssueWorkspace = {
          dir: config.checkout,
          baseCommit: config.baseCommit,
          reused: false,
          mergeBase: config.baseCommit,
          keepsBranch: false,
          checkRunner: input.checks ? runner : "fd-check",
          edit: (prompt, options) =>
            Effect.map(
              process(
                config.editLoop[0],
                [...config.editLoop.slice(1), ...(options.shell ? [] : [NO_SHELL_FLAG])],
                {
                  cwd: config.checkout,
                  timeoutMs: config.editLoopTimeoutMs ?? EDIT_LOOP_TIMEOUT_MS,
                  stdin: prompt,
                  env:
                    options.shell && input.checks
                      ? {
                          ...env,
                          [EDIT_LOOP_COMMANDS_ENV]: JSON.stringify(
                            editLoopCommands(runner, checks),
                          ),
                        }
                      : env,
                },
              ),
              (r) => ({ started: r.started, exitCode: r.exitCode }),
            ),
          run: (command, timeoutMs) =>
            !input.checks
              ? Effect.fail(
                  new WorkspaceFailed({ detail: "no check runs for an untrusted author's issue" }),
                )
              : Effect.flatMap(
                  process("sh", ["-c", command], {
                    cwd: config.checkout,
                    timeoutMs: Math.min(timeoutMs, CHECK_TIMEOUT_MS),
                    env,
                  }),
                  (r) =>
                    r.started
                      ? Effect.succeed({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr })
                      : Effect.fail(new WorkspaceFailed({ detail: r.stderr.slice(0, 200) })),
                ),
          diff: (from = config.baseCommit) =>
            Effect.gen(function* () {
              // Untracked files enter the diff as intent-to-add; the staged write reads them in full.
              yield* git(["add", "-A", "--intent-to-add"]);
              return (yield* git(["diff", "--no-color", "--no-ext-diff", from, "--"])).stdout;
            }),
          changedPaths: (from = config.baseCommit) =>
            Effect.gen(function* () {
              const changed = yield* git(["diff", "--name-only", "-z", "--no-renames", from, "--"]);
              const untracked = yield* git(["ls-files", "--others", "--exclude-standard", "-z"]);
              return [...new Set([...nul(changed.stdout), ...nul(untracked.stdout)])].sort();
            }),
          readBase: show,
          read: (path) =>
            Effect.promise(() =>
              workspaceFiles(config.checkout)
                .read(path)
                .then(
                  (b) => b.toString("utf8"),
                  () => null,
                ),
            ),
          stage: (stageInput) =>
            Effect.gen(function* () {
              const { manifest } = yield* buildStagedWrite({
                process,
                checkout: config.checkout,
                baseCommit: config.baseCommit,
                stagingDir: config.stagingDir,
                branch,
                baseBranch: base,
                message: stageInput.message,
                pr: stageInput.pr,
              }).pipe(
                Effect.mapError((e) => new StageFailed({ detail: `${e.step}: ${e.detail}` })),
              );
              const writeback = AGENTIC_CATALOG["issue-pr"]?.declaration.writeback;
              if (writeback === undefined)
                return yield* new StageFailed({ detail: "issue-pr declares no writeback block" });
              const blobs = yield* storedBlobs(config.stagingDir, manifest);
              const baseTexts = new Map<string, string | null>();
              for (const e of manifest.entries) {
                const shown = yield* show(e.path);
                baseTexts.set(e.path, shown !== null && !shown.includes("\0") ? shown : null);
              }
              const verdict = stagedWriteGate(
                manifest,
                { ...writeback, branchPrefix: BRANCH_PREFIX },
                true,
                {
                  blobs,
                  baseText: (path) => baseTexts.get(path) ?? null,
                  issuedCredentials: [],
                  githubHost: "github.com",
                },
              );
              if (verdict._tag === "reject")
                return yield* new StageFailed({ detail: refusalReason(verdict.reasons) });
              if (stageInput.push)
                yield* uploadStagedWrite(config.stagingDir, manifest, config.artifacts).pipe(
                  Effect.mapError((e) => new StageFailed({ detail: `${e.step}: ${e.detail}` })),
                );
              else {
                const diff = yield* workspace.diff();
                yield* Effect.tryPromise({
                  try: () => {
                    const bytes = new TextEncoder().encode(diff);
                    return config.artifacts.put(UNTRUSTED_CHANGE_ARTIFACT, bytes, sha256Hex(bytes));
                  },
                  catch: (cause) => new StageFailed({ detail: `artifact: ${String(cause)}` }),
                });
              }
              return { manifest, head: config.baseCommit };
            }),
        };
        return workspace;
      }),
  });
};
