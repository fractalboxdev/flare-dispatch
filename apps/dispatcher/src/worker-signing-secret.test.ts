import { describe, expect, it } from "vitest";
import type { Env } from "./env";
import { resolveArtifactSecret } from "./artifact-token";
import { resolveLogLinkSecret } from "./log-token";
import { resolveAgentProxySecret } from "./agent-token";
import { resolveCompileCacheSecret } from "./compile-cache-token";
import { resolveMailboxLinkSecret } from "./mailbox-token";
import { lookupRunSecret } from "./worker-signing-secret";

describe("Worker-only capability signing", () => {
  it("withholds dispatcher authentication material from workload secret inputs", () => {
    for (const name of ["HMAC_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET", "LOG_LINK_SECRET",
      "MAILBOX_LINK_SECRET", "AGENT_PROXY_SECRET", "ADMIN_TOKEN", "OIDC_SIGNING_JWK", "SLACK_ORIGIN_HMAC_SECRET", "SLACK_NOTIFY_SECRET"]) {
      expect(lookupRunSecret({ [name]: "fixture-control-credential" }, name)).toBeUndefined();
    }
    expect(lookupRunSecret({ WORKLOAD_API_KEY: "fixture-workload-credential" } as unknown as Env, "WORKLOAD_API_KEY"))
      .toBe("fixture-workload-credential");
  });
  it.each([
    resolveArtifactSecret,
    resolveLogLinkSecret,
    resolveAgentProxySecret,
    resolveCompileCacheSecret,
    resolveMailboxLinkSecret,
  ])("uses Worker material and refuses a consumer-shared key as its only authority", (resolve) => {
    expect(resolve({ HMAC_SECRET: "consumer", GITHUB_APP_PRIVATE_KEY: "worker" } as Env)).toBe(
      "worker",
    );
    expect(resolve({ HMAC_SECRET: "consumer" } as Env)).toBeUndefined();
  });
});
