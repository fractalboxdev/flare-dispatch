import { describe, expect, it } from "vitest";
import { credentialsByHost, mirrorCredential } from "./credentials";
import {
  buildGrant,
  decide,
  grantPolicy,
  selectionProblem,
  serveGrantedRequest,
  type GrantParams,
  type OutboundContext,
} from "./egress";
import { mirrorEnv, parseRegistryMirror, type RegistryMirrorSetting } from "./mirror";

const CONTAINER = "b1946ac92492d2347c6235b4d2611184";
const MIRROR = {
  ok: true,
  origin: "https://mirror.example.test",
  host: "mirror.example.test",
} as const satisfies RegistryMirrorSetting;
const TOKEN = "mirror-token-that-never-enters-a-container";

const params = (over: Partial<GrantParams> = {}): GrantParams => ({
  repo: "acme/widget",
  containerId: CONTAINER,
  mirror: MIRROR,
  ...over,
});

const allows = (p: GrantParams, method: string, url: string): boolean =>
  decide(grantPolicy(p), method, new URL(url)).ok;

function recorder(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const queue = [...responses];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return queue.shift() ?? new Response("no stub queued", { status: 500 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("parseRegistryMirror", () => {
  it("reads no mirror from an unset or blank value", () => {
    expect(parseRegistryMirror(undefined)).toBeUndefined();
    expect(parseRegistryMirror("  ")).toBeUndefined();
  });

  it("accepts a bare https origin, with or without the trailing slash", () => {
    expect(parseRegistryMirror("https://Mirror.Example.test/")).toEqual(MIRROR);
    expect(parseRegistryMirror("https://mirror.example.test")).toEqual(MIRROR);
  });

  it("refuses anything that is not a bare https origin, rather than dropping it", () => {
    // Dropping a bad value would serve the public registry to an operator who
    // asked for the mirror — the fallback this setting exists to stop.
    for (const raw of [
      "mirror.example.test",
      "http://mirror.example.test",
      "https://user:pass@mirror.example.test",
      "https://mirror.example.test:8443",
      "https://mirror.example.test/npm/",
      "https://mirror.example.test/?a=1",
    ])
      expect(parseRegistryMirror(raw), raw).toMatchObject({ ok: false });
  });
});

describe("mirrorEnv", () => {
  it("points the npm-family tools at the mirror for js-install", () => {
    expect(mirrorEnv(MIRROR, ["public-repo-read", "js-install"])).toEqual({
      npm_config_registry: "https://mirror.example.test/npm/",
      pnpm_config_registry: "https://mirror.example.test/npm/",
      COREPACK_NPM_REGISTRY: "https://mirror.example.test/npm",
      YARN_NPM_REGISTRY_SERVER: "https://mirror.example.test/npm",
    });
  });

  it("points pip and uv at the mirror's simple index for py-install", () => {
    expect(mirrorEnv(MIRROR, ["py-install"])).toEqual({
      PIP_INDEX_URL: "https://mirror.example.test/pypi/simple/",
      UV_DEFAULT_INDEX: "https://mirror.example.test/pypi/simple/",
    });
  });

  it("sets nothing for a grant with no install profile, and never a token", () => {
    expect(mirrorEnv(MIRROR, ["public-repo-read", "cf-api"])).toEqual({});
    const all = mirrorEnv(MIRROR, ["js-install", "py-install"]);
    expect(Object.values(all).join(" ")).not.toContain(TOKEN);
  });
});

describe("install profiles behind a mirror", () => {
  it("js-install reads the mirror's npm tree and no public registry", () => {
    const p = params({ profiles: ["js-install"] });
    expect(allows(p, "GET", "https://mirror.example.test/npm/effect")).toBe(true);
    expect(allows(p, "GET", "https://mirror.example.test/npm/effect/-/effect-3.21.2.tgz")).toBe(true);
    expect(allows(p, "GET", "https://registry.npmjs.org/effect")).toBe(false);
    expect(allows(p, "GET", "https://registry.yarnpkg.com/effect")).toBe(false);
    // The npm grant does not reach the PyPI tree, and nothing writes.
    expect(allows(p, "GET", "https://mirror.example.test/pypi/simple/requests/")).toBe(false);
    expect(allows(p, "PUT", "https://mirror.example.test/npm/@acme/widget")).toBe(false);
  });

  it("py-install reads the mirror's PyPI tree and no public index", () => {
    const p = params({ profiles: ["py-install"] });
    expect(allows(p, "GET", "https://mirror.example.test/pypi/simple/requests/")).toBe(true);
    expect(allows(p, "GET", "https://mirror.example.test/pypi/files/requests/r.whl")).toBe(true);
    expect(allows(p, "GET", "https://pypi.org/simple/requests/")).toBe(false);
    expect(allows(p, "GET", "https://files.pythonhosted.org/packages/r.whl")).toBe(false);
  });

  it("admits the mirror host alone under enforce, credentialed with the mirror token", () => {
    const grant = buildGrant(params({ profiles: ["js-install", "py-install"] }));
    expect(grant.allow).toEqual(["github.com", "codeload.github.com", "mirror.example.test"]);
    const policy = grantPolicy(params({ profiles: ["js-install", "py-install"] }));
    expect(policy.hosts.find((h) => h.host === "mirror.example.test")?.credential).toEqual(
      mirrorCredential("mirror.example.test"),
    );
  });

  it("leaves profiles that install nothing as they were", () => {
    const p = params({ profiles: ["rust-install"] });
    expect(allows(p, "GET", "https://index.crates.io/config.json")).toBe(true);
    expect(allows(p, "GET", "https://mirror.example.test/npm/effect")).toBe(false);
  });
});

describe("the mirror fails closed", () => {
  it("refuses an install profile under an open posture, which would reach the public registry", () => {
    for (const position of ["legacy", "report"] as const) {
      const p = params({ profiles: ["js-install"], position });
      expect(selectionProblem(p)).toMatch(/only from the registry mirror, and only under enforce/);
      expect(() => buildGrant(p)).toThrow(/only under enforce/);
    }
    // An open posture without an install profile is untouched.
    expect(selectionProblem(params({ profiles: ["rust-install"], position: "legacy" }))).toBeUndefined();
  });

  it("refuses an install profile when the setting is malformed", () => {
    const p = params({
      profiles: ["py-install"],
      mirror: { ok: false, reason: "REGISTRY_MIRROR_URL is not https" },
    });
    expect(selectionProblem(p)).toBe("py-install cannot be served: REGISTRY_MIRROR_URL is not https");
    expect(selectionProblem({ ...p, profiles: ["cf-api"] })).toBeUndefined();
  });

  it("refuses an install profile a recipe requires the mirror for, when none is configured", () => {
    const p = params({ profiles: ["js-install"], mirror: undefined, requireMirror: true });
    expect(selectionProblem(p)).toMatch(/needs a registry mirror and this substrate has none/);
    expect(selectionProblem({ ...p, mirror: MIRROR })).toBeUndefined();
    expect(selectionProblem({ ...p, profiles: ["public-repo-read"] })).toBeUndefined();
  });

  it("refuses a mirror on a host another profile credentials", () => {
    expect(() =>
      credentialsByHost(["cf-api", "js-install"], { host: "api.cloudflare.com" }),
    ).toThrow(/two profiles attach different secrets/);
  });
});

describe("handler — the mirror token", () => {
  const ctx: OutboundContext<GrantParams> = {
    containerId: CONTAINER,
    className: "SubstrateSandboxLean",
    params: params({ profiles: ["js-install"] }),
  };
  const secrets = (name: string) => (name === "REGISTRY_MIRROR_TOKEN" ? TOKEN : undefined);

  it("attaches the mirror token outside the container", async () => {
    const { calls, fetchImpl } = recorder([new Response("{}")]);
    const res = await serveGrantedRequest(
      new Request("https://mirror.example.test/npm/effect", {
        headers: { authorization: "Bearer container-authored" },
      }),
      ctx,
      { fetchImpl, resolveSecret: secrets },
    );
    expect(res.status).toBe(200);
    expect(new Headers(calls[0]!.init.headers as HeadersInit).get("authorization")).toBe(
      `Bearer ${TOKEN}`,
    );
  });

  it("refuses rather than sends bare when the token is unset", async () => {
    const { calls, fetchImpl } = recorder([new Response("{}")]);
    const res = await serveGrantedRequest(new Request("https://mirror.example.test/npm/effect"), ctx, {
      fetchImpl,
      resolveSecret: () => undefined,
    });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("never fetches the public registry for a mirrored grant", async () => {
    const { calls, fetchImpl } = recorder([new Response("{}")]);
    const res = await serveGrantedRequest(new Request("https://registry.npmjs.org/effect"), ctx, {
      fetchImpl,
      resolveSecret: secrets,
    });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("re-polices a mirror redirect onto the public registry", async () => {
    const { calls, fetchImpl } = recorder([
      new Response(null, {
        status: 302,
        headers: { location: "https://registry.npmjs.org/effect/-/effect-3.21.2.tgz" },
      }),
    ]);
    const res = await serveGrantedRequest(
      new Request("https://mirror.example.test/npm/effect/-/effect-3.21.2.tgz"),
      ctx,
      { fetchImpl, resolveSecret: secrets },
    );
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(1);
  });
});
