// FlareDispatch Dispatcher — the GitHub App manifest flow's `state`.
//
// `GET /v1/github/install/new` issues `<issued-ms>.<nonce>.<mac>`: the MAC is
// an HMAC over `<issued-ms>.<nonce>` under a key derived from `HMAC_SECRET`
// with a fixed label (capability-token.ts). The same value goes into a
// `__Host-` cookie on the browser that started the flow. Nothing is stored, so
// an unauthenticated request to start a flow writes nothing.
//
// `GET /v1/github/installed` exchanges the manifest code only when the query
// state equals the cookie, its MAC verifies, and it is at most 600 s old. The
// callback clears the cookie, and GitHub converts a manifest code only once,
// so a replayed callback has nothing left to exchange.
//
// The cookie is what stops login CSRF. Anyone can start the flow and get a
// valid state, so a valid state alone would let a stranger send an operator a
// callback URL carrying the stranger's own manifest code, and the operator's
// browser would show the stranger's App credentials as the operator's. The
// stranger cannot set a `__Host-` cookie on the dispatcher origin, so that
// callback arrives without a matching cookie and is refused.

import { makeCapabilityToken } from "./capability-token";

/** How long an install `state` stays acceptable. */
export const INSTALL_STATE_TTL_MS = 600_000;

/** The cookie binding a state to the browser that started the flow. */
export const INSTALL_STATE_COOKIE = "__Host-fd-install-state";

const COOKIE_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";

/** HKDF `info` label — separates the state key from every other use of `HMAC_SECRET`. */
const mac = makeCapabilityToken("flare-dispatch/github-install-state/v1");

/** 128 random bits, base64url without padding. */
const randomNonce = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

/** `Set-Cookie` value that binds `state` to this browser for the TTL. */
export const installStateCookie = (state: string): string =>
  `${INSTALL_STATE_COOKIE}=${state}; Max-Age=${INSTALL_STATE_TTL_MS / 1000}; ${COOKIE_ATTRIBUTES}`;

/** `Set-Cookie` value that removes the binding. */
export const clearedInstallStateCookie = `${INSTALL_STATE_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`;

/** The state the request's cookie carries, if any. */
export const readInstallStateCookie = (request: Request): string | undefined => {
  const header = request.headers.get("cookie");
  if (header === null) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === INSTALL_STATE_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
};

/** Issue a signed state at `now` under `secret`. */
export const issueInstallState = async (secret: string, now: number): Promise<string> => {
  const payload = `${now}.${randomNonce()}`;
  return `${payload}.${await mac.sign(secret, payload)}`;
};

/** Why a callback state is refused. */
export type InstallStateRefusal = "missing" | "other-browser" | "forged" | "expired";

/**
 * Check the callback's `state`: present, equal to this browser's cookie,
 * signed under `secret`, and at most 600 s old at `now`. `null` means accepted.
 */
export const acceptInstallState = async (
  secret: string,
  state: string | null,
  cookieState: string | undefined,
  now: number,
): Promise<InstallStateRefusal | null> => {
  if (state === null || state === "") return "missing";
  if (cookieState !== state) return "other-browser";
  const parts = state.split(".");
  if (parts.length !== 3) return "forged";
  const [issued, nonce, presented] = parts as [string, string, string];
  if (!/^\d{1,16}$/.test(issued) || nonce === "") return "forged";
  if (!(await mac.verify(secret, `${issued}.${nonce}`, presented))) return "forged";
  return now - Number(issued) > INSTALL_STATE_TTL_MS ? "expired" : null;
};
