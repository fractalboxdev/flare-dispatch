// The pools of the `cloudflare` executor kind (specs/architecture.md § Components, specs/profile.md § Pools and browser
// sessions), the Container pools and the `control` pool: each pool's declaration for mameko's composition, the
// `PoolController` settings derived from the profile, the grant catalogue a Container's outbound handler decides over,
// and the launch keys.
import {
  DEPLOY_CLAIM_ROUTE,
  MODEL_GATEWAY_PATH,
  RUN_CATALOG,
} from "@fractalboxdev/flare-dispatch-catalog";
import { poolAdmissionCaps, type Profile } from "@fractalboxdev/flare-dispatch-profile";
import {
  poolPartition,
  poolRegistration,
  poolServes,
  type PoolDeclaration,
} from "@fractalboxdev/mameko-coordinator";
import type { Grant } from "@fractalboxdev/mameko-egress";
import { CONTROL_POOL } from "@fractalboxdev/mameko-kernel";
import {
  d1LeaseStore,
  poolControllerSettings,
  type JsonWebKeyLike,
  type PoolControllerSettings,
} from "@fractalboxdev/mameko-host-cloudflare";
import { LeaseStore } from "@fractalboxdev/mameko-ports";
import { GithubApp, InstallationDirectory } from "@fractalboxdev/flare-dispatch-github";
import { type Context, Effect } from "effect";
import type { ControlPlaneEnv } from "./config.ts";
import {
  CONTROL_PLANE_READ_CREDENTIAL,
  CONTROL_PLANE_READERS,
  mintControlPlaneReadCredential,
} from "./control-plane-read.ts";
import { deployClaimHost } from "./deploy-claim.ts";
import {
  MODEL_LEASE_CREDENTIAL,
  MODEL_REQUEST_MAX_BYTES,
  mintModelLeaseCredential,
} from "./model-gateway.ts";

/**
 * Each Container pool's Container binding and `max_instances`, as `wrangler.jsonc` declares its Container class. The
 * admission cap is the profile's (FD-PROF-033), strictly below `max_instances` (MAMEKO-ADM-048).
 */
const POOL_CONTAINERS: Readonly<
  Record<string, { readonly container: string; readonly maxInstances: number }>
> = {
  lean: { container: "LEAN_POOL", maxInstances: 64 },
  agent: { container: "AGENT_POOL", maxInstances: 16 },
  browser: { container: "BROWSER_POOL", maxInstances: 32 },
  release: { container: "RELEASE_POOL", maxInstances: 16 },
};

/**
 * The `control` pool's declaration: its `container` is the pool controller's own binding, whose objects run each
 * lease's run program with no Container (MAMEKO-EXEC-057). No Container class backs it, so `max_instances` bounds
 * nothing but the admission cap's validation (MAMEKO-ADM-048).
 */
const CONTROL_DECLARATION = { container: "POOL_CONTROLLER", maxInstances: 32 } as const;

/** The pools the composition declares, by pool name: each Container pool and the `control` pool. */
export const POOL_DECLARATIONS: Readonly<Record<string, PoolDeclaration>> = Object.fromEntries(
  Object.entries({ ...POOL_CONTAINERS, [CONTROL_POOL]: CONTROL_DECLARATION }).map(([name, p]) => [
    name,
    {
      admission_cap: poolAdmissionCaps[name]!.admission_cap,
      max_instances: p.maxInstances,
      container: p.container,
      labels: [],
    },
  ]),
);

/** The headers a job's HTTPS client sends, Node's `fetch` and git's among them; a grant admits a request only when it allows every header it carries. */
const CLIENT_HEADERS = [
  "accept",
  "accept-encoding",
  "accept-language",
  "authorization",
  "cache-control",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "git-protocol",
  "host",
  "pragma",
  "sec-fetch-mode",
  "user-agent",
];

/** A git smart-HTTP client's methods; a push needs `POST` to `git-receive-pack`, which no repository grant serves. */
const GIT_METHODS = ["GET", "POST"];

/** The headers a job's GitHub REST client sends beside an HTTPS client's own. */
const GITHUB_API_HEADERS = [...CLIENT_HEADERS, "x-github-api-version"];

/**
 * The path prefixes of the control-plane reads a lease's token serves: the executions list, and the logs under
 * `/v1/logs/`.
 */
export const CONTROL_PLANE_READ_PATHS = ["/v1/executions", "/v1/logs/"] as const;

/**
 * The grant catalogue each Container's outbound handler decides over (MAMEKO-ISO-021): `git-remote`, the repository's git
 * host for the checkout of the `setup` phase (FD-GATE-110); `cf-api`, the Cloudflare API under the deploy token the
 * Worker holds (FD-GATE-066); `deploy-claim`, `POST` to the dispatcher's deploy-claim route alone, where
 * `worker-deploy` presents its lease's deploy-claim token (FD-GATE-067); `model-gateway`, `POST` to the dispatcher's
 * model route alone, which an agentic recipe reaches in its `agent` phase (FD-AGT-010); `control-plane-read`, `GET`
 * under the dispatcher's `/v1/executions` and `/v1/logs/` paths alone, where `ci-triage-pr` reads its repository's
 * executions and their logs under its lease's control-plane read token (FD-IFC-102, FD-IFC-103), one grant per path
 * under the one name, so the controller mints one credential for both; and `github-api-read`, `GET` of
 * GitHub's repository routes with no credential, which answer a public repository's reads alone. `cf-api` carries no
 * credential on a deploy without that token, so a request under it leaves unauthenticated and the API refuses it.
 * `deploy-claim` attaches no credential. `model-gateway` and `control-plane-read` name no credential here: each is a
 * minted grant, whose credential the controller issues for each launch, the lease's model-lease token and its
 * control-plane read token (`mintedGrants`). A deploy that names no `PUBLIC_ORIGIN` has no dispatcher grant, so its
 * leases carry no deploy claim, no model route and no control-plane read either.
 */
export const poolGrants = (
  env: Pick<ControlPlaneEnv, "DEPLOY_API_TOKEN" | "PUBLIC_ORIGIN">,
): readonly Grant[] => {
  const dispatcher = deployClaimHost(env);
  return [
    {
      name: "git-remote",
      host: "github.com",
      methods: GIT_METHODS,
      pathPrefix: "/",
      maxBodyBytes: 1024 * 1024,
      headers: CLIENT_HEADERS,
    },
    {
      name: GITHUB_API_READ_CREDENTIAL,
      host: "api.github.com",
      methods: ["GET"],
      pathPrefix: "/repos/",
      maxBodyBytes: 0,
      headers: GITHUB_API_HEADERS,
    },
    {
      name: "cf-api",
      host: "api.cloudflare.com",
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      pathPrefix: "/client/v4/",
      maxBodyBytes: 100 * 1024 * 1024,
      headers: CLIENT_HEADERS,
      credential:
        env.DEPLOY_API_TOKEN === undefined || env.DEPLOY_API_TOKEN === ""
          ? undefined
          : `Bearer ${env.DEPLOY_API_TOKEN}`,
    },
    ...(dispatcher === undefined
      ? []
      : [
          {
            name: "deploy-claim",
            host: dispatcher,
            methods: ["POST"],
            pathPrefix: DEPLOY_CLAIM_ROUTE,
            maxBodyBytes: 1024,
            headers: CLIENT_HEADERS,
          },
          {
            name: "model-gateway",
            host: dispatcher,
            methods: ["POST"],
            pathPrefix: MODEL_GATEWAY_PATH,
            maxBodyBytes: MODEL_REQUEST_MAX_BYTES,
            headers: CLIENT_HEADERS,
          },
          ...CONTROL_PLANE_READ_PATHS.map((pathPrefix) => ({
            name: CONTROL_PLANE_READ_CREDENTIAL,
            host: dispatcher,
            methods: ["GET"],
            pathPrefix,
            maxBodyBytes: 0,
            headers: CLIENT_HEADERS,
          })),
        ]),
  ];
};

/**
 * The runs whose `agent` phase reads GitHub's repository routes with no credential: `triage-prs` reads a repository's
 * open pull requests, their check runs and reviews, and declares `outbound`. `triage-issues` reads issues, untrusted
 * input beside private data, so a host beyond the model gateway in its `agent` phase would complete the trifecta
 * (FD-AGT-005); it holds none there.
 */
const GITHUB_API_READERS: ReadonlySet<string> = new Set(["triage-prs"]);

/**
 * The runs whose `setup` phase reads GitHub's repository routes: `triage-issues` reads its open issues to a workspace
 * file before the setup phase ends, and its `agent` phase reads only that file (FD-AGT-005, FD-AGT-074).
 */
const SETUP_GITHUB_API_READERS: ReadonlySet<string> = new Set(["triage-issues"]);

/**
 * Each catalogue run's grant names per egress phase: the grants its spec declares; for a run that requires
 * `Workspace`, the `setup` profile's `git-remote` base grant (FD-PROF-050), through which the executor checks the
 * lease's source out before the job starts; for an agentic recipe that calls models, the `agent` profile's
 * `model-gateway` base grant, so its `agent` phase reaches the model route; for a run of `CONTROL_PLANE_READERS`,
 * `control-plane-read` in its `agent` phase; for a run of `GITHUB_API_READERS`, `github-api-read` in its `agent`
 * phase; and for a run of `SETUP_GITHUB_API_READERS`, `github-api-read` in its `setup` phase alone.
 */
export const RUN_GRANTS: PoolControllerSettings["runGrants"] = Object.fromEntries(
  Object.values(RUN_CATALOG).map(({ spec, agentic }) => [
    spec.name,
    {
      setup: [
        ...new Set([
          ...(spec.requires.includes("Workspace") ? ["git-remote"] : []),
          ...spec.grants.setup,
          ...(SETUP_GITHUB_API_READERS.has(spec.name) ? ["github-api-read"] : []),
        ]),
      ],
      agent: [
        ...spec.grants.agent,
        ...(agentic?.declaration.needsModel === true ? ["model-gateway"] : []),
        ...(CONTROL_PLANE_READERS.has(spec.name) ? [CONTROL_PLANE_READ_CREDENTIAL] : []),
        ...(GITHUB_API_READERS.has(spec.name) ? ["github-api-read"] : []),
      ],
    },
  ]),
);

/**
 * The grants whose credential the controller mints for each launch (MAMEKO-ISO-052, MAMEKO-HOST-050), each on a deploy
 * with its dispatcher grant and its secret: `model-gateway`, whose credential is the lease's model-lease token, and
 * `control-plane-read`, whose credential is the lease's control-plane read token.
 */
export const mintedGrants = (
  env: Pick<
    ControlPlaneEnv,
    | "DEPLOY_API_TOKEN"
    | "PUBLIC_ORIGIN"
    | "MODEL_LEASE_SECRET"
    | "CONTROL_PLANE_READ_SECRET"
    | "GITHUB_APP_ID"
    | "GITHUB_APP_SLUG"
    | "GITHUB_APP_PRIVATE_KEY"
  >,
): readonly string[] => {
  const granted = new Set(poolGrants(env).map((g) => g.name));
  const held = (secret: string | undefined) => secret !== undefined && secret !== "";
  return [
    ...(granted.has(MODEL_LEASE_CREDENTIAL) && held(env.MODEL_LEASE_SECRET)
      ? [MODEL_LEASE_CREDENTIAL]
      : []),
    ...(granted.has(CONTROL_PLANE_READ_CREDENTIAL) && held(env.CONTROL_PLANE_READ_SECRET)
      ? [CONTROL_PLANE_READ_CREDENTIAL]
      : []),
    ...(granted.has(GITHUB_API_READ_CREDENTIAL) &&
    held(env.GITHUB_APP_ID) &&
    held(env.GITHUB_APP_SLUG) &&
    held(env.GITHUB_APP_PRIVATE_KEY)
      ? [GITHUB_API_READ_CREDENTIAL]
      : []),
  ];
};

/** The grant whose credential is an installation token for the lease's repository (FD-AGT-097). */
export const GITHUB_API_READ_CREDENTIAL = "github-api-read";

/**
 * What a `github-api-read` token may read, per run: the routes that run calls and nothing else. `triage-issues` reads its
 * open issues; `triage-prs` reads open pull requests, their check runs and reviews. A run absent here gets no token.
 */
export const GITHUB_READ_PERMISSIONS: Readonly<Record<string, Readonly<Record<string, "read">>>> = {
  "triage-issues": { issues: "read" },
  "triage-prs": { pull_requests: "read", checks: "read" },
};

/**
 * The `github-api-read` grant's credential for one launch (FD-AGT-097): an App installation token scoped to the lease's
 * repository with the read permissions its run needs alone, expiring at the token's expiry or the lease's `deadline_at`,
 * whichever is sooner. GitHub refuses an unauthenticated read from the Containers' shared egress addresses once their
 * hourly limit is spent. A run with no read scope, or a repository with no installation, fails the mint, and so the
 * launch.
 */
export const mintGithubReadCredential =
  (
    services: () => Promise<Context.Context<GithubApp | InstallationDirectory>>,
    runOf: (executionId: string) => Promise<string | null>,
  ) =>
  (lease: {
    readonly executionId: string;
    readonly scopeId: string;
    readonly deadlineAt: number;
  }): Promise<{ readonly credential: string; readonly expiresAt: number }> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* Effect.promise(() => runOf(lease.executionId));
        const permissions = run === null ? undefined : GITHUB_READ_PERMISSIONS[run];
        if (permissions === undefined)
          return yield* Effect.fail(new Error(`${run ?? lease.executionId}: no GitHub read scope`));
        const context = yield* Effect.promise(services);
        return yield* Effect.gen(function* () {
          const directory = yield* InstallationDirectory;
          const installation = yield* directory.installationFor(lease.scopeId);
          if (installation === null)
            return yield* Effect.fail(new Error(`${lease.scopeId}: no App installation`));
          const github = yield* GithubApp;
          const token = yield* github.token(installation, {
            scope: {
              repositories: [lease.scopeId.slice(lease.scopeId.indexOf("/") + 1)],
              permissions,
            },
          });
          return {
            credential: `Bearer ${token.token}`,
            expiresAt: Math.min(token.expiresAt, lease.deadlineAt),
          };
        }).pipe(Effect.provide(context));
      }),
    );

/**
 * The credential the controller mints for one launch's grant (MAMEKO-HOST-050), as a bearer credential expiring at the
 * lease's `deadline_at`: the `model-gateway` grant's model-lease token and the `control-plane-read` grant's read token.
 * `mintedGrants` names no other grant, so any other is refused.
 */
export const mintPoolCredential =
  (env: Pick<ControlPlaneEnv, "MODEL_LEASE_SECRET" | "CONTROL_PLANE_READ_SECRET">) =>
  (
    grant: string,
    lease: { readonly executionId: string; readonly epoch: number; readonly deadlineAt: number },
  ): Promise<{ readonly credential: string; readonly expiresAt: number }> => {
    const scope = {
      executionId: lease.executionId,
      epoch: lease.epoch,
      expiresAt: lease.deadlineAt,
    };
    return grant === MODEL_LEASE_CREDENTIAL
      ? mintModelLeaseCredential(env, scope)
      : grant === CONTROL_PLANE_READ_CREDENTIAL
        ? mintControlPlaneReadCredential(env, scope)
        : Promise.reject(new Error(`grant ${grant}: no credential minter is bound`));
  };

/**
 * The `PoolController` class's settings: each pool's partition under the profile, the grants, the minted grants and
 * the R2 endpoint.
 */
export const poolSettings = (env: ControlPlaneEnv, profile: Profile): PoolControllerSettings =>
  poolControllerSettings(profile, POOL_DECLARATIONS, {
    grants: poolGrants(env),
    mintedGrants: mintedGrants(env),
    runGrants: RUN_GRANTS,
    objectStoreHost:
      env.R2_ACCOUNT_ID === undefined || env.R2_ACCOUNT_ID === ""
        ? null
        : `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  });

/**
 * The launch signing key, an ES256 private JWK in the `LAUNCH_SIGNING_KEY` Worker secret, and its public half, which
 * the channel verifies each Container's launch credential with (MAMEKO-PROTO-015). `null` where the secret is unset
 * or is not a P-256 private JWK; a pool then launches no Container, because every launch credential fails.
 */
export const launchKeysOf = (
  env: Pick<ControlPlaneEnv, "LAUNCH_SIGNING_KEY">,
): {
  readonly signing: JsonWebKeyLike & { readonly d: string };
  readonly verify: JsonWebKeyLike;
} | null => {
  if (env.LAUNCH_SIGNING_KEY === undefined || env.LAUNCH_SIGNING_KEY === "") return null;
  try {
    const jwk = JSON.parse(env.LAUNCH_SIGNING_KEY) as Record<string, unknown>;
    if (jwk["kty"] !== "EC" || jwk["crv"] !== "P-256") return null;
    const [x, y, d] = [jwk["x"], jwk["y"], jwk["d"]];
    if (typeof x !== "string" || typeof y !== "string" || typeof d !== "string") return null;
    return {
      signing: { kty: "EC", crv: "P-256", x, y, d } as JsonWebKeyLike & { readonly d: string },
      verify: { kty: "EC", crv: "P-256", x, y } as JsonWebKeyLike,
    };
  } catch {
    return null;
  }
};

/** The pools that serve `className`, whose controllers an admission of that class wakes (MAMEKO-HOST-056). */
export const poolsServing = (profile: Profile, className: string): readonly string[] =>
  Object.entries(POOL_DECLARATIONS)
    .filter(([name, d]) => poolServes(poolPartition(profile, name, d), className))
    .map(([name]) => name);

/**
 * Wakes the `PoolController` of each pool serving the class, so it claims at once. A placement whose eligible kinds
 * leave out `cloudflare` wakes none.
 */
export const wakePools = async (
  env: Pick<ControlPlaneEnv, "POOL_CONTROLLER">,
  profile: Profile,
  placement: { readonly className: string; readonly eligibleKinds: readonly string[] | null },
): Promise<readonly string[]> => {
  if (!(placement.eligibleKinds?.includes("cloudflare") ?? true)) return [];
  const pools = poolsServing(profile, placement.className);
  await Promise.all(
    pools.map((name) => env.POOL_CONTROLLER.get(env.POOL_CONTROLLER.idFromName(name)).wake(name)),
  );
  return pools;
};

/**
 * Writes each declared pool's `executors` row before the first request, admission or tick (MAMEKO-LEASE-003): the
 * `control` pool's always, and each Container pool's on a deploy that can launch its Containers.
 */
export const registerPools = (
  env: Pick<ControlPlaneEnv, "DB">,
  profile: Profile,
  containers: boolean,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const lease = yield* LeaseStore;
      for (const [name, declaration] of Object.entries(POOL_DECLARATIONS))
        if (containers || name === CONTROL_POOL)
          yield* lease.register(poolRegistration(profile, name, declaration));
    }).pipe(Effect.provide(d1LeaseStore(env.DB))),
  );
