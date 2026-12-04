// Worker capabilities use dedicated or Worker-only signing material.

import { makeCapabilityToken } from "./capability-token";
import type { Env } from "./env";
import { resolveWorkerSigningSecret } from "./worker-signing-secret";

/** HKDF `info` label — domain-separates `k_mailbox` from the dispatch HMAC and the log-link key. */
const HKDF_INFO = "flare-dispatch/mailbox-link/v1";

const token = makeCapabilityToken(HKDF_INFO);

/**
 * The signed message binds BOTH the mailbox local-part AND the expiry, so the
 * MAC covers the deadline and a holder cannot extend the window without
 * invalidating the token. `expEpochS` is whole seconds since the Unix epoch.
 */
const message = (localPart: string, expEpochS: number): string => `${localPart}|${expEpochS}`;

/**
 * Mint an expiring mailbox-read token for `localPart`, valid until `expEpochS`
 * (Unix seconds). The expiry is part of the signed payload — see file header.
 */
export const signMailboxToken = (
  ikm: string,
  localPart: string,
  expEpochS: number,
): Promise<string> => token.sign(ikm, message(localPart, expEpochS));

/**
 * Verify a presented mailbox token for `localPart` at deadline `expEpochS`,
 * given the current time `nowS` (Unix seconds). The expiry is checked BEFORE the
 * HMAC compare: a token whose window has closed (`nowS > expEpochS`), or whose
 * `expEpochS` is not a finite number, is rejected even if its MAC would match.
 * `false` for a missing/short token or any mismatch.
 */
export const verifyMailboxToken = async (
  ikm: string,
  localPart: string,
  expEpochS: number,
  presented: string | null | undefined,
  nowS: number,
): Promise<boolean> => {
  if (!Number.isFinite(expEpochS) || nowS > expEpochS) return false;
  return token.verify(ikm, message(localPart, expEpochS), presented);
};

/**
 * The keying material for mailbox tokens: a dedicated `MAILBOX_LINK_SECRET` if
 * set, else `GITHUB_APP_PRIVATE_KEY`. `undefined` only when neither is present (→ the
 * route default-denies). Empty strings are treated as unset. A dedicated secret
 * lets mailbox links rotate independently of the dispatch HMAC (file header).
 */
export const resolveMailboxLinkSecret = (env: Env): string | undefined => {
  const dedicated = env.MAILBOX_LINK_SECRET;
  if (typeof dedicated === "string" && dedicated.length > 0) return dedicated;
  return resolveWorkerSigningSecret(env);
};

/**
 * Build the tokened mailbox-read URL. The route keys on the `localPart` (the
 * allocations key), so that — not the full address — is what goes in the path;
 * `exp` and `t` ride as query params and are both covered by the signed payload
 * (`exp`) or are the payload's MAC (`t`). `origin` is the dispatcher's public
 * origin (any trailing slash is stripped).
 */
export const buildMailboxUrl = (
  origin: string,
  localPart: string,
  expEpochS: number,
  token: string,
): string =>
  `${origin.replace(/\/$/, "")}/v1/mailbox/${encodeURIComponent(
    localPart,
  )}?exp=${expEpochS}&t=${token}`;
