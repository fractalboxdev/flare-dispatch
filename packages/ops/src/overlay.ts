// The operator overlay: a JSON document of values only, decoded against the value schema with every undeclared key
// rejected (specs/operability.md § Template, overlay and rendered configuration, FD-OPS-002 to FD-OPS-004, FD-OPS-056).
import {
  AiGatewayAccountId,
  AiGatewayId,
  type RegistryEntry,
} from "@fractalboxdev/flare-dispatch-agentic";
import {
  ADVISORY_MAX_AGE_DEFAULT_HOURS,
  BundleDigest,
  ScanBundleKey,
} from "@fractalboxdev/flare-dispatch-catalog";
import {
  PolicyRules,
  spendConfigWith,
  type SpendConfig,
} from "@fractalboxdev/flare-dispatch-profile";
import { Effect, Schema } from "effect";
import { decodeStrict, type DecodeIssue } from "./decode.ts";

const NonEmpty = Schema.String.check(Schema.isMinLength(1));
const Count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
const Usd = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));
const Ids = Schema.Record(Schema.String, NonEmpty);
const opt = Schema.optional;

/** Cloudflare script names are single path segments (FD-GATE-146). */
export const WorkerScriptName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9_][a-z0-9_-]{0,255}$/),
);

/** Repository deployment authority, keyed by the canonical GitHub owner/repository. */
export const WorkerDeployScripts = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)),
  Schema.Array(WorkerScriptName),
);

/** Scripts the committed operator templates deploy (FD-GATE-147). */
const PLANE_SCRIPTS = ["flare-dispatch-control-plane", "flare-dispatch-docs"];

/** A repository has no deployment authority over a script the operator deploys. */
export const workerDeployScriptIssues = (
  scripts: typeof WorkerDeployScripts.Type,
  planeScripts: readonly string[] = PLANE_SCRIPTS,
): readonly DecodeIssue[] =>
  Object.entries(scripts).flatMap(([repo, names]) =>
    names.flatMap((name, index) =>
      planeScripts.includes(name)
        ? [{ path: `workerDeploy.scripts.${repo}.${index}`, message: "a plane script is reserved" }]
        : [],
    ),
  );

/** An HTTPS webhook URL or an email address (FD-OPS-056). */
export const AlertSink = NonEmpty.check(
  Schema.makeFilter((s: string) =>
    /^https:\/\/[^\s/]+/.test(s) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)
      ? undefined
      : "an HTTPS URL or an email address",
  ),
);

/** An HTTPS URL. */
const HttpsUrl = NonEmpty.check(
  Schema.makeFilter((s: string) => (/^https:\/\/[^\s/]+/.test(s) ? undefined : "an HTTPS URL")),
);

/**
 * One provider registry entry under `models.registry`, keyed by its entry id (MAMEKO-MDL-020). The route kind stays a
 * string here: the drift check names an unregistered one (FD-MDL-020), and a `workers-ai` entry's rate is checked
 * against its Neurons price there (FD-MDL-022).
 */
export const ModelEntryValues = Schema.Struct({
  providerId: NonEmpty,
  routeKind: NonEmpty,
  serves: Schema.Array(Schema.Literals(["judgment", "transform"])).check(Schema.isMinLength(1)),
  upstreamModel: NonEmpty,
  providerPath: opt(NonEmpty),
  inputPriceMicroUsdPerMTok: opt(Usd),
  outputPriceMicroUsdPerMTok: opt(Usd),
  neuronsPerMTok: opt(Schema.Struct({ input: Usd, output: Usd })),
  contextWindow: opt(Count),
  weights: opt(NonEmpty),
  quantization: opt(NonEmpty),
  /** `decide` for a model that takes decide requests natively, such as `@cf/cloudflare/clef` (FD-MDL-074). */
  api: opt(Schema.Literals(["chat", "decide"])),
});

/**
 * The overlay's `spend` values in USD: `B`, `F`, the release reserve, `R_ops`, `R_m,min`, `D` and the overhead factor
 * (specs/profile.md § Spend configuration). The control plane's `SPEND` var holds the same struct with every value set.
 */
export const SpendValues = Schema.Struct({
  budgetUsd: opt(Usd),
  fixedUsd: opt(Usd),
  releaseReserveUsd: opt(Usd),
  opsReserveUsd: opt(Usd),
  measuredReserveMinUsd: opt(Usd),
  measuredReserveDays: opt(Count),
  overheadFactor: opt(Schema.Number.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type SpendValues = typeof SpendValues.Type;

/**
 * One `dispatch.scoped` entry: an automated caller of read-only scan runs, the runs and repositories it may name and
 * the class ceiling its dispatches resolve under (specs/interfaces.md FD-IFC-089 to FD-IFC-093). The ceiling stays a
 * string here: the drift check names an entry whose ceiling is neither `interactive` nor `batch` (FD-OPS-092).
 */
export const ScopedDispatchEntry = Schema.Struct({
  identity: NonEmpty,
  runs: Schema.Array(NonEmpty).check(Schema.isMinLength(1)),
  repositories: Schema.Array(NonEmpty).check(Schema.isMinLength(1)),
  classCeiling: NonEmpty,
});
export type ScopedDispatchEntry = typeof ScopedDispatchEntry.Type;

/** Every value path the overlay may hold; nothing else (FD-OPS-002). */
export const OverlayValues = Schema.Struct({
  accountId: AiGatewayAccountId,
  d1: Ids,
  kv: opt(Ids),
  r2: Ids,
  /**
   * The id of the account R2 API token the object-store presigner signs with, which is the Access Key ID the Worker
   * secret `R2_PRESIGN_ACCESS_KEY_ID` holds; the drift check reads its policies (FD-CACHE-091).
   */
  presign: opt(Schema.Struct({ tokenId: NonEmpty })),
  hostnames: Ids,
  access: Schema.Struct({ teamDomain: NonEmpty, aud: NonEmpty }),
  operators: Schema.Array(NonEmpty).check(Schema.isMinLength(1)),
  dispatchers: opt(Schema.Array(NonEmpty)),
  /** The Access identities the tightening operator routes admit (specs/interfaces.md FD-IFC-095). */
  containment: opt(Schema.Array(NonEmpty)),
  /** The GitHub App's id and slug, and the repository the synthetic webhook canary pushes to (FD-OPS-038). */
  github: Schema.Struct({ appId: NonEmpty, appSlug: NonEmpty, fixtureRepo: NonEmpty }),
  intake: opt(Schema.Struct({ webhookEvents: opt(Schema.Array(NonEmpty)) })),
  dispatch: opt(
    Schema.Struct({
      oidcAudience: opt(NonEmpty),
      scoped: opt(Schema.Array(ScopedDispatchEntry)),
    }),
  ),
  executors: Schema.Struct({ planeId: NonEmpty }),
  alerts: Schema.Struct({ sink: AlertSink, webhookSilentHours: opt(Count) }),
  spend: opt(SpendValues),
  pools: opt(Schema.Record(Schema.String, Schema.Struct({ maxInstances: Count }))),
  workerDeploy: opt(Schema.Struct({ scripts: WorkerDeployScripts })),
  aws: opt(
    Schema.Struct({
      budgetUsd: opt(Usd),
      /** The ECS launcher's IAM role; required to prove an IAM Budgets action stops that launcher. */
      launcherRoleArn: opt(NonEmpty),
      launchCap: opt(Count),
      egressProxy: opt(NonEmpty),
      imageRegistry: opt(NonEmpty),
    }),
  ),
  gha: opt(
    Schema.Struct({
      concurrencyCap: opt(Count),
      runnerRepo: opt(NonEmpty),
      workflow: opt(NonEmpty),
    }),
  ),
  egress: opt(Schema.Struct({ targetPatterns: Schema.Array(NonEmpty) })),
  models: opt(
    Schema.Struct({
      registry: opt(Schema.Record(Schema.String, ModelEntryValues)),
      fallbackPriceUsdPerMTok: opt(Usd),
      bucketShares: opt(Schema.Record(Schema.String, Schema.Number)),
      breaker: opt(Schema.Number),
      /**
       * The `bedrock` route's region and the role the control plane assumes for it (specs/model-gateway.md
       * FD-MDL-070); the `AssumeRole` call is signed with the Worker secrets `BEDROCK_ACCESS_KEY_ID` and
       * `BEDROCK_SECRET_ACCESS_KEY`.
       */
      bedrock: opt(Schema.Struct({ region: NonEmpty, roleArn: NonEmpty })),
      /** An authenticated AI Gateway; the API token resides in the AI_GATEWAY_TOKEN Worker secret. */
      aiGateway: opt(Schema.Struct({ id: AiGatewayId })),
    }),
  ),
  /**
   * Each repository's policy rules, keyed `<owner>/<repo>`: the class rules of class resolution and the repository's
   * confidentiality mode, which policy sync checks before the deploy writes anything (FD-PROF-025).
   */
  policy: opt(Schema.Struct({ rules: opt(PolicyRules) })),
  /**
   * The security gate's scan bundle and advisory snapshots (specs/operability.md § Overlay keys): the pinned envelope's
   * SHA-256, its file relative to the repository root, the keys that may sign it with their deploy-verification
   * windows, the OSV ecosystems `advisory-refresh` stores and the snapshot age a scan accepts.
   */
  scan: opt(
    Schema.Struct({
      bundleDigest: opt(BundleDigest),
      bundleFile: opt(NonEmpty),
      bundleKeys: opt(Schema.Array(ScanBundleKey)),
      advisoryEcosystems: opt(Schema.Array(NonEmpty)),
      advisoryMaxAgeHours: opt(Count),
    }),
  ),
  /**
   * The HTTPS URL that receives job and verdict records; set, the profile declares `job.record` and `verdict.record`
   * from phase 2 (specs/github-output.md § Job and verdict records, FD-GH-093).
   */
  records: opt(Schema.Struct({ url: HttpsUrl })),
  provenance: opt(
    Schema.Struct({
      attestationMaxAgeDays: opt(Count),
      reattestIntervalDays: opt(Count),
      auditRate: opt(Schema.Number),
      statementRetentionDays: opt(Count),
    }),
  ),
});
export type OverlayValues = typeof OverlayValues.Type;

/** `fd deploy` refused the overlay before any Cloudflare state changed; each issue names its path. */
export class OverlayRejected extends Schema.TaggedError<OverlayRejected>()("OverlayRejected", {
  issues: Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
}) {}

/** `attestation_max_age` where the overlay sets none: 10 days (FD-PROV-016). */
export const ATTESTATION_MAX_AGE_DEFAULT_DAYS = 10;
/** The statement retention where the overlay sets none: 400 days (FD-PROV-075). */
export const STATEMENT_RETENTION_DEFAULT_DAYS = 400;
/** `reattest_interval` where the overlay sets none: 7 days (FD-PROV-030). */
export const REATTEST_INTERVAL_DEFAULT_DAYS = 7;
/** The margin `attestation_max_age` keeps over `reattest_interval`: 48 h. */
export const REATTEST_MARGIN_HOURS = 48;

/**
 * The cross-field rules of the overlay's provenance values: `attestation_max_age` is at least `reattest_interval` plus
 * 48 h, each at its default where the overlay sets none (FD-PROV-077). Below that, a device that re-attests on time
 * still outlives its last attestation, and its statements answer `attestation-expired` (FD-PROV-016).
 */
export const provenanceIssues = (overlay: OverlayValues): readonly DecodeIssue[] => {
  const maxAge = overlay.provenance?.attestationMaxAgeDays ?? ATTESTATION_MAX_AGE_DEFAULT_DAYS;
  const interval = overlay.provenance?.reattestIntervalDays ?? REATTEST_INTERVAL_DEFAULT_DAYS;
  return maxAge * 24 >= interval * 24 + REATTEST_MARGIN_HOURS
    ? []
    : [
        {
          path: "provenance.attestationMaxAgeDays",
          message: `attestation_max_age (${maxAge} d) is below reattest_interval (${interval} d) plus ${REATTEST_MARGIN_HOURS} h`,
        },
      ];
};

/** Parses and decodes an overlay document (FD-OPS-003, FD-OPS-004, FD-OPS-056, FD-PROV-077). */
export const decodeOverlay = (text: string) =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (e) =>
        new OverlayRejected({ issues: [{ path: "", message: `not JSON: ${String(e)}` }] }),
    });
    const overlay = yield* decodeStrict(OverlayValues, parsed).pipe(
      Effect.mapError((issues: readonly DecodeIssue[]) => new OverlayRejected({ issues })),
    );
    const issues = [
      ...provenanceIssues(overlay),
      ...workerDeployScriptIssues(overlay.workerDeploy?.scripts ?? {}),
    ];
    if (issues.length > 0) return yield* new OverlayRejected({ issues });
    return overlay;
  });

const micro = (usd: number | undefined) => (usd === undefined ? undefined : Math.round(usd * 1e6));

/** The spend configuration a set of spend values delivers, each unset value at its default (FD-PROF-054). */
export const spendConfigFrom = (s: SpendValues = {}): SpendConfig => {
  const release = micro(s.releaseReserveUsd);
  return spendConfigWith({
    ...(s.budgetUsd === undefined ? {} : { budget: micro(s.budgetUsd)! }),
    ...(s.fixedUsd === undefined ? {} : { fixed: micro(s.fixedUsd)! }),
    ...(s.opsReserveUsd === undefined ? {} : { ops_reserve: micro(s.opsReserveUsd)! }),
    ...(s.measuredReserveMinUsd === undefined
      ? {}
      : { measured_reserve_min: micro(s.measuredReserveMinUsd)! }),
    ...(s.measuredReserveDays === undefined
      ? {}
      : { measured_reserve_days: s.measuredReserveDays }),
    ...(s.overheadFactor === undefined ? {} : { overhead_factor: s.overheadFactor }),
    ...(release === undefined ? {} : { reserves: { "release-reserve": release } }),
  });
};

/** The spend configuration the overlay delivers, each unset value at its default (FD-PROF-054, FD-OPS-083). */
export const spendConfigOf = (overlay: OverlayValues): SpendConfig =>
  spendConfigFrom(overlay.spend);

/**
 * The overlay's spend values with every one the overlay leaves out at its default, in USD: what a template's
 * `{{spend}}` and `{{spend.<key>}}` placeholders render (FD-PROF-054).
 */
export const spendValuesOf = (overlay: OverlayValues): Required<SpendValues> => {
  const c = spendConfigOf(overlay);
  return {
    budgetUsd: c.budget / 1e6,
    fixedUsd: c.fixed / 1e6,
    releaseReserveUsd: (c.reserves["release-reserve"] ?? 0) / 1e6,
    opsReserveUsd: c.ops_reserve / 1e6,
    measuredReserveMinUsd: c.measured_reserve_min / 1e6,
    measuredReserveDays: c.measured_reserve_days,
    overheadFactor: c.overhead_factor,
  };
};

/** The overlay's policy rules, none for a repository the overlay names no rule for (FD-PROF-025). */
export const policyRulesOf = (overlay: OverlayValues): PolicyRules => overlay.policy?.rules ?? {};

/** `models.fallbackPriceUsdPerMTok` where the overlay sets none (MAMEKO-MDL-022). */
export const MODEL_FALLBACK_PRICE_DEFAULT_USD_PER_MTOK = 75;

/** One provider registry entry as the control plane's model route reads it. */
export interface RoutedModelEntry {
  readonly providerId: string;
  readonly routeKind: string;
  readonly serves: readonly ("judgment" | "transform")[];
  readonly upstreamModel: string;
  readonly providerPath?: string;
  readonly inputPriceMicroUsdPerMTok?: number;
  readonly outputPriceMicroUsdPerMTok?: number;
  /** Whether the entry takes decide requests natively (FD-MDL-074, FD-MDL-075); a chat entry when absent. */
  readonly api?: "chat" | "decide";
}

/**
 * The overlay's provider registry with the fields the model route reads, each entry's in one order, so a rendered
 * configuration is the same text whichever way the overlay was read; none where the overlay sets none.
 */
const routedRegistryOf = (overlay: OverlayValues): Readonly<Record<string, RoutedModelEntry>> =>
  Object.fromEntries(
    Object.entries(overlay.models?.registry ?? {}).map(([id, e]) => [
      id,
      {
        providerId: e.providerId,
        routeKind: e.routeKind,
        serves: e.serves,
        upstreamModel: e.upstreamModel,
        ...(e.providerPath === undefined ? {} : { providerPath: e.providerPath }),
        ...(e.inputPriceMicroUsdPerMTok === undefined
          ? {}
          : { inputPriceMicroUsdPerMTok: e.inputPriceMicroUsdPerMTok }),
        ...(e.outputPriceMicroUsdPerMTok === undefined
          ? {}
          : { outputPriceMicroUsdPerMTok: e.outputPriceMicroUsdPerMTok }),
        ...(e.api === undefined ? {} : { api: e.api }),
      },
    ]),
  );

/** The values a template's placeholders resolve against (`renderValuesOf`). */
export type RenderValues = Omit<
  OverlayValues,
  | "spend"
  | "policy"
  | "dispatchers"
  | "containment"
  | "intake"
  | "dispatch"
  | "provenance"
  | "scan"
  | "records"
  | "models"
  | "workerDeploy"
> & {
  /** Each hostname's HTTPS origin: `https://<hostname>`, the origin the Worker names in leases and links. */
  readonly origins: { readonly dispatcher: string };
  /**
   * The provider registry, none where the overlay sets none, so the model route serves no hosted call, and the fallback
   * price at its 75 USD per million tokens default where the overlay sets none (MAMEKO-MDL-022).
   */
  readonly models: Omit<
    NonNullable<OverlayValues["models"]>,
    "registry" | "bedrock" | "aiGateway"
  > & {
    readonly registry: Readonly<Record<string, RoutedModelEntry>>;
    readonly fallbackPriceUsdPerMTok: number;
    /** The `bedrock` route's region and role, each empty where the overlay sets none, so the route is not held. */
    readonly bedrock: { readonly region: string; readonly roleArn: string };
    readonly aiGateway: { readonly id: string };
  };
  /** `records.url`, empty where the overlay sets none, so the control plane declares no record kind. */
  readonly records: { readonly url: string };
  /**
   * `bundleDigest`, empty where the overlay pins none, so a scan records `config: scan bundle not pinned`
   * (FD-GATE-101); `advisoryEcosystems`, none where the overlay sets none, so `advisory-refresh` stores no archive; and
   * `advisoryMaxAgeHours` at its 48 h default where the overlay sets none (FD-OPS-103).
   */
  readonly scan: NonNullable<OverlayValues["scan"]> & {
    readonly bundleDigest: string;
    readonly advisoryEcosystems: readonly string[];
    readonly advisoryMaxAgeHours: number;
  };
  /**
   * `attestationMaxAgeDays` at its 10-day default (FD-PROV-016) and `statementRetentionDays` at its 400-day default
   * (FD-PROV-075) where the overlay sets none.
   */
  readonly provenance: NonNullable<OverlayValues["provenance"]> & {
    readonly attestationMaxAgeDays: number;
    readonly statementRetentionDays: number;
  };
  readonly spend: Required<SpendValues>;
  readonly policy: { readonly rules: PolicyRules };
  readonly dispatchers: readonly string[];
  readonly workerDeploy: { readonly scripts: typeof WorkerDeployScripts.Type };
  /** The `containment` identities, none where the overlay names none, which admits no containment caller (FD-IFC-095). */
  readonly containment: readonly string[];
  /** `null` where the overlay sets no list: absent admits every supported event, `[]` none (FD-INT-027). */
  readonly intake: { readonly webhookEvents: readonly string[] | null };
  /**
   * `oidcAudience` empty where the overlay sets none, which refuses every Actions token, and `scoped` empty where it
   * sets none, which admits no scoped caller (FD-IFC-089).
   */
  readonly dispatch: {
    readonly oidcAudience: string;
    readonly scoped: readonly ScopedDispatchEntry[];
  };
};

/**
 * The values a template's placeholders resolve against: the overlay, its spend values completed with their defaults,
 * its policy rules, dispatchers and containment identities, an empty set where it holds none, its Actions OIDC audience, empty where it sets
 * none, its `dispatch.scoped` entries, none where it sets none (FD-IFC-089), its intake webhook events, `null` where it sets none, so the rendered Worker tells an absent list (every
 * supported event) from an empty one (none) (FD-INT-027), its `attestation_max_age` in days, at its default where
 * it sets none (FD-PROV-016), its scan bundle pin, empty where it pins none (FD-GATE-101), its statement retention in days, at its default where it sets none (FD-PROV-075), its advisory ecosystems,
 * none where it sets none (FD-OPS-100), its advisory snapshot
 * age, at its default where it sets none (FD-OPS-103), its `records.url`, empty where it sets none (FD-GH-093), and its
 * provider registry, none where it sets none, with its fallback price at its default where it sets none and the
 * `bedrock` route's region and role, empty where it sets none (FD-MDL-070).
 */
export const renderValuesOf = (overlay: OverlayValues): RenderValues => ({
  ...overlay,
  origins: { dispatcher: `https://${overlay.hostnames.dispatcher}` },
  spend: spendValuesOf(overlay),
  policy: { ...overlay.policy, rules: policyRulesOf(overlay) },
  dispatchers: overlay.dispatchers ?? [],
  workerDeploy: { scripts: overlay.workerDeploy?.scripts ?? {} },
  containment: overlay.containment ?? [],
  intake: { webhookEvents: overlay.intake?.webhookEvents ?? null },
  dispatch: {
    oidcAudience: overlay.dispatch?.oidcAudience ?? "",
    scoped: overlay.dispatch?.scoped ?? [],
  },
  records: { url: overlay.records?.url ?? "" },
  models: {
    ...overlay.models,
    registry: routedRegistryOf(overlay),
    fallbackPriceUsdPerMTok:
      overlay.models?.fallbackPriceUsdPerMTok ?? MODEL_FALLBACK_PRICE_DEFAULT_USD_PER_MTOK,
    bedrock: {
      region: overlay.models?.bedrock?.region ?? "",
      roleArn: overlay.models?.bedrock?.roleArn ?? "",
    },
    aiGateway: { id: overlay.models?.aiGateway?.id ?? "" },
  },
  scan: {
    ...overlay.scan,
    bundleDigest: overlay.scan?.bundleDigest ?? "",
    advisoryEcosystems: overlay.scan?.advisoryEcosystems ?? [],
    advisoryMaxAgeHours: overlay.scan?.advisoryMaxAgeHours ?? ADVISORY_MAX_AGE_DEFAULT_HOURS,
  },
  provenance: {
    ...overlay.provenance,
    attestationMaxAgeDays:
      overlay.provenance?.attestationMaxAgeDays ?? ATTESTATION_MAX_AGE_DEFAULT_DAYS,
    statementRetentionDays:
      overlay.provenance?.statementRetentionDays ?? STATEMENT_RETENTION_DEFAULT_DAYS,
  },
});

/** The overlay's provider registry as the deploy check reads it, each entry under its key as its id. */
export const modelRegistryOf = (overlay: OverlayValues): readonly RegistryEntry[] =>
  Object.entries(overlay.models?.registry ?? {}).map(([id, e]) => ({
    id,
    providerId: e.providerId,
    routeKind: e.routeKind,
    serves: e.serves,
    upstreamModel: e.upstreamModel,
    ...(e.providerPath === undefined ? {} : { providerPath: e.providerPath }),
    ...(e.api === undefined ? {} : { api: e.api }),
    ...(e.inputPriceMicroUsdPerMTok === undefined
      ? {}
      : { inputPriceMicroUsdPerMTok: e.inputPriceMicroUsdPerMTok }),
    ...(e.outputPriceMicroUsdPerMTok === undefined
      ? {}
      : { outputPriceMicroUsdPerMTok: e.outputPriceMicroUsdPerMTok }),
    ...(e.neuronsPerMTok === undefined ? {} : { neuronsPerMTok: e.neuronsPerMTok }),
  }));

/**
 * A complete overlay of placeholder values, for CI's dry run and the drift check on every pull request. Its provider
 * registry holds one entry per route kind FlareDispatch registers, each priced as the deploy check requires.
 */
export const placeholderOverlay: OverlayValues = {
  accountId: "00000000000000000000000000000000",
  d1: { DB: "00000000-0000-0000-0000-000000000000" },
  kv: { CONFIG: "00000000000000000000000000000000" },
  r2: { CACHE: "flare-dispatch-cache", ARTIFACTS: "flare-dispatch-artifacts" },
  presign: { tokenId: "00000000000000000000000000000000" },
  hostnames: { dispatcher: "dispatch.example.com", docs: "docs.example.com" },
  access: { teamDomain: "example.cloudflareaccess.com", aud: "placeholder-aud" },
  operators: ["operator@example.com"],
  github: { appId: "0", appSlug: "flare-dispatch", fixtureRepo: "example/canary" },
  executors: { planeId: "flare-dispatch" },
  alerts: { sink: "https://alerts.example.com/hook" },
  models: {
    registry: {
      "workers-ai-example": {
        providerId: "workers-ai",
        routeKind: "workers-ai",
        serves: ["transform"],
        upstreamModel: "@cf/example/model",
        neuronsPerMTok: { input: 25_608, output: 75_147 },
        inputPriceMicroUsdPerMTok: 25_608 * 11,
        outputPriceMicroUsdPerMTok: 75_147 * 11,
      },
      "bedrock-example": {
        providerId: "bedrock",
        routeKind: "bedrock",
        serves: ["judgment"],
        upstreamModel: "example.model-v1",
        inputPriceMicroUsdPerMTok: 3_000_000,
        outputPriceMicroUsdPerMTok: 15_000_000,
      },
    },
    bedrock: {
      region: "us-east-1",
      roleArn: "arn:aws:iam::000000000000:role/flare-dispatch-bedrock",
    },
  },
};
