// The `github-api-read` grant's credential: an installation token scoped to the lease's repository with read
// permissions alone, minted for each launch (FD-AGT-097).
import { GithubApp, InstallationDirectory } from "@fractalboxdev/flare-dispatch-github";
import { Context, Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { ControlPlaneEnv } from "../src/config.ts";
import {
  GITHUB_API_READ_CREDENTIAL,
  GITHUB_READ_PERMISSIONS,
  mintedGrants,
  mintGithubReadCredential,
} from "../src/pools.ts";

const APP = { GITHUB_APP_ID: "1", GITHUB_APP_SLUG: "fd", GITHUB_APP_PRIVATE_KEY: "pem" };

const services = (installation: number | null, expiresAt: number) => {
  const requests: unknown[] = [];
  const context = Context.make(InstallationDirectory, {
    installationFor: () => Effect.succeed(installation),
  } as never).pipe(
    Context.add(GithubApp, {
      token: (id: number, options: unknown) => {
        requests.push({ id, options });
        return Effect.succeed({ token: "ghs_read", expiresAt });
      },
    } as never),
  );
  return { requests, load: () => Promise.resolve(context) };
};

describe("the github-api-read credential", () => {
  it("[FD-AGT-097] is minted for each launch only on a deploy that holds the GitHub App", () => {
    const deploy = {} as ControlPlaneEnv;
    expect(mintedGrants(deploy)).not.toContain(GITHUB_API_READ_CREDENTIAL);
    expect(mintedGrants({ ...deploy, ...APP } as ControlPlaneEnv)).toContain(
      GITHUB_API_READ_CREDENTIAL,
    );
  });

  it("[FD-AGT-097] is a read-only installation token for the lease's repository, expiring by the lease's deadline", async () => {
    const s = services(7, 5_000);
    expect(
      await mintGithubReadCredential(s.load)({ scopeId: "acme/app", deadlineAt: 3_000 }),
    ).toEqual({ credential: "Bearer ghs_read", expiresAt: 3_000 });
    expect(s.requests).toEqual([
      {
        id: 7,
        options: { scope: { repositories: ["app"], permissions: GITHUB_READ_PERMISSIONS } },
      },
    ]);
    expect(Object.values(GITHUB_READ_PERMISSIONS).every((p) => p === "read")).toBe(true);
    await expect(
      mintGithubReadCredential(services(null, 5_000).load)({
        scopeId: "acme/app",
        deadlineAt: 3_000,
      }),
    ).rejects.toThrow("no App installation");
  });
});
