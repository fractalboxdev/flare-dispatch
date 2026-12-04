// Worker capabilities use dedicated or Worker-only signing material.

import { makeCapabilityToken } from "./capability-token";
import type { Env } from "./env";
import { resolveWorkerSigningSecret } from "./worker-signing-secret";

/** Domain-separation label — DISTINCT from the log token's. */
const HKDF_INFO = "flare-dispatch/agent-proxy/v1";

const token = makeCapabilityToken(HKDF_INFO);

/**
 * Key material for the agent token: a dedicated `AGENT_PROXY_SECRET`, else the
 * shared `GITHUB_APP_PRIVATE_KEY` (present on every Action-mode deploy). The HKDF label
 * keeps the derived key independent of both the raw dispatch HMAC and the log
 * token. Neither set ⇒ `undefined` ⇒ the route default-denies (503).
 */
export const resolveAgentProxySecret = (env: Env): string | undefined => {
  const dedicated = env.AGENT_PROXY_SECRET;
  if (typeof dedicated === "string" && dedicated.length > 0) return dedicated;
  return resolveWorkerSigningSecret(env);
};

/** Mint the agent capability token for `executionId`. */
export const signAgentToken = token.sign;

/** Verify a presented token for `executionId` (constant-time). */
export const verifyAgentToken = token.verify;

/** Extract a bearer token from the Authorization header (or `?token=`). */
export const callerAgentToken = (request: Request, url: URL): string | null => {
  const auth = request.headers.get("authorization");
  if (auth !== null) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m !== null) return m[1]!.trim();
  }
  return url.searchParams.get("token");
};
