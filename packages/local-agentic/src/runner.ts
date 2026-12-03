// One local execution: the recipe's run registered on mameko's local runner over a SQLite journal in the execution's
// directory under the state directory, executed in this process with local services, its intents written beside the
// journal (specs/interfaces.md § `fd local`).
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  artifactsLayer,
  issuePrRun,
  nextStepsRun,
  prReviewRun,
  shellLayer,
  triageIssuesRun,
} from "@fractalboxdev/flare-dispatch-agentic/executor";
import { OutputSignature, Shell, type ModelClient } from "@fractalboxdev/flare-dispatch-agentic";
import type { RunResult } from "@fractalboxdev/mameko-run";
import { localRunner } from "@fractalboxdev/mameko-runner";
import { Effect, Layer, Schema } from "effect";
import type * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import {
  contextfulIssuesReadLayer,
  contextfulLayer,
  contextfulPlanningLayer,
  contextfulRetrievalLayer,
} from "./contextful.ts";
import { gitEnv, githubApiLayer, resolveToken } from "./github.ts";
import {
  githubIssueReadLayer,
  githubRevisionReadLayer,
  githubTokenIssuesReadLayer,
  prReviewInputFor,
  reviewCheckout,
} from "./github-reads.ts";
import { intentLog, intentLogLayer, type LocalIntent } from "./intents.ts";
import { claudeCodeModelLayer, messagesApiModelLayer, tierModels } from "./model.ts";
import { LocalProcess } from "./process.ts";
import { localIssueWorkspacesLayer, workEnv, type EditLoopKind } from "./workspace.ts";

/** The recipes local mode runs (FD-IFC-108). */
export const LOCAL_RECIPES = ["triage-issues", "next-steps", "issue-pr", "pr-review"] as const;
export type LocalRecipe = (typeof LOCAL_RECIPES)[number];
export const isLocalRecipe = (name: string): name is LocalRecipe =>
  (LOCAL_RECIPES as readonly string[]).includes(name);

export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  detail: Schema.String,
}) {}

export interface LocalRunConfig {
  readonly recipe: LocalRecipe;
  readonly repo: { readonly owner: string; readonly name: string };
  /** The `--input` object, merged over the recipe's input. */
  readonly input: Readonly<Record<string, unknown>>;
  readonly stateDir: string;
  /** The context store's project directory; absent, issues come from GitHub and no retrieval runs. */
  readonly contextDir: string | undefined;
  /** The repository's canonical checkout, which `issue-pr` and `pr-review` need. */
  readonly checkout: string | undefined;
  readonly editLoop: EditLoopKind;
  /** The command a Claude Code edit loop runs for an API key; the restricted loop reads no other setting. */
  readonly claudeApiKeyHelper?: string | undefined;
  /** `--unsandboxed-checks`: `issue-pr`'s checks run outside the check sandbox (FD-IFC-118). */
  readonly unsandboxedChecks?: boolean | undefined;
  /** The image `issue-pr`'s checks run in on macOS (FD-IFC-118). */
  readonly checkImage?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch: typeof globalThis.fetch;
}

/** `--state-dir`, else `FD_STATE_DIR`, else `$XDG_STATE_HOME/flare-dispatch/local`, under `~/.local/state` when unset. */
export const stateDirOf = (env: NodeJS.ProcessEnv) =>
  env["FD_STATE_DIR"] ??
  join(env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "flare-dispatch", "local");

/** `local-<recipe>-<UTC timestamp>-<8 hex>`: sortable, and unique across concurrent runs. */
export const localExecutionId = (recipe: string, now: Date) =>
  `local-${recipe}-${now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")}-${randomBytes(4).toString("hex")}`;

/** The run payload of one local execution (mameko's `RunPayload`). */
export const localPayload = (
  run: {
    readonly spec: {
      readonly name: string;
      readonly version: string;
      readonly limits: { readonly qosClass: string; readonly maxDurationSec: number };
    };
  },
  executionId: string,
  repository: string,
  input: unknown,
  now: number,
) => ({
  workflow_version: 1,
  execution_id: executionId,
  run: run.spec.name,
  run_digest: "local",
  run_version: run.spec.version,
  scope_id: `local:${repository}`,
  request_context: { trigger: "local" },
  class: run.spec.limits.qosClass,
  epoch: 1,
  deadline_at: now + run.spec.limits.maxDurationSec * 1000,
  attempt: 0,
  input,
});

/** What one local execution answered. */
export interface LocalExecution {
  readonly executionId: string;
  readonly recipe: LocalRecipe;
  readonly repository: string;
  readonly dir: string;
  /** The run's decoded input as it executed; undefined for a record written without one. */
  readonly input: unknown;
  readonly result: RunResult;
  readonly intents: readonly LocalIntent[];
}

interface AnyRun {
  readonly spec: {
    readonly name: string;
    readonly version: string;
    readonly limits: { readonly qosClass: string; readonly maxDurationSec: number };
  };
  readonly workflow: Workflow.Any;
  readonly layer: Layer.Layer<never, never, never>;
}

/**
 * Executes `run` on mameko's local runner over `<dir>/journal.sqlite`, with `services` providing what its body needs,
 * and answers its `RunResult`.
 */
export const executeLocally = <E, R>(
  run: AnyRun,
  services: Layer.Layer<never, E, R> | Layer.Layer<unknown, E, R>,
  dir: string,
  executionId: string,
  payload: object,
): Effect.Effect<RunResult, E | UsageError, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(run.workflow.payloadSchema)(payload).pipe(
        Effect.mapError(
          (error) =>
            new UsageError({
              detail: `${run.spec.name} input does not decode: ${error.message}`,
            }),
        ),
      );
      const engine = yield* WorkflowEngine.WorkflowEngine;
      return (yield* engine.execute(
        run.workflow as never,
        { executionId, payload: decoded } as never,
      )) as RunResult;
    }).pipe(
      Effect.provide(
        localRunner(
          join(dir, "journal.sqlite"),
          (run.layer as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>).pipe(
            Layer.provide(services as Layer.Layer<never>),
          ),
        ) as Layer.Layer<WorkflowEngine.WorkflowEngine>,
      ),
    ),
  ) as Effect.Effect<RunResult, E | UsageError, R>;

const need = (value: string | undefined, what: string) =>
  value === undefined ? Effect.fail(new UsageError({ detail: what })) : Effect.succeed(value);

const recipeRun = (recipe: LocalRecipe): AnyRun =>
  ({
    "triage-issues": triageIssuesRun,
    "next-steps": nextStepsRun,
    "issue-pr": issuePrRun,
    "pr-review": prReviewRun,
  })[recipe] as unknown as AnyRun;

/** Local review lint loads only its installed executable and bundled configuration. */
const reviewShellLayer = (
  checkout: string,
  env: NodeJS.ProcessEnv,
): Layer.Layer<Shell, never, LocalProcess> =>
  Layer.effect(
    Shell,
    Effect.gen(function* () {
      const shell = yield* Shell;
      const processes = yield* LocalProcess;
      const executable = join(
        dirname(createRequire(import.meta.url).resolve("oxlint/package.json")),
        "bin",
        "oxlint",
      );
      const config = fileURLToPath(new URL("./review-lint.json", import.meta.url));
      const lintEnv: NodeJS.ProcessEnv = {};
      for (const key of ["LANG", "LC_ALL", "SystemRoot", "WINDIR", "TMPDIR", "TMP", "TEMP"])
        if (env[key] !== undefined) lintEnv[key] = env[key];
      return {
        ...shell,
        lint: (paths: readonly string[]) =>
          processes.run(
            process.execPath,
            [
              executable,
              "--config",
              config,
              "--disable-nested-config",
              "--no-ignore",
              "--format=unix",
              "--",
              ...paths,
            ],
            { cwd: checkout, timeoutMs: 600000, env: lintEnv },
          ),
      };
    }),
  ).pipe(Layer.provide(shellLayer(checkout, gitEnv(workEnv(env)))));

/** One local execution of `config.recipe`; its journal, intents and result go under `<stateDir>/executions/<id>`. */
export const runLocal = (config: LocalRunConfig) =>
  Effect.flatMap(resolveToken(config.env), (token) =>
    runWithToken(config, token).pipe(
      Effect.provide(githubApiLayer({ token, fetch: config.fetch })),
    ),
  );

const runWithToken = (config: LocalRunConfig, token: string) =>
  Effect.gen(function* () {
    const repository = `${config.repo.owner}/${config.repo.name}`;
    const models = tierModels(config.env);
    const apiKey = config.env["ANTHROPIC_API_KEY"];
    const model: Layer.Layer<ModelClient, never, LocalProcess> =
      apiKey !== undefined && apiKey !== ""
        ? messagesApiModelLayer({ models, apiKey, forbidden: [token], fetch: config.fetch })
        : claudeCodeModelLayer({ models, forbidden: [token], env: workEnv(config.env) });

    const executionId = localExecutionId(config.recipe, new Date());
    const dir = join(config.stateDir, "executions", executionId);
    yield* Effect.promise(() => mkdir(dir, { recursive: true }));
    const log = intentLog();
    const store =
      config.contextDir === undefined
        ? undefined
        : contextfulLayer({ dir: config.contextDir, env: config.env });
    const issuesRead =
      store === undefined
        ? githubTokenIssuesReadLayer
        : contextfulIssuesReadLayer.pipe(Layer.provide(store));
    const retrieval =
      store === undefined
        ? Layer.empty
        : contextfulRetrievalLayer(repository).pipe(Layer.provide(store));
    // Local mode posts unsigned text: neutral headings and markers, no footer (FD-IFC-113).
    const base = Layer.mergeAll(
      model,
      intentLogLayer(log),
      Layer.succeed(OutputSignature, { signed: false }),
    );
    // Each execution's artifacts, such as the review diff and the verify log, go to `<dir>/artifacts/`.
    const artifacts = artifactsLayer({
      put: async (name, bytes) => {
        await mkdir(join(dir, "artifacts"), { recursive: true });
        await writeFile(join(dir, "artifacts", name), bytes);
      },
    });
    const run = recipeRun(config.recipe);
    const now = Date.now();
    // The input the run executed with, kept with the execution so `fd local apply` checks a replay against it.
    let input: unknown = undefined;
    const payloadOf = (used: unknown) => {
      input = used;
      return localPayload(run, executionId, repository, used, now);
    };

    const result: RunResult = yield* (() => {
      switch (config.recipe) {
        case "triage-issues":
          return executeLocally(
            run,
            Layer.mergeAll(base, issuesRead),
            dir,
            executionId,
            payloadOf({ repo: config.repo, ...config.input }),
          );
        case "next-steps":
          return Effect.gen(function* () {
            const contextDir = yield* need(
              config.contextDir,
              "next-steps reads a context store: pass --context <dir> or set FD_CONTEXTFUL_DIR",
            );
            const planning = contextfulPlanningLayer(repository).pipe(
              Layer.provide(contextfulLayer({ dir: contextDir, env: config.env })),
            );
            return yield* executeLocally(
              run,
              Layer.mergeAll(base, issuesRead, planning, retrieval),
              dir,
              executionId,
              payloadOf({ repo: config.repo, ...config.input }),
            );
          });
        case "issue-pr":
          return Effect.gen(function* () {
            const checkout = yield* need(
              config.checkout,
              "issue-pr needs the repository's canonical checkout: pass --checkout <dir> or set FD_CHECKOUT",
            );
            const workspaces = localIssueWorkspacesLayer({
              checkout,
              executionDir: dir,
              editLoop: config.editLoop,
              editModel: models.judgment,
              claudeApiKeyHelper: config.claudeApiKeyHelper,
              unsandboxedChecks: config.unsandboxedChecks,
              checkImage: config.checkImage,
              env: config.env,
              intents: log,
            });
            return yield* executeLocally(
              run,
              Layer.mergeAll(
                base,
                githubIssueReadLayer,
                githubRevisionReadLayer,
                workspaces,
                artifacts,
              ),
              dir,
              executionId,
              payloadOf({ repo: config.repo, ...config.input }),
            );
          });
        case "pr-review":
          return Effect.gen(function* () {
            const checkout = yield* need(
              config.checkout,
              "pr-review needs the repository's canonical checkout: pass --checkout <dir> or set FD_CHECKOUT",
            );
            const number = config.input["number"];
            if (typeof number !== "number")
              return yield* new UsageError({
                detail: "pr-review takes --input '{\"number\":<pull request>}'",
              });
            const extra = config.input as { mode?: "advisory" | "gating"; maxDiffChars?: number };
            const input = yield* prReviewInputFor(config.repo, number, extra);
            return yield* Effect.scoped(
              Effect.gen(function* () {
                const reviewDir = yield* reviewCheckout({
                  checkout,
                  repository,
                  number,
                  baseSha: input.baseSha,
                  headSha: input.headSha,
                  name: `pr-review-${number}-${executionId.slice(-8)}`,
                  env: workEnv(config.env),
                });
                return yield* executeLocally(
                  run,
                  Layer.mergeAll(
                    base,
                    reviewShellLayer(reviewDir, config.env),
                    artifacts,
                    retrieval,
                  ),
                  dir,
                  executionId,
                  payloadOf(input),
                );
              }),
            );
          });
      }
    })();

    yield* Effect.promise(() =>
      Promise.all([
        writeFile(join(dir, "intents.json"), JSON.stringify(log.intents, null, 2)),
        writeFile(
          join(dir, "execution.json"),
          JSON.stringify(
            { executionId, recipe: config.recipe, repository, input, result },
            null,
            2,
          ),
        ),
      ]),
    );
    return {
      executionId,
      recipe: config.recipe,
      repository,
      dir,
      input,
      result,
      intents: log.intents,
    } satisfies LocalExecution;
  });
