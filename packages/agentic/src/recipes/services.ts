// The services an agentic recipe's body calls inside the job sandbox: the model gateway through the egress proxy, the
// checkout's shell, the intents it returns, the artifact store and its staged write (specs/runs/agentic.md § Model).
import { Context, Effect, Layer, Option, Schema } from "effect";
import { assertNoCredentialInRequest, type ModelMessage } from "../boundary.ts";
import type { DecideRequest } from "../model/decide.ts";
import type { Tier } from "../declaration.ts";
import type { Manifest, PullRequestFields } from "../staged-write/manifest.ts";

export const MODEL_FAILURE_KINDS = [
  "rate-limited",
  "context-overflow",
  "unavailable",
  "refused",
] as const;

export class ModelCallError extends Schema.TaggedError<ModelCallError>()("ModelCallError", {
  kind: Schema.Literals(MODEL_FAILURE_KINDS),
  detail: Schema.String,
}) {}

export interface ModelRequest {
  readonly callSite: string;
  readonly tier: Tier;
  /** The chat messages; for a decide call, the messages a chat entry answers it from. */
  readonly messages: readonly ModelMessage[];
  readonly maxTokens?: number;
  /**
   * A decide call's state and single-choice questions, which a decide entry answers natively; the completion text is
   * then one JSON object from question id to the chosen option, whichever entry served it (FD-MDL-074).
   */
  readonly decide?: DecideRequest;
}

/** One model call; the answer is the completion text. */
export class ModelClient extends Context.Service<
  ModelClient,
  { readonly complete: (request: ModelRequest) => Effect.Effect<string, ModelCallError> }
>()("@fractalboxdev/flare-dispatch-agentic/ModelClient") {}

export interface ModelGatewayClientOptions {
  /** The model gateway's URL as the egress proxy serves it to the sandbox. */
  readonly url: string;
  readonly fetch: typeof globalThis.fetch;
  /** Credentials present in the sandbox's environment, such as a clone token, that no request may carry. */
  readonly forbidden: readonly string[];
}

const kindOf = (status: number, text: string): (typeof MODEL_FAILURE_KINDS)[number] =>
  status === 429 || /rate[ _-]?limit/i.test(text)
    ? "rate-limited"
    : /context window|context length|maximum context|prompt is too long|input is too long|too many tokens/i.test(
          text,
        )
      ? "context-overflow"
      : status === 401 || status === 402 || status === 403
        ? "refused"
        : "unavailable";

/**
 * `ModelClient` over the model gateway through the egress proxy. The request carries no credential: the proxy attaches
 * the execution's per-lease token (FD-AGT-010), and a request holding a credential is refused before it leaves
 * (FD-AGT-011).
 */
export const modelGatewayClientLayer = (
  options: ModelGatewayClientOptions,
): Layer.Layer<ModelClient> =>
  Layer.succeed(ModelClient, {
    complete: (request) =>
      Effect.gen(function* () {
        const leak = assertNoCredentialInRequest(request.messages, options.forbidden);
        if (leak !== null)
          return yield* new ModelCallError({
            kind: "refused",
            detail: `credential in message ${leak.message}`,
          });
        const response = yield* Effect.tryPromise({
          try: () =>
            options.fetch(options.url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                call_site: request.callSite,
                tier: request.tier,
                messages: request.messages,
                ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
                ...(request.decide === undefined ? {} : { decide: request.decide }),
              }),
            }),
          catch: (cause) => new ModelCallError({ kind: "unavailable", detail: String(cause) }),
        });
        const text = yield* Effect.promise(() => response.text().catch(() => ""));
        if (!response.ok)
          return yield* new ModelCallError({
            kind: kindOf(response.status, text),
            detail: text.slice(0, 300),
          });
        return yield* Effect.try({
          try: () => {
            const body = JSON.parse(text) as { text?: unknown };
            return typeof body.text === "string" ? body.text : "";
          },
          catch: () =>
            new ModelCallError({
              kind: "unavailable",
              detail: "the gateway answered a body that is not JSON",
            }),
        });
      }),
  });

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The review lint did not run to completion: it could not start, a signal or its timeout ended it, or it exited without
 * reporting its findings. `reason` is a fixed phrase the review states; `detail` is the process's output tail, for the
 * run's log only.
 */
export class ReviewLintFailed extends Schema.TaggedError<ReviewLintFailed>()("ReviewLintFailed", {
  reason: Schema.String,
  detail: Schema.String,
}) {}

/** A command in the checkout. A command that cannot start answers exit code null. */
export class Shell extends Context.Service<
  Shell,
  {
    readonly run: (
      command: string,
      options?: { readonly timeoutMs?: number; readonly cwd?: string },
    ) => Effect.Effect<CommandResult>;
    /**
     * The review lint over checkout-relative `paths`, with installed tools and configuration the executor ships: the
     * findings, one per line, or `ReviewLintFailed` when the lint did not run to completion (FD-AGT-111).
     */
    readonly lint?: (paths: readonly string[]) => Effect.Effect<string, ReviewLintFailed>;
  }
>()("@fractalboxdev/flare-dispatch-agentic/Shell") {}

/** The intents a run returns, each keyed `run:<step name>:<index>` by the runner. */
export class RecipeIntents extends Context.Service<
  RecipeIntents,
  { readonly append: (step: string, kind: string, payload: unknown) => Effect.Effect<void> }
>()("@fractalboxdev/flare-dispatch-agentic/RecipeIntents") {}

export type ArtifactAccess = "dashboard";

/** The artifact store under the execution; `dashboard` access is readable only through the authenticated route. */
export class Artifacts extends Context.Service<
  Artifacts,
  {
    readonly put: (
      name: string,
      bytes: Uint8Array,
      access: ArtifactAccess,
    ) => Effect.Effect<void, ArtifactFailed>;
  }
>()("@fractalboxdev/flare-dispatch-agentic/Artifacts") {}

export class ArtifactFailed extends Schema.TaggedError<ArtifactFailed>()("ArtifactFailed", {
  detail: Schema.String,
}) {}

export class StageFailed extends Schema.TaggedError<StageFailed>()("StageFailed", {
  detail: Schema.String,
}) {}

/** Stages the checkout's changes as the execution's staged write, which the result reports. */
export class StagedWrites extends Context.Service<
  StagedWrites,
  {
    readonly stage: (input: {
      readonly branch: string;
      readonly baseBranch: string;
      readonly message: string;
      readonly pr: PullRequestFields;
    }) => Effect.Effect<Manifest, StageFailed>;
  }
>()("@fractalboxdev/flare-dispatch-agentic/StagedWrites") {}

/** A file a recipe writes into the checkout before staging. */
export class Checkout extends Context.Service<
  Checkout,
  {
    readonly read: (path: string) => Effect.Effect<string | null>;
    readonly write: (path: string, text: string) => Effect.Effect<void, StageFailed>;
    readonly list: (dir: string) => Effect.Effect<readonly string[]>;
  }
>()("@fractalboxdev/flare-dispatch-agentic/Checkout") {}

/** A model failure as the run's verdict: the capacity reasons of mameko's admission, or an infrastructure failure. */
export const modelFailureVerdict = (
  e: ModelCallError,
): { readonly _tag: "failure"; readonly reason: string } =>
  e.kind === "rate-limited"
    ? { _tag: "failure", reason: "capacity: model unavailable" }
    : e.kind === "context-overflow"
      ? { _tag: "failure", reason: "capacity: context overflow" }
      : { _tag: "failure", reason: `infra: model ${e.kind}` };

/**
 * One edit-loop run. `started` is false when the executable could not start; `exitCode` is null when the process
 * started and a signal ended it, such as the loop's timeout.
 */
export interface EditLoopResult {
  readonly started: boolean;
  readonly exitCode: number | null;
  /** The loop's final report, where the executable answers one; kept as an execution artifact, never acted on. */
  readonly output?: string;
  /** Whether the loop started but reported that it could not work, such as an error result for a missing credential. */
  readonly unavailable?: boolean;
}

/** The edit loop: the coding agent that edits the checkout in the job sandbox under the `agent` egress profile. */
export class EditLoop extends Context.Service<
  EditLoop,
  { readonly run: (prompt: string) => Effect.Effect<EditLoopResult> }
>()("@fractalboxdev/flare-dispatch-agentic/EditLoop") {}

/**
 * Whether the edit loop is unavailable: its executable did not start, exited 126 (not executable) or 127 (not found),
 * or reported that it could not work. A loop that started and was killed, or exited any other code, leaves the verdict
 * to the recipe's check.
 */
export const editLoopUnavailable = (loop: EditLoopResult) =>
  !loop.started || loop.exitCode === 126 || loop.exitCode === 127 || loop.unavailable === true;

/** A suppression ledger row: the proposal's key, declined for good, or the matching pull request's close time. */
export interface SuppressionEntry {
  readonly key: string;
  readonly declined: boolean;
  /** When the matching pull request closed unmerged, epoch ms; null when none did. */
  readonly closedAt: number | null;
}

export class SuppressionReadFailed extends Schema.TaggedError<SuppressionReadFailed>()(
  "SuppressionReadFailed",
  { key: Schema.String, detail: Schema.String },
) {}

/**
 * The suppression ledger, read by a proposal's exact suppression key (specs/runs/agentic.md § Suppression ledger). A
 * key with no row answers null; a read that fails is `SuppressionReadFailed`, never null (FD-AGT-042, FD-AGT-044).
 */
export class SuppressionLedger extends Context.Service<
  SuppressionLedger,
  {
    readonly lookup: (key: string) => Effect.Effect<SuppressionEntry | null, SuppressionReadFailed>;
  }
>()("@fractalboxdev/flare-dispatch-agentic/SuppressionLedger") {}

/** The execution a run body serves: its id as the control plane assigned it. */
export class ExecutionIdentity extends Context.Service<
  ExecutionIdentity,
  { readonly executionId: string }
>()("@fractalboxdev/flare-dispatch-agentic/ExecutionIdentity") {}

/** One passage a retrieval answers: where it comes from, its heading and its text. */
export interface RetrievedPassage {
  /** The table or corpus the passage is a row of, such as `specs_documents`. */
  readonly source: string;
  /** The passage's heading: a spec path and section, or a commit subject. */
  readonly title: string;
  readonly text: string;
  readonly url?: string;
}

export class RetrievalFailed extends Schema.TaggedError<RetrievalFailed>()("RetrievalFailed", {
  detail: Schema.String,
}) {}

/**
 * Ranked passages of the repository's own corpus (its specs and commits) for a query. A recipe reads it as optional
 * grounding: where no `Retrieval` is provided, or a read fails, the recipe proceeds without passages, because nothing it
 * decides depends on their absence.
 */
export class Retrieval extends Context.Service<
  Retrieval,
  {
    readonly retrieve: (
      query: string,
      limit: number,
    ) => Effect.Effect<readonly RetrievedPassage[], RetrievalFailed>;
  }
>()("@fractalboxdev/flare-dispatch-agentic/Retrieval") {}

/** Retrieved passages as one prompt section; the empty string when there are none. */
export const passagesSection = (passages: readonly RetrievedPassage[], maxChars = 6000): string => {
  if (passages.length === 0) return "";
  const parts: string[] = [];
  let used = 0;
  for (const p of passages) {
    const text = `### ${p.title} (${p.source})\n${p.text}`;
    if (used + text.length > maxChars) {
      parts.push(text.slice(0, Math.max(0, maxChars - used)));
      break;
    }
    parts.push(text);
    used += text.length;
  }
  return `Repository context, from the default branch's specs and commits:\n\n${parts.join("\n\n")}`;
};

/**
 * Whether the text a recipe posts names FlareDispatch: its review heading, its footers and its markers. The composed
 * control plane provides none, so its text stays signed (FD-AGT-053); `fd local` provides `signed: false`, so its
 * comments and reviews carry neutral headings and markers and no footer (FD-IFC-113).
 */
export class OutputSignature extends Context.Service<
  OutputSignature,
  { readonly signed: boolean }
>()("@fractalboxdev/flare-dispatch-agentic/OutputSignature") {}

/** Whether the posted text is signed: true unless an `OutputSignature` says otherwise. */
export const signedOutput: Effect.Effect<boolean> = Effect.map(
  Effect.serviceOption(OutputSignature),
  (o) => Option.isNone(o) || o.value.signed,
);
