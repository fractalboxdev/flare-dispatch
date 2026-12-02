// The control plane's model route, `POST /v1/model/completions` (specs/interfaces.md § Surfaces and their identity
// gates, specs/model-gateway.md): one `ModelCompletionRequest` of an execution through the model gateway.
//
// - The route accepts only a model-lease token the control plane minted for the execution at its current epoch,
//   expiring at its `deadline_at`, under the `MODEL_LEASE_SECRET` Worker secret (`lease-token.ts`). It checks the token
//   before it reads the body (MAMEKO-MDL-041), and a token for an epoch that is not the execution's current one, for
//   an execution that has ended, or for a lease whose credentials were revoked is `lease_stale` (MAMEKO-MDL-040,
//   MAMEKO-ISO-054). A lease's end revokes its token at once (MAMEKO-ISO-053, MAMEKO-HOST-052).
// - The token is minted into the lease's `credentials` under the grant name `model-gateway`, the credential the egress
//   proxy attaches to a request to this route (FD-AGT-010); the run's input holds none. A Container pool's controller
//   mints it for each launch as the `model-gateway` grant's credential, which the Container's outbound handler sends as
//   the request's `authorization` (MAMEKO-ISO-052, MAMEKO-HOST-050).
// - A call routes by the repository's confidentiality mode: a scope that is not `non-confidential` reaches no hosted
//   model (MAMEKO-MDL-008), so the call is `model_route_refused`. A hosted call goes to the first entry of the provider
//   registry that serves its tier on a route kind this deploy holds: `workers-ai` through the `AI` binding, and
//   `bedrock` where the deploy names `models.bedrock.region` and `models.bedrock.roleArn` and holds the Worker secrets
//   `BEDROCK_ACCESS_KEY_ID` and `BEDROCK_SECRET_ACCESS_KEY` (FD-MDL-020). The `bedrock` route signs each InvokeModel
//   with SigV4 under the role's credentials from an STS `AssumeRole` signed under those secrets, reused until 5 min
//   before they expire (FD-MDL-024, FD-MDL-070).
// - Spend: the gateway reserves the call maximum against the execution's model allowance in `model_calls` before the
//   upstream request and settles at the provider-reported cost (MAMEKO-MDL-025 to MAMEKO-MDL-028), pricing a
//   `workers-ai` entry only at its stated rate (FD-MDL-021). The model-call record goes to the Worker log with no
//   prompt, completion or credential (MAMEKO-MDL-072, MAMEKO-MDL-024).
import {
  apiError,
  errorBody,
  statusOfError,
  type ErrorCode,
} from "@fractalboxdev/flare-dispatch-api";
import {
  bedrockRoute,
  cachedAssumeRole,
  DecideRequest,
  decideProblem,
  decideText,
  FD_ROUTE_KINDS,
  sendFdHostedCall,
  Tier,
  workersAiRoute,
  type FdRouteKind,
  type WorkersAiBinding,
} from "@fractalboxdev/flare-dispatch-agentic";
import {
  lookupRun,
  MODEL_GATEWAY_PATH,
  type CatalogEntry,
} from "@fractalboxdev/flare-dispatch-catalog";
import { routeModelCall } from "@fractalboxdev/mameko-kernel";
import { d1AllowanceStore, type D1Like } from "@fractalboxdev/mameko-host-cloudflare/d1";
import { AllowanceStore } from "@fractalboxdev/mameko-ports";
import { Effect, Match, Option, Schema } from "effect";
import { MODEL_COMPLETIONS_PATH } from "./cloud-lease.ts";
import { deployment } from "./config.ts";
import { repositoryConfidentiality, type ConfidentialityEnv } from "./dev-repository.ts";
import {
  bearerOf,
  leaseTokensRevoked,
  signLeaseToken,
  verifyLeaseToken,
  type LeaseTokenScope,
} from "./lease-token.ts";

/** The largest model request the route reads, and the `model-gateway` grant passes. */
export const MODEL_REQUEST_MAX_BYTES = 4 * 1024 * 1024;

/** The lease credential's name: the grant whose requests the egress proxy attaches it to. */
export const MODEL_LEASE_CREDENTIAL = "model-gateway";

export const MODEL_LEASE_TOKEN_LABEL = "flare-dispatch/model-lease/v1";
const MODEL_LEASE_TOKEN = { version: "ml1", label: MODEL_LEASE_TOKEN_LABEL } as const;

/** The bindings the model route reads. */
export interface ModelGatewayEnv extends ConfidentialityEnv {
  readonly DB: D1Like;
  /** The Worker secret model-lease tokens derive from, distinct from every other key; unset, no lease carries one. */
  readonly MODEL_LEASE_SECRET?: string;
  /** The Workers AI binding, the `workers-ai` route's only credential. */
  readonly AI?: WorkersAiBinding;
  /** The rendered `{{models.registry}}`: the provider registry, keyed by model entry id. */
  readonly MODEL_REGISTRY?: unknown;
  /** The rendered `{{models.fallbackPriceUsdPerMTok}}`, 75 where the overlay sets none (MAMEKO-MDL-022). */
  readonly MODEL_FALLBACK_PRICE_USD_PER_MTOK?: unknown;
  /** The rendered `{{models.bedrock.region}}`: the region of the `bedrock` route's STS and Bedrock runtime endpoints. */
  readonly MODEL_BEDROCK_REGION?: unknown;
  /** The rendered `{{models.bedrock.roleArn}}`: the role the control plane assumes for the `bedrock` route. */
  readonly MODEL_BEDROCK_ROLE_ARN?: unknown;
  /** The Worker secrets the `AssumeRole` call is signed with; neither reaches an executor. */
  readonly BEDROCK_ACCESS_KEY_ID?: string;
  readonly BEDROCK_SECRET_ACCESS_KEY?: string;
}

export const signModelLeaseToken = (secret: string, scope: LeaseTokenScope): Promise<string> =>
  signLeaseToken(MODEL_LEASE_TOKEN, secret, scope);

/**
 * A lease's model credential: a model-lease token bound to the execution at the lease's epoch, expiring at
 * `deadline_at`, under the grant name the egress proxy attaches it for. None for a run that calls no model, or on a
 * deploy without the secret.
 */
export const leaseModelCredentials = async (
  env: Pick<ModelGatewayEnv, "MODEL_LEASE_SECRET">,
  entry: Pick<CatalogEntry, "agentic"> | null,
  lease: LeaseTokenScope,
): Promise<Readonly<Record<string, string>>> => {
  const secret = env.MODEL_LEASE_SECRET;
  if (entry?.agentic?.declaration.needsModel !== true || secret === undefined || secret === "")
    return {};
  return { [MODEL_LEASE_CREDENTIAL]: await signModelLeaseToken(secret, lease) };
};

/**
 * The `model-gateway` grant's credential for one Container launch: the lease's model-lease token as a bearer
 * credential, expiring at the lease's `deadline_at` (MAMEKO-HOST-050, MAMEKO-HOST-051). A deploy without the secret
 * names no minted grant, so the controller never asks it for one.
 */
export const mintModelLeaseCredential = async (
  env: Pick<ModelGatewayEnv, "MODEL_LEASE_SECRET">,
  lease: LeaseTokenScope,
): Promise<{ readonly credential: string; readonly expiresAt: number }> => {
  const secret = env.MODEL_LEASE_SECRET;
  if (secret === undefined || secret === "")
    throw new Error("model-gateway: this deploy holds no model-lease secret");
  return {
    credential: `Bearer ${await signModelLeaseToken(secret, lease)}`,
    expiresAt: lease.expiresAt,
  };
};

/** One provider registry entry as the `MODEL_REGISTRY` var carries it (MAMEKO-MDL-020). */
const RegistryEntry = Schema.Struct({
  providerId: Schema.NonEmptyString,
  routeKind: Schema.NonEmptyString,
  serves: Schema.Array(Tier).check(Schema.isMinLength(1)),
  upstreamModel: Schema.NonEmptyString,
  inputPriceMicroUsdPerMTok: Schema.optionalKey(Schema.Number),
  outputPriceMicroUsdPerMTok: Schema.optionalKey(Schema.Number),
  /** `decide` for a model that takes decide requests natively (FD-MDL-074); `chat` where unset. */
  api: Schema.optionalKey(Schema.Literals(["chat", "decide"])),
});
const decodeRegistry = Schema.decodeUnknownOption(Schema.Record(Schema.String, RegistryEntry));

/** A var as the Worker receives it: rendered as its JSON value, or hand-set as JSON text. */
const varValue = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/** The provider registry in entry order; none where the var is unset or does not decode. */
const registryOf = (env: Pick<ModelGatewayEnv, "MODEL_REGISTRY">) =>
  Option.match(decodeRegistry(varValue(env.MODEL_REGISTRY) ?? {}), {
    onNone: () => [],
    onSome: (entries) => Object.entries(entries).map(([id, e]) => ({ id, ...e })),
  });

const fallbackPriceOf = (env: Pick<ModelGatewayEnv, "MODEL_FALLBACK_PRICE_USD_PER_MTOK">) => {
  const value = varValue(env.MODEL_FALLBACK_PRICE_USD_PER_MTOK);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
};

/** A var's text, trimmed; none where it is unset, empty or not text. */
const textOf = (raw: unknown): string | undefined => {
  const value = varValue(raw) ?? raw;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
};

/** The role session name the `bedrock` route's `AssumeRole` calls carry, which the role's CloudTrail records show. */
export const BEDROCK_SESSION_NAME = "flare-dispatch-model-gateway";

/**
 * The assumed role's credentials by `fetch`, region, role and base key, kept for the isolate's lifetime so a call
 * reuses them until they near expiry (FD-MDL-070).
 */
const assumedRoles = new WeakMap<
  typeof globalThis.fetch,
  Map<string, ReturnType<typeof cachedAssumeRole>>
>();

type HostedRoute = ReturnType<typeof bedrockRoute>;

/** The `bedrock` route where the deploy names its region and role and holds the base secrets; none otherwise. */
const bedrockOf = (
  env: Pick<
    ModelGatewayEnv,
    | "MODEL_BEDROCK_REGION"
    | "MODEL_BEDROCK_ROLE_ARN"
    | "BEDROCK_ACCESS_KEY_ID"
    | "BEDROCK_SECRET_ACCESS_KEY"
  >,
  fetch: typeof globalThis.fetch,
): HostedRoute | undefined => {
  const region = textOf(env.MODEL_BEDROCK_REGION);
  const roleArn = textOf(env.MODEL_BEDROCK_ROLE_ARN);
  const accessKeyId = env.BEDROCK_ACCESS_KEY_ID;
  const secretAccessKey = env.BEDROCK_SECRET_ACCESS_KEY;
  if (
    region === undefined ||
    roleArn === undefined ||
    accessKeyId === undefined ||
    accessKeyId === "" ||
    secretAccessKey === undefined ||
    secretAccessKey === ""
  )
    return undefined;
  const byFetch = assumedRoles.get(fetch) ?? new Map();
  assumedRoles.set(fetch, byFetch);
  const key = `${region}\n${roleArn}\n${accessKeyId}`;
  const credentials =
    byFetch.get(key) ??
    cachedAssumeRole({
      region,
      roleArn,
      sessionName: BEDROCK_SESSION_NAME,
      credentials: { accessKeyId, secretAccessKey },
      fetch,
    });
  byFetch.set(key, credentials);
  return bedrockRoute({ region, credentials, fetch });
};

/**
 * The registered route kinds this deploy holds a route for: `workers-ai` with the `AI` binding, and `bedrock` with its
 * region, role and base secrets.
 */
const routesOf = (
  env: Pick<
    ModelGatewayEnv,
    | "AI"
    | "MODEL_BEDROCK_REGION"
    | "MODEL_BEDROCK_ROLE_ARN"
    | "BEDROCK_ACCESS_KEY_ID"
    | "BEDROCK_SECRET_ACCESS_KEY"
  >,
  fetch: typeof globalThis.fetch,
): Partial<Record<FdRouteKind, HostedRoute>> => {
  const bedrock = bedrockOf(env, fetch);
  return {
    ...(env.AI === undefined ? {} : { "workers-ai": workersAiRoute(env.AI) }),
    ...(bedrock === undefined ? {} : { bedrock }),
  };
};

/**
 * A decide call's answer from any entry: a decide entry's body as it is, and a chat entry's text read as the flat JSON
 * of chosen options, keeping only answers that name one of their question's options (FD-MDL-076).
 */
const decideBody = (decide: DecideRequest, body: unknown): unknown => {
  if ((body as { answers?: unknown } | null)?.answers !== undefined) return body;
  const text = (body as { text?: unknown } | null)?.text;
  let flat: unknown;
  try {
    flat = typeof text === "string" ? JSON.parse(extractJsonObject(text)) : undefined;
  } catch {
    flat = undefined;
  }
  const answers: Record<string, { choice: string }> = {};
  for (const [id, q] of Object.entries(decide.questions)) {
    const choice = (flat as Record<string, unknown> | undefined)?.[id];
    const option = typeof choice === "number" ? String(choice) : choice;
    if (typeof option === "string" && Object.hasOwn(q.criteria, option))
      answers[id] = { choice: option };
  }
  return { text: decideText(answers), answers };
};

/** The first `{` to the last `}` of a chat answer, which may wrap its JSON in prose or a code fence. */
const extractJsonObject = (text: string): string => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? text.slice(start, end + 1) : text;
};

const isRouteKind = (kind: string): kind is FdRouteKind =>
  (FD_ROUTE_KINDS as readonly string[]).includes(kind);

/**
 * The request body a job's model client sends: chat messages, or a decide call (FD-MDL-074), which carries the messages
 * a chat entry answers it from beside the questions a decide entry answers natively.
 */
const CompletionRequest = Schema.Struct({
  call_site: Schema.String,
  tier: Tier,
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["system", "user", "assistant"]),
      content: Schema.String,
    }),
  ).check(Schema.isMinLength(1)),
  max_tokens: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  decide: Schema.optionalKey(DecideRequest),
});
const decodeRequest = Schema.decodeUnknownOption(CompletionRequest);

/** A refusal in the error model's shape (FD-IFC-009). */
const refuse = (code: ErrorCode, message: string) => {
  const error = apiError(code, message);
  return Response.json(errorBody(error, crypto.randomUUID()), { status: statusOfError(error) });
};

const executionOf = async (db: D1Like, executionId: string) =>
  (
    await db
      .prepare(
        `select e.status, e.run, e.scope_id, p.epoch from mameko_executions e
         left join mameko_placements p on p.execution_id = e.id where e.id = ?`,
      )
      .bind(executionId)
      .all()
  ).results[0] as
    | {
        readonly status: string;
        readonly run: string;
        readonly scope_id: string;
        readonly epoch: number | null;
      }
    | undefined;

/** The execution's model allowance in micro-USD, from its run's `limits.modelAllowanceUsd`; 0 for none. */
const allowanceOf = (env: Pick<ModelGatewayEnv, "DEPLOYMENT">, run: string): number =>
  Match.value(lookupRun(deployment(env), run)).pipe(
    Match.tag("Available", ({ entry }) =>
      Math.round((entry.spec.limits.modelAllowanceUsd ?? 0) * 1_000_000),
    ),
    Match.orElse(() => 0),
  );

/** The answer to a failed hosted call: the gateway's reason as the error model's code. */
const failedCall = (reason: string) =>
  reason.startsWith("rate-limited")
    ? refuse("rate_limited", reason)
    : reason.startsWith("context-overflow")
      ? refuse("model_request_invalid", reason)
      : refuse("unavailable", reason);

/**
 * Serves `POST /v1/model/completions`, or answers null for a path outside the model route. A request without a valid
 * model-lease token is `401` before its body is read; a token whose epoch is not the execution's current one, whose
 * execution has ended, or whose lease's credentials were revoked is `401 lease_stale`.
 */
export const modelGatewayFetch = async (
  request: Request,
  env: ModelGatewayEnv,
  now: number = Date.now(),
  fetch: typeof globalThis.fetch = globalThis.fetch,
): Promise<Response | null> => {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith(MODEL_GATEWAY_PATH)) return null;
  if (pathname !== MODEL_COMPLETIONS_PATH) return refuse("not_found", "no such route");
  if (request.method !== "POST") return refuse("method_not_allowed", "the model route takes POST");
  const secret = env.MODEL_LEASE_SECRET;
  if (secret === undefined || secret === "")
    return refuse("unavailable", "this deploy holds no model-lease secret");
  const verdict = await verifyLeaseToken(MODEL_LEASE_TOKEN, secret, bearerOf(request), now);
  if (!verdict.ok) return refuse("unauthenticated", `token ${verdict.reason}`);
  const { executionId, epoch } = verdict.scope;
  const execution = await executionOf(env.DB, executionId);
  if (execution === undefined || execution.epoch !== epoch)
    return refuse("lease_stale", "token epoch is not current");
  if (execution.status !== "pending" && execution.status !== "running")
    return refuse("lease_stale", "execution is terminal");
  if (await leaseTokensRevoked(env.DB, executionId, epoch))
    return refuse("lease_stale", "token revoked");

  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MODEL_REQUEST_MAX_BYTES)
    return refuse(
      "payload_too_large",
      `the model route reads at most ${MODEL_REQUEST_MAX_BYTES} bytes`,
    );
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MODEL_REQUEST_MAX_BYTES)
    return refuse(
      "payload_too_large",
      `the model route reads at most ${MODEL_REQUEST_MAX_BYTES} bytes`,
    );
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refuse("model_request_invalid", "the body is not JSON");
  }
  const decoded = decodeRequest(json);
  if (Option.isNone(decoded))
    return refuse("model_request_invalid", "the body is not a ModelCompletionRequest");
  const call = decoded.value;

  const mode = repositoryConfidentiality(env)(execution.scope_id);
  const route = routeModelCall({ mode, tier: call.tier, location: { kind: "cloud" } });
  if (route._tag !== "Hosted")
    return refuse("model_route_refused", `a ${mode} repository reaches no hosted model`);
  if (call.decide !== undefined) {
    const problem = decideProblem(call.decide);
    if (problem !== undefined) return refuse("model_request_invalid", problem);
  }
  const routes = routesOf(env, fetch);
  // A chat call never reaches a decide entry, which answers no messages; a decide call takes the first decide entry
  // that serves its tier, else the first chat entry (FD-MDL-075).
  const routed = registryOf(env).filter(
    (e) =>
      e.serves.includes(call.tier) && isRouteKind(e.routeKind) && routes[e.routeKind] !== undefined,
  );
  const entry =
    call.decide === undefined
      ? routed.find((e) => e.api !== "decide")
      : (routed.find((e) => e.api === "decide") ?? routed.find((e) => e.api !== "decide"));
  if (entry === undefined)
    return refuse("unavailable", `no model entry this deploy routes serves ${call.tier}`);
  const fallback = fallbackPriceOf(env);

  return Effect.runPromise(
    Effect.gen(function* () {
      const allowance = yield* AllowanceStore;
      const { answer, record } = yield* sendFdHostedCall({
        allowance,
        route: routes[entry.routeKind as FdRouteKind]!,
        entry: { ...entry, providerPath: "" },
        tier: call.tier,
        request: {
          messages: call.messages,
          ...(call.max_tokens === undefined ? {} : { maxTokens: call.max_tokens }),
          ...(call.decide === undefined ? {} : { decide: call.decide }),
        },
        executionId,
        allowanceMicroUsd: allowanceOf(env, execution.run),
        epoch,
        callId: crypto.randomUUID(),
        ...(fallback === undefined ? {} : { fallbackPriceUsdPerMTok: fallback }),
      });
      yield* Effect.logInfo("model call", { ...record, callSite: call.call_site });
      return Response.json(
        call.decide === undefined ? answer.body : decideBody(call.decide, answer.body),
      );
    }).pipe(
      Effect.catchTags({
        AllowanceExhausted: () =>
          Effect.succeed(refuse("allowance_exhausted", "the execution's model allowance is spent")),
        ModelRequestInvalid: (e) => Effect.succeed(refuse("model_request_invalid", e.reason)),
        // The caller sees only the refusal's code, so the upstream's reason is logged here.
        ModelCallFailed: (e) =>
          Effect.logWarning("model call failed", {
            executionId,
            callSite: call.call_site,
            reason: e.reason.slice(0, 300),
          }).pipe(Effect.as(failedCall(e.reason))),
      }),
      Effect.provide(d1AllowanceStore(env.DB)),
    ),
  );
};
