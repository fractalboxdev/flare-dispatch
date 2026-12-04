// The job sandbox's Layers for the recipe services: the shell, the checkout's files, the edit loop, the staged write,
// the artifact store, the intents and the model gateway, and the cloud executor's composition of them. They import Node
// APIs, so only the executor entry exports them.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { validArtifactName } from "@fractalboxdev/flare-dispatch-cache/artifact-names";
import { Intents } from "@fractalboxdev/mameko-run";
import { Effect, Layer, Match, Schema } from "effect";
import { pathInvalid } from "../staged-write/gate.ts";
import {
  buildStagedWrite,
  sha256Hex,
  uploadStagedWrite,
  type ArtifactSink,
} from "../staged-write/build.ts";
import { ExecutionsRead } from "./ci-triage-pr.ts";
import { reviewPathInvalid } from "./pr-review.ts";
import { executionsApiReadLayer } from "./executions-read.ts";
import { ReadFailed } from "./spec-drift-pr.ts";
import { githubIssuesReadLayer, IssuesRead } from "./triage-issues.ts";
import { githubPullRequestsReadLayer, PullRequestsRead } from "./triage-prs.ts";
import {
  cloudIssueWorkspacesLayer,
  githubIssueReadLayer,
  revisionUnservedLayer,
} from "./cloud-issue-pr.ts";
import { IssueRead, IssueWorkspaces, RevisionRead } from "./issue-pr.ts";
import {
  ArtifactFailed,
  Artifacts,
  Checkout,
  EditLoop,
  ExecutionIdentity,
  modelGatewayClientLayer,
  type EditLoopResult,
  ModelClient,
  RecipeIntents,
  ReviewLintFailed,
  Shell,
  StagedWrites,
  StageFailed,
  SuppressionLedger,
  type CommandResult,
} from "./services.ts";

const OUTPUT_CAP = 8 * 1024 * 1024;

/** How long a timed-out process group has to close its pipes after the kill before the result stands without them. */
const GROUP_KILL_GRACE_MS = 5000;

/** What a finished process answers. `started` is false when the executable could not start. */
export type ProcessResult = CommandResult & {
  readonly started: boolean;
  readonly failure?: "timeout" | "sandbox-lost" | "output-limit";
};

/**
 * Starts a process and answers its result. A spawn that throws, such as an argument list past the system's limit
 * (`E2BIG`), answers `started: false` with the error's message, as an executable that is missing does.
 */
export const runProcess = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly stdin?: string;
    readonly env?: NodeJS.ProcessEnv;
    /**
     * Runs the command in its own process group and ends the whole group on the timeout, on interruption and after the
     * command exits, so nothing the command started outlives it or keeps writing to the checkout.
     */
    readonly group?: boolean;
  },
): Effect.Effect<ProcessResult> =>
  Effect.callback<ProcessResult>((resume) => {
    let stdout = "";
    let stderr = "";
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: options.group === true,
      });
    } catch (e) {
      resume(Effect.succeed({ started: false, exitCode: null, stdout, stderr: String(e) }));
      return;
    }
    const kill = () => {
      if (options.group === true && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // The group is already gone.
        }
      }
      child.kill("SIGKILL");
    };
    let settled = false;
    const finish = (result: ProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resume(Effect.succeed(result));
    };
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      kill();
      // A process that escaped the group and holds the pipes open must not hold the run: the result follows the kill.
      if (options.group === true)
        grace = setTimeout(
          () => finish({ started: true, exitCode: null, stdout, stderr }),
          GROUP_KILL_GRACE_MS,
        );
    }, options.timeoutMs);
    child.stdout.on("data", (c: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < OUTPUT_CAP) stderr += c.toString("utf8");
    });
    child.on("error", (e) => {
      finish({ started: false, exitCode: null, stdout, stderr: e.message });
    });
    child.on("close", (code) => {
      // A null code here means a signal ended a process that started, such as the timeout's SIGKILL.
      if (options.group === true) kill();
      finish({ started: true, exitCode: code, stdout, stderr });
    });
    // A started command can close stdin before consuming the prompt (or exit while it is being written).
    // Its close/exit status still owns the result; a late pipe error must not escape into the executor process.
    child.stdin.on("error", () => {});
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();
    return Effect.sync(() => {
      clearTimeout(timer);
      clearTimeout(grace);
      kill();
    });
  });

/** The variables a sandboxed process inherits from the runner; every other variable stays with the runner. */
const SANDBOX_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "TZ",
  "USER",
] as const;

/**
 * The environment of a command the run starts in the job sandbox: the allowlisted variables of `base` plus `extra`.
 * The runner's own variables, a per-lease credential among them, never reach the command (FD-AGT-010).
 */
export const sandboxEnv = (
  base: NodeJS.ProcessEnv,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SANDBOX_ENV_KEYS) if (base[key] !== undefined) env[key] = base[key];
  return { ...env, ...extra };
};

const commandResult = ({ exitCode, stdout, stderr }: CommandResult): CommandResult => ({
  exitCode,
  stdout,
  stderr,
});

const shellRun =
  (
    checkout: string,
    env?: NodeJS.ProcessEnv,
    process: ProcessRun = runProcess,
  ): Shell["Service"]["run"] =>
  (command, options) =>
    Effect.map(
      process("sh", ["-c", command], {
        cwd: options?.cwd ?? checkout,
        timeoutMs: options?.timeoutMs ?? 600_000,
        env: env ?? globalThis.process.env,
      }),
      commandResult,
    );

/**
 * `Shell` in the checkout through `sh -c`, 10 min per command unless the call names another timeout. A command
 * inherits the runner's environment unless `env` is given.
 */
export const shellLayer = (checkout: string, env?: NodeJS.ProcessEnv): Layer.Layer<Shell> =>
  Layer.succeed(Shell, { run: shellRun(checkout, env) });

/** The review lint's installed linter: oxlint's launcher, which Node runs, and the configuration file it runs with. */
export interface ReviewLintTool {
  /** oxlint's `bin/oxlint`. */
  readonly executable: string;
  /** The configuration the executor ships; the checkout's own configuration files are never read. */
  readonly config: string;
}

/**
 * The review lint this package installs: the oxlint its manifest pins at an exact version, which the lockfile
 * resolves with its integrity, and `review-lint.json` beside this module. Local mode lints with it, and the gate image
 * installs the same package and configuration (FD-AGT-111).
 */
export const installedReviewLint = (): ReviewLintTool => ({
  executable: join(
    dirname(createRequire(import.meta.url).resolve("oxlint/package.json")),
    "bin",
    "oxlint",
  ),
  config: join(dirname(fileURLToPath(import.meta.url)), "review-lint.json"),
});

/** The variables the review lint inherits: the locale and the temporary directories. */
const REVIEW_LINT_ENV_KEYS = ["LANG", "LC_ALL", "SystemRoot", "WINDIR", "TMPDIR", "TMP", "TEMP"];

/** The bytes of paths one review lint passes, well under the system's limit on one process's arguments. */
export const REVIEW_LINT_ARGV_BYTES = 64 * 1024;

/** One review lint's time limit. */
export const REVIEW_LINT_TIMEOUT_MS = 120_000;

/** The line oxlint's `unix` format ends its findings with. */
const PROBLEM_SUMMARY = /^\d+ problems?$/;

/** How an executor starts a process: never failing, with a process that could not start answering `started: false`. */
export type ProcessRun = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly env: NodeJS.ProcessEnv;
    readonly stdin?: string;
    readonly group?: boolean;
  },
) => Effect.Effect<ProcessResult>;

/**
 * The `paths` the review lint may read, in order: each a checkout-relative path that `reviewPathInvalid` accepts,
 * naming a regular file in the checkout that is no symbolic link and lies under no symbolic
 * link, until the paths reach `REVIEW_LINT_ARGV_BYTES`. A path the pull request controls therefore never reaches a
 * file outside the checkout or an argument list past the system's limit.
 */
const checkoutFiles = (checkout: string, paths: readonly string[]) =>
  Effect.promise(async () => {
    const root = await realpath(checkout).catch(() => null);
    if (root === null) return [];
    const kept: string[] = [];
    let bytes = 0;
    for (const path of paths) {
      if (reviewPathInvalid(path)) continue;
      const file = join(root, path);
      const stat = await lstat(file).catch(() => null);
      if (stat === null || !stat.isFile()) continue;
      if ((await realpath(file).catch(() => null)) !== file) continue;
      const size = Buffer.byteLength(path) + 1;
      if (bytes + size > REVIEW_LINT_ARGV_BYTES) break;
      bytes += size;
      kept.push(path);
    }
    return kept;
  });

const outputTail = (r: ProcessResult) =>
  (r.stderr.trim() === "" ? r.stdout : r.stderr).trim().slice(-500);

/**
 * The review lint over checkout-relative `paths`, as local mode and the cloud executor run it (FD-AGT-111). Node runs
 * `tool.executable` with `tool.config` alone: `--config` replaces the checkout's root configuration file and
 * `--disable-nested-config` its nested ones, so no configuration file in the checkout is read and none of its
 * `jsPlugins` loads, and `--no-ignore` keeps the checkout's ignore files from hiding a changed path. The process
 * inherits only the locale and temporary-directory variables of `base`, so no `NODE_OPTIONS` or `PATH` of the runner
 * reaches it, and reads only the files `checkoutFiles` keeps.
 *
 * It answers the findings, one per line, and `""` when no path is kept or nothing is found. A lint that does not start,
 * that a signal or `REVIEW_LINT_TIMEOUT_MS` ends, or that exits without oxlint's findings summary fails with
 * `ReviewLintFailed`, never an empty answer.
 */
export const reviewLint =
  (tool: ReviewLintTool, checkout: string, base: NodeJS.ProcessEnv, run: ProcessRun) =>
  (paths: readonly string[]): Effect.Effect<string, ReviewLintFailed> =>
    Effect.gen(function* () {
      const files = yield* checkoutFiles(checkout, paths);
      if (files.length < paths.length)
        yield* Effect.logInfo("review lint: skipped paths outside the checkout's regular files", {
          skipped: paths.length - files.length,
        });
      if (files.length === 0) return "";
      const env: NodeJS.ProcessEnv = {};
      for (const key of REVIEW_LINT_ENV_KEYS) if (base[key] !== undefined) env[key] = base[key];
      const result = yield* run(
        process.execPath,
        [
          tool.executable,
          "--config",
          tool.config,
          "--disable-nested-config",
          "--no-ignore",
          "--format=unix",
          "--",
          ...files,
        ],
        { cwd: checkout, timeoutMs: REVIEW_LINT_TIMEOUT_MS, env },
      );
      const lines = result.stdout.trimEnd().split("\n");
      const summarized = PROBLEM_SUMMARY.test(lines.at(-1)?.trim() ?? "");
      if (!result.started)
        return yield* new ReviewLintFailed({
          reason: "the linter did not start",
          detail: outputTail(result),
        });
      if (result.exitCode === null)
        return yield* new ReviewLintFailed({
          reason: `the linter was stopped, by its ${REVIEW_LINT_TIMEOUT_MS / 1000} s limit or a signal`,
          detail: outputTail(result),
        });
      if (result.exitCode === 0 && result.stdout.trim() === "") return "";
      if ((result.exitCode !== 0 && result.exitCode !== 1) || !summarized)
        return yield* new ReviewLintFailed({
          reason: `the linter exited ${result.exitCode} without reporting findings`,
          detail: outputTail(result),
        });
      return lines
        .slice(0, -1)
        .filter((line) => line.trim() !== "")
        .join("\n");
    });

const walk = async (root: string, dir: string): Promise<string[]> => {
  const out: string[] = [];
  for (const entry of await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await walk(root, path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
};

/** `Checkout` over the checkout directory; a write to a malformed path or outside the checkout is refused. */
export const checkoutLayer = (checkout: string): Layer.Layer<Checkout> =>
  Layer.succeed(Checkout, {
    read: (path) => Effect.promise(() => readFile(join(checkout, path), "utf8").catch(() => null)),
    list: (dir) => Effect.promise(async () => (await walk(checkout, dir)).sort()),
    write: (path, text) =>
      pathInvalid(path) || relative(checkout, join(checkout, path)).startsWith("..")
        ? Effect.fail(new StageFailed({ detail: `path ${path} is not a checkout path` }))
        : Effect.tryPromise({
            try: async () => {
              await mkdir(dirname(join(checkout, path)), { recursive: true });
              await writeFile(join(checkout, path), text);
            },
            catch: (cause) => new StageFailed({ detail: String(cause) }),
          }),
  });

/**
 * `EditLoop` as the configured coding-agent command, with the prompt on its stdin. The sandbox's egress profile and
 * its proxy, not this Layer, decide what the command can reach (FD-AGT-010). The command inherits the runner's
 * environment unless `env` is given.
 */
export const editLoopLayer = (
  checkout: string,
  command: readonly [string, ...string[]],
  timeoutMs = 1_800_000,
  env?: NodeJS.ProcessEnv,
  process: ProcessRun = runProcess,
) =>
  Layer.succeed(EditLoop, {
    run: (prompt) =>
      Effect.map(
        process(command[0], command.slice(1), {
          cwd: checkout,
          timeoutMs,
          stdin: prompt,
          group: true,
          env: env ?? globalThis.process.env,
        }),
        (r): EditLoopResult => ({ started: r.started, exitCode: r.exitCode }),
      ),
  });

/**
 * `StagedWrites` over `buildStagedWrite` against the base commit, written under the staging directory, then uploaded
 * to the execution's artifact store, so the manifest a run returns names only blobs the control plane can read back
 * (FD-AGT-013).
 */
export const stagedWritesLayer = (
  checkout: string,
  baseCommit: string,
  stagingDir: string,
  artifacts: ArtifactSink,
  process?: ProcessRun,
): Layer.Layer<StagedWrites> =>
  Layer.succeed(StagedWrites, {
    stage: (input) =>
      Effect.gen(function* () {
        const { manifest } = yield* buildStagedWrite({
          checkout,
          baseCommit,
          stagingDir,
          ...input,
          ...(process === undefined ? {} : { process }),
        });
        yield* uploadStagedWrite(stagingDir, manifest, artifacts);
        return manifest;
      }).pipe(Effect.mapError((e) => new StageFailed({ detail: `${e.step}: ${e.detail}` }))),
  });

/**
 * `Artifacts` over the execution's artifact store: each `dashboard` artifact whose name is one artifact-name segment
 * (FD-CACHE-070) goes byte for byte, with its SHA-256 digest, under the lease's artifact prefix through `sink`, and `put` answers nothing a run could publish. The store's
 * only reader is the dashboard's authenticated artifact route (FD-AGT-059).
 */
export const artifactsLayer = (sink: ArtifactSink): Layer.Layer<Artifacts> =>
  Layer.succeed(Artifacts, {
    put: (name, bytes, _access) =>
      validArtifactName(name)
        ? Effect.tryPromise({
            try: () => sink.put(name, bytes, sha256Hex(bytes)),
            catch: (cause) => new ArtifactFailed({ detail: `${name}: ${String(cause)}` }),
          })
        : Effect.fail(new ArtifactFailed({ detail: `${name} is not an artifact name` })),
  });

const refused = (step: string, kind: string, detail: string) =>
  Effect.logWarning("intent refused; the runner fails the run", { step, kind, detail });

/**
 * `RecipeIntents` over the runner's `Intents`, each keyed `run:<step>:<index>`. An emission mameko refuses
 * (`DuplicateIntentKey`, `IntentLimitExceeded`) fails the whole run in the runner with `infra: <tag>` and sends none of
 * its intents (MAMEKO-RUN-077, MAMEKO-RUN-078), so here it is logged.
 */
export const runnerIntentsLayer: Layer.Layer<RecipeIntents, never, Intents> = Layer.effect(
  RecipeIntents,
  Effect.gen(function* () {
    const intents = yield* Intents;
    return {
      append: (step, kind, payload) =>
        intents.emit(`run:${step}`, { kind, payload }).pipe(
          Effect.catchTags({
            DuplicateIntentKey: (e) => refused(step, kind, `duplicate key ${e.intentKey}`),
            IntentLimitExceeded: (e) => refused(step, kind, `limit ${e.limit}`),
          }),
        ),
    };
  }),
);

/** What the cloud executor knows of one execution's job sandbox. */
export interface CloudAgenticConfig {
  /** The executor's supervised job launcher; local mode uses this host's processes. */
  readonly process?: ProcessRun;
  /** The execution the job sandbox serves, as the lease names it. */
  readonly executionId: string;
  /** The checkout the workspace holds, at `baseCommit`. */
  readonly checkout: string;
  readonly baseCommit: string;
  /** The staged write's directory, outside the checkout's tracked files. */
  readonly stagingDir: string;
  /** The coding-agent command of the edit loop. */
  readonly editLoop: readonly [string, ...string[]];
  /** The image's review lint, which `pr-review` grounds its review in (FD-AGT-111). */
  readonly reviewLint: ReviewLintTool;
  /** The edit loop's timeout; 30 min when absent. */
  readonly editLoopTimeoutMs?: number;
  /** The model route's URL; the egress proxy attaches the per-lease token to a request to it (FD-AGT-010). */
  readonly modelGatewayUrl: string;
  /** The control plane's origin, whose executions and log routes `ExecutionsRead` reads through the egress proxy. */
  readonly controlPlaneUrl: string;
  /** The job's `fetch`, whose requests leave through the egress proxy. */
  readonly fetch: typeof globalThis.fetch;
  /** The execution's artifact store under the lease's artifact prefix. */
  readonly artifacts: ArtifactSink;
  /** The runner's environment; a sandboxed command inherits only its allowlisted variables. */
  readonly env: NodeJS.ProcessEnv;
  /** Credentials the runner holds, such as a clone token; a model request carrying one is refused (FD-AGT-011). */
  readonly credentials: readonly string[];
  /** The suppression ledger's read; the job holds no binding of the control plane's database (FD-AGT-043). */
  readonly suppressionLedger: Layer.Layer<SuppressionLedger>;
  /** `IssuesRead` in place of GitHub's issue list, such as `issuesFileReadLayer` over a setup-phase read. */
  readonly issuesRead?: Layer.Layer<IssuesRead>;
  /** `IssueRead` in place of GitHub's issue route, such as `issueFileReadLayer` over a setup-phase read. */
  readonly issueRead?: Layer.Layer<IssueRead>;
  /** A directory outside the checkout for `issue-pr`'s check runner; the staging directory when absent. */
  readonly scratchDir?: string;
}

export type CloudAgenticServices =
  | ModelClient
  | Shell
  | Checkout
  | EditLoop
  | StagedWrites
  | Artifacts
  | RecipeIntents
  | ExecutionsRead
  | IssuesRead
  | PullRequestsRead
  | SuppressionLedger
  | ExecutionIdentity
  | IssueRead
  | IssueWorkspaces
  | RevisionRead;

/**
 * The agentic recipes' services on the cloud executor. The model client sends no credential and reaches the model
 * route through the egress proxy, which alone holds the per-lease token; the shell and the edit loop start with the
 * sandbox environment, so no runner variable reaches them (FD-AGT-010). The shell's review lint is `config.reviewLint`,
 * run as local mode runs it, so nothing in the checkout chooses what lints a diff (FD-AGT-111). Artifacts go to the
 * execution's artifact store (FD-AGT-059). `ExecutionsRead` reads the control plane's executions and log routes, so the job holds no binding of the
 * executions table or the log store (FD-AGT-071). `IssuesRead` is `config.issuesRead` where set, else GitHub's issue
 * list through the egress proxy, and `PullRequestsRead` reads GitHub's open pull requests through it. The suppression ledger is the read the runner entry supplies.
 * `ExecutionIdentity` names the execution the lease serves.
 */
export const cloudAgenticLayers = (
  config: CloudAgenticConfig,
): Layer.Layer<CloudAgenticServices, never, Intents> => {
  const env = sandboxEnv(config.env, { FD_MODEL_GATEWAY_URL: config.modelGatewayUrl });
  const process = config.process ?? runProcess;
  return Layer.mergeAll(
    modelGatewayClientLayer({
      url: config.modelGatewayUrl,
      fetch: config.fetch,
      forbidden: config.credentials,
    }),
    Layer.succeed(Shell, {
      run: shellRun(config.checkout, env, process),
      lint: reviewLint(config.reviewLint, config.checkout, config.env, process),
    }),
    checkoutLayer(config.checkout),
    editLoopLayer(config.checkout, config.editLoop, config.editLoopTimeoutMs, env, process),
    stagedWritesLayer(
      config.checkout,
      config.baseCommit,
      config.stagingDir,
      config.artifacts,
      process,
    ),
    artifactsLayer(config.artifacts),
    runnerIntentsLayer,
    executionsApiReadLayer({ baseUrl: config.controlPlaneUrl, fetch: config.fetch }),
    config.issuesRead ??
      githubIssuesReadLayer({
        apiBase: "https://api.github.com",
        fetch: config.fetch,
      }),
    githubPullRequestsReadLayer({
      apiBase: "https://api.github.com",
      fetch: config.fetch,
    }),
    config.suppressionLedger,
    Layer.succeed(ExecutionIdentity, { executionId: config.executionId }),
    config.issueRead ?? githubIssueReadLayer(config.fetch),
    revisionUnservedLayer,
    cloudIssueWorkspacesLayer({
      checkout: config.checkout,
      baseCommit: config.baseCommit,
      stagingDir: config.stagingDir,
      scratchDir: config.scratchDir ?? config.stagingDir,
      editLoop: config.editLoop,
      ...(config.editLoopTimeoutMs === undefined
        ? {}
        : { editLoopTimeoutMs: config.editLoopTimeoutMs }),
      env: config.env,
      artifacts: config.artifacts,
      process,
    }),
  );
};

// ---- `triage-issues`' setup-phase read ----------------------------------------------------------------------------

const IssueRecord = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  author: Schema.String,
  authorAssociation: Schema.String,
  labels: Schema.Array(Schema.String),
  stateReason: Schema.NullOr(Schema.String),
});

/** The issues file: the repository's open issues, or the read's failure, as the setup phase read them. */
const IssuesFile = Schema.Union([
  Schema.TaggedStruct("Read", { repository: Schema.String, issues: Schema.Array(IssueRecord) }),
  Schema.TaggedStruct("Unread", { repository: Schema.String, detail: Schema.String }),
]);
type IssuesFile = typeof IssuesFile.Type;
const decodeIssuesFile = Schema.decodeUnknownEffect(Schema.fromJsonString(IssuesFile));

/** The issues file could not be written to the workspace. */
export class IssuesFileUnwritable extends Schema.TaggedError<IssuesFileUnwritable>()(
  "IssuesFileUnwritable",
  { detail: Schema.String },
) {}

/**
 * Reads the repository's open issues through GitHub's issue list while the setup grants hold, and writes them, or the
 * read's failure, to `file`. `triage-issues` declares private data and untrusted input, so its agent phase reaches no
 * host but the model gateway (FD-AGT-005); its `IssuesRead` there is `issuesFileReadLayer` over this file.
 */
export const prefetchIssues = (
  repository: string,
  file: string,
  fetch: typeof globalThis.fetch,
): Effect.Effect<void, IssuesFileUnwritable> =>
  Effect.gen(function* () {
    const record = yield* IssuesRead.use((r) => r.openIssues(repository)).pipe(
      Effect.provide(githubIssuesReadLayer({ apiBase: "https://api.github.com", fetch })),
      Effect.match({
        onSuccess: (issues): IssuesFile => ({ _tag: "Read", repository, issues }),
        onFailure: (e): IssuesFile => ({ _tag: "Unread", repository, detail: e.detail }),
      }),
    );
    yield* Effect.tryPromise({
      try: () => writeFile(file, JSON.stringify(record), { mode: 0o600 }),
      catch: (cause) => new IssuesFileUnwritable({ detail: String(cause) }),
    });
  });

/**
 * `IssuesRead` over the issues file `prefetchIssues` wrote: the issues it holds for the repository it names. A setup
 * read that failed, a file for another repository and a file that is missing or does not decode each fail the read,
 * never an empty list.
 */
export const issuesFileReadLayer = (file: string): Layer.Layer<IssuesRead> =>
  Layer.succeed(IssuesRead, {
    openIssues: (repository) =>
      Effect.gen(function* () {
        const failed = (detail: string) => new ReadFailed({ source: "issues", detail });
        const text = yield* Effect.tryPromise({
          try: () => readFile(file, "utf8"),
          catch: (cause) => failed(String(cause).slice(0, 200)),
        });
        const record = yield* decodeIssuesFile(text).pipe(
          Effect.mapError(() => failed("the issues file does not decode")),
        );
        if (record.repository !== repository)
          return yield* failed(`the issues file holds ${record.repository}, not ${repository}`);
        return yield* Match.value(record).pipe(
          Match.tagsExhaustive({
            Read: ({ issues }) => Effect.succeed(issues),
            Unread: ({ detail }) => Effect.fail(failed(detail)),
          }),
        );
      }),
  });
