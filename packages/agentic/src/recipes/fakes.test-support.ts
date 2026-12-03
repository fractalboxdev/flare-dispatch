// Test doubles for the recipe services: no model, GitHub or process is reached.
import { Effect, Layer } from "effect";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import type { Manifest } from "../staged-write/manifest.ts";
import {
  Artifacts,
  Checkout,
  EditLoop,
  ExecutionIdentity,
  ModelCallError,
  ModelClient,
  RecipeIntents,
  type ReviewLintFailed,
  Shell,
  StagedWrites,
  SuppressionLedger,
  SuppressionReadFailed,
  type CommandResult,
  type ModelRequest,
  type SuppressionEntry,
} from "./services.ts";

export interface Recorder {
  readonly commands: string[];
  /** Each shell command's timeout, in the order of `commands`. */
  readonly timeouts: (number | undefined)[];
  readonly modelCalls: ModelRequest[];
  readonly intents: { step: string; kind: string; payload: unknown }[];
  readonly artifacts: { name: string; access: string; text: string }[];
  readonly staged: Parameters<StagedWrites["Service"]["stage"]>[0][];
  readonly files: Map<string, string>;
  readonly prompts: string[];
  /** Every key the run looked up in the suppression ledger. */
  readonly suppressionLookups: string[];
}

export interface FakeOptions {
  readonly shell?: (command: string) => CommandResult;
  /** The executor's review lint over the given paths: its findings, or why it did not run; absent, the shell has none. */
  readonly lint?: (paths: readonly string[]) => string | ReviewLintFailed;
  /** The model's answer per call; a thrown `ModelCallError` kind fails the call. */
  readonly model?: (request: ModelRequest, call: number) => string | ModelCallError;
  readonly files?: Record<string, string>;
  /** The edit loop's exit code; null when its executable cannot start, `"killed"` when a signal ends it. */
  readonly editLoop?: (prompt: string, files: Map<string, string>) => number | null | "killed";
  /** The suppression ledger's row per key; `"fail"` fails the read. No row by default. */
  readonly suppression?: (key: string) => SuppressionEntry | null | "fail";
}

export const recorder = (files: Record<string, string> = {}): Recorder => ({
  commands: [],
  timeouts: [],
  modelCalls: [],
  intents: [],
  artifacts: [],
  staged: [],
  files: new Map(Object.entries(files)),
  prompts: [],
  suppressionLookups: [],
});

const lintOf = (lint: FakeOptions["lint"]) =>
  lint === undefined
    ? {}
    : {
        lint: (paths: readonly string[]) =>
          Effect.suspend(() => {
            const out = lint(paths);
            return typeof out === "string" ? Effect.succeed(out) : Effect.fail(out);
          }),
      };

export const fakeServices = (rec: Recorder, options: FakeOptions = {}) =>
  Layer.mergeAll(
    Layer.succeed(Shell, {
      run: (command, runOptions) =>
        Effect.sync(() => {
          rec.commands.push(command);
          rec.timeouts.push(runOptions?.timeoutMs);
          return options.shell?.(command) ?? { exitCode: 0, stdout: "", stderr: "" };
        }),
      ...lintOf(options.lint),
    }),
    Layer.succeed(ModelClient, {
      complete: (request) =>
        Effect.suspend(() => {
          rec.modelCalls.push(request);
          const answer = options.model?.(request, rec.modelCalls.length) ?? '{"findings":[]}';
          return typeof answer === "string" ? Effect.succeed(answer) : Effect.fail(answer);
        }),
    }),
    Layer.succeed(RecipeIntents, {
      append: (step, kind, payload) =>
        Effect.sync(() => void rec.intents.push({ step, kind, payload })),
    }),
    Layer.succeed(Artifacts, {
      put: (name, bytes, access) =>
        Effect.sync(
          () => void rec.artifacts.push({ name, access, text: new TextDecoder().decode(bytes) }),
        ),
    }),
    Layer.succeed(StagedWrites, {
      stage: (input) =>
        Effect.sync(() => {
          rec.staged.push(input);
          return {
            ...input,
            baseCommit: "b".repeat(40),
            entries: [],
          } satisfies Manifest;
        }),
    }),
    Layer.succeed(Checkout, {
      read: (path) => Effect.sync(() => rec.files.get(path) ?? null),
      write: (path, text) => Effect.sync(() => void rec.files.set(path, text)),
      list: (dir) =>
        Effect.sync(() => [...rec.files.keys()].filter((p) => p.startsWith(`${dir}/`)).sort()),
    }),
    Layer.succeed(EditLoop, {
      run: (prompt) =>
        Effect.sync(() => {
          rec.prompts.push(prompt);
          const exit = options.editLoop === undefined ? 0 : options.editLoop(prompt, rec.files);
          return exit === "killed"
            ? { started: true, exitCode: null }
            : { started: exit !== null, exitCode: exit };
        }),
    }),
    Layer.succeed(SuppressionLedger, {
      lookup: (key) =>
        Effect.suspend(() => {
          rec.suppressionLookups.push(key);
          const row = options.suppression?.(key) ?? null;
          return row === "fail"
            ? Effect.fail(new SuppressionReadFailed({ key, detail: "D1_ERROR: injected" }))
            : Effect.succeed(row);
        }),
    }),
    Layer.succeed(ExecutionIdentity, { executionId: FAKE_EXECUTION_ID }),
    WorkflowEngine.layerMemory,
  );

/** The execution id `payload` and the fake `ExecutionIdentity` name. */
export const FAKE_EXECUTION_ID = "01HEXEC0000000000000000000";

export const payload = <I>(run: string, input: I, execution = FAKE_EXECUTION_ID) => ({
  workflow_version: 1,
  execution_id: execution,
  run,
  run_digest: "sha256:none",
  run_version: "2.0.0",
  scope_id: "scope",
  request_context: {},
  class: "interactive",
  epoch: 1,
  deadline_at: Date.now() + 3_600_000,
  attempt: 0,
  input,
});
