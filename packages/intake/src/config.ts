// What intake is configured with and the ports it calls: mameko's admission
// function, class resolution and the error every refusal becomes.
import {
  checkOpenPayload,
  classNamed,
  deliveryLimitKey,
  type ConfidentialityMode,
  type PolicyRule,
  type Profile,
} from "@fractalboxdev/flare-dispatch-profile";
import {
  admissionParent,
  admit,
  composedGroupCancel,
  type AdmitAnswer,
  type ConstraintParams,
  type ExecutionPayload,
  type RequestFacts,
  type Resolution,
} from "@fractalboxdev/mameko-coordinator";
import { d1ExecutionStore, type D1Like } from "@fractalboxdev/mameko-host-cloudflare/d1";
import { AlarmPort, type CancelTarget, type ExecutionSource } from "@fractalboxdev/mameko-ports";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import type { Caller, RecordedTrigger } from "./event.ts";
import type { IntakeRun, RunCatalog } from "./runs.ts";

/** A refusal as the HTTP API answers it: a status and a code from the error-model table (FD-IFC-009). */
export class IntakeError extends Schema.TaggedError<IntakeError>()("IntakeError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
  /** The existing execution a `conflict` names (FD-INT-003). */
  executionId: Schema.optionalKey(Schema.String),
}) {}

export const intakeError = (status: number, code: string, message: string, executionId?: string) =>
  new IntakeError({
    status,
    code,
    message,
    ...(executionId === undefined ? {} : { executionId }),
  });

export interface IntakeSettings {
  readonly catalog: RunCatalog;
  readonly profile: Profile;
  /** The GitHub App's id; a check run of another App is foreign (FD-INT-055). */
  readonly appId: number;
  /**
   * The App's bot login, `<app slug>[bot]`, which authors every release pull request (FD-INT-066). Unset, intake reads
   * no `pull_request` event as a release approval.
   */
  readonly appLogin?: string;
  /** Unset when the deployment holds no webhook secret (FD-INT-022). */
  readonly webhookSecret: string | undefined;
  /** `intake.webhookEvents`; undefined admits every supported event (FD-INT-027). */
  readonly webhookEvents: readonly string[] | undefined;
  /** The operator policy: whether a repository may run a run at all (FD-INT-015). */
  readonly allows: (repo: string, run: string) => boolean;
  /**
   * The fixture repository the operator overlay names (`github.fixtureRepo`), whose canary-branch push is the canary
   * webhook (FD-OPS-038, FD-OPS-039). Unset, no push admits a canary.
   */
  readonly canaryRepo?: string;
  /**
   * A repository's confidentiality mode, which the placement's isolation reads (MAMEKO-LEASE-084): the mode its synced
   * policy rules set (FD-PROF-025), else `unclassified`, mameko's fail-closed default, for every repository the
   * deployment does not know to be `non-confidential`.
   */
  readonly confidentiality: (repo: string) => ConfidentialityMode;
  /**
   * A repository's synced policy rules, the `policy-rules` input of class resolution, in order. Absent, every request
   * resolves under an empty rule set.
   */
  readonly policyRules?: (repo: string) => readonly PolicyRule[];
  /**
   * The path of the first field of a request's inputs that holds a write credential the control plane never sends to
   * an executor, or null when none does. A request with a hit is refused before admission (FD-AGT-008).
   */
  readonly writeCredentialIn: (inputs: unknown) => string | null;
}

export class IntakeConfig extends Context.Service<IntakeConfig, IntakeSettings>()(
  "@fractalboxdev/flare-dispatch-intake/IntakeConfig",
) {}

/**
 * One request as intake hands it to mameko's `admit`: the id intake writes its record under, the class and labels
 * intake's class resolution returned, the dedup key, the placement facts and the run's limits. It is plain data, so a
 * request held for its cooldown window is admitted later from the stored value under the same id (MAMEKO-ADM-107).
 */
export interface IntakeAdmitInput {
  readonly executionId: string;
  readonly scopeId: string;
  readonly run: string;
  readonly className: string;
  /** The labels class resolution returned: `untrusted-input`, `local-only` and `security-scan` (FD-PROF-018, FD-PROF-066). */
  readonly labels: readonly string[];
  readonly enqueuedAtMs: number;
  readonly dedup: {
    /** The SHA-256 of `canonical`, as `dedupKey` computes it and admission stores it (MAMEKO-ADM-036). */
    readonly sha256: string;
    readonly canonical: string;
    /** The SHA-256 of the dispatch body's canonical JSON, as admission stores it beside the key (MAMEKO-ADM-096). */
    readonly requestDigest: string | null;
    /** The dispatch body the digest covers; admission hashes its canonical JSON itself, so it gets the body, not the digest. */
    readonly digestBody: unknown;
    readonly onMismatch: "duplicate" | "conflict";
  };
  /** The request's facts and constraint parameters under its class, from the profile's placement. */
  readonly placement: {
    readonly facts: Omit<RequestFacts, "labels" | "deviceLocalInput">;
    readonly params: ConstraintParams;
  };
  readonly maxDurationSec: number;
  readonly grants: { readonly setup: readonly string[]; readonly agent: readonly string[] };
  /**
   * The source the execution row stores and every lease carries, which the executor checks out before the job starts:
   * the repository's HTTPS clone URL, the request's commit and, for a run that reads a merge base, the commit it diffs
   * against (MAMEKO-ADM-033). Null or absent for a run whose `requires` omits `Workspace`.
   */
  readonly source?: ExecutionSource | null;
  /** The run's `requires` lists `Workspace`, so admission refuses a request without a source (MAMEKO-ADM-034). */
  readonly requiresWorkspace?: boolean;
  /**
   * The supersession group the request joins, from the profile's `supersessionKey` binding; null or absent joins none
   * (MAMEKO-ADM-063, FD-PROF-027).
   */
  readonly supersessionKey?: string | null;
  /** The serial group the request joins, for a run that declares `serialize`; null or absent joins none (MAMEKO-ADM-070). */
  readonly serialKey?: string | null;
  /**
   * The schedule a scheduled request answers: its period and the scheduled minute, which time a `batch` run's
   * staleness (FD-INT-074, MAMEKO-ADM-057). Null or absent for a request no schedule started.
   */
  readonly schedule?: { readonly periodMs: number; readonly instantMs: number } | null;
  /**
   * The check run the execution owns, as the `checkOpenPayload` binding reads it: `flare-dispatch/<run>[:<checkLabel>]`
   * on the request's head SHA (FD-GH-005, FD-GH-006). Null or absent for a run that owns no check.
   */
  readonly check?: { readonly name: string; readonly headSha: string } | null;
  /**
   * The policy reason intake refuses the request with, `policy: trifecta` (FD-AGT-005). Admission's class resolution
   * answers it as a refusal, so the execution concludes `failure` with it before placement and with no placement row
   * (MAMEKO-ADM-005). Null or absent admits the request.
   */
  readonly refusal?: string | null;
  /**
   * An ops run, charged against the ops line rather than its class's (MAMEKO-SPD-038, MAMEKO-SPD-065). The control
   * plane sets it for its own canaries; a request from outside never carries it. Absent admits a class-line run.
   */
  readonly opsRun?: boolean;
  /**
   * The run's declared `retries`. Admission records them only for a class whose retry bound is `run` (`release`), which
   * the control plane takes as the execution's infrastructure retries (FD-PROF-009, MAMEKO-ADM-083). Absent counts as 0.
   */
  readonly runRetries?: number;
  /**
   * The parent execution of a child execution. Admission reads the parent's class, root `enqueued_at`, `deadline_at`
   * and `untrusted-input` label from its row, clamps the child to them, and records the child under the parent, whose
   * end cancels it (MAMEKO-ADM-006, MAMEKO-ADM-056, MAMEKO-ADM-097, MAMEKO-RUN-088). Null or absent admits a root.
   */
  readonly parentExecutionId?: string | null;
  /**
   * The pool whose executor alone may claim the execution, for a run only that pool serves; null or absent lets any
   * eligible executor claim it (MAMEKO-LEASE-101).
   */
  readonly pool?: string | null;
  /**
   * Whether the run requires a job sandbox, which the `control` pool never serves; true when absent (MAMEKO-ADM-050).
   */
  readonly sandbox?: boolean;
}

/** Admission did not answer: the store transaction failed, and nothing was written. */
export class IntakeUnavailable extends Schema.TaggedError<IntakeUnavailable>()(
  "IntakeUnavailable",
  {
    cause: Schema.String,
  },
) {}

/**
 * The `ExecutionEngine` start that follows admission's commit failed. The execution stays queued with no recorded engine
 * start, and the admission sweep starts it (MAMEKO-ADM-030).
 */
export class ExecutionStartFailed extends Schema.TaggedError<ExecutionStartFailed>()(
  "ExecutionStartFailed",
  {
    executionId: Schema.String,
    className: Schema.String,
    cause: Schema.String,
  },
) {}

/** mameko's admission function, and what follows a queued admission. */
export class Admission extends Context.Service<
  Admission,
  {
    readonly admit: (
      input: IntakeAdmitInput,
    ) => Effect.Effect<AdmitAnswer, IntakeUnavailable | ExecutionStartFailed>;
    /** Runs after a request is queued, for the caller to wake standing claims. */
    readonly queued: (className: string) => Effect.Effect<void>;
    /**
     * Cancels every live member of one supersession group with `cause`, and answers their ids (MAMEKO-ADM-066). A cause
     * outside the profile's closed set is `misconfigured`.
     */
    readonly cancelGroup: (
      supersessionKey: string,
      cause: string,
    ) => Effect.Effect<readonly string[], IntakeUnavailable | IntakeError>;
    /**
     * Cancels one execution, queued or claimed, with `cause`, and answers whether it was live; a terminal execution is
     * left unchanged (MAMEKO-ADM-067). A cause outside the profile's closed set is `misconfigured`.
     */
    readonly cancel: (
      executionId: string,
      cause: string,
    ) => Effect.Effect<boolean, IntakeUnavailable | IntakeError>;
  }
>()("@fractalboxdev/flare-dispatch-intake/Admission") {}

/** What the Worker supplies to admission beside the database. */
export interface AdmissionPorts {
  /** Wakes the standing claims of the class's device executors after a queued admission. */
  readonly queued?: (className: string) => Effect.Effect<void>;
  /** Starts an admitted execution's `Execution` workflow in its `ExecutionEngine` object (MAMEKO-ADM-029). */
  readonly startExecution?: (
    payload: ExecutionPayload,
  ) => Effect.Effect<void, ExecutionStartFailed>;
  readonly alarms?: Layer.Layer<AlarmPort>;
  /**
   * Records the cancel of an execution's workflow and its lease, for a member a supersession, a group cancel or a
   * per-execution cancel ended (MAMEKO-ADM-064, MAMEKO-ADM-068); absent, the member's workflow ends at its deadline.
   */
  readonly cancelExecution?: (executionId: string, cause: string) => Effect.Effect<void>;
  /**
   * Whether an operator has quarantined the repository (MAMEKO-ADM-039). The operator operations are not served yet,
   * so no repository is quarantined while this is absent.
   */
  readonly quarantined?: (scopeId: string) => Effect.Effect<boolean>;
  /**
   * The installation key of the request's repository, the installation that serves it (FD-GH-056); every row admission
   * inserts carries `deliveryLimitKey` of its kind over it (FD-PROF-068). Absent, a row's limit key is its scope
   * (MAMEKO-OUT-059).
   */
  readonly limitKey?: (scopeId: string) => Effect.Effect<string>;
}

/** Without an alarm sink an admission alarm is logged and delivered nowhere; admission does not decide on delivery. */
const loggedAlarms = Layer.succeed(AlarmPort, {
  deliver: (alarm) => Effect.logWarning("admission alarm with no alarm sink", alarm),
});

/** The payload bindings of the kinds admission generates, by the binding name the profile's intent kind declares. */
const admittedPayloads: Readonly<Record<string, (input: IntakeAdmitInput) => unknown>> = {
  checkOpenPayload: (input) =>
    checkOpenPayload({ check: input.check ?? null, labels: input.labels }),
};

/**
 * The rows admission inserts with the execution: each kind whose `on` is `admitted` gets the payload its `payload`
 * binding returns for this request, and a kind whose binding returns none, or names no binding served here, gets no row
 * (MAMEKO-OUT-052). `check.open` is the one such kind, so admission opens the check run of exactly the executions that
 * own one (FD-GH-005, FD-PROF-043).
 */
const admittedIntents = (profile: Profile, input: IntakeAdmitInput) => ({
  kinds: profile.intent_kinds,
  payload: (kind: string) => {
    const binding = profile.intent_kinds[kind]?.payload;
    const build =
      binding !== undefined && Object.hasOwn(admittedPayloads, binding)
        ? admittedPayloads[binding]
        : undefined;
    return build === undefined ? null : build(input);
  },
});

/**
 * Every request goes through mameko's one admission function (MAMEKO-ADM-023). Intake has already resolved the class,
 * so the class-resolution binding answers that class and its labels, or intake's refusal of the request. The profile declares no capability labels per
 * executor kind, so each kind is taken to advertise the request's own labels, and placement is decided by the
 * constraint fold alone, as `eligibleKinds` decides it.
 */
export const d1Admission = (db: D1Like, profile: Profile, ports: AdmissionPorts = {}) => {
  /** mameko's application cancel of a group or of one execution, under the profile's closed set of causes. */
  const cancelTarget = (target: CancelTarget, cause: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      composedGroupCancel({
        profile,
        target,
        cause,
        now,
        cancelExecution: ports.cancelExecution ?? (() => Effect.void),
      }),
    ).pipe(
      Effect.provide(d1ExecutionStore(db)),
      Effect.catchTags({
        CancelCauseUndeclared: (e) =>
          Effect.fail(
            intakeError(503, "misconfigured", `the profile declares no cancel cause ${e.cause}`),
          ),
        ExecutionIntakeUnavailable: (e) =>
          Effect.fail(new IntakeUnavailable({ cause: String(e.cause) })),
      }),
    );
  return Layer.succeed(Admission, {
    queued: ports.queued ?? (() => Effect.void),
    cancelGroup: (supersessionKey, cause) =>
      cancelTarget({ supersessionKey, groupKind: "supersession" }, cause),
    cancel: (executionId, cause) =>
      Effect.map(cancelTarget({ executionId }, cause), (members) => members.length > 0),
    admit: (input) =>
      Effect.gen(function* () {
        const quarantined =
          ports.quarantined === undefined ? false : yield* ports.quarantined(input.scopeId);
        const cls = classNamed(profile, input.className);
        const bounds =
          cls?.bounds === undefined
            ? { global: 0, perScope: 0 }
            : {
                global: cls.bounds.global,
                perScope:
                  "per_scope" in cls.bounds ? cls.bounds.per_scope : cls.bounds.per_run_scope,
              };
        const runLabels = input.placement.facts.runLabels;
        const limitKey =
          ports.limitKey === undefined ? undefined : yield* ports.limitKey(input.scopeId);
        // A parent whose row cannot be read admits no child (MAMEKO-ADM-099).
        const parent =
          input.parentExecutionId === undefined || input.parentExecutionId === null
            ? null
            : yield* admissionParent(input.parentExecutionId).pipe(
                Effect.provide(d1ExecutionStore(db)),
                Effect.catchTag("ParentExecutionUnreadable", (e) =>
                  Effect.fail(
                    new IntakeUnavailable({ cause: `ParentExecutionUnreadable: ${e.executionId}` }),
                  ),
                ),
              );
        return yield* admit<IntakeAdmitInput>({
          request: input,
          executionId: input.executionId,
          scopeId: input.scopeId,
          run: input.run,
          now: input.enqueuedAtMs,
          random: Math.random,
          quarantined,
          inputs: {},
          resolution: {
            binding: (r) =>
              r.refusal === undefined || r.refusal === null
                ? { class: r.className, labels: r.labels, alarm: null }
                : { refuse: { reason: r.refusal } },
            catalogue: profile.classes as never,
            allowedLabels: input.labels,
          },
          parent,
          recipes: [
            {
              name: "intake",
              run: (r) => r.dedup.canonical,
              ...(input.dedup.requestDigest === null
                ? {}
                : { digest: (r: IntakeAdmitInput) => r.dedup.digestBody }),
              onMismatch: input.dedup.onMismatch,
            },
          ],
          placement: () => input.placement,
          pools: profile.pools.map((pool) => ({
            name: pool.name,
            classes: pool.classes.filter((c) => c.max > 0).map((c) => c.class),
            ...(pool.reserved_for === undefined ? {} : { reserved_for: pool.reserved_for }),
            ...(pool.runner === undefined ? {} : { runner: pool.runner }),
          })),
          advertised: Object.fromEntries(
            input.placement.params.kinds.map((kind) => [kind, runLabels]),
          ),
          limits: { maxDurationSec: input.maxDurationSec },
          schedule: input.schedule ?? null,
          defaults: { queueAgeSec: 3_600, bounds },
          estimatedCostMicroUsd: 0,
          // Admission can conclude an execution itself, or supersede/coalesce an older one. Keep the outcome
          // binding beside every checked execution so those transactions also conclude its GitHub check.
          outcomeIntent:
            checkOpenPayload({ check: input.check ?? null, labels: input.labels }) === null
              ? null
              : {
                  kind: profile.outcome_mapping.surface_kind,
                  effectClass:
                    profile.intent_kinds[profile.outcome_mapping.surface_kind]?.effect_class ??
                    "adoptable",
                },
          // mameko's start port is infallible: a failed start ends admission after its commit and before it records the
          // engine start, and comes back out below as the typed failure.
          startExecution:
            ports.startExecution === undefined
              ? () => Effect.void
              : (payload) => Effect.orDie(ports.startExecution!(payload)),
          grants: input.grants,
          source: input.source ?? null,
          requiresWorkspace: input.requiresWorkspace ?? false,
          ...(input.opsRun === true ? { opsRun: true } : {}),
          intents: {
            ...admittedIntents(profile, input),
            ...(limitKey === undefined
              ? {}
              : { limitKey: (intent) => deliveryLimitKey(intent.kind, limitKey) }),
          },
          supersessionKey: input.supersessionKey ?? null,
          serialKey: input.serialKey ?? null,
          ...(input.pool === undefined || input.pool === null ? {} : { pinnedPool: input.pool }),
          ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
          ...(cls?.retries === "run" && input.runRetries !== undefined
            ? { runRetries: input.runRetries }
            : {}),
          ...(ports.cancelExecution === undefined
            ? {}
            : { cancelExecution: ports.cancelExecution }),
        }).pipe(
          Effect.provide(Layer.merge(d1ExecutionStore(db), ports.alarms ?? loggedAlarms)),
          Effect.catch((cause) =>
            Effect.fail(new IntakeUnavailable({ cause: String(cause._tag ?? cause) })),
          ),
          Effect.catchDefect((defect) =>
            defect instanceof ExecutionStartFailed ? Effect.fail(defect) : Effect.die(defect),
          ),
        );
      }),
  });
};

/** The request class resolution sees (specs/profile.md § Class resolution). */
export interface ClassRequest {
  readonly run: IntakeRun;
  readonly trigger: RecordedTrigger;
  /** The webhook event name, or null for another trigger kind. */
  readonly event: string | null;
  readonly repo: string;
  readonly ref: string;
  readonly sha: string;
  /** The repository's default branch, when the trigger read it. */
  readonly defaultBranch: string | null;
  /**
   * The branch whose required set decides a gating run: a pull request's or a merge group's base, or the base of a
   * `gh-readonly-queue/*` push; null for every other trigger.
   */
  readonly targetBranch: string | null;
  /** Whether a ruleset or branch protection protects a push's ref; null when intake did not read it. */
  readonly refProtection: boolean | null;
  readonly checkName: string;
  /** A dispatch's or an MCP call's `class` input (FD-IFC-033). */
  readonly classInput: string | null;
  /** The `classCeiling` of a scoped dispatcher's `dispatch.scoped` entry (FD-IFC-091); null for any other caller. */
  readonly classCeiling: string | null;
  readonly caller: Caller | null;
}

/** The `resolveClass` binding, with its declared inputs already gathered. */
export class ClassResolver extends Context.Service<
  ClassResolver,
  { readonly resolve: (request: ClassRequest) => Effect.Effect<Resolution> }
>()("@fractalboxdev/flare-dispatch-intake/ClassResolver") {}

/** The class bounds admission enforces, from the profile's class entry. */
export const boundsOf = (profile: Profile, className: string) => {
  const bounds = classNamed(profile, className)?.bounds;
  if (bounds === undefined)
    return Effect.fail(intakeError(503, "misconfigured", `class ${className} declares no bounds`));
  return Effect.succeed({
    global: bounds.global,
    perScope: "per_scope" in bounds ? bounds.per_scope : bounds.per_run_scope,
  });
};
