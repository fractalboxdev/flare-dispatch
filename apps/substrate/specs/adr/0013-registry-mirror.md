# ADR-0013: Package installs through a registry mirror, with no public fallback

- **Status:** Proposed
- **Date:** 2026-12-02
- **Implementation:** `shipped` — setting parsed in `src/engine/mirror.ts` `parseRegistryMirror`, exec environment `mirrorEnv`; mirror hosts in `src/engine/profiles.ts` `jsInstall` / `pyInstall`, refusals in `selectionProblem`; token descriptor `src/engine/credentials.ts` `mirrorCredential`; dispatcher gate `apps/dispatcher/src/grant-catalog.ts` `mirrorProblem`. Tests: `engine/mirror.test.ts`, `engine/exec-fence.test.ts`, `engine/profiles.test.ts`, `apps/dispatcher/src/grant-catalog.test.ts`.

## Context

`js-install` admits `registry.npmjs.org` and `registry.yarnpkg.com`, and nothing serves PyPI. An
organisation that runs its own package-registry mirror — for install logs, a deny list, a release-age
cooldown, or private packages — needs every install a job makes to go through it, and needs an
install to **fail** when the mirror is down rather than quietly reach the public registry. A fallback
defeats every control the mirror exists for, and it happens exactly when the mirror is least
observable.

Pointing the tools at the mirror is not enough on its own. npm, pnpm, Yarn, Corepack, pip and uv each
read their own setting, a checkout's `.npmrc` or `pyproject.toml` can override it, and a lockfile can
name a registry URL outright. Configuration decides where a well-behaved install goes; only egress
decides where any request can go.

## Options

| | Tool config in the image or env only | Mirror replaces the public hosts in the install profiles |
| --- | --- | --- |
| A checkout that pins the public registry | Reaches it | Denied: the host is not admitted |
| Mirror down | Depends on each tool's retry and fallback | The handler's fetch fails; the install fails |
| Mirror credential | In the container's environment | Attached by the egress handler (ADR-0006) |
| Positions it works under | All, including open egress | `enforce` only |

## Decision

- An operator sets `REGISTRY_MIRROR_URL` (a bare https origin serving npm under `/npm/` and PyPI under
  `/pypi/`) and `REGISTRY_MIRROR_TOKEN` on the substrate worker. With the URL set, `js-install`
  admits only GETs under `<origin>/npm/` and `py-install` only GETs under `<origin>/pypi/`; neither
  admits a public registry. The handler attaches `authorization: Bearer <token>`; an unset token
  refuses the request.
- The fenced exec carries `npm_config_registry`, `pnpm_config_registry`, `COREPACK_NPM_REGISTRY`,
  `YARN_NPM_REGISTRY_SERVER`, `PIP_INDEX_URL` and `UV_DEFAULT_INDEX` pointing at the mirror, so a
  default install works. These are values, never the token.
- A configured mirror serves install profiles only under `enforce`. `legacy` and `report` admit
  every host and inject nothing, so the grant is refused (`recipe-rejected`) rather than built. A URL
  that does not parse refuses every install profile rather than being ignored.
- `SubstrateRecipe.requireRegistryMirror` lets a consumer require the mirror: an install profile is
  then refused on a substrate with none configured. The dispatcher sets it when its own
  `REGISTRY_MIRROR_REQUIRED` is `"on"`, and fails an installing run before it boots when the run
  would execute on its own container fleet or at a position other than `enforce`.

```mermaid
flowchart TB
    accTitle: An install request with a registry mirror configured
    sel["**recipe selects**<br/>js-install or py-install"] --> pos{"rollout position<br/>is enforce?"}
    pos -->|no| rej["**recipe-rejected**<br/>open egress would reach the public registry"]
    pos -->|yes| req["**container request**"]
    req --> host{"host is the mirror?"}
    host -->|"no: a public registry"| p520["**520**<br/>not admitted"]
    host -->|yes| path{"GET under /npm/ or /pypi/?"}
    path -->|no| h403["**403**<br/>outside the grant"]
    path -->|yes| tok{"REGISTRY_MIRROR_TOKEN set?"}
    tok -->|no| h403
    tok -->|yes| fetch["**fetch from the mirror**<br/>token attached by the handler"]
    fetch -->|"mirror down: error"| fail["**install fails**<br/>no second host to try"]
    fetch -->|200| ok["**response to the container**"]
    class rej,p520,h403,fail danger
    class fetch accent
    class ok ok
```

## Consequences

- No public registry is reachable from an install profile on a substrate with a mirror, so a mirror
  outage is an install failure and never a silent detour.
- Turning the mirror on requires every installing run to be at `enforce` first. Runs still at
  `legacy` or `report`, and runs the facade cannot serve (`facadeGaps`), fail until they graduate or
  move; that is the cost of having no fallback.
- A lockfile that names public-registry tarball URLs (Yarn 1's `resolved`), a scoped registry on
  another host, or a `[[tool.uv.index]]` entry becomes a denied request. npm rewrites
  `registry.npmjs.org` in `package-lock.json` to the configured registry by default
  (`replace-registry-host`); pnpm's lockfile carries no registry URL for default-registry packages.
- The mirror's host cannot also be a host another profile credentials: the grant build refuses two
  secrets on one host.
- Out of scope: installs during container image builds, which run outside the substrate, and the
  native (Windows) execution runtime, which selects no npm or PyPI install profile.
