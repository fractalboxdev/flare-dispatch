import { Effect, Either, Schema } from "effect";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
export const DISPATCH_OIDC_AUDIENCE = "flare-dispatch";
export const OIDC_CLOCK_SKEW_SEC = 30;
export const JWKS_TTL_MS = 300_000;

const Header = Schema.Struct({ alg: Schema.Literal("RS256"), kid: Schema.NonEmptyString });
const Claims = Schema.Struct({
  iss: Schema.String,
  aud: Schema.String,
  exp: Schema.Int,
  nbf: Schema.Int,
  iat: Schema.Int,
  repository: Schema.NonEmptyString,
  repository_owner: Schema.NonEmptyString,
});
const Jwk = Schema.Struct({
  kty: Schema.Literal("RSA"),
  kid: Schema.NonEmptyString,
  n: Schema.NonEmptyString,
  e: Schema.NonEmptyString,
  alg: Schema.optional(Schema.Literal("RS256")),
  use: Schema.optional(Schema.Literal("sig")),
});
const Jwks = Schema.Struct({ keys: Schema.Array(Jwk).pipe(Schema.maxItems(32)) });

const Reason = Schema.Literal(
  "missing",
  "malformed",
  "signature",
  "issuer",
  "audience",
  "time",
  "repository",
  "owner",
  "unknown_kid",
  "jwks_unavailable",
);
export class GithubOidcRefused extends Schema.TaggedError<GithubOidcRefused>()(
  "GithubOidcRefused",
  { reason: Reason },
) {}
const refused = (reason: typeof Reason.Type) => new GithubOidcRefused({ reason });
type GithubOidcIdentity = typeof Claims.Type;

const repositoryRefusal = (
  identity: GithubOidcIdentity,
  repo: string,
): GithubOidcRefused | null => {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    identity.repository.toLowerCase() !== repo.toLowerCase()
  )
    return refused("repository");
  if (identity.repository_owner.toLowerCase() !== repo.split("/")[0]!.toLowerCase())
    return refused("owner");
  return null;
};

/** Error responses contain a reason class and never a token or claim value. */
const oidcRefusalResponse = ({ reason }: GithubOidcRefused): Response =>
  Response.json(
    { error: "unauthorized", reason: `oidc_${reason}` },
    { status: 401, headers: { "cache-control": "no-store" } },
  );
const bytes = (part: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw refused("malformed");
  return Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
};
const parse = (part: string): unknown =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes(part)));

/** Only public JWKS data survives a request. Expired data never authorizes a caller. */
export const makeGithubOidcVerifier = () => {
  let cached: { keys: typeof Jwks.Type; expiresAt: number } | undefined;
  const refresh = () =>
    Effect.tryPromise({
      try: async () => {
        const response = await fetch(GITHUB_OIDC_JWKS, {
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok || response.body === null) throw refused("jwks_unavailable");
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > 65_536) throw refused("jwks_unavailable");
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel();
        }
        const data = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          data.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const keys = Schema.decodeUnknownSync(Jwks)(JSON.parse(new TextDecoder().decode(data)));
        cached = { keys, expiresAt: Date.now() + JWKS_TTL_MS };
        return keys;
      },
      catch: () => refused("jwks_unavailable"),
    });

  return (authorization: string | null, repo?: string, audience = DISPATCH_OIDC_AUDIENCE) =>
    Effect.gen(function* () {
      if (authorization === null) return yield* Effect.fail(refused("missing"));
      if (!authorization.startsWith("Bearer ") || authorization.length > 16_384)
        return yield* Effect.fail(refused("malformed"));
      const token = authorization.slice(7);
      const parts = token.split(".");
      if (parts.length !== 3) return yield* Effect.fail(refused("malformed"));
      const decoded = yield* Effect.try({
        try: () => ({
          header: parse(parts[0]!),
          claims: parse(parts[1]!),
          signature: bytes(parts[2]!),
        }),
        catch: () => refused("malformed"),
      });
      const header = yield* Schema.decodeUnknown(Header)(decoded.header).pipe(
        Effect.mapError(() => refused("malformed")),
      );
      // No critical extensions or alternate payload encodings are supported.
      if (
        typeof decoded.header === "object" &&
        decoded.header !== null &&
        ("crit" in decoded.header || "b64" in decoded.header)
      )
        return yield* Effect.fail(refused("malformed"));
      const wasCached = cached !== undefined && Date.now() < cached.expiresAt;
      let jwks = wasCached ? cached!.keys : yield* refresh();
      let matches = jwks.keys.filter((key) => key.kid === header.kid);
      if (matches.length === 0 && wasCached) {
        jwks = yield* refresh();
        matches = jwks.keys.filter((key) => key.kid === header.kid);
      }
      if (matches.length !== 1) return yield* Effect.fail(refused("unknown_kid"));
      const verified = yield* Effect.tryPromise({
        try: async () => {
          const key = await crypto.subtle.importKey(
            "jwk",
            { ...matches[0]! },
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["verify"],
          );
          return crypto.subtle.verify(
            "RSASSA-PKCS1-v1_5",
            key,
            decoded.signature as BufferSource,
            new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
          );
        },
        catch: () => refused("signature"),
      });
      if (!verified) return yield* Effect.fail(refused("signature"));
      const claims = yield* Schema.decodeUnknown(Claims)(decoded.claims).pipe(
        Effect.mapError(() => refused("malformed")),
      );
      if (claims.iss !== GITHUB_OIDC_ISSUER) return yield* Effect.fail(refused("issuer"));
      if (audience.length === 0 || claims.aud !== audience)
        return yield* Effect.fail(refused("audience"));
      const now = Math.floor(Date.now() / 1000);
      if (
        claims.exp <= now - OIDC_CLOCK_SKEW_SEC ||
        claims.nbf > now + OIDC_CLOCK_SKEW_SEC ||
        claims.iat > now + OIDC_CLOCK_SKEW_SEC ||
        claims.iat < 0 ||
        claims.nbf < 0 ||
        claims.exp <= claims.iat ||
        claims.exp <= claims.nbf
      )
        return yield* Effect.fail(refused("time"));
      if (repo !== undefined) {
        const failure = repositoryRefusal(claims, repo);
        if (failure !== null) return yield* Effect.fail(failure);
      }
      return claims;
    });
};

const verifyGithubOidc = makeGithubOidcVerifier();

/** Authenticate before body decoding; the verified identity remains request-local. */
export const authenticateGithubOidc = async (request: Request, audience?: string) => {
  const result = await Effect.runPromise(
    Effect.either(verifyGithubOidc(request.headers.get("authorization"), undefined, audience)),
  );
  return Either.match(result, {
    onRight: (identity) => ({ ok: true, identity }) as const,
    onLeft: (failure) => ({ ok: false, response: oidcRefusalResponse(failure) }) as const,
  });
};

/** The decoded envelope receives authority only from the authenticated identity. */
export const gateGithubOidc = (identity: GithubOidcIdentity, repo: string): Response | null => {
  const failure = repositoryRefusal(identity, repo);
  return failure === null ? null : oidcRefusalResponse(failure);
};
