// `fd local run <recipe> --repo <owner/name> [--input <json>] [--apply]` and `fd local apply <execution id>`
// (specs/interfaces.md § `fd local`). Exit codes follow the `fd` exit-code table (FD-IFC-065).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BRANCH_LOCAL } from "@fractalboxdev/flare-dispatch-agentic";
import { RunResult } from "@fractalboxdev/mameko-run";
import { Cause, Effect, Exit, Schema } from "effect";
import {
  applyWrites,
  BranchLocal,
  planWrites,
  previewWrites,
  type ApplyFailed,
} from "./applier.ts";
import { githubApiLayer, resolveToken, type GithubApi, type GithubFailed } from "./github.ts";
import { LocalIntent } from "./intents.ts";
import { LocalProcessLive, type LocalProcess } from "./process.ts";
import {
  isLocalRecipe,
  LOCAL_RECIPES,
  runLocal,
  stateDirOf,
  UsageError,
  type LocalExecution,
} from "./runner.ts";
import type { EditLoopKind } from "./workspace.ts";

/** The `fd` exit-code table (FD-IFC-065). */
export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  cancelled: 3,
  skipped: 4,
  noVerdict: 5,
} as const;

export const USAGE = `usage:
  fd local run <recipe> --repo <owner/name> [--input <json>] [--apply] [--json]
               [--context <dir>] [--checkout <dir>] [--edit-loop claude|codex] [--state-dir <dir>]
               [--allow-untrusted-author] [--claude-api-key-helper <command>]
               [--check-image <image>] [--unsandboxed-checks]
  fd local apply <execution id> [--json] [--state-dir <dir>]

recipes: ${LOCAL_RECIPES.join(", ")}
env: GH_TOKEN (else \`gh auth token\`), ANTHROPIC_API_KEY (else \`claude -p\`), FD_CONTEXTFUL_DIR, FD_CHECKOUT,
     FD_STATE_DIR, FD_EDIT_LOOP, FD_CLAUDE_API_KEY_HELPER, FD_CHECK_IMAGE, FD_MODEL_TRANSFORM, FD_MODEL_JUDGMENT`;

export interface ParsedRun {
  readonly _tag: "run";
  readonly recipe: string;
  readonly repo: { readonly owner: string; readonly name: string };
  readonly input: Readonly<Record<string, unknown>>;
  readonly apply: boolean;
  readonly json: boolean;
  readonly contextDir: string | undefined;
  readonly checkout: string | undefined;
  readonly editLoop: EditLoopKind;
  /** `--claude-api-key-helper`, else `FD_CLAUDE_API_KEY_HELPER`: the edit loop's only setting (FD-AGT-116). */
  readonly claudeApiKeyHelper: string | undefined;
  /** `--unsandboxed-checks`: a trusted author's checks run outside the check sandbox (FD-IFC-118). */
  readonly unsandboxedChecks: boolean;
  /** `--check-image`, else `FD_CHECK_IMAGE`: the image a check runs in on macOS (FD-IFC-118). */
  readonly checkImage: string | undefined;
  readonly stateDir: string;
}

export interface ParsedApply {
  readonly _tag: "apply";
  readonly executionId: string;
  readonly json: boolean;
  readonly stateDir: string;
}

/** The command line as a run or an apply, or the usage error it is. */
export const parseCommand = (
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): ParsedRun | ParsedApply | { readonly _tag: "usage"; readonly detail: string } => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        input: { type: "string" },
        apply: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        context: { type: "string" },
        checkout: { type: "string" },
        "edit-loop": { type: "string" },
        "state-dir": { type: "string" },
        "allow-untrusted-author": { type: "boolean", default: false },
        "claude-api-key-helper": { type: "string" },
        "unsandboxed-checks": { type: "boolean", default: false },
        "check-image": { type: "string" },
      },
    });
  } catch (e) {
    return { _tag: "usage", detail: e instanceof Error ? e.message : String(e) };
  }
  const { values, positionals } = parsed;
  const stateDir = values["state-dir"] ?? stateDirOf(env);
  const [command, target] = positionals;
  if (command === "apply") {
    if (target === undefined) return { _tag: "usage", detail: "apply takes an execution id" };
    return { _tag: "apply", executionId: target, json: values.json ?? false, stateDir };
  }
  if (command !== "run") return { _tag: "usage", detail: `unknown command ${command ?? "(none)"}` };
  if (target === undefined || !isLocalRecipe(target))
    return { _tag: "usage", detail: `run takes one of: ${LOCAL_RECIPES.join(", ")}` };
  const repo = /^([\w.-]+)\/([\w.-]+)$/.exec(values.repo ?? "");
  if (repo === null) return { _tag: "usage", detail: "--repo takes <owner>/<name>" };
  let input: Record<string, unknown> = {};
  if (values.input !== undefined) {
    try {
      const v: unknown = JSON.parse(values.input);
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
      input = v as Record<string, unknown>;
    } catch {
      return { _tag: "usage", detail: "--input takes a JSON object" };
    }
    if (Object.hasOwn(input, "allowUntrustedAuthor"))
      return { _tag: "usage", detail: "allow an untrusted author with --allow-untrusted-author" };
  }
  // Only the operator's flag lets an issue from an untrusted author drive the edit loop (FD-AGT-098).
  if (values["allow-untrusted-author"] === true) input = { ...input, allowUntrustedAuthor: true };
  const editLoop = values["edit-loop"] ?? env["FD_EDIT_LOOP"] ?? "claude";
  if (editLoop !== "claude" && editLoop !== "codex")
    return { _tag: "usage", detail: "--edit-loop takes claude or codex" };
  return {
    _tag: "run",
    recipe: target,
    repo: { owner: repo[1] as string, name: repo[2] as string },
    input,
    apply: values.apply ?? false,
    json: values.json ?? false,
    contextDir: values.context ?? env["FD_CONTEXTFUL_DIR"],
    checkout: values.checkout ?? env["FD_CHECKOUT"],
    editLoop,
    claudeApiKeyHelper: values["claude-api-key-helper"] ?? env["FD_CLAUDE_API_KEY_HELPER"],
    unsandboxedChecks: values["unsandboxed-checks"] ?? false,
    checkImage: values["check-image"] ?? env["FD_CHECK_IMAGE"],
    stateDir,
  };
};

/** The exit code of a verdict (FD-IFC-065). */
export const exitOf = (result: LocalExecution["result"]) =>
  result._tag === "success"
    ? EXIT.ok
    : result._tag === "failure"
      ? EXIT.failure
      : result._tag === "cancelled"
        ? EXIT.cancelled
        : EXIT.skipped;

const verdictText = (r: LocalExecution["result"]) =>
  r._tag === "success"
    ? "success"
    : r._tag === "failure"
      ? `failure (${r.reason})`
      : r._tag === "cancelled"
        ? `cancelled (${r.cause})`
        : `skipped (${r.detail})`;

const shellWord = (text: string) =>
  /^[A-Za-z0-9_./:@%+=-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * For each branch an untrusted author's change kept local, where it is and the commands that review and push it; the
 * applier pushes none of them (FD-IFC-115).
 */
export const keptBranchLines = (intents: readonly LocalIntent[]): readonly string[] =>
  intents.flatMap((intent) => {
    if (intent.kind !== BRANCH_LOCAL) return [];
    const decoded = Schema.decodeUnknownOption(BranchLocal)(intent.payload);
    if (decoded._tag === "None") return [];
    const k = decoded.value;
    const [worktree, branch, base] = [
      shellWord(k.worktree),
      shellWord(k.branch),
      shellWord(k.base),
    ];
    const git = `git -C ${worktree}`;
    const push = `${git} push origin ${branch}`;
    return [
      `kept local, not pushed: ${branch} at ${k.head.slice(0, 7)} in ${worktree}; the issue's author is untrusted, so no check ran`,
      `  review: ${git} log -p ${k.from}..${branch}`,
      k.pull === undefined
        ? `  push:   ${push}, then open a draft pull request from ${branch} into ${base}`
        : `  push:   ${push}, which updates #${k.pull}`,
    ];
  });

/** The human report of one execution: its verdict, each intent, each branch kept local and each write the plan holds. */
export const report = (
  execution: Pick<
    LocalExecution,
    "executionId" | "recipe" | "repository" | "dir" | "result" | "intents"
  >,
  writes: readonly { readonly write: string; readonly outcome: string }[],
  applied: boolean,
) => {
  const kept = keptBranchLines(execution.intents);
  return [
    `${execution.recipe} on ${execution.repository}: ${verdictText(execution.result)}`,
    `execution ${execution.executionId}, journal and intents in ${execution.dir}`,
    "",
    `intents (${execution.intents.length}):`,
    ...execution.intents.map((i) => `  ${i.key} ${i.kind} ${JSON.stringify(i.payload)}`),
    ...(kept.length === 0 ? [] : ["", ...kept]),
    "",
    applied
      ? `writes (${writes.length}), applied:`
      : `writes (${writes.length}), not applied; rerun with --apply or run \`fd local apply ${execution.executionId}\`:`,
    ...writes.map((w) => `  ${w.write}${w.outcome === "" ? "" : `: ${w.outcome}`}`),
  ].join("\n");
};

const ExecutionFile = Schema.Struct({
  executionId: Schema.String,
  recipe: Schema.String,
  repository: Schema.String,
  input: Schema.optionalKey(Schema.Unknown),
  result: RunResult,
});

/** The stored execution `fd local apply` applies: its record and its intents, as the run wrote them. */
const storedExecution = (stateDir: string, executionId: string) =>
  Effect.gen(function* () {
    if (!/^local-[a-z-]+-[0-9TZ]+-[0-9a-f]{8}$/.test(executionId))
      return yield* new UsageError({ detail: `${executionId} is not a local execution id` });
    const dir = join(stateDir, "executions", executionId);
    const read = (name: string) =>
      Effect.tryPromise({
        try: () => readFile(join(dir, name), "utf8"),
        catch: () => new UsageError({ detail: `no ${name} for ${executionId} under ${stateDir}` }),
      });
    const unreadable = (name: string) => () =>
      new UsageError({ detail: `the ${name} of ${executionId} does not decode` });
    const record = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExecutionFile))(
      yield* read("execution.json"),
    ).pipe(Effect.mapError(unreadable("execution.json")));
    const intents = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Array(LocalIntent)),
    )(yield* read("intents.json")).pipe(Effect.mapError(unreadable("intents.json")));
    return { ...record, dir, intents, input: record.input };
  });

const out = (text: string) => Effect.sync(() => void process.stdout.write(`${text}\n`));
const err = (text: string) => Effect.sync(() => void process.stderr.write(`${text}\n`));

/** One command, answering its exit code. */
export const command = (argv: readonly string[], env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const parsed = parseCommand(argv, env);
    if (parsed._tag === "usage") {
      yield* err(`${parsed.detail}\n\n${USAGE}`);
      return EXIT.usage;
    }
    const execution =
      parsed._tag === "run"
        ? yield* runLocal({
            recipe: parsed.recipe as LocalExecution["recipe"],
            repo: parsed.repo,
            input: parsed.input,
            stateDir: parsed.stateDir,
            contextDir: parsed.contextDir,
            checkout: parsed.checkout,
            editLoop: parsed.editLoop,
            claudeApiKeyHelper: parsed.claudeApiKeyHelper,
            unsandboxedChecks: parsed.unsandboxedChecks,
            checkImage: parsed.checkImage,
            env,
            fetch: globalThis.fetch,
          })
        : yield* storedExecution(parsed.stateDir, parsed.executionId);
    const writes = yield* planWrites(
      execution.recipe,
      execution.repository,
      execution.intents,
      execution.input,
    );
    const apply = parsed._tag === "apply" || parsed.apply;
    if (apply && execution.result._tag !== "success" && writes.length > 0) {
      yield* err(`not applying: the verdict is ${verdictText(execution.result)}`);
      return EXIT.failure;
    }
    // Without `--apply`, each write is previewed with reads alone: what it would update or create.
    const writing: Effect.Effect<
      readonly { readonly write: string; readonly outcome: string }[],
      ApplyFailed | GithubFailed,
      GithubApi | LocalProcess
    > = apply ? applyWrites(writes, env) : previewWrites(writes);
    const outcomes = yield* Effect.flatMap(resolveToken(env), (token) =>
      writing.pipe(Effect.provide(githubApiLayer({ token, fetch: globalThis.fetch }))),
    );
    yield* out(
      parsed.json
        ? JSON.stringify({
            executionId: execution.executionId,
            recipe: execution.recipe,
            repository: execution.repository,
            result: execution.result,
            intents: execution.intents,
            writes: outcomes,
            applied: apply,
          })
        : report(execution as LocalExecution, outcomes, apply),
    );
    // A run and an apply both exit with the verdict's code, so a failed execution never exits 0 (FD-IFC-065).
    return exitOf(execution.result);
  }).pipe(
    Effect.catchTags({
      UsageError: (e) => Effect.as(err(`${e.detail}\n\n${USAGE}`), EXIT.usage),
      TokenMissing: (e) => Effect.as(err(`no GitHub token: ${e.detail}`), EXIT.noVerdict),
      GithubFailed: (e) =>
        Effect.as(
          err(`GitHub: ${e.method} ${e.path} answered ${e.status}: ${e.detail}`),
          EXIT.noVerdict,
        ),
      ReadFailed: (e) => Effect.as(err(`read ${e.source}: ${e.detail}`), EXIT.noVerdict),
      CheckoutFailed: (e) => Effect.as(err(`checkout: ${e.detail}`), EXIT.noVerdict),
      PlanRefused: (e) => Effect.as(err(`intent ${e.key} refused: ${e.detail}`), EXIT.failure),
      ApplyFailed: (e) => Effect.as(err(`apply ${e.write}: ${e.detail}`), EXIT.failure),
    }),
  );

/**
 * The executable's entry: runs one command with the live process service, then exits with its code once stdout and
 * stderr are flushed, so no handle a child process left open can hold the process or change its exit code.
 */
export const main = (argv: readonly string[]): void => {
  void Effect.runPromiseExit(
    command(argv, process.env).pipe(Effect.provide(LocalProcessLive)),
  ).then((exit) => {
    let code: number = EXIT.noVerdict;
    if (Exit.isSuccess(exit)) code = exit.value;
    else process.stderr.write(`internal: ${Cause.pretty(exit.cause)}\n`);
    process.exitCode = code;
    process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
  });
};
