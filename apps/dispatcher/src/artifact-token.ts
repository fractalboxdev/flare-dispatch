import { makeCapabilityToken } from "./capability-token";
import type { Env } from "./env";
import { resolveWorkerSigningSecret } from "./worker-signing-secret";

/** Thirty days covers ongoing PR review while bounding disclosure from published links. */
export const REVIEW_LINK_TTL_SEC = 30 * 24 * 60 * 60;
const capability = makeCapabilityToken("flare-dispatch/artifact-link/v1");
export const resolveArtifactSecret = (env: Env): string | undefined =>
  env.LOG_LINK_SECRET || resolveWorkerSigningSecret(env);
const message = (execution: string, file: string, exp: number) =>
  JSON.stringify([execution, file, exp]);

export const signArtifactToken = (secret: string, execution: string, file: string, exp: number) =>
  capability.sign(secret, message(execution, file, exp));

export const verifyArtifactToken = async (
  secret: string,
  execution: string,
  file: string,
  exp: number,
  sig: string | null,
  now = Math.floor(Date.now() / 1000),
): Promise<boolean> =>
  Number.isSafeInteger(exp) &&
  exp > now &&
  exp <= now + REVIEW_LINK_TTL_SEC &&
  (await capability.verify(secret, message(execution, file, exp), sig));

export const buildArtifactUrl = async (
  secret: string,
  execution: string,
  file: string,
  origin = "",
  ttl = REVIEW_LINK_TTL_SEC,
): Promise<string> => {
  const exp =
    Math.floor(Date.now() / 1000) + Math.max(1, Math.min(REVIEW_LINK_TTL_SEC, Math.floor(ttl)));
  const sig = await signArtifactToken(secret, execution, file, exp);
  const path = file.split("/").map(encodeURIComponent).join("/");
  return `${origin.replace(/\/+$/, "")}/v1/artifacts/${encodeURIComponent(execution)}/${path}?exp=${exp}&sig=${sig}`;
};
