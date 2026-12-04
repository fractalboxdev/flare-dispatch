import type { Env } from "./env";

/** Consumer-shared dispatch credentials never mint Worker capabilities. */
export const resolveWorkerSigningSecret = (
  env: Pick<Env, "GITHUB_APP_PRIVATE_KEY">,
): string | undefined => env.GITHUB_APP_PRIVATE_KEY || undefined;

const CONTROL_SECRETS = new Set([
  "HMAC_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET", "LOG_LINK_SECRET",
  "MAILBOX_LINK_SECRET", "AGENT_PROXY_SECRET", "ADMIN_TOKEN", "OIDC_SIGNING_JWK",
  "SLACK_ORIGIN_HMAC_SECRET", "SLACK_NOTIFY_SECRET",
]);

/** Workload commands cannot obtain the credentials that authorize other repositories. */
export const lookupRunSecret = (env: object, name: string): string | undefined => {
  if (CONTROL_SECRETS.has(name)) return undefined;
  const value: unknown = (env as unknown as Record<string, unknown>)[name];
  return typeof value === "string" && value !== "" ? value : undefined;
};
