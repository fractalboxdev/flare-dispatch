// The registry mirror (specs/adr/0013-registry-mirror.md).
//
// An operator who runs a package-registry mirror sets `REGISTRY_MIRROR_URL`
// (its https origin) and `REGISTRY_MIRROR_TOKEN` on this worker. The install
// profiles then reach the mirror and nothing else: `js-install` admits the
// mirror's `/npm/` tree, `py-install` its `/pypi/` tree, and neither admits a
// public registry. The egress handler attaches the token (ADR-0006), so a
// container never holds it.
//
// No fallback is the property, and it rests on egress, not on tool config. The
// environment `mirrorEnv` returns is what makes an install *work* against the
// mirror; what makes it unable to reach anything else is that no public
// registry host is admitted. A checkout whose `.npmrc` pins
// `registry.npmjs.org`, a lockfile URL on `registry.yarnpkg.com`, a scoped
// registry on another host — each one is a denied request and a failed install,
// never a quiet detour around the mirror.
//
// Pure. Zero Cloudflare imports. Unit tested in mirror.test.ts.
import type { GrantProfileName } from "@fractalboxdev/flare-dispatch-substrate-contract";

export type RegistryMirror = {
  /** `https://<host>` — no path, no trailing slash, no port, no credentials. */
  origin: string;
  /** Lowercased hostname: the one host an install profile admits. */
  host: string;
};

/**
 * The parsed setting. A value that does not parse is carried as a refusal
 * rather than dropped: dropping it would serve the public registry to an
 * operator who asked for the mirror, which is the fallback this exists to stop.
 */
export type RegistryMirrorSetting = ({ ok: true } & RegistryMirror) | { ok: false; reason: string };

/** The mirror's npm registry root. `js-install` admits GETs under it. */
export const MIRROR_NPM_PATH = "/npm/";
/** The mirror's PyPI root; the simple index is `/pypi/simple/`. `py-install` admits GETs under it. */
export const MIRROR_PYPI_PATH = "/pypi/";

/**
 * Parse `REGISTRY_MIRROR_URL`. Unset or blank ⇒ `undefined` (no mirror, the
 * public registries as before). Anything other than a bare https origin is a
 * refusal: a path would move the npm and PyPI roots somewhere the path rules
 * do not assert, a port is invisible to the hostname-keyed allowlist, and
 * embedded credentials would put a secret in a var.
 */
export function parseRegistryMirror(raw: string | undefined): RegistryMirrorSetting | undefined {
  const value = raw?.trim() ?? "";
  if (value === "") return undefined;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "REGISTRY_MIRROR_URL is not a URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "REGISTRY_MIRROR_URL is not https" };
  if (url.username !== "" || url.password !== "")
    return { ok: false, reason: "REGISTRY_MIRROR_URL carries credentials" };
  if (url.port !== "") return { ok: false, reason: "REGISTRY_MIRROR_URL names a port" };
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    return { ok: false, reason: "REGISTRY_MIRROR_URL is not a bare origin" };
  const host = url.hostname.toLowerCase();
  if (host.includes("*")) return { ok: false, reason: "REGISTRY_MIRROR_URL is a pattern" };

  return { ok: true, origin: `https://${host}`, host };
}

/**
 * The exec environment that points each install tool at the mirror, for the
 * install profiles a grant composes. Values only — the token is never here.
 *
 * Both npm prefixes are set because pnpm 11 reads only `pnpm_config_*`, while
 * npm, earlier pnpm, Yarn 1 and Bun read `npm_config_*`. Corepack fetches the
 * package manager itself, before any of them runs, from its own setting.
 */
export function mirrorEnv(
  mirror: RegistryMirror,
  profiles: readonly GrantProfileName[],
): Record<string, string> {
  const env: Record<string, string> = {};
  if (profiles.includes("js-install")) {
    const npm = `${mirror.origin}${MIRROR_NPM_PATH}`;
    env.npm_config_registry = npm;
    env.pnpm_config_registry = npm;
    env.COREPACK_NPM_REGISTRY = npm.slice(0, -1);
    env.YARN_NPM_REGISTRY_SERVER = npm.slice(0, -1);
  }
  if (profiles.includes("py-install")) {
    const simple = `${mirror.origin}${MIRROR_PYPI_PATH}simple/`;
    env.PIP_INDEX_URL = simple;
    env.UV_DEFAULT_INDEX = simple;
  }
  return env;
}
