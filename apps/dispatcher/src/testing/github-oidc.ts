import { vi } from "vitest";
import { DISPATCH_OIDC_AUDIENCE, GITHUB_OIDC_ISSUER, GITHUB_OIDC_JWKS } from "../github-oidc";

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Ephemeral test identity: only its public JWKS reaches the fake network. */
export const makeOidcFixture = async (kid = "fixture-github") => {
  const keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  );
  if (!("publicKey" in keys)) throw new Error("test RSA key pair unavailable");
  const publicKey = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const jwks = { keys: [{ ...publicKey, kid, alg: "RS256", use: "sig" }] };
  const token = async (
    claims: Record<string, unknown> = {},
    header: Record<string, unknown> = {},
  ) => {
    const now = Math.floor(Date.now() / 1000);
    const payload = `${encode({ alg: "RS256", kid, ...header })}.${encode({
      iss: GITHUB_OIDC_ISSUER,
      aud: DISPATCH_OIDC_AUDIENCE,
      exp: now + 300,
      nbf: now - 5,
      iat: now - 5,
      repository: "owner/test-repo",
      repository_owner: "owner",
      ...claims,
    })}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keys.privateKey,
      new TextEncoder().encode(payload),
    );
    return `${payload}.${Buffer.from(signature).toString("base64url")}`;
  };
  return { jwks, token };
};

let fixture: Awaited<ReturnType<typeof makeOidcFixture>>;
export const installOidcFixture = async () => {
  fixture = await makeOidcFixture();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url !== GITHUB_OIDC_JWKS) throw new Error("unexpected test fetch");
      return Response.json(fixture.jwks);
    }),
  );
};
export const oidcAuthorization = async (repo: string) =>
  `Bearer ${await fixture.token({
    repository: repo,
    repository_owner: repo.split("/")[0],
  })}`;

/** Change a signature byte while retaining the fixture's issuer, claims and key id. */
export const invalidOidcAuthorization = async (repo: string) => {
  const authorization = await oidcAuthorization(repo);
  const signature = authorization.lastIndexOf(".") + 1;
  return (
    authorization.slice(0, signature) +
    (authorization[signature] === "A" ? "B" : "A") +
    authorization.slice(signature + 1)
  );
};
