// Repository script authority for a worker-deploy lease (FD-GATE-144, FD-GATE-146 to FD-GATE-149).
import { WorkerDeployInput } from "@fractalboxdev/flare-dispatch-catalog";
import { d1IntakeStore, IntakeStore } from "@fractalboxdev/flare-dispatch-intake";
import {
  WorkerDeployScripts,
  workerDeployScriptIssues,
} from "@fractalboxdev/flare-dispatch-ops/overlay";
import type { Grant } from "@fractalboxdev/mameko-egress";
import type { LeaseGrant, PhaseGrants } from "@fractalboxdev/mameko-host-cloudflare";
import {
  egressOutbound,
  type EgressParams,
} from "@fractalboxdev/mameko-host-cloudflare/containers";
import { Effect, Schema } from "effect";
import type { ControlPlaneEnv } from "./config.ts";

export const CF_API_GRANT = "cf-api";

export class DeployGrantsFailed extends Schema.TaggedError<DeployGrantsFailed>()(
  "DeployGrantsFailed",
  { detail: Schema.String },
) {}

/** Wrangler's HTTP headers; the upload grant retains its session JWT. */
const HEADERS = [
  "accept",
  "accept-encoding",
  "accept-language",
  "authorization",
  "cache-control",
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "host",
  "metricsenabled",
  "pragma",
  "sec-fetch-mode",
  "user-agent",
];

/** Each script has a segment-bounded policy; account-wide asset uploads use the session JWT alone. */
export const scriptDeployGrants = (
  account: string,
  scripts: readonly string[],
  token: string,
): readonly Grant[] => {
  const base = `/client/v4/accounts/${account}`;
  const grant = (path: string, methods: readonly string[], credential?: string): Grant => ({
    name: CF_API_GRANT,
    host: "api.cloudflare.com",
    methods,
    pathPrefix: `${base}${path}`,
    maxBodyBytes: 100 * 1024 * 1024,
    headers: HEADERS,
    ...(credential === undefined ? {} : { credential }),
  });
  const read = ["GET", "HEAD"];
  return scripts.flatMap((script) => [
    grant(`/workers/scripts/${script}`, ["PUT"], `Bearer ${token}`),
    grant(`/workers/scripts/${script}/`, read, `Bearer ${token}`),
    ...(
      [
        ["versions", "POST"],
        ["deployments", "POST"],
        ["script-settings", "PATCH"],
        ["subdomain", "POST"],
        ["schedules", "PUT"],
        ["assets-upload-session", "POST"],
      ] as const
    ).map(([path, method]) =>
      grant(`/workers/scripts/${script}/${path}`, [method], `Bearer ${token}`),
    ),
    grant(`/workers/services/${script}`, read, `Bearer ${token}`),
    grant("/workers/subdomain", read, `Bearer ${token}`),
    grant("/workers/domains", read, `Bearer ${token}`),
    grant("/workers/routes", read, `Bearer ${token}`),
    { ...grant("", read, `Bearer ${token}`), pathPrefix: "/client/v4/zones" },
    grant("/workers/assets/upload", ["POST"]),
  ]);
};

/** Script writes match exactly; zone discovery reads only zone metadata and Workers routes. */
export const cfApiRequestGrants = (
  grants: readonly Grant[],
  pathname: string,
): readonly Grant[] => {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return grants.filter((grant) => grant.name !== CF_API_GRANT);
  }
  return grants.filter((grant) => {
    if (grant.name !== CF_API_GRANT) return true;
    // Mameko prefixes include descendants, while a script upload has authority over the bare script alone.
    if (
      grant.pathPrefix.includes("/workers/scripts/") &&
      grant.methods.some((method) => !["GET", "HEAD"].includes(method))
    )
      return path === grant.pathPrefix;
    if (grant.pathPrefix === "/client/v4/zones")
      return /^\/client\/v4\/zones(?:\/[^/]+\/workers\/routes(?:\/[^/]+)?)?\/?$/.test(path);
    return true;
  });
};

/** The pools' egress policy keeps hostname writes operator-assigned and returns the reason to the job. */
export const cfApiEgressOutbound = async (
  request: Request,
  params: EgressParams | undefined,
  send?: (request: Request) => Promise<Response>,
): Promise<Response> => {
  const url = new URL(request.url);
  const response = await egressOutbound(
    request,
    params === undefined
      ? undefined
      : {
          ...params,
          grants: cfApiRequestGrants(params.grants, url.pathname),
        },
    send,
  );
  if (
    response.status !== 403 ||
    url.hostname !== "api.cloudflare.com" ||
    !["POST", "PUT", "PATCH", "DELETE"].includes(request.method) ||
    !/\/(?:domains|routes)(?:\/|$)/.test(
      url.pathname.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      ),
    )
  )
    return response;
  const reason =
    "Hostnames and routes are operator-assigned; ask the operator to configure the script's routing outside the repository deploy.";
  return Response.json(
    { error: "egress_denied", reason, success: false, errors: [{ message: reason }] },
    { status: 403 },
  );
};

type DeployEnv = Pick<
  ControlPlaneEnv,
  "DB" | "DEPLOY_API_TOKEN" | "WORKER_DEPLOY_ACCOUNT_ID" | "WORKER_DEPLOY_SCRIPTS"
>;
type DeployLease = Pick<LeaseGrant, "run" | "execution_id" | "scope_id">;

/** A failed record or allowlist read rejects the hook; mameko releases the lease before launch. */
export const leaseDeployGrants = (env: DeployEnv, lease: DeployLease): Promise<PhaseGrants> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const empty: PhaseGrants = { setup: [], agent: [] };
      if (lease.run !== "worker-deploy") return empty;
      const record = yield* (yield* IntakeStore).get(lease.execution_id);
      if (record === null || record.run !== "worker-deploy" || record.repo !== lease.scope_id)
        return yield* new DeployGrantsFailed({ detail: "lease has no matching deploy record" });
      const input = yield* Schema.decodeUnknownEffect(WorkerDeployInput)(record.inputs).pipe(
        Effect.mapError(
          () => new DeployGrantsFailed({ detail: "invalid recorded workerDeploy entry" }),
        ),
      );
      if (input.scope !== record.repo)
        return yield* new DeployGrantsFailed({
          detail: "recorded repository differs from deploy scope",
        });
      if (!(input.entry.grants ?? []).includes(CF_API_GRANT)) return empty;
      const raw = yield* Effect.try({
        try: () =>
          typeof env.WORKER_DEPLOY_SCRIPTS === "string"
            ? (JSON.parse(env.WORKER_DEPLOY_SCRIPTS) as unknown)
            : (env.WORKER_DEPLOY_SCRIPTS ?? {}),
        catch: () => new DeployGrantsFailed({ detail: "invalid deploy script allowlist" }),
      });
      const allowed = yield* Schema.decodeUnknownEffect(WorkerDeployScripts)(raw).pipe(
        Effect.mapError(
          () => new DeployGrantsFailed({ detail: "invalid deploy script allowlist" }),
        ),
      );
      if (workerDeployScriptIssues(allowed).length > 0)
        return yield* new DeployGrantsFailed({ detail: "a plane script is reserved" });
      const scripts = Object.hasOwn(allowed, record.repo) ? allowed[record.repo]! : [];
      if (scripts.length === 0 || !env.DEPLOY_API_TOKEN) return empty;
      const account = env.WORKER_DEPLOY_ACCOUNT_ID;
      if (account === undefined || !/^[0-9a-f]{32}$/.test(account))
        return yield* new DeployGrantsFailed({ detail: "invalid deploy account" });
      return { setup: scriptDeployGrants(account, scripts, env.DEPLOY_API_TOKEN), agent: [] };
    }).pipe(Effect.provide(d1IntakeStore(env.DB))),
  );
