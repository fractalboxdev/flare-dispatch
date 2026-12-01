# BYOC upgrade runbook — moving the dispatcher onto the substrate

The stage-2 exit in [platform.md](platform.md) § Adoption plan, written as the sequence an
operator runs. Two switches drive it and they are deliberately separate:

| Switch | Where | Decides |
| --- | --- | --- |
| `SUBSTRATE_BACKEND` | dispatcher `vars` (root `wrangler.jsonc`) | **where** a run executes — its own container fleet, or the substrate through the facade |
| per-run `rollout` | `apps/dispatcher/src/grant-catalog.ts` | **how much** of the egress floor is enforced once it is there: `legacy` → `report` → `enforce` |

Keeping them apart is what makes each step reversible. Flipping the backend moves execution
without changing what a run may reach; graduating a position changes what a run may reach
without moving it. A bad step is one revert, not two.

```mermaid
flowchart TB
  accTitle: The stage-2 operator sequence
  pre["**0. Preconditions**<br/>substrate healthy, tests green"] --> dep["**1. Deploy the dispatcher**<br/>binding present, backend off"]
  dep --> flip["**2. Flip the backend on**<br/>facade-capable runs move, at legacy"]
  flip --> per["**3–4. Per run**<br/>report window, then enforce"]
  per --> gate{"Every run at enforce,<br/>none needs the fleet?"}
  gate -->|no| res["**Blocked**<br/>see § Residuals"]
  gate -->|yes| drain["**5.1 Drain**<br/>wait for quiet executions"]
  drain --> del["**5.2 Delete the classes**<br/>dispatcher's container stanza gone"]
  del --> caps["**5.3 Raise the pool caps**<br/>ceiling and caps in one change"]
  class res warn
  class caps ok
```

## 0. Preconditions

- The substrate worker is deployed and healthy, with `TICKET_SECRET` set and its D1 migrations
  applied. It deploys **first** — the dispatcher's `services` binding resolves at deploy time,
  so a dispatcher deploy against a missing substrate fails loudly rather than at 2am.
- `pnpm test` green. The catalog coverage test (`grant-catalog.test.ts`) fails the build if a
  registered run has no grant entry, so a run added since the last cutover cannot slip through.

## 1. Deploy the dispatcher with the binding, backend off

`SUBSTRATE_BACKEND` ships `"off"`. Every run still executes on the dispatcher's own containers;
the only change is that the `SUBSTRATE` service binding exists and resolves. Confirm the deploy
is healthy on the usual surfaces before touching the switch.

## 2. Flip the backend on

Set `SUBSTRATE_BACKEND: "on"` in the dispatcher's `vars` and deploy. From that moment every
**facade-capable** run executes on the substrate, at whatever rollout position its catalog entry
names — which is `legacy` for all of them, so egress behaviour is unchanged on the day of the
move. What changes is the execution path: admission is the substrate's ticket gate, the container
is the substrate's, and the exec fence wraps every command.

Runs that are **not** facade-capable keep running on the dispatcher's fleet regardless. They are
listed with a `facadeGaps` field in `apps/dispatcher/src/grant-catalog.ts`; today that is
`cdp-acceptance`, `product-demo`, `self-heal-pr` (detached processes and preview URLs),
plus the runs that tar a directory out of the container (`playwright-demo`, `demo-reel`,
`email-otp-login`). The facade has no method for either surface — see § Residuals.

What to watch, in order of how loudly it fails:

- `ContainerBusy` on a check-run summary means the substrate's pool is full, not that a container
  broke. Pool caps are § 5.
- A `substrate rejected the recipe: …` exec failure is a catalog problem — a profile a run selects
  that its recipe cannot satisfy. It fails before a container boots.
- A cached dependency install becomes a cold install: the R2 dep cache packs archives by exec'ing
  in the container over a DO binding, which the facade does not expose, so the cache is a
  pass-through on this path. Installs are slower; nothing fails.

To revert: set the var back to `"off"` and deploy. In-flight executions finish where they started.

## 3. Open a report window

Move a run's `rollout` from `legacy` to `report` and deploy. Its reachability does not change —
every host stays admitted — but every request is now decided against the grant it *would* get
under `enforce`, and each refusal is recorded as a per-execution denial event with a
`would-deny: ` reason.

Read the window from the substrate's `sub_denials` table, keyed by container id:

```sh
wrangler d1 execute flare-dispatch-substrate --remote --command \
  "SELECT host, method, path, reason, count FROM sub_denials \
   WHERE reason LIKE 'would-deny:%' ORDER BY count DESC LIMIT 50"
```

Each row is a grant the run needs and does not have. Two outcomes, and the difference matters:

- The host belongs in a profile the catalog already has → widen that profile in
  `apps/substrate/src/engine/profiles.ts`, with rules on method and path. A host admitted without
  rules is a host nobody inspects.
- The host belongs to nothing reviewed → that is the finding. Decide whether the run should reach
  it at all before authoring anything.

A window is clean when a full cycle of the run's real traffic — a working day for a webhook run, a
week for a Monday cron — produces no new `would-deny` rows.

**What "clean" is and is not evidence of.** The position admits every host (`allow: ["*"]`) so that
a request to a host no profile names still reaches the engine and is recorded — the missing-host
case, not only the wrong-path one. That shape is deliberate: `ContainerProxy` gates on
`allowedHosts` strictly before it consults any handler, so a report grant that kept the enforce host
set would 520 on precisely the finding the window exists to produce.

What the window still cannot see is traffic the container runtime does not route through the engine
at all. Both HTTP and HTTPS now are: the DO classes set `interceptHttps` and both images install the
interception CA at boot, so the protocol every grant is written in reaches the handler. What remains
outside is non-HTTP egress — a raw socket, DNS, anything the proxy does not speak — and it cuts both
ways, since unrouted traffic is equally unenforced under `enforce`.

So the gate has two halves, and the second is not automatable today:

1. No new `would-deny` rows across a full traffic cycle.
2. A human confirms the run's *known* egress is accounted for — read the run's commands and its
   dependency manifests and check each host it must reach appears in the profiles it selects. A
   window that recorded nothing because nothing was observed looks identical to one that recorded
   nothing because everything was already granted.

Step 2 is still the binding half: a report window is evidence about observed traffic, never a proof
that a profile is complete.

## 4. Graduate to enforce

Move `rollout` to `enforce` and deploy. From then on the run's container carries deny-all: only the
composed profile hosts are admitted, each method/path-asserted, and anything else never leaves.
Denials are recorded without the `would-deny:` prefix — a row is now a request that did not happen.

Graduate one run at a time. The positions are per run precisely so a bad grant is one run's
problem.

```mermaid
stateDiagram-v2
  accTitle: One run's path onto the substrate
  state "Dispatcher fleet" as fleet
  state "Substrate, legacy" as legacy
  state "Substrate, report" as report
  state "Substrate, enforce" as enforce
  [*] --> fleet
  fleet --> legacy : SUBSTRATE_BACKEND on, run is facade-capable
  legacy --> fleet : backend back off
  legacy --> report : rollout report
  report --> report : new would-deny rows, widen a profile
  report --> enforce : clean window and a human egress check
  report --> legacy : revert
  enforce --> report : revert
```

## 5. Drain, delete, and raise the caps

Once **every** run is at `enforce` and no run needs the dispatcher's fleet:

1. **Drain.** Stop dispatching, and let in-flight executions finish. There is nothing to migrate:
   container leases live in D1, backups are cache, and the substrate rebuilds from the recipe — the
   DO state in the moving classes is disposable by design. Watch `executions` for a quiet window
   rather than counting containers.
2. **Delete the classes.** Remove the `containers` block, the three `RUNS_SANDBOX*` bindings, and
   `apps/dispatcher/src/sandbox.ts` from the dispatcher, and add a migration deleting
   `RunSandbox`, `RunSandboxBrowser` and `RunSandboxAgent`. After this, no `containers` stanza
   exists in any wrangler config except `apps/substrate/wrangler.jsonc` — the stage-2 exit test.
3. **Raise the pool caps.** The delete frees 40 container instances (16 + 16 + 8). Set the
   substrate's vars to the post-adoption partition, which
   `apps/substrate/src/admission/pools.ts` carries as `CONTAINERS_CEILING_POST_ADOPTION` and
   `POOL_CAPS_POST_ADOPTION`, and which its test asserts fits that headroom:

   ```jsonc
   "CONTAINERS_CEILING": "56",
   "POOL_CAPS": "{\"lean\":24,\"browser\":10,\"agent\":8,\"task\":12}"
   ```

   Deploy the substrate before raising them is unnecessary — they are vars, and
   `validatePoolCaps` refuses a partition over the ceiling at deploy time rather than degrading
   later. Raise the ceiling in the same change as the caps, never after.

Order matters in one direction only: the caps must not go up before the classes come down, or two
fleets are sized for a ceiling only one of them has left.

## 6. Pin installs to a registry mirror

Optional, and only once every run that installs packages is at `enforce` on the substrate. With a
mirror configured, npm and PyPI installs reach the mirror and nothing else, and fail when it is
unavailable ([ADR-0013](adr/0013-registry-mirror.md)).

| Setting | Where | Value |
| --- | --- | --- |
| `REGISTRY_MIRROR_URL` | substrate `vars` (operator overlay) | The mirror's https origin, no path; it serves npm under `/npm/` and PyPI under `/pypi/` |
| `REGISTRY_MIRROR_TOKEN` | substrate secret (`wrangler secret put`) | The bearer token the mirror accepts; the egress handler attaches it, no container sees it |
| `REGISTRY_MIRROR_REQUIRED` | dispatcher `vars` (root `wrangler.jsonc`) | `"on"`: an installing run fails before it boots unless it runs on the substrate at `enforce`, and the substrate refuses it when no mirror is configured |

Set the substrate's two first and deploy it, then the dispatcher's. Until the dispatcher's is
`"on"`, a substrate with a mirror still refuses an installing run at `legacy` or `report`; the
dispatcher setting adds the runs on its own fleet and the case where the substrate's URL is unset.

## Residuals

Stated rather than deferred, because each one bounds what this runbook can finish today.

- **A detached process holds no grant** ([ADR-0012](adr/0012-processes-that-outlive-the-exec-fence.md)).
  The facade serves `startDetached` / `detachedStatus` / `stopDetached`, and the fence spares what an
  execution declared. What is left per run is the run body: `sandbox.runDetached` still targets this
  fleet, and `waitForPort` becomes a fenced exec polling `localhost` rather than a facade call.
- **Preview URLs stay off the facade.** `exposePort` is an inbound route, and serving it means the
  substrate worker owns a proxy route of its own. Until that exists `cdp-acceptance` and
  `product-demo` cannot move, so § 5 cannot run.
- **Container-mode artifact upload** needs no facade method. The substrate mounts R2 at `/artifacts`
  inside the container, so the replacement is a run writing its own archive there rather than the
  Worker pulling one out — a per-run change. The half still missing is retrieval: a consumer holds a
  sandbox key and never the container id, so it cannot address what the run wrote.
- **A report window sees what the engine sees.** Requests reach the catch-all handler only for
  traffic the container runtime intercepts. HTTP and HTTPS both are; a protocol that is not is
  neither recorded nor, later, enforced — see § 3 for how the graduation gate accounts for it.
- **A target resolved inside a run body is invisible to the recipe.** `playwright-e2e` falls back
  to `playwright-e2e.base-url` in `CONFIG_KV` when a webhook dispatch carries no `baseURL`; that
  value never reaches the grant, so the run stays at `report` until its target is a dispatch input.
