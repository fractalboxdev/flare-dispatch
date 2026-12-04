# Executors

FlareDispatch runs every execution on mameko's executor kinds, and adds one launcher kind of its own, `gha`, that runs a job on GitHub Actions. This file specifies the GitHub Actions launcher as FlareDispatch's implementation of mameko's launcher port, and FlareDispatch's values for the `cloudflare`, `device` and `aws` kinds: which cache entries a workspace may restore from, the CPU priority each class gets on a device and the AWS budget check.

## Scope

mameko's [executors.md](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md) specifies the executor contract, the exec contract, capability labels, images and probes, the Cloudflare Container pool, the device executor and its job runtimes, the key helper, the AWS launcher, the device extensions and the breakers. FlareDispatch inherits them unchanged. The class catalogue, each class's cloud executor preference order, the signing purposes, the device key stores and the rate card are profile values ([profile.md](profile.md)).

This file depends on:

- [profile.md](profile.md) for the classes, their cloud kinds, the launcher kind `gha`, the signing purposes, `registration.key_stores` and the `gha` price;
- [cache-artifacts.md](cache-artifacts.md) for the cache namespaces and the L1 and L2 caches;
- [executor-protocol.md](executor-protocol.md) for the `verify` method that authenticates a `gha` socket;
- [isolation-egress.md](isolation-egress.md) for the egress firewall on a `gha` runner job;
- [operability.md](operability.md) for the deploy drift check;
- mameko's [hosts.md](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/hosts.md) § Application ports for the launcher port.

The decisions behind the executors are mameko's [ADR-0005](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/adr/0005-run-body-in-executor.md) (the run body executes inside the executor), [ADR-0011](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/adr/0011-device-isolation.md) (device isolation), [ADR-0012](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/adr/0012-device-executor-implementation.md) (device programs in Rust) and [ADR-0019](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/adr/0019-device-platforms-and-job-runtimes.md) (device platforms and job runtimes).

## Model

### Executor kinds

| Kind | Owner of the mechanism | What runs one job | Phase |
| --- | --- | --- | --- |
| `cloudflare` | mameko | One Container instance of a class pool; the `control` pool runs a run program in its Durable Object with no Container | 0 |
| `device` | mameko | One job sandbox started by mameko's device executor on an owned device | 1 |
| `aws` | mameko | One Fargate task in the deploying organization's AWS account | 3 |
| `gha` | FlareDispatch, as a launcher kind | One GitHub Actions job, started by `workflow_dispatch`, that runs the runner for one lease | 4 |

Each class tries the cloud kinds in the order the profile gives it ([profile.md](profile.md) FD-PROF-064 names the phase each kind enters). From phase 4 every class lists `gha` last, and the profile's placement constraints remove `gha` from every run except a release-matrix job and an `apple-build` run of class `required` ([profile.md](profile.md) § Placement).

### Devices

A device runs mameko's device bundle for its platform: the device executor, the local scheduler, the key helper, the sandbox relay and the runner, all from one mameko release ([MAMEKO-REL-047](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/releases.md), [MAMEKO-REL-049](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/releases.md)), with FlareDispatch's run-catalogue bundle ([run-model.md](run-model.md) § Runner entry) and device extension beside it. The device programs are Rust binaries ([MAMEKO-EXEC-169](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md)); FlareDispatch adds only `fd`, mameko's `<cli>` built with the command name `fd` from the same release ([interfaces.md](interfaces.md)). The key helper holds the device key and is the only process that signs with it; that key is the device's only credential for the control plane, with no Access service token beside it, because the executor connect route sits outside Access ([MAMEKO-EXEC-085](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md), [interfaces.md](interfaces.md) § Device connection and enrollment, [operability.md](operability.md) § Access configuration and webhook silence).

From phase 1, FlareDispatch's `production` profile admits device keys only from the `secure-enclave` key store with attestation ([profile.md](profile.md) FD-PROF-052), so only a Mac with a Secure Enclave registers there; in phase 0, with no verifier, it admits `software` keys, and the production catalogue serves a host execution only on the `cloud` executor, whose Container is the job sandbox, which keeps a software-key device from running FlareDispatch work; a `development` deployment admits only the `software` key store. On a Mac the job runtime is `apple-container`, which needs Apple `container` 1.6.0 or later ([MAMEKO-EXEC-182](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md)). A `development` deployment's device may run under mameko's `host-process` development runtime, started with `--allow-host-process` and advertising `isolation:none` ([MAMEKO-EXEC-148](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md), [MAMEKO-EXEC-149](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md)), and only that deployment's classes accept it ([profile.md](profile.md) FD-PROF-065). No `production` class declares `isolation: container`, so a device under `oci-engine` would also need a VM-backed OCI runtime to advertise `isolation:vm` and take any FlareDispatch execution ([MAMEKO-EXEC-128](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md)).

### The GitHub Actions launcher

The GitHub Actions launcher is FlareDispatch's implementation of mameko's launcher port for the kind `gha` ([MAMEKO-HOST-049](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/hosts.md)):

| Port method | FlareDispatch's implementation | Requirements |
| --- | --- | --- |
| `start(lease)` | One `workflow_dispatch` run of the runner workflow in the runner repository the operator overlay names, with the execution id, the epoch and the minutes until `deadline_at` as its only inputs | FD-EXEC-085 to FD-EXEC-087 |
| `cancel(execution_id, epoch)` | Cancels that workflow run through the Actions API | FD-EXEC-092 |
| `verify(identity claims)` | Answers `true` for the runner job's GitHub Actions OIDC token of the one launch it names, `false` otherwise | FD-EXEC-088 to FD-EXEC-090, [executor-protocol.md](executor-protocol.md) FD-PROTO-014 |

**The launcher starts a workflow run; the runner job claims its lease with its OIDC token**

```mermaid
sequenceDiagram
  accTitle: Start, claim and cancel of a gha execution
  participant CP as Control plane
  participant LP as GitHub Actions launcher
  participant GA as GitHub Actions API
  participant J as Runner job
  CP->>LP: start(lease)
  LP->>GA: workflow_dispatch: execution id, epoch, minutes until deadline_at
  GA->>J: job with timeout-minutes from the input
  J->>CP: open socket with OIDC token, audience the control plane
  CP->>LP: verify(identity claims)
  LP-->>CP: true
  CP-->>J: lease
  alt cancel or reclaim
    CP->>LP: cancel(execution_id, epoch)
    LP->>GA: cancel the workflow run
  else deadline_at passes
    Note over J: the runner exits at deadline_at
  end
```

*`gha` launcher · the dispatch inputs carry no credential; the OIDC token is the job's only identity.*

The runner workflow lives in the runner repository, not in this one. For a deploy whose overlay carries the `gha` kind, the drift check reads `.github/workflows/<gha.workflow>` from `gha.runnerRepo` through the GitHub App's installation there and fails when a job's `GITHUB_TOKEN` may hold any permission except `id-token: write`, a job without its own or a workflow-level `permissions` included (FD-EXEC-091). It also fails when the `workflow_dispatch` trigger declares no `deadline_minutes` input, or a job's `timeout-minutes` is anything but `${{ fromJSON(inputs.deadline_minutes) }}` or `${{ fromJSON(github.event.inputs.deadline_minutes) }}`, a job without `timeout-minutes` included (FD-EXEC-087). `timeout-minutes` takes a number and the launcher dispatches `deadline_minutes` as a string, so the bare input does not pass.

## Requirements

### Workspaces

- **FD-EXEC-007** · phase 1 · `V-CONF` — The cache entries from which [MAMEKO-EXEC-007](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md) lets an executor restore a workspace must be only the L1 or L2 entries that [cache-artifacts.md](cache-artifacts.md) admits for a cache namespace the execution may read.

### Device CPU priority

- **FD-EXEC-059** · phase 1 · `V-E2E-LOCAL` — Under [MAMEKO-EXEC-072](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md) and the class catalogue of [profile.md](profile.md), the device executor must start `required` (P1) job sandboxes at `user-initiated`, `interactive` (P2) at `utility`, and `batch` (P3) and capacity-lease sandboxes at `background` under `apple-container`.

### AWS budget check

- **FD-EXEC-083** · phase 3 · `V-DEPLOY` — The drift check in [operability.md](operability.md) must read the AWS Budgets action that [MAMEKO-EXEC-109](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md) requires in the deploying organization's AWS account, and must fail when it is missing.

### GitHub Actions launcher

- **FD-EXEC-085** · phase 4 · `V-CONF` — When the control plane calls `start` on the `gha` launcher port for an (execution, epoch), the GitHub Actions launcher must start one `workflow_dispatch` run of the runner workflow, in the runner repository the operator overlay names, for that (execution, epoch).
- **FD-EXEC-086** · phase 4 · `V-UNIT` — The `workflow_dispatch` inputs must carry only the execution id, the epoch and the minutes until `deadline_at`, and no credential.
- **FD-EXEC-087** · phase 4 · `V-UNIT` — The runner workflow must set the job's `timeout-minutes` from the minutes-until-`deadline_at` input, and the runner in the job must exit at `deadline_at`.
- **FD-EXEC-088** · phase 4 · `V-UNIT` — The runner job must claim its lease with a GitHub Actions OIDC token whose audience is the control plane.
- **FD-EXEC-089** · phase 4 · `V-UNIT` — If the OIDC token's repository or workflow ref differs from the runner repository and workflow the operator overlay names, then `verify` must reject the claim.
- **FD-EXEC-090** · phase 4 · `V-UNIT` `V-SIM` — If a claim for an (execution, epoch) was already accepted, then `verify` must reject every later claim for it.
- **FD-EXEC-091** · phase 4 · `V-DEPLOY` — The runner workflow must grant its `GITHUB_TOKEN` no permission except `id-token: write`.
- **FD-EXEC-092** · phase 4 · `V-SIM` — When the control plane calls `cancel` on the `gha` launcher port, the GitHub Actions launcher must cancel the workflow run of that (execution, epoch) through the Actions API.

### Container pools

A Container pool starts the gate image's entry as root. The entry starts mameko's device executor in one-lease mode, and the device executor runs each job's commands through `host-process` with the Container as the job sandbox ([MAMEKO-EXEC-057](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md)). Inside the Container, `node` runs the device executor and its runner child, and `fd-job`, a user and group of their own, runs the job's commands (FD-EXEC-106). Starting a job's commands as `fd-job` takes seven capabilities, the *job-user capabilities*: `CAP_CHOWN`, `CAP_DAC_OVERRIDE`, `CAP_FOWNER`, `CAP_KILL`, `CAP_SETGID`, `CAP_SETUID` and `CAP_SETPCAP`.

- **FD-EXEC-103** · phase 0 · `V-LIVE` — When a Container pool starts the gate image, the image's entry must add the CA certificate the Containers runtime mounts for HTTPS interception to the system trust store and to Node's extra CA certificates before the device executor starts, and must then run the device executor as the unprivileged `node` user ([MAMEKO-ISO-022](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/isolation-egress.md)).
- **FD-EXEC-104** · phase 0 · `V-UNIT` — When the gate image's entry starts as root, it must re-run itself as `node` with `no_new_privs` set before it starts the device executor or the runner. Where the device executor runs a job's commands as `fd-job` (FD-EXEC-106), the device executor's capability bounding, inheritable and ambient sets must hold exactly the job-user capabilities; the runner's sets, and the device executor's in the other mode, must be empty. Every process the device executor starts, a job's commands included, must hold no capability and must gain neither a capability nor another user's identity through a set-user-ID program or a file capability.
- **FD-EXEC-105** · phase 0 · `V-UNIT` — When the gate image is built, and when `sandbox-image` smokes it, a smoke command must start the image's entry as root with `MAMEKO_EXECUTOR_ID` set, as a Container pool does, and must fail unless the device executor runs as `node` with `no_new_privs` set and every capability set holding exactly what FD-EXEC-104 gives the mode its command line names, and unless a process of `fd-job` can neither signal the device executor, read its environment, nor list or create a file in its work directory.
- **FD-EXEC-106** · phase 0 · `V-UNIT` — Where a Container pool runs a job, the device executor must run the job's commands as `fd-job` with `no_new_privs` set and every capability set empty, in a workspace `fd-job` owns, so that the job can neither signal the device executor or its runner child, nor list their work directory, nor change a file either of them reads later in the lease ([MAMEKO-EXEC-149](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/executors.md)).
- **FD-EXEC-107** · phase 0 · `V-UNIT` — If the gate image's entry starts as a user other than root, then, unless its process already has `no_new_privs` set and every capability set holding exactly what FD-EXEC-104 gives the device executor, the entry must exit non-zero without starting the device executor or the runner.
- **FD-EXEC-108** · phase 2 · `V-UNIT` — The gate image must install the Claude Code release that `packages/edit-loop` pins at an exact version from the repository lockfile, and must provide `fd-edit-loop`, the edit loop's command ([runs/agentic.md](runs/agentic.md) FD-AGT-121); the image build and a `sandbox-image` smoke command must fail unless `fd-edit-loop --version` run as `fd-job` reports the pinned version.

## Open items

- TODO(operator): set the AWS launch cap and the GitHub Actions concurrency cap in the operator overlay before phase 3 and phase 4.
- TODO(maintainer): FD-EXEC-106 waits on mameko's `host-process` launcher starting a job's commands under a uid and gid the device executor is given in one-lease mode. Until a mameko pin carries it, the device executor holds no capability and a job's commands run as `node`, so a job can still signal the device executor, read its environment and write in its work directory.
