import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { GITHUB_OIDC_JWKS, JWKS_TTL_MS, makeGithubOidcVerifier } from "./github-oidc";
import { makeOidcFixture } from "./testing/github-oidc";

let github: Awaited<ReturnType<typeof makeOidcFixture>>;
beforeAll(async () => {
  github = await makeOidcFixture();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const setup = () => {
  const fetcher = vi.fn(async (_url?: string) => Response.json(github.jwks));
  vi.stubGlobal("fetch", fetcher);
  return { verify: makeGithubOidcVerifier(), fetcher };
};

describe("GitHub Actions OIDC", () => {
  it("accepts a signed token and compares repository and owner without case", async () => {
    const { verify, fetcher } = setup();
    await Effect.runPromise(
      verify(`Bearer ${await github.token({ repository_owner: "OWNER" })}`, "Owner/Test-Repo"),
    );
    expect(fetcher.mock.calls[0]?.[0]).toBe(GITHUB_OIDC_JWKS);
  });
  it.each([
    [{ iss: "https://issuer.invalid" }, "issuer"],
    [{ aud: "other-audience" }, "audience"],
    [{ exp: 1 }, "time"],
    [{ repository: "owner/other" }, "repository"],
    [{ repository_owner: "other" }, "owner"],
    [{ exp: "100" }, "malformed"],
    [{ nbf: null }, "malformed"],
  ] as const)("refuses claims %j as %s", async (claims, reason) => {
    const { verify } = setup();
    const error = await Effect.runPromise(
      Effect.flip(verify(`Bearer ${await github.token(claims)}`, "owner/test-repo")),
    );
    expect(error.reason).toBe(reason);
  });
  it.each(["nbf", "iat"])("refuses future %s beyond the skew", async (field) => {
    vi.useFakeTimers();
    const { verify } = setup();
    const token = await github.token({ [field]: Math.floor(Date.now() / 1000) + 31 });
    expect(
      (await Effect.runPromise(Effect.flip(verify(`Bearer ${token}`, "owner/test-repo")))).reason,
    ).toBe("time");
  });
  it("refuses an incorrect RS256 signature", async () => {
    const { verify } = setup();
    const foreign = await makeOidcFixture();
    expect(
      (
        await Effect.runPromise(
          Effect.flip(verify(`Bearer ${await foreign.token()}`, "owner/test-repo")),
        )
      ).reason,
    ).toBe("signature");
  });
  it.each([null, "", "Bearer bad", "Bearer e30.e30.invalid"])(
    "refuses missing or malformed tokens",
    async (authorization) => {
      const { verify } = setup();
      expect(
        (await Effect.runPromise(Effect.flip(verify(authorization, "owner/test-repo")))).reason,
      ).toBe(authorization === null ? "missing" : "malformed");
    },
  );
  it("refreshes cached JWKS on an unknown kid and rejects an unresolved kid", async () => {
    const { verify, fetcher } = setup();
    const first = `Bearer ${await github.token()}`;
    await Effect.runPromise(verify(first, "owner/test-repo"));
    await Effect.runPromise(verify(first, "owner/test-repo"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    const rotated = await makeOidcFixture("rotated");
    fetcher.mockImplementation(async () => Response.json(rotated.jwks));
    await Effect.runPromise(verify(`Bearer ${await rotated.token()}`, "owner/test-repo"));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await Effect.runPromise(Effect.flip(verify(first, "owner/test-repo")))).reason).toBe(
      "unknown_kid",
    );
  });
  it("expires JWKS within five minutes and fails closed on fetch failure", async () => {
    vi.useFakeTimers();
    const { verify, fetcher } = setup();
    await Effect.runPromise(verify(`Bearer ${await github.token()}`, "owner/test-repo"));
    vi.setSystemTime(Date.now() + JWKS_TTL_MS);
    fetcher.mockRejectedValue(new Error("network unavailable"));
    expect(
      (
        await Effect.runPromise(
          Effect.flip(verify(`Bearer ${await github.token()}`, "owner/test-repo")),
        )
      ).reason,
    ).toBe("jwks_unavailable");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("fails closed on unsuccessful or malformed JWKS responses", async () => {
    for (const response of [
      new Response("unavailable", { status: 503 }),
      Response.json({ keys: "invalid" }),
    ]) {
      const { verify, fetcher } = setup();
      fetcher.mockImplementation(async () => response);
      expect(
        (
          await Effect.runPromise(
            Effect.flip(verify(`Bearer ${await github.token()}`, "owner/test-repo")),
          )
        ).reason,
      ).toBe("jwks_unavailable");
    }
  });
});
