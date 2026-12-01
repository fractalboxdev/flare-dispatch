// FlareDispatch Dispatcher — the GitHub App manifest flow's `state`.
//
// `GET /v1/github/install/new` issues a random state, stores it in D1 and sets
// it in a `__Host-` cookie on the browser that started the flow. GitHub echoes
// the state to `GET /v1/github/installed`, which accepts it once: the query
// state must equal the cookie, be one the dispatcher stored, be unused and be
// younger than 600 s. The acceptance marks it used in the same conditional
// update, so a second callback with the same state is refused.
//
// The cookie is what stops login CSRF. Anyone can start the flow and get a
// stored state, so a stored state alone would let a stranger send an operator
// a callback URL carrying the stranger's own manifest code, and the operator's
// browser would show the stranger's App credentials as the operator's. The
// stranger cannot set a `__Host-` cookie on the dispatcher origin, so that
// callback arrives without a matching cookie and is refused.

/** How long an install `state` stays acceptable. */
export const INSTALL_STATE_TTL_MS = 600_000;

/** The cookie binding a state to the browser that started the flow. */
export const INSTALL_STATE_COOKIE = "__Host-fd-install-state";

const COOKIE_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";

/** 256 random bits, base64url without padding. */
const randomState = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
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

/**
 * Issue a new state at `now` and store it. Expired states are deleted in the
 * same batch, so the table holds only the states of the last 600 s.
 */
export const issueInstallState = async (db: D1Database, now: number): Promise<string> => {
  const state = randomState();
  await db.batch([
    db
      .prepare("DELETE FROM github_install_states WHERE created_at <= ?")
      .bind(now - INSTALL_STATE_TTL_MS),
    db
      .prepare("INSERT INTO github_install_states (state, created_at) VALUES (?, ?)")
      .bind(state, now),
  ]);
  return state;
};

/** Why a callback state is refused. */
export type InstallStateRefusal = "missing" | "other-browser" | "unknown" | "used" | "expired";

/**
 * Accept the callback's `state` once, or say why it is refused. `null` means
 * accepted, and the state is now marked used.
 */
export const acceptInstallState = async (
  db: D1Database,
  state: string | null,
  cookieState: string | undefined,
  now: number,
): Promise<InstallStateRefusal | null> => {
  if (state === null || state === "") return "missing";
  if (cookieState !== state) return "other-browser";
  const row = await db
    .prepare("SELECT created_at, used_at FROM github_install_states WHERE state = ?")
    .bind(state)
    .first<{ created_at: number; used_at: number | null }>();
  if (row === null) return "unknown";
  if (row.used_at !== null) return "used";
  if (now - row.created_at >= INSTALL_STATE_TTL_MS) return "expired";
  const marked = await db
    .prepare(
      "UPDATE github_install_states SET used_at = ? WHERE state = ? AND used_at IS NULL RETURNING state",
    )
    .bind(now, state)
    .all();
  return marked.results.length === 1 ? null : "used";
};
