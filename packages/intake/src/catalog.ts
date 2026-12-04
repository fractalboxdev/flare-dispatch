// The run catalogue as intake reads it, built from FlareDispatch's catalogue package. A run's manifest key selects
// its parameter schema and its request decoder (specs/runs/gate.md § Recipes, specs/runs/agentic.md § Recipes): a gate
// recipe's catalogue decoder takes the webhook as the catalogue's `WebhookDelivery`; `pr-review` reads the
// `pull_request` payload and `improve-pr` answers its schedule. A run with no manifest recipe answers dispatches only.
import {
  ImprovePrParams,
  improvePrRequest,
  IssuePrParams,
  PrReviewInput,
  PrReviewParams,
  prReviewRequest,
  ReleaseNotesRequestInput,
  withRequiredCheck,
} from "@fractalboxdev/flare-dispatch-agentic";
import {
  bindDeployEntry,
  CommitBinding,
  bindScanCommit,
  CheckStep,
  DeploySmokeEntrySchema,
  deploymentStatusDecoder,
  gateContextOf,
  ImagePublishEntrySchema,
  imagePublishDecoder,
  isReadOnlyScanRun,
  lookupRun,
  MatrixEntrySchema,
  offloadTestDecoder,
  OxlintEntrySchema,
  oxlintDecoder,
  requestPlacement,
  SandboxImageEntrySchema,
  sandboxImageDecoder,
  SecurityGateEntrySchema,
  securityGateDecoder,
  securityGateSourceBase,
  securityRescanDecoder,
  StackDeployEntrySchema,
  stackDeployDecoder,
  StackDeployInput,
  stackDeploySerialGroup,
  WorkerDeployEntrySchema,
  workerDeployDecoder,
  WorkerDeployInput,
  workerDeploySerialGroup,
  type CatalogEntry,
  type CheckInput,
  type DispatchEvent as CatalogEvent,
  type WorkerDeployEntry,
} from "@fractalboxdev/flare-dispatch-catalog";
import type { Deployment } from "@fractalboxdev/flare-dispatch-profile";
import { Match, Option, Schema } from "effect";
import { catalogEventOf, type TriggerContext } from "./delivery.ts";
import type { DispatchEvent } from "./event.ts";
import { CONTROL_POOL_NAME, type EntryView, type IntakeRun, type RunCatalog } from "./runs.ts";

/** A `check` entry's parameters: the steps one execution runs in order (FD-GATE-019). */
export const CheckParams = Schema.Struct({
  steps: Schema.Array(CheckStep).check(Schema.isMinLength(1)),
});

type CatalogDecoder = (event: CatalogEvent) => Option.Option<unknown>;

/** A run's input for an event intake received, or none when the run does not answer it. */
type RequestDecoder = (event: DispatchEvent, context: TriggerContext) => Option.Option<unknown>;

/**
 * What intake reads of one manifest key: the entry's parameter schema, the decoder its parameters bind and, for a run
 * whose body reads it, how the target branch's required set enters its input.
 */
interface ManifestRecipe {
  readonly params: Schema.Decoder<unknown>;
  readonly decoder: (params: unknown, view: EntryView) => Option.Option<RequestDecoder>;
  readonly requiredCheck?: IntakeRun["requiredCheck"];
  readonly pullNumber?: IntakeRun["pullNumber"];
  /** The run starts from a dispatch alone. */
  readonly dispatchOnly?: true;
  /** The run reports under `flare-dispatch/<run>` alone, so its manifest entry names no label. */
  readonly labelless?: true;
  readonly bindCommit?: IntakeRun["bindCommit"];
  readonly bindEntry?: IntakeRun["bindEntry"];
  readonly sourceBase?: IntakeRun["sourceBase"];
}

const recipe = <A>(
  params: Schema.Decoder<A>,
  decoder: (params: A, view: EntryView) => RequestDecoder,
): ManifestRecipe => ({
  params,
  decoder: (raw, view) =>
    Option.map(Schema.decodeUnknownOption(params)(raw), (p) => decoder(p, view)),
});

/** A gate recipe: its catalogue decoder over the webhook's `WebhookDelivery`; it answers no other trigger. */
const gateRecipe = <A>(
  params: Schema.Decoder<A>,
  decoder: (params: A, view: EntryView) => CatalogDecoder,
): ManifestRecipe =>
  recipe(params, (p, view) => {
    const decode = decoder(p, view);
    return (event, context) => Option.flatMap(catalogEventOf(event, context), decode);
  });

/** `pr-review` on a `pull_request` webhook it starts on (FD-AGT-045); a dispatch carries its input whole. */
const prReviewDecoder =
  (params: PrReviewParams): RequestDecoder =>
  (event) =>
    Match.value(event).pipe(
      Match.tag("webhook", (w) =>
        w.event === "pull_request" ? prReviewRequest(w.action, w.payload, params) : Option.none(),
      ),
      Match.orElse(() => Option.none()),
    );

/**
 * The `pr-review` input with whether its check is in the target branch's required set, which decides the
 * `skip-ai-review` label and a `[bot]` author outside `reviewBots` (FD-AGT-092, FD-AGT-093).
 */
const prReviewRequiredCheck = (inputs: unknown, required: boolean): unknown =>
  Option.match(Schema.decodeUnknownOption(PrReviewInput)(inputs), {
    onNone: () => inputs,
    onSome: (input) => withRequiredCheck(input, required),
  });

/** The pull request's base commit a `pr-review` input names, which its review diff reads from (FD-AGT-049). */
const prReviewSourceBase = (inputs: unknown): string | null =>
  Option.match(Schema.decodeUnknownOption(PrReviewInput)(inputs), {
    onNone: () => null,
    onSome: (input) => input.baseSha,
  });

/** The pull request a `pr-review` input names. */
const prReviewPullNumber = (inputs: unknown): number | null =>
  Option.match(Schema.decodeUnknownOption(PrReviewInput)(inputs), {
    onNone: () => null,
    onSome: (input) => input.number,
  });

/**
 * A repository-scoped agentic recipe on its schedule (FD-AGT-118): one execution for the manifest's repository, whose
 * base branch, where its input names one, is the branch the tick pinned the execution to (FD-INT-052). Its manifest
 * entry takes no parameters, and a dispatch decodes its own inputs.
 */
const scheduledRepoDecoder =
  (withBaseBranch: boolean): RequestDecoder =>
  (event) =>
    Match.value(event).pipe(
      Match.tag("cron", (c) => {
        const slash = c.repo.indexOf("/");
        const repo = { owner: c.repo.slice(0, slash), name: c.repo.slice(slash + 1) };
        return Option.some(withBaseBranch ? { repo, baseBranch: c.branch } : { repo });
      }),
      Match.orElse(() => Option.none()),
    );

/** The repository-scoped recipes the tick starts on a manifest entry's schedules (FD-AGT-118). */
const scheduledRepoRecipe = (withBaseBranch: boolean): ManifestRecipe =>
  recipe(Schema.Unknown, () => scheduledRepoDecoder(withBaseBranch));

/**
 * `improve-pr` on its schedule: one execution for the entry's dimension, whose pull request targets the branch the
 * tick pinned the execution to (FD-AGT-060, FD-INT-052).
 */
const improvePrDecoder =
  (params: ImprovePrParams): RequestDecoder =>
  (event) =>
    Match.value(event).pipe(
      Match.tag("cron", (c) => Option.some(improvePrRequest(params, c.repo, c.branch))),
      Match.orElse(() => Option.none()),
    );

/** `check` on a gate event: one execution runs the entry's steps under the entry's label (FD-GATE-017, -019). */
const checkDecoder =
  (params: typeof CheckParams.Type, view: EntryView): CatalogDecoder =>
  (event) =>
    Match.value(event).pipe(
      Match.tag("webhook", ({ delivery }) =>
        Option.map(gateContextOf(delivery), (ctx): CheckInput => ({
          ...ctx,
          ...(view.skipAuthors === undefined ? {} : { skipAuthors: view.skipAuthors }),
          ...(view.label === null ? {} : { label: view.label }),
          steps: params.steps,
        })),
      ),
      Match.orElse(() => Option.none()),
    );

/** The manifest entry's label is the deploy's label, so the dedup key and the serial group agree (FD-GATE-062). */
const labelled = (params: WorkerDeployEntry, label: string | null): WorkerDeployEntry => {
  const { label: _ignored, ...rest } = params;
  return label === null ? rest : { ...rest, label };
};

/**
 * Each manifest key's parameters and request decoder: the gate recipes' (specs/runs/gate.md § Recipes) and the
 * agentic recipes' that intake starts from the manifest (specs/runs/agentic.md § Recipes).
 */
const MANIFEST_RECIPES: Readonly<Record<string, ManifestRecipe>> = {
  check: gateRecipe(CheckParams, checkDecoder),
  oxlint: gateRecipe(OxlintEntrySchema, (p, view) => oxlintDecoder(p, view.skipAuthors)),
  offloadTest: gateRecipe(MatrixEntrySchema, (p, view) => offloadTestDecoder(p, view.skipAuthors)),
  workerDeploy: {
    ...gateRecipe(WorkerDeployEntrySchema, (p, view) =>
      workerDeployDecoder(labelled(p, view.label)),
    ),
    bindEntry: (inputs, listed) =>
      Option.match(Schema.decodeUnknownOption(WorkerDeployEntrySchema)(listed.view.params), {
        onNone: () => CommitBinding.Mismatch({ field: "entry" }),
        onSome: (params) =>
          bindDeployEntry(inputs, {
            entry: labelled(params, listed.view.label),
            commit: { repository: listed.repository, sha: listed.sha, ref: listed.ref },
            defaultBranch: listed.defaultBranch,
          }),
      }),
  },
  deploySmoke: gateRecipe(DeploySmokeEntrySchema, (p) => deploymentStatusDecoder(p)),
  sandboxImage: gateRecipe(SandboxImageEntrySchema, (p) => sandboxImageDecoder(p)),
  // The entry's label is the publish's label, so the dedup key, the check name and the OIDC audience agree (FD-GATE-117).
  imagePublish: gateRecipe(ImagePublishEntrySchema, (p, view) =>
    imagePublishDecoder(view.label === null ? p : { ...p, label: view.label }),
  ),
  // The entry's label is the stack (FD-GATE-133).
  stackDeploy: gateRecipe(StackDeployEntrySchema, (p, view) => stackDeployDecoder(p, view.label)),
  securityGate: {
    ...gateRecipe(SecurityGateEntrySchema, () => securityGateDecoder()),
    labelless: true,
    sourceBase: securityGateSourceBase,
  },
  "pr-review": {
    ...recipe(PrReviewParams, prReviewDecoder),
    requiredCheck: prReviewRequiredCheck,
    pullNumber: prReviewPullNumber,
    sourceBase: prReviewSourceBase,
  },
  "improve-pr": recipe(ImprovePrParams, improvePrDecoder),
  // Starts from a labelled issue through the tick's issue-fix unit, never from an event (FD-INT-075), so its decoder
  // answers none; a dispatch decodes its own inputs.
  "issue-pr": recipe(IssuePrParams, () => () => Option.none()),
  "triage-issues": scheduledRepoRecipe(false),
  "triage-prs": scheduledRepoRecipe(true),
  "spec-drift-pr": scheduledRepoRecipe(true),
  "ci-triage-pr": scheduledRepoRecipe(true),
};

/**
 * The runs that share a manifest key with another but answer other triggers: `security-rescan` reads the
 * `securityGate` entry as `security-gate` does, and starts from a dispatch alone under the check name
 * `flare-dispatch/security-rescan` (FD-GATE-111).
 */
const RUN_RECIPES: Readonly<Record<string, ManifestRecipe>> = {
  "security-rescan": {
    ...gateRecipe(SecurityGateEntrySchema, () => securityRescanDecoder()),
    dispatchOnly: true,
    labelless: true,
    bindCommit: bindScanCommit,
  },
};

/**
 * Whether the run requires `Workspace`, so admission records its source, and the base its source names, for a run
 * whose recipe reads a merge base: `pr-review` and `security-gate` (MAMEKO-ADM-033, MAMEKO-ADM-034).
 */
const sourceOf = (entry: CatalogEntry): Pick<IntakeRun, "requiresWorkspace" | "sourceBase"> => {
  const base = manifestRecipeOf(entry)?.sourceBase;
  return {
    requiresWorkspace: entry.spec.requires.includes("Workspace"),
    ...(base === undefined ? {} : { sourceBase: base }),
  };
};

/**
 * A run's commit binding, where its recipe takes the commit from the dispatch (FD-GATE-112), and its entry binding,
 * where its recipe takes its manifest entry from the default branch's manifest (FD-GATE-145).
 */
const bindCommitOf = (entry: CatalogEntry): Pick<IntakeRun, "bindCommit" | "bindEntry"> => {
  const recipe = manifestRecipeOf(entry);
  return {
    ...(recipe?.bindCommit === undefined ? {} : { bindCommit: recipe.bindCommit }),
    ...(recipe?.bindEntry === undefined ? {} : { bindEntry: recipe.bindEntry }),
  };
};

const manifestRecipeOf = (entry: CatalogEntry): ManifestRecipe | undefined => {
  if (Object.hasOwn(RUN_RECIPES, entry.spec.name)) return RUN_RECIPES[entry.spec.name];
  return entry.manifestKey !== null && Object.hasOwn(MANIFEST_RECIPES, entry.manifestKey)
    ? MANIFEST_RECIPES[entry.manifestKey]
    : undefined;
};

/** A run's request decoder: its manifest key's decoder, bound to the entry's parameters. */
export const requestDecoderOf =
  (entry: CatalogEntry) =>
  (event: DispatchEvent, view: EntryView, context: TriggerContext): Option.Option<unknown> => {
    const found = manifestRecipeOf(entry);
    if (found === undefined) return Option.none();
    return Option.flatMap(found.decoder(view.params, view), (decode) => decode(event, context));
  };

/**
 * The serial group of a request to a run that declares `serialize`: a `worker-deploy` request joins its repository,
 * branch and label's group (FD-GATE-063); an input that does not decode joins none.
 */
const serialKeyOf = (entry: CatalogEntry): Pick<IntakeRun, "serialKey"> => {
  if (entry.spec.serialize !== true) return {};
  if (entry.spec.name === "worker-deploy")
    return {
      serialKey: (inputs) =>
        Option.match(Schema.decodeUnknownOption(WorkerDeployInput)(inputs), {
          onNone: () => null,
          onSome: (i) => workerDeploySerialGroup(i.scope, i.branch, i.entry.label),
        }),
    };
  // One apply at a time per repository and stack (FD-GATE-134).
  if (entry.spec.name === "stack-deploy")
    return {
      serialKey: (inputs) =>
        Option.match(Schema.decodeUnknownOption(StackDeployInput)(inputs), {
          onNone: () => null,
          onSome: (i) => stackDeploySerialGroup(i.scope, i.stack),
        }),
    };
  return {};
};

/**
 * The runs whose input holds a field only intake builds, with the schema a caller's inputs pass instead: a
 * `release-notes` publish starts from a release approval alone (FD-AGT-085 to FD-AGT-087, FD-INT-066).
 */
const CALLER_INPUTS: Readonly<Record<string, Schema.Decoder<unknown>>> = {
  "release-notes": ReleaseNotesRequestInput,
};

const callerInputOfEntry = (entry: CatalogEntry): Pick<IntakeRun, "callerInput"> =>
  Object.hasOwn(CALLER_INPUTS, entry.spec.name)
    ? { callerInput: CALLER_INPUTS[entry.spec.name] as Schema.Decoder<unknown> }
    : {};

const requiredCheckOf = (entry: CatalogEntry): Pick<IntakeRun, "requiredCheck" | "pullNumber"> => {
  const recipe = manifestRecipeOf(entry);
  return {
    ...(recipe?.requiredCheck === undefined ? {} : { requiredCheck: recipe.requiredCheck }),
    ...(recipe?.pullNumber === undefined ? {} : { pullNumber: recipe.pullNumber }),
  };
};

/** A run only the `control` pool serves is pinned to it (MAMEKO-LEASE-107). */
const poolOf = (entry: CatalogEntry): Pick<IntakeRun, "pool"> =>
  entry.executors.length === 1 && entry.executors[0] === "control"
    ? { pool: CONTROL_POOL_NAME }
    : {};

/**
 * A host execution under `production` runs only in a cloud Container, so its request carries the `cloud-only` label
 * and no device takes it (MAMEKO-ISO-001).
 */
const hostExecutionPlacement = (
  deployment: Deployment,
  entry: CatalogEntry,
  placement: { readonly constraints: readonly string[]; readonly labels: readonly string[] },
) =>
  deployment === "production" && entry.hostExecution
    ? { ...placement, labels: [...new Set([...placement.labels, "cloud-only"])] }
    : placement;

/** The deployment's runs; a run the deployment refuses to execute is not in its catalogue. */
export const catalogRuns =
  (deployment: Deployment): RunCatalog =>
  (name) =>
    Match.value(lookupRun(deployment, name)).pipe(
      Match.tag("Available", ({ entry }): IntakeRun | undefined => ({
        name: entry.spec.name,
        params: manifestRecipeOf(entry)?.params ?? Schema.Unknown,
        input: entry.input,
        ...callerInputOfEntry(entry),
        trigger: requestDecoderOf(entry),
        defaultClass: entry.spec.limits.qosClass,
        qosCeiling: entry.spec.limits.qosCeiling,
        hostedModelCalls: entry.spec.needsModel,
        maxDurationSec: entry.spec.limits.maxDurationSec,
        ownsCheck: true,
        gating: true,
        retries: entry.spec.retries,
        grants: { setup: [...entry.spec.grants.setup], agent: [...entry.spec.grants.agent] },
        placement: (inputs) =>
          hostExecutionPlacement(deployment, entry, requestPlacement(entry.spec, inputs)),
        ...serialKeyOf(entry),
        ...requiredCheckOf(entry),
        ...(manifestRecipeOf(entry)?.dispatchOnly === true ? { dispatchOnly: true } : {}),
        ...(manifestRecipeOf(entry)?.labelless === true ? { labelless: true } : {}),
        ...bindCommitOf(entry),
        ...sourceOf(entry),
        ...(isReadOnlyScanRun(entry.spec.name, entry) ? { readOnlyScan: true } : {}),
        ...poolOf(entry),
      })),
      Match.orElse(() => undefined),
    );
