// Expiring per-execution log and demo links, signed with Worker-only key material.

import { makeCapabilityToken } from "./capability-token";
import type { Env } from "./env";
import { REVIEW_LINK_TTL_SEC } from "./artifact-token";
import { resolveWorkerSigningSecret } from "./worker-signing-secret";

/** HKDF `info` label — domain-separates `k_logs` from the dispatch HMAC key. */
const HKDF_INFO = "flare-dispatch/log-link/v1";

const token = makeCapabilityToken(HKDF_INFO);

/**
 * The valid shape of an execution id wherever it arrives in a URL path. Covers
 * the semantic `{run}:{owner_repo}:{sha12}` form (the `:` separator), dashed
 * legacy ids, ULIDs, and caller-chosen `Idempotency-Key` values — while
 * refusing anything that could smuggle a path traversal, a `/`, or markdown
 * link-breaking punctuation into a generated URL (review M5/m11). Bounded to
 * keep it well under CF Workflows' 64-char instance-id limit's neighbours and
 * any reasonable custom key.
 */
export const EXECUTION_ID_RE = /^[A-Za-z0-9:_-]{3,128}$/;

/** True iff `id` is a syntactically-valid execution id (see `EXECUTION_ID_RE`). */
export const isValidExecutionId = (id: string): boolean => EXECUTION_ID_RE.test(id);

/**
 * The keying material for log tokens: a dedicated `LOG_LINK_SECRET` if set,
 * else `GITHUB_APP_PRIVATE_KEY`. `undefined` only when neither is present (→ the routes
 * default-deny). Empty strings are treated as unset.
 */
export const resolveLogLinkSecret = (env: Env): string | undefined => {
  const dedicated = env.LOG_LINK_SECRET;
  if (typeof dedicated === "string" && dedicated.length > 0) return dedicated;
  return resolveWorkerSigningSecret(env);
};

/** Mint the capability token for `executionId` under the given key material. */
export const signLogToken = async (
  secret: string,
  execution: string,
  exp = Math.floor(Date.now() / 1000) + REVIEW_LINK_TTL_SEC,
): Promise<string> => `${exp}.${await token.sign(secret, JSON.stringify([execution, exp]))}`;

/**
 * Verify a presented token for `executionId`. Recomputes the expected token and
 * compares constant-time. `false` for a missing/short token or any mismatch.
 */
export const verifyLogToken = async (
  secret: string,
  execution: string,
  presented: string | null | undefined,
  now = Math.floor(Date.now() / 1000),
): Promise<boolean> => {
  const parts = presented?.split(".");
  if (parts?.length !== 2 || !/^[1-9][0-9]{0,15}$/.test(parts[0]!)) return false;
  const exp = Number(parts[0]);
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + REVIEW_LINK_TTL_SEC) return false;
  return token.verify(secret, JSON.stringify([execution, exp]), parts[1]);
};

/**
 * Build the tokened log-viewer URL for an execution — the link embedded in the
 * dispatch 202, the check-run summary, and the inline-truncation breadcrumb.
 * `origin` is the dispatcher's public origin (no trailing slash); `fragment`,
 * when given, deep-links to one log file's section (e.g. `exec-2.ndjson`).
 */
export const buildLogsUrl = (
  origin: string,
  executionId: string,
  token: string,
  fragment?: string,
): string => {
  const base = `${origin.replace(/\/$/, "")}/logs/${encodeURIComponent(executionId)}?t=${token}`;
  return fragment !== undefined && fragment.length > 0
    ? `${base}#${encodeURIComponent(fragment)}`
    : base;
};
