# Executors

FlareDispatch runs every execution on mameko's executor kinds, and adds one launcher kind of its own, `gha`, that runs a job on GitHub Actions. This file specifies the GitHub Actions launcher as FlareDispatch's implementation of mameko's launcher port, and FlareDispatch's values for the `cloudflare`, `device` and `aws` kinds: which cache entries a workspace may restore from, the CPU priority each class gets on a device and the AWS budget check.

## Scope

mameko's [executors.md](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md) specifies the executor contract, the exec contract, capability labels, images and probes, the Cloudflare Container pool, the device executor and its job runtimes, the key helper, the AWS launcher, the device extensions and the breakers. FlareDispatch inherits them unchanged. The class catalogue, each class's cloud executor preference order, the signing purposes, the device key stores and the rate card are profile values ([profile.md](profile.md)).

This file depends on:

- [profile.md](profile.md) for the classes, their cloud kinds, the launcher kind `gha`, the signing purposes, `registration.key_stores` and the `gha` price;
- [cache-artifacts.md](cache-artifacts.md) for the cache namespaces and the L1 and L2 caches;
- [executor-protocol.md](executor-protocol.md) for the `verify` method that authenticates a `gha` socket;
- [isolation-egress.md](isolation-egress.md) for the egress firewall on a `gha` runner job;
- [operability.md](operability.md) for the deploy drift check;
- mameko's [hosts.md](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/hosts.md) § Application ports for the launcher port.

The decisions behind the executors are mameko's [ADR-0005](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/adr/0005-run-body-in-executor.md) (the run body executes inside the executor), [ADR-0011](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/adr/0011-device-isolation.md) (device isolation), [ADR-0012](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/adr/0012-device-executor-implementation.md) (device programs in Rust) and [ADR-0019](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/adr/0019-device-platforms-and-job-runtimes.md) (device platforms and job runtimes).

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

A device runs mameko's device bundle for its platform: the device executor, the local scheduler, the key helper, the sandbox relay and the runner, all from one mameko release ([MAMEKO-REL-047](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md), [MAMEKO-REL-049](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md)), with FlareDispatch's run-catalogue bundle ([run-model.md](run-model.md) § Runner entry) and device extension beside it. The device programs are Rust binaries ([MAMEKO-EXEC-169](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md)); FlareDispatch adds only `fd`, mameko's `<cli>` built with the command name `fd` from the same release ([interfaces.md](interfaces.md)). The key helper holds the device key and is the only process that signs with it; that key is the device's only credential for the control plane, with no Access service token beside it, because the executor connect route sits outside Access ([MAMEKO-EXEC-085](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md), [interfaces.md](interfaces.md) § Device connection and enrollment, [operability.md](operability.md) § Access configuration and webhook silence).

From phase 1, FlareDispatch's `production` profile admits device keys only from the `secure-enclave` key store with attestation ([profile.md](profile.md) FD-PROF-052), so only a Mac with a Secure Enclave registers there; in phase 0, with no verifier, it admits `software` keys, and the production catalogue serves a host execution only on the `cloud` executor, whose Container is the job sandbox, which keeps a software-key device from running FlareDispatch work; a `development` deployment admits only the `software` key store. On a Mac the job runtime is `apple-container`, which needs Apple `container` 1.6.0 or later ([MAMEKO-EXEC-182](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md)). A `development` deployment's device may run under mameko's `host-process` development runtime, started with `--allow-host-process` and advertising `isolation:none` ([MAMEKO-EXEC-148](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md), [MAMEKO-EXEC-149](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md)), and only that deployment's classes accept it ([profile.md](profile.md) FD-PROF-065). No `production` class declares `isolation: container`, so a device under `oci-engine` would also need a VM-backed OCI runtime to advertise `isolation:vm` and take any FlareDispatch execution ([MAMEKO-EXEC-128](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md)).

### The GitHub Actions launcher

The GitHub Actions launcher is FlareDispatch's implementation of mameko's launcher port for the kind `gha` ([MAMEKO-HOST-049](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/hosts.md)):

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

- **FD-EXEC-007** · phase 1 · `V-CONF` — The cache entries from which [MAMEKO-EXEC-007](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md) lets an executor restore a workspace must be only the L1 or L2 entries that [cache-artifacts.md](cache-artifacts.md) admits for a cache namespace the execution may read.

### Device CPU priority

- **FD-EXEC-059** · phase 1 · `V-E2E-LOCAL` — Under [MAMEKO-EXEC-072](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md) and the class catalogue of [profile.md](profile.md), the device executor must start `required` (P1) job sandboxes at `user-initiated`, `interactive` (P2) at `utility`, and `batch` (P3) and capacity-lease sandboxes at `background` under `apple-container`.

### AWS budget check

- **FD-EXEC-083** · phase 3 · `V-DEPLOY` — The drift check in [operability.md](operability.md) must read the AWS Budgets action that [MAMEKO-EXEC-109](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md) requires in the deploying organization's AWS account, and must fail when it is missing.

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

A Container pool starts the gate image's entry as root. The entry starts mameko's device executor in one-lease mode through `host-process`, with the Container as the job sandbox. The executor and trusted catalogue child run as `node` (uid/gid 1000); job commands run as `fd-job` (uid/gid 1001), through mameko's `--job-uid`, `--job-gid` and `--job-work-dir` options and util-linux `setpriv`.

The executor holds `CAP_SETUID` and `CAP_SETGID` to switch identity and clear supplementary groups, `CAP_SETPCAP` to empty the job's bounding set, `CAP_KILL` to terminate the other uid's process groups, `CAP_CHOWN` to transfer workspace ownership, `CAP_DAC_OVERRIDE` to read, restore caches and remove files beneath job-owned mode `0700` directories, and `CAP_FOWNER` to change workspace modes and remove entries from job-owned sticky directories. These seven capabilities form the *job-user capabilities*. The trusted catalogue child retains only `CAP_CHOWN`, `CAP_DAC_OVERRIDE` and `CAP_FOWNER` for its workspace file operations. Job commands receive none. Both trusted processes retain `no_new_privs`, and a direct runner invocation retains empty capability sets.

The job workspace holds an editable checkout in a child directory. Scratch files, staged writes, edit-loop policy, `HOME` and temporary files live beside that checkout beneath the same job workspace. Trusted filesystem access checks containment and every parent directory, opens files without following symbolic links, and rejects hard-linked files before reading or replacing their bytes. Ownership transfer leaves files already owned by the job user unchanged, including package-manager hardlinks.

Gate jobs and scans receive fresh scoped directories under the job workspace. Stable directory indexes preserve the root-relative paths in cache archives across leases; scanner configuration files occupy a separate directory from the scan checkout. Commands retain complete stdout and stderr up to the combined 64 MiB output limit through workspace capture files, while every output byte still reaches the executor's supervised pipes. Timeout and sandbox-loss results retain captured progress; output-limit results withhold output.

- **FD-EXEC-103** · phase 0 · `V-LIVE` — When a Container pool starts the gate image, the image's entry must add the CA certificate the Containers runtime mounts for HTTPS interception to the system trust store and to Node's extra CA certificates before the device executor starts, and must then run the device executor as the unprivileged `node` user ([MAMEKO-ISO-022](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/isolation-egress.md)).
- **FD-EXEC-104** · phase 0 · `V-UNIT` — When the gate image's entry starts as root, the entry must re-run itself as `node` with `no_new_privs` set and every capability set containing exactly the job-user capabilities for a pool executor or empty sets for a direct runner invocation.
- **FD-EXEC-105** · phase 0 · `V-UNIT` — When the gate image is built or `sandbox-image` smokes it, the privilege smoke command must probe seccomp filter installation with an allow-all filter. Where that probe succeeds, the smoke must serve real gate-job leases through the image's pool entry and fail unless the executor has FD-EXEC-104's uid and privilege sets and its jobs satisfy FD-EXEC-106 and FD-EXEC-109 to FD-EXEC-111. If the allow-all filter cannot be installed during an image build, the smoke may skip only the job-user launch assertions and must print the probe result; every other image assertion must remain strict. On pull requests and pushes, CI must build `infra/v2/Dockerfile.gate` for `linux/amd64` on a native amd64 runner and require the job-user assertions to pass. On every host, the smoke must test that a failed job-user seccomp installation prevents the device executor from registering or listening.
- **FD-EXEC-106** · phase 0 · `V-UNIT` — Where a Container pool runs a job, the device executor must run the job's commands as `fd-job` with `no_new_privs` set and every capability set empty, in a workspace `fd-job` owns, so that the job can neither signal the device executor or its runner child, nor list their work directory, nor change a file either of them reads later in the lease ([MAMEKO-EXEC-149](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md)).
- **FD-EXEC-107** · phase 0 · `V-UNIT` — If a non-root gate entry has a uid or gid other than 1000, lacks `no_new_privs`, or holds a capability set differing from FD-EXEC-104's set for the selected mode, then the entry must exit non-zero before starting the executor or runner.
- **FD-EXEC-108** · phase 2 · `V-UNIT` — The gate image must install the Claude Code release that `packages/edit-loop` pins at an exact version from the repository lockfile, and must provide `fd-edit-loop`, the edit loop's command ([runs/agentic.md](runs/agentic.md) FD-AGT-121); the image build and a `sandbox-image` smoke command must fail unless `fd-edit-loop --version` run as `fd-job` reports the pinned version.
- **FD-EXEC-109** · phase 0 · `V-UNIT` — Where a Container pool runs a lease, the trusted catalogue child must retain `no_new_privs` and only `CAP_CHOWN`, `CAP_DAC_OVERRIDE` and `CAP_FOWNER` in every capability set, and dispatch gate commands, git operations, scanner commands and the edit loop through mameko's `Exec` job-user launcher. If the job-user launcher's privilege probe cannot install its seccomp filter, the device executor must refuse startup before registering or listening on every host, including one whose image build skips the launch assertions under FD-EXEC-105.
- **FD-EXEC-110** · phase 0 · `V-UNIT` — Where a Container pool runs a job, the checkout, caches, edit-loop working files, `HOME` and temporary files must reside beneath that job's mode `0700` workspace owned by uid/gid 1001, with the editable checkout separate from the check runner and edit-loop policy files. Trusted workspace file access must reject paths outside that workspace, symbolic-link parents or targets, and hard-linked regular files. Executor state, lease data, journals and logs must remain outside it and unreadable and unwritable by uid 1001. Where seccomp filter installation works, the image's privilege smoke must assert this separation through real leases, including in native amd64 CI under FD-EXEC-105.
- **FD-EXEC-111** · phase 0 · `V-UNIT` — When a Container job command times out, the executor must terminate its entire process group, including descendants that ignore `SIGTERM`, before returning the timeout result. Where seccomp filter installation works, the image's privilege smoke must fail if any such descendant remains running, including in native amd64 CI under FD-EXEC-105. If seccomp filter installation fails, startup must fail under FD-EXEC-109 before any job runs.

## Open items

- TODO(operator): set the AWS launch cap and the GitHub Actions concurrency cap in the operator overlay before phase 3 and phase 4.
