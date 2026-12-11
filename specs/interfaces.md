# Interfaces

This file specifies the surfaces people, workflows and coding agents use to reach FlareDispatch: the dispatcher's HTTP API, the identity gate in front of it, the GitHub Actions dispatch client, the `fd` command-line tool and the MCP tools `rehearse`, `dispatch`, `get_verdict` and `get_failure_summary`.

## Scope

The HTTP API is declared once with `effect/http-api`: every route, request schema, response schema and error union is a `Schema`, and every error is a `Schema.TaggedError` class. The dispatcher implements the declaration; the `fd-<subcommand>` executables, built with `effect/cli`, and the MCP tools derive their clients and tool schemas from it. `fd` itself is mameko's `<cli>` built with the command name `fd` ([mameko releases.md § Device command](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md#device-command)). In Effect 4.0.6, `effect/http-api`, `effect/cli` and the `effect/ai` MCP server are `@stability unstable`, and the upgrade gate of FD-IFC-082 covers them.

This file depends on:

- [intake.md](intake.md) for webhook signature checks, atomic dedup, repo manifests and the installation lookup behind a dispatch;
- [profile.md](profile.md) for `resolveClass`, and mameko's [admission-qos.md § Supersession](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/admission-qos.md#supersession) for cancellation and supersession;
- [operability.md](operability.md) for the operator operations each `/v1/ops/*` route surfaces, the dashboard, `fd deploy` and `fd doctor`;
- mameko's [executor-protocol.md](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executor-protocol.md) for the executor connect route;
- [local-scheduler.md](local-scheduler.md) for the local MCP endpoint, its tools and the submit port;
- [provenance.md](provenance.md) for the statements and policy the provenance routes serve;
- [run-model.md](run-model.md) for `RunResult` and the verdict union;
- [cache-artifacts.md](cache-artifacts.md) for the log, artifact and compile-cache routes;
- [model-gateway.md](model-gateway.md) for the model request the model-gateway route carries.

Not specified: the Slack-origin client, the signals webhook, the inbound mailbox and the deploy console. The release-approval event is in [intake.md](intake.md) FD-INT-066. Each belongs to a later phase with the feature it serves.

## Model

### Surfaces and their identity gates

Every surface passes exactly one identity check before any route logic runs.

| Surface | Served by | Callers | Identity | Phase |
| --- | --- | --- | --- | --- |
| HTTP API, `/v1/*` | Dispatcher | People, `fd`, automation | Cloudflare Access JWT (people and service tokens) | 0 |
| `GET /v1/executions` | Dispatcher | People, `fd`, automation; a `ci-triage-pr` job through its Container's egress proxy | Access JWT, or the lease's control-plane read token, which reads its own repository's executions alone (FD-IFC-102) | 0 |
| `POST /v1/dispatch/:run` | Dispatcher | A GitHub Actions workflow step, or a member or service token through `fd` | GitHub Actions OIDC token, or Access JWT of an identity in `dispatchers` or `dispatch.scoped` | 0 |
| `POST /v1/webhooks/github` | Dispatcher | GitHub | HMAC-SHA256 over the raw body ([intake.md](intake.md)) | 0 |
| `/v1/executors/connect` | Dispatcher, then the `ExecutorChannel` Durable Object | Device executors and `gha` runners | A `connect` signature by the device key on the upgrade, verified against the executor row's `device_public_key` ([MAMEKO-PROTO-002](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executor-protocol.md)); for a `gha` runner, the launcher port's `verify` of its OIDC token ([executors.md](executors.md)) | 1 |
| `POST /v1/executors/register` | Dispatcher | An operator enrolling a device | Access JWT of an identity in `operators` | 1 |
| `/v1/logs/:id`, `/v1/logs/:id/:file`, `/v1/artifacts/:artifact_id/*` | Dispatcher | Anyone holding a link; for `GET /v1/logs/:id`, a `ci-triage-pr` job through its Container's egress proxy | Link token, or Access JWT; for `GET /v1/logs/:id`, also the lease's control-plane read token for an execution of its own repository (FD-IFC-103) | 0 |
| `/v1/compile-cache/*` | Dispatcher | `sccache` in a job | Compile-cache token ([cache-artifacts.md](cache-artifacts.md) FD-CACHE-057) | 0 |
| `POST /v1/deploy-claims/:id` | Dispatcher | A `worker-deploy` run in a Container | Deploy-claim token bound to the execution and its current epoch ([runs/gate.md](runs/gate.md) FD-GATE-067) | 0 |
| `POST /v1/model/completions` | Dispatcher | An executor's egress proxy, a local scheduler's host proxy | The execution's per-lease token with its epoch, or a capacity-lease proof of possession ([MAMEKO-MDL-040](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/model-gateway.md), [MAMEKO-MDL-041](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/model-gateway.md), [MAMEKO-MDL-043](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/model-gateway.md)) | 0 |
| `/.well-known/*`, `/health` | Dispatcher | Anyone | None | 0 |
| `/v1/provenance/executions/*`, `/v1/provenance/subjects/*` | Dispatcher | Verifiers | None for public repositories, Access JWT otherwise | 4 |
| `/v1/provenance/log/*` | Dispatcher | Verifiers of the private log | Access JWT | 4 |
| `/mcp` | Dispatcher | Coding agents | Access JWT | 2 |
| Local MCP endpoint and submit port | Local scheduler | Developers and agents on a device or the tailnet | Socket peer uid, or Tailscale WhoIs ([local-scheduler.md](local-scheduler.md)) | 1–2 |

```mermaid
flowchart LR
  accTitle: Surfaces and the identity gate each passes
  people[People and fd]
  gha[GitHub Actions step]
  gh[GitHub]
  agents[Coding agents]
  agentd[Device executor]
  subgraph cp[Control plane]
    access{Access JWT}
    oidc{Actions OIDC token}
    hmac{Webhook HMAC}
    upgrade{Connect signature}
    api[HTTP API handlers]
    mcp[MCP server]
    intake[Intake]
    hub[ExecutorChannel]
  end
  people --> access
  agents --> access
  gha --> oidc
  gh --> hmac
  agentd --> upgrade
  access --> api
  access --> mcp
  oidc --> intake
  api --> intake
  mcp --> api
  hmac --> intake
  upgrade --> hub
  access e1@-->|invalid or missing| deny[401 or 403, no route logic]
  oidc e2@-->|invalid or missing| deny
  hmac e3@-->|mismatch| deny
  upgrade e4@-->|invalid or missing| deny
  class people,gha,agents accent
  class gh,agentd muted
  class access,oidc,hmac,upgrade warn
  class deny danger
  class cp group
  class e1,e2,e3,e4 failure
```

*Identity gates · one gate per surface, and every gate runs before the route looks up a run or an execution.*

### Device connection and enrollment

A device has one credential for this control plane, its device key, and mameko specifies the check: the executor route verifies the `connect` signature on each upgrade before any executor channel runs ([mameko executor-protocol.md § Connection and authentication](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executor-protocol.md#connection-and-authentication)). FlareDispatch supplies the route's path, its plane id and the registry row the signature is verified against.

A device reaches the registry through `POST /v1/executors/register`, which mameko leaves to the application. The operator runs `fd identity` on the device ([MAMEKO-EXEC-184](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md)) and sends its JSON output, with the executor id and the device's labels, to this route through `fd`. The dispatcher builds the slots from [profile.md](profile.md) § Device slot defaults and calls mameko's `registerDevice` with the profile's `registration`, FlareDispatch's attestation verifier and its posture source ([architecture.md](architecture.md) § Application ports). `registerDevice` answers `Registered`, or `Refused` with one of the reasons `key-store`, `attestation`, `public-key` and `posture`. A key from a store the deployment's profile omits is refused with `key-store`: `production` admits only `software` keys in phase 0 and only attested `secure-enclave` keys from phase 1, and `development` only `software` ([profile.md](profile.md) FD-PROF-052).

**A device enrolls once through an operator, then signs every upgrade with the device key**

```mermaid
sequenceDiagram
  accTitle: Device enrollment, then a connect-signed upgrade
  participant OP as Operator with fd
  participant H as Key helper
  participant DP as Dispatcher
  participant RD as registerDevice
  participant DX as Device executor
  participant CH as ExecutorChannel
  OP->>H: fd identity
  H-->>OP: public key, key store, certificate chain, evidence
  OP->>DP: POST /v1/executors/register, Access JWT
  DP->>RD: identity, labels, slots
  alt key store, attestation, public key and posture pass
    RD-->>DP: Registered
    DP-->>OP: 201 executor id, posture tier
  else any check fails
    RD-->>DP: Refused with reason
    DP-->>OP: 403 registration_refused
  end
  DX->>H: sign connect digest for this plane
  H-->>DX: signature
  DX->>DP: upgrade on /v1/executors/connect
  Note over DP: verifies against device_public_key, 403 otherwise
  DP->>CH: forward to this executor's channel
```

*Device connection · enrollment writes the device key to the registry; each upgrade proves possession of it.*

### Error model

Every error response is a JSON object `{ "error": <code>, "message": <text>, "request_id": <id> }`. The codes form a closed set. Four codes carry an error mameko's coordinator raises: `conflict` (an `Idempotency-Key` reused with a different body, [MAMEKO-ADM-027](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/admission-qos.md)), `intake_unavailable` ([MAMEKO-ADM-028](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/admission-qos.md)), `spend_unreadable` ([MAMEKO-SPD-061](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/spend.md)) and `misconfigured` ([MAMEKO-OPS-002](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/operability.md)).

| Status | Codes |
| --- | --- |
| 400 | `invalid_body`, `invalid_inputs`, `invalid_signals`, `invalid_idempotency_key`, `invalid_wait`, `reason_required`, `model_request_invalid` |
| 401 | `unauthenticated`, `lease_stale`, `proof_invalid` |
| 402 | `allowance_exhausted` |
| 403 | `forbidden`, `repository_mismatch`, `link_expired`, `link_revoked`, `model_route_refused`, `registration_refused` |
| 404 | `not_found`, `run_not_found`, `execution_not_found` |
| 405 | `method_not_allowed` |
| 409 | `conflict`, `not_failed`, `not_finished`, `not_awaiting_approval` |
| 413 | `payload_too_large` |
| 422 | `installation_not_found` |
| 429 | `rate_limited`, with `Retry-After` |
| 500 | `internal` |
| 503 | `not_configured`, `unavailable`, `misconfigured`, `intake_unavailable`, `webhook_unconfigured`, `spend_unreadable` |
| 507 | `storage_bound` |

### Routes

| Route | Purpose | Phase |
| --- | --- | --- |
| `POST /v1/dispatch/:run` | Request an execution of a run on a repository and commit | 0 |
| `GET /v1/executions` | List executions, newest first, with a keyset cursor | 0 |
| `GET /v1/executions/:id` | One execution; `?wait=<s>` holds the response until a verdict or the wait ends | 0 |
| `GET /v1/executions/:id/failure-summary` | The bounded `incident/v1` pack of a failed execution | 0 |
| `POST /v1/executions/:id/cancel` | Request cancellation | 0 |
| `GET /v1/logs/:id` | Every redacted step log of an execution, in step order ([cache-artifacts.md](cache-artifacts.md) FD-CACHE-083) | 0 |
| `GET /v1/logs/:id/:file` | The redacted step log ([cache-artifacts.md](cache-artifacts.md) FD-CACHE-083) | 0 |
| `GET /v1/executions/:id/artifacts` | An execution's artifacts, one page with a cursor ([cache-artifacts.md](cache-artifacts.md) FD-CACHE-078) | 0 |
| `GET /v1/artifacts/:artifact_id/*` | One stored artifact, or with a path below it one file of its browse expansion ([cache-artifacts.md](cache-artifacts.md) FD-CACHE-075) | 0 |
| `GET`, `HEAD`, `PUT`, `PROPFIND`, `MKCOL` `/v1/compile-cache/:owner/:name/*` | The compile cache ([cache-artifacts.md](cache-artifacts.md) FD-CACHE-056) | 0 |
| `POST /v1/deploy-claims/:id` | Claim one execution's deploy command; the first claim answers `claimed: true`, every later one `claimed: false` ([runs/gate.md](runs/gate.md) FD-GATE-067) | 0 |
| `POST /v1/model/completions` | One `ModelCompletionRequest` through the model gateway | 0 |
| `POST /v1/executors/register` | Register one device key ([§ Device connection and enrollment](#device-connection-and-enrollment)) | 1 |
| `POST /v1/ops/halt` | Set the control state: `run`, `halt-cloud`, `halt-all` | 0 |
| `POST /v1/ops/quarantine` | Quarantine one executor or one repository | 0 |
| `POST /v1/ops/release` | Release a quarantined or drained executor, or a quarantined repository | 0 |
| `POST /v1/ops/force-admit` | Admit one stuck `required` execution above its line until an expiry | 0 |
| `POST /v1/ops/top-up` | Top up the `required` reserve until an expiry | 0 |
| `POST /v1/ops/drain` | Drain one executor | 1 |
| `POST /v1/ops/revoke` | Revoke one device key | 1 |
| `POST /v1/ops/pause-key`, `POST /v1/ops/resume-key` | Pause or resume one delivery key: an installation's `limit_key` | 1 |
| `GET /v1/ops/delivery-keys` | Every installation's delivery key, read from the GitHub App | 2 |
| `GET /v1/ops/health` | Installation, delivery, cron, executor, outbox and control-state health ([operability.md](operability.md) FD-OPS-036) | 0 |
| `GET /v1/ops/phase-gate?gate=<n>` | Gate n's `V-MEASURE` thresholds, page alarms and unresolved `kill-line` notifications over the gate window ([verification.md](verification.md) FD-VER-028, FD-VER-029) | 0 |
| `POST /v1/ops/floor-canary` | Admit one container floor canary on a Container pool; answers its execution, pool and image digest ([operability.md](operability.md) FD-OPS-050) | 0 |
| `GET /v1/ops/floor-canary/:id` | One floor canary's verdict: running, passed, failed with its stage, or inconclusive ([operability.md](operability.md) FD-OPS-050) | 0 |
| `POST /v1/ops/stack-approvals` | Approve or reject one `stack-deploy` execution that waits for approval ([runs/gate.md](runs/gate.md) FD-GATE-136) | 2 |
| `GET /v1/spend` | Month-to-date spend per class line ([spend.md](spend.md)) | 0 |
| `GET /v1/ops/fleet` | Each executor's kind, heartbeat age, drain and quarantine flags and slots per class ([operability.md](operability.md) FD-OPS-071) | 1 |
| `GET /v1/github/install/new`, `GET /v1/github/install/callback` | The GitHub App manifest flow and the new App's credentials ([operability.md](operability.md) FD-OPS-072 to FD-OPS-075) | 0 |
| `GET /.well-known/openid-configuration`, `GET /.well-known/jwks.json` | OIDC discovery and keys | 0 |
| `GET /.well-known/flare-dispatch/provenance-policy.json` | The current verification policy; `?policy_version=<v>` an earlier version ([provenance.md](provenance.md) FD-PROV-044) | 4 |
| `PUT /v1/provenance-policy` | Publish one verification-policy version, signed by the policy root key; an operator's route, served once the transparency log holds it ([provenance.md](provenance.md) FD-PROV-046) | 4 |
| `GET /v1/provenance-policy/key-history` | The provenance keys and private-log keys the control plane has used, each with the window it recorded, which a policy version must carry; an operator's route ([provenance.md](provenance.md) FD-PROV-047) | 4 |
| `GET /v1/provenance/executions/:id`, `GET /v1/provenance/subjects/sha256:<hex>` | Statements with inclusion proofs | 4 |
| `GET /v1/provenance/log/checkpoint`, `/proof/inclusion`, `/proof/consistency` | Private-log checkpoint and proofs | 4 |

### Dispatch with wait

An Actions step and `fd dispatch --wait` follow the same exchange.

```mermaid
sequenceDiagram
  accTitle: Dispatch with wait from a workflow step
  participant ST as Workflow step
  participant TK as Actions token endpoint
  participant DP as Dispatcher
  participant IN as Intake
  ST->>TK: request OIDC token, configured audience
  TK-->>ST: token: repository, ref, workflow_ref
  ST->>DP: POST /v1/dispatch/:run, bearer token
  Note over DP: verify token before run lookup
  DP->>IN: enqueue with repository from token claims
  alt new semantic key
    IN-->>DP: execution_id, class
    DP-->>ST: 202 execution_id, class, details_url, logs_url
  else duplicate key
    IN-->>DP: existing execution_id
    DP-->>ST: 202 execution_id, duplicate true
  end
  loop until verdict or wait-timeout
    ST->>DP: GET /v1/executions/:id?wait=60
    DP-->>ST: status, verdict when done
  end
  Note over ST: exit code from the verdict
```

*Dispatch with wait · a 4xx ends the step at once; only a 5xx or a network error is retried.*

### Execution status as the API reports it

```mermaid
stateDiagram-v2
  accTitle: Execution status reported by get_verdict and the executions routes
  [*] --> queued
  queued --> running: placed and claimed
  running --> queued: reclaimed, epoch incremented
  queued --> done: cancelled or refused at intake
  running --> done: verdict accepted at the current epoch
  done --> [*]
  class queued accent
  class running warn
  class done ok
```

*Reported status · `queued` covers an execution before its first lease and after a reclaim; `done` carries the verdict `success`, `failure(reason)`, `cancelled` or `skipped`, or no verdict for an execution that ended `deferred` or `expired` ([MAMEKO-ARCH-063](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/architecture.md) to [MAMEKO-ARCH-065](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/architecture.md)).*

### `fd` commands

| Command | Talks to | Phase |
| --- | --- | --- |
| `fd login` | Access, through the browser | 0 |
| `fd dispatch <run>` | `POST /v1/dispatch/:run` | 0 |
| `fd status <id>`, `fd verdict <id> [--wait]` | `GET /v1/executions/:id` | 0 |
| `fd failure <id>` | `GET /v1/executions/:id/failure-summary` | 0 |
| `fd logs <id>` | `GET /v1/logs/:id`, or `GET /v1/logs/:id/:file` with `--file` | 0 |
| `fd cancel <id>` | `POST /v1/executions/:id/cancel`, or the local scheduler for a local id | 0 |
| `fd ls` | `GET /v1/executions` | 0 |
| `fd ops halt`, `quarantine`, `release`, `force-admit`, `top-up` | `/v1/ops/*` | 0 |
| `fd ops drain`, `revoke`, `pause-key`, `resume-key` | `/v1/ops/*` | 1 |
| `fd ops delivery-keys` | `GET /v1/ops/delivery-keys` | 2 |
| `fd deploy`, `fd doctor` | As [operability.md](operability.md) specifies | 0 |
| `fd rehearse <run>`, `fd queue`, `fd lease` | The local scheduler socket; commands mameko's `<cli>` defines | 1 |
| `fd identity` | The key helper socket; a command mameko's `<cli>` defines ([MAMEKO-EXEC-184](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executors.md)) | 1 |
| `fd mcp` | Stdio MCP shim over both | 1 |
| `fd verify <artifact>` | Offline, with a policy and a statement bundle | 4 |
| `fd local run <recipe>`, `fd local apply <id>` | mameko's local runner in-process, GitHub with the operator's token ([§ `fd local`](#fd-local)) | 2 |

| Exit code | Meaning |
| --- | --- |
| 0 | Command succeeded; with a wait, the verdict is `success` |
| 1 | The verdict is `failure` |
| 2 | Usage error |
| 3 | The verdict is `cancelled` |
| 4 | The verdict is `skipped` |
| 5 | No verdict: authentication, transport or scheduler unreachable |
| 6 | The wait ended before a verdict |

### `fd local`

`fd local run <recipe> --repo <owner/name> [--input <json>] [--apply]` runs one agentic recipe on the operator's machine with no control plane, no Cloudflare account and no GitHub App. It registers the recipe's run on mameko's local runner ([MAMEKO-LOCAL-010](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/local-scheduler.md)) over a SQLite journal in the execution's directory, executes it in the `fd-local` process and prints its verdict, its intents and the GitHub writes they map to. With `--apply`, or later with `fd local apply <id>`, the local applier makes those writes with the operator's token.

| Input | Source |
| --- | --- |
| GitHub token | `GH_TOKEN`, else the output of `gh auth token` |
| Model client | [model-gateway.md](model-gateway.md) § Local mode's model client |
| Context store | `--context <dir>` or `FD_CONTEXTFUL_DIR`: a contextful project directory ([runs/agentic.md](runs/agentic.md) § Local recipes); without one, `triage-issues` reads open issues from GitHub |
| Canonical checkout | `--checkout <dir>` or `FD_CHECKOUT`, for `issue-pr` and `pr-review` |
| Edit loop credential | `--claude-api-key-helper <command>` or `FD_CLAUDE_API_KEY_HELPER`: the `apiKeyHelper` of `issue-pr`'s restricted Claude Code edit loop, which reads no user settings file; without one, the loop authenticates with `ANTHROPIC_API_KEY` or the operator's Claude Code login ([runs/agentic.md](runs/agentic.md) FD-AGT-116) |
| State directory | `--state-dir <dir>`, `FD_STATE_DIR`, else `$XDG_STATE_HOME/flare-dispatch/local`; each execution's journal, intents and artifacts live in `executions/<id>/` |
| Check sandbox | For a trusted author's `issue-pr` checks: a Linux container through the `docker` CLI on macOS (Docker Desktop or OrbStack), in `--check-image <image>` or `FD_CHECK_IMAGE`, else the pinned official Node 24 image; `bwrap` (bubblewrap) on Linux (FD-IFC-118). `--unsandboxed-checks` runs them as the operator with the environment of FD-IFC-114 alone, and is the only way a trusted author's run takes the `codex` edit loop, which runs commands outside the sandbox (FD-AGT-116) |

| Intent | Local write |
| --- | --- |
| `label` | Add and remove the issue's labels |
| `comment` with a marker | Update the token user's comment that carries the marker, else create one |
| `issue` with `number` | Close the issue, with the state reason `duplicate` where it names an original |
| `issue` with `title` | Create the issue, unless an open issue the token user opened carries the recipe's marker (`<!-- next-step: …`) |
| `pr.propose` | Push the branch the execution's input names (`issue-pr`: `<branchPrefix><issue>`) over HTTPS with the token, never forced and never onto the base branch or a protected branch, then open a draft pull request or update the open one; in revise mode, push only onto the head branch of the open pull request the input names, in the same repository, and update its body, keeping its title |
| `branch.local` | None: `issue-pr` keeps an untrusted author's change on the issue branch in its worktree, and `fd local` prints how to review and push it |
| `pr-review`'s marked `comment` | Update the token user's review that carries the marker, else post one review with event `COMMENT`; its `check.annotations` the review comment does not already show, and the reviewed commit, are listed in the body |

A trusted author's checks, and the checks its edit loop runs through the check runner, the loop's only command (FD-AGT-116), run in a sandbox (FD-IFC-118), with the allowlisted environment of FD-IFC-114:

| Access | macOS: a container | Linux: bubblewrap |
| --- | --- | --- |
| Processes | Its own PID namespace in the engine's Linux VM: no process of this machine, so no other process's environment, which `sysctl(KERN_PROCARGS2)` hands any process the operator owns on macOS | Its own PID namespace: no process of the operator's, so no `/proc/<pid>/environ` |
| Read | The image, the worktree and the `HOME` volume; nothing else of this machine | The system directories, each `PATH` directory and the install prefix of `node`, `npm`, `pnpm`, `corepack`, `yarn` and `git`, the repository's git directories, `NODE_EXTRA_CA_CERTS`, and what it may write |
| Write | The worktree, the run's `HOME` volume, which holds the package store, and a private `/tmp`; never the worktree's `.git` or the image | The worktree, the check's `HOME` under the execution's directory, which holds the package store, and a temporary directory of its own; never the worktree's `.git` or any other path |
| Privilege | A non-root user with no capability and `no-new-privileges` | The operator's user with no capability |
| Network | An internal network with no route out and no route to this machine, where a proxy container, also on an egress network, tunnels to `registry.npmjs.org` and each HTTPS registry the base commit's `.npmrc` names | Its own network namespace, whose loopback is its own; the same proxy, run by `fd local` on a Unix socket, is its only route out |
| After the check | The container is removed, with whatever it started; the proxy, the networks and the volume are removed when the execution ends | The PID namespace ends with the check, and `fd local` ends the check's process group |

A check in the container sees the worktree but not the repository's git directory, so `git` in a check finds no repository. Where the sandbox tool is missing or cannot start, the run fails `infra: workspace: check sandbox: …`, naming the tool, before the workspace opens.

### `fd-ci-local`

`pnpm ci:local [<ref>]`, run in a FlareDispatch checkout, and the `fd-ci-local [<ref>]` executable run one repository's CI on the operator's machine as a real execution: a control plane under `wrangler dev` for the `development` deployment, mameko's key helper and device executor, and the `check` run on the device's `host-process` runtime ([profile.md](profile.md) § Classes). The tool's home is the FlareDispatch checkout that holds the command, with the control plane, `vendor/mameko` and `.tmp/`; the repository under test is any git work tree.

| Input | Source |
| --- | --- |
| Repository under test | `--repo <path>`; else the directory the command was invoked from, which a package manager reports in `INIT_CWD` and otherwise is the working directory; the git top level of that directory |
| Ref | The positional argument, `HEAD` by default, resolved in the work tree; a commit no remote holds works |
| Repository name | `--repository <owner>/<name>`; else the `origin` remote where it is a GitHub URL in https or ssh form |
| Commands | `params.steps` of the manifest's `check` entry at the commit; the entry lists the `dispatch` trigger (FD-IFC-028) |

A manifest that lacks the entry stops the command before it starts a process, and the message prints the entry to add. The run's environment is `PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TMPDIR` and `PNPM_HOME` where set, `CI` and the `FD_*` fields (FD-GATE-014), and the commands are the repository's own, so none assumes a package manager. The device does not check the commit out over HTTPS, because the work tree is a local path: the job fetches it over `file://` (FD-INT-075). The repository's confidentiality mode is `non-confidential` (FD-PROF-069). The command exits with the codes of the table in § `fd` commands, and 5 also covers a target, ref, repository name or manifest that does not allow a run.

### MCP tools

Each tool is served where it is backed. The dispatcher has no device to rehearse on, so `rehearse` exists only on the local scheduler; `fd mcp` serves the union and routes each call.

| Tool | Dispatcher `/mcp` | Local scheduler socket | Input | Output |
| --- | --- | --- | --- | --- |
| `rehearse` | — | Yes | `run`, `inputs`, `class` (default `rehearsal`), `wait_seconds` | `execution_id`, `queue_position`, verdict when done |
| `dispatch` | Yes | — | `run`, `repo`, `ref`, `sha`, `inputs`, `class`, `wait_seconds` | `execution_id`, `class`, `details_url`, verdict when done |
| `get_verdict` | Yes | Yes | `execution_id`, `wait_seconds` | Status, verdict, reason, conclusion, `advisory`, executor kind, class |
| `get_failure_summary` | Yes | Yes | `execution_id` | `incident/v1` pack |
| `cancel` | Yes | Yes | `execution_id` | Status |
| `lease_status` | — | Yes | None | Capacity-lease state, slots, remaining token allowance, offline flag |

```mermaid
flowchart LR
  accTitle: How fd mcp routes each tool call
  ca[Coding agent] -->|stdio MCP| shim[fd mcp, runs as the developer]
  shim --> route{Tool and id prefix}
  subgraph dev[Device]
    sock[Local scheduler socket]
    ls[Local scheduler]
  end
  subgraph cp[Control plane]
    api[HTTP API]
  end
  route -->|rehearse, lease_status, local- ids| sock
  sock --> ls
  route -->|dispatch, control-plane ids, developer's Access token| api
  class ca accent
  class route warn
  class dev,cp group
```

*MCP routing · the shim uses the developer's own identity for the control plane; the local scheduler never calls the control plane for a member.*

## Requirements

### API declaration and errors

- **FD-IFC-001** · phase 0 · `V-UNIT` — The dispatcher must serve exactly the routes, request schemas, response schemas and error unions of the one `effect/http-api` declaration.
- **FD-IFC-002** · phase 0 · `V-UNIT` — `fd`, the dispatch action and the MCP tools must call the HTTP API only through clients and schemas derived from that declaration.
- **FD-IFC-003** · phase 0 · `V-UNIT` — The dispatcher must run the identity gate before the method check and before any lookup of a run or an execution.
- **FD-IFC-004** · phase 0 · `V-UNIT` — If a request matches no route, then the dispatcher must answer 404 `not_found`.
- **FD-IFC-005** · phase 0 · `V-UNIT` — If a request matches a route's path with another method, then the dispatcher must answer 405 `method_not_allowed`.
- **FD-IFC-006** · phase 0 · `V-UNIT` — If a request body exceeds its route's limit (1 MiB by default, 25 MiB on `POST /v1/webhooks/github` as [intake.md](intake.md) FD-INT-023 specifies), then the dispatcher must answer 413 `payload_too_large` without parsing it.
- **FD-IFC-007** · phase 0 · `V-UNIT` — If a request body fails its schema, then the dispatcher must answer 400 `invalid_body` naming the first failing path.
- **FD-IFC-008** · phase 0 · `V-UNIT` — If a handler fails with a defect, then the dispatcher must record the defect under a request id and answer 500 `internal` with that id and no stack trace or exception text.
- **FD-IFC-009** · phase 0 · `V-UNIT` — The dispatcher must answer every error with the JSON shape and a code from the error-model table, except the `403` of a refused device upgrade, whose plain-text body mameko's executor route writes ([MAMEKO-PROTO-003](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executor-protocol.md)).

### Identity gate

- **FD-IFC-010** · phase 0 · `V-UNIT` `V-E2E-LOCAL` — The dispatcher must require a valid Access JWT on every route outside the surfaces whose identity column names another check.
- **FD-IFC-011** · phase 0 · `V-UNIT` — The dispatcher must accept an Access JWT only with algorithm RS256, a `kid` in the team's JWKS, `iss` equal to the operator overlay's `access.teamDomain`, `aud` equal to the overlay's `access.aud` and a clock skew of at most 60 s.
- **FD-IFC-012** · phase 0 · `V-UNIT` — If an Access JWT is malformed or its signature does not verify, then the dispatcher must answer 403 `forbidden`, never 500.
- **FD-IFC-013** · phase 0 · `V-UNIT` — If a gated route receives no Access JWT, then the dispatcher must answer 401 `unauthenticated`, or redirect a browser request to the Access login.
- **FD-IFC-014** · phase 0 · `V-UNIT` `V-DEPLOY` — If the operator overlay sets no Access team domain or audience, then the dispatcher must answer 503 `not_configured` on every gated route.
- **FD-IFC-015** · phase 0 · `V-UNIT` `V-DEPLOY` — The dispatcher must not offer any mode that serves a gated route without identity.
- **FD-IFC-016** · phase 0 · `V-UNIT` — If the identity on a `/v1/ops/*` request is not in the operator overlay's `operators`, and is not a `containment` identity on a route FD-IFC-095 names, then the dispatcher must answer 403 `forbidden`.
- **FD-IFC-017** · phase 0 · `V-UNIT` — The dispatcher must serve a log or an artifact only to an Access identity, to a request with an unexpired, unrevoked link token bound to that execution or artifact, or, for an execution's log aggregate, to a control-plane read token as FD-IFC-103 specifies.
- **FD-IFC-102** · phase 2 · `V-UNIT` — The control plane must mint a control-plane read token only into the `credentials` of a `ci-triage-pr` lease, under the name `control-plane-read`, bound to the execution and the lease's epoch and expiring at its `deadline_at`, under a key derived by HKDF from the Worker secret `CONTROL_PLANE_READ_SECRET`; and the dispatcher must accept the token as the bearer of `GET /v1/executions` alone among the routes the executions group serves, answer it only the executions of that execution's repository, answer 403 `forbidden` to a query naming another repository, answer 401 `unauthenticated` once `deadline_at` has passed, and answer 401 `lease_stale` once the execution's epoch is not the token's or the execution has ended.
- **FD-IFC-103** · phase 2 · `V-UNIT` — When `GET /v1/logs/:id` carries a control-plane read token as the bearer, the dispatcher must check it as FD-IFC-102 specifies and must answer 404 `execution_not_found` for an execution of any repository but the token's; no other log, artifact or write route may accept the token.

### Link tokens

- **FD-IFC-018** · phase 0 · `V-UNIT` — The dispatcher must mint each link token as an HMAC-SHA256 over the purpose, `execution_id`, expiry and revocation epoch, with a key derived by HKDF from the link key under one label per purpose, truncated to no fewer than 128 bits.
- **FD-IFC-019** · phase 0 · `V-UNIT` — The dispatcher must set a check-run details link token's expiry to the configured link lifetime, default 24 h and at most 7 days, and a dashboard link token's expiry as [operability.md](operability.md) FD-OPS-067 specifies.
- **FD-IFC-020** · phase 0 · `V-UNIT` — If a link token's expiry has passed, then the dispatcher must answer 403 `link_expired`.
- **FD-IFC-021** · phase 0 · `V-UNIT` — If a link token's revocation epoch is below the current link epoch, then the dispatcher must answer 403 `link_revoked`.
- **FD-IFC-022** · phase 0 · `V-UNIT` — The dispatcher must compare every token and HMAC in constant time.
- **FD-IFC-023** · phase 0 · `V-UNIT` `V-DEPLOY` — The dispatcher must keep the link key distinct from the webhook secret, the OIDC key and the provenance key.

### Dispatch API

- **FD-IFC-024** · phase 0 · `V-UNIT` `V-LIVE` — When `POST /v1/dispatch/:run` carries a GitHub Actions OIDC token, the dispatcher must verify it against GitHub's OIDC keys with `iss` equal to `https://token.actions.githubusercontent.com` and `aud` equal to the operator overlay's `dispatch.oidcAudience`.
- **FD-IFC-025** · phase 0 · `V-UNIT` — When a dispatch carries an Actions OIDC token, the dispatcher must take the repository, ref and workflow ref from the token's claims.
- **FD-IFC-026** · phase 0 · `V-UNIT` — If a dispatch body names a repository other than the token's `repository` claim, then the dispatcher must answer 403 `repository_mismatch`.
- **FD-IFC-027** · phase 0 · `V-UNIT` — If a dispatch carries neither a valid Actions OIDC token nor an Access JWT of an identity in the operator overlay's `dispatchers` or `dispatch.scoped`, then the dispatcher must answer 401 `unauthenticated` before it looks up the run.
- **FD-IFC-028** · phase 0 · `V-UNIT` — If the dispatched run is not in the catalog or the repository's manifest, then the dispatcher must answer 404 `run_not_found`.
- **FD-IFC-029** · phase 0 · `V-UNIT` — If a dispatch's inputs fail the run's input schema, then the dispatcher must answer 400 `invalid_inputs`.
- **FD-IFC-030** · phase 0 · `V-UNIT` — If a dispatch's `signals` exceed the `signals/v1` caps (source 120, title 200, detail 2000 and url 1000 characters; at most 50 entries), then the dispatcher must answer 400 `invalid_signals`.
- **FD-IFC-032** · phase 0 · `V-UNIT` — If the dispatched repository has no installation of the GitHub App, then the dispatcher must answer 422 `installation_not_found` and create no execution.
- **FD-IFC-033** · phase 0 · `V-UNIT` — When a dispatch names a `class`, the dispatcher must pass it to `resolveClass` as the `class` input and return the resolved class in the response.
- **FD-IFC-035** · phase 0 · `V-UNIT` — When admission admits a dispatch, the dispatcher must answer 202 with `execution_id`, `class`, `details_url` and `logs_url`.
- **FD-IFC-036** · phase 0 · `V-UNIT` — When admission answers a dispatch `duplicate` or `conflict`, the dispatcher must answer as [intake.md](intake.md) FD-INT-003 specifies: 202 with the existing `execution_id` and `duplicate: true`, or 409 `conflict` with the existing `execution_id`.

### Executions API

- **FD-IFC-037** · phase 0 · `V-UNIT` — When the dispatcher answers `GET /v1/executions`, the dispatcher must filter by run, repository, status, class, executor kind, `before` and `finished_since` (a finish time at or after the given epoch milliseconds), return at most `limit` rows (default 50, maximum 200), and return a `next_before` cursor when more rows exist.
- **FD-IFC-038** · phase 0 · `V-UNIT` — The dispatcher must include in each execution it returns the placement, executor id and kind, class, lease epoch, verdict, conclusion, reserved cost, settled cost and finish time.
- **FD-IFC-039** · phase 0 · `V-UNIT` — The dispatcher must not return an execution's `input_json` or any secret value from any route.
- **FD-IFC-040** · phase 0 · `V-UNIT` `V-E2E-LOCAL` — When `GET /v1/executions/:id` carries `wait` of 1 to 60 s, the dispatcher must hold the response until the execution is `done` or the wait ends.
- **FD-IFC-041** · phase 0 · `V-UNIT` — If `wait` is not a whole number from 1 to 60, then the dispatcher must answer 400 `invalid_wait`.
- **FD-IFC-042** · phase 0 · `V-UNIT` — The dispatcher must bound a failure summary to the `incident/v1` caps (log tail 4000, text fields 2000 and paths 400 characters) and to 16 KiB serialized.
- **FD-IFC-043** · phase 0 · `V-UNIT` — If a failure summary is requested for an execution whose verdict is not `failure`, then the dispatcher must answer 409 `not_failed`.
- **FD-IFC-044** · phase 0 · `V-UNIT` — If a failure summary is requested for an execution that is not `done`, then the dispatcher must answer 409 `not_finished`.
- **FD-IFC-045** · phase 4 · `V-UNIT` — Where a repository's confidentiality mode is `confidential-compute` ([profile.md](profile.md) FD-PROF-025), the dispatcher must return in its failure summaries only the reason and the failing step names, with no log tail, path or file content.
- **FD-IFC-046** · phase 0 · `V-UNIT` — If a cancel request comes from an identity that did not dispatch the execution and is in neither the operator overlay's `operators` nor its `containment`, then the dispatcher must answer 403 `forbidden`.

### Operator API

- **FD-IFC-047** · phase 0 · `V-UNIT` — If the coordinator rejects a `/v1/ops/*` request for its `reason` ([MAMEKO-OPS-031](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/operability.md)), then the dispatcher must answer 400 `reason_required`.
- **FD-IFC-049** · phase 0 · `V-UNIT` — If the store transaction of an operator operation fails, then the dispatcher must answer 503 `unavailable`, and the control state stays unchanged.
- **FD-IFC-050** · phase 0 · `V-UNIT` — If the coordinator rejects a force-admit or top-up request for its `expires_at` ([MAMEKO-OPS-033](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/operability.md)), then the dispatcher must answer 400 `invalid_body`.
- **FD-IFC-083** · phase 0 · `V-UNIT` — The dispatcher must pass the request id it assigns to every `/v1/ops/*` call, the operator's Access identity and the `reason` to the coordinator's operation, which writes them on the audit row ([MAMEKO-OPS-032](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/operability.md)).
- **FD-IFC-104** · phase 2 · `V-UNIT` — When an `operators` identity posts `{ "execution_id", "decision", "reason" }` to `POST /v1/ops/stack-approvals`, with `decision` `approve` or `reject`, the dispatcher must record the decision with the execution id, the execution's commit SHA and stack, the identity, the `reason`, the request id and the time, and answer 200 with the record.
- **FD-IFC-105** · phase 2 · `V-UNIT` — If the named execution does not exist, then the dispatcher must answer 404 `execution_not_found`; if it is not a `stack-deploy` execution whose entry sets `approval: required`, or it has ended, then the dispatcher must answer 409 `not_awaiting_approval`.
- **FD-IFC-106** · phase 2 · `V-UNIT` — If the execution already has a recorded decision, then the dispatcher must answer 409 `conflict` and keep the first decision.
- **FD-IFC-107** · phase 2 · `V-UNIT` — If a stack-approval request has no `reason`, then the dispatcher must answer 400 `reason_required`.

### Scoped dispatch

- **FD-IFC-089** · phase 2 · `V-UNIT` — If an identity in `dispatch.scoped` names a run outside its entry's `runs`, then the dispatcher must answer 403 `forbidden` before it looks up the run.
- **FD-IFC-090** · phase 2 · `V-UNIT` — If an identity in `dispatch.scoped` names a repository outside its entry's `repositories`, then the dispatcher must answer 403 `forbidden` before it looks up the run.
- **FD-IFC-091** · phase 2 · `V-UNIT` — When an identity in `dispatch.scoped` dispatches a run, the dispatcher must pass its entry's `classCeiling` to `resolveClass`.
- **FD-IFC-092** · phase 2 · `V-UNIT` — If a dispatch of a read-only scan run carries no `Idempotency-Key` header, then the dispatcher must answer 400 `invalid_idempotency_key`.
- **FD-IFC-093** · phase 2 · `V-UNIT` — If a dispatch names the run `security-gate`, then the dispatcher must answer 403 `forbidden`, for every identity.

### Containment

A `containment` identity tightens controls and does not release them. The order of its calls is runbook R19 in [operability.md](operability.md).

- **FD-IFC-094** · phase 2 · `V-UNIT` `V-LIVE` — `GET /v1/ops/delivery-keys` must return the id of every installation of the GitHub App, following every page of `GET /app/installations`.
- **FD-IFC-095** · phase 2 · `V-UNIT` — The dispatcher must admit a `containment` identity on the `/v1/ops/*` routes `POST /v1/ops/halt`, `POST /v1/ops/quarantine`, `POST /v1/ops/pause-key` and `GET /v1/ops/delivery-keys`, and on no other `/v1/ops/*` route.
- **FD-IFC-096** · phase 2 · `V-UNIT` — If a `containment` identity requests the state `run` on `POST /v1/ops/halt`, then the dispatcher must answer 403 `forbidden`.
- **FD-IFC-097** · phase 2 · `V-UNIT` — If a `containment` identity requests `halt-cloud` while the control state is `halt-all`, then the dispatcher must answer 403 `forbidden`.
- **FD-IFC-098** · phase 2 · `V-UNIT` — If a `containment` identity requests `POST /v1/ops/pause-key` for the key `records`, then the dispatcher must answer 403 `forbidden`.
- **FD-IFC-099** · phase 2 · `V-UNIT` — If a page of `GET /app/installations` fails, then the dispatcher must answer `GET /v1/ops/delivery-keys` with 503 `unavailable` and no list.
- **FD-IFC-100** · phase 2 · `V-UNIT` — When the dispatcher applies `POST /v1/ops/pause-key` for a `containment` identity, it must set the containment hold in the operation's store transaction.
- **FD-IFC-101** · phase 2 · `V-UNIT` — When an identity in `operators` sets the control state `run`, the dispatcher must clear the containment hold in the operation's store transaction.

### Executor connection and enrollment

- **FD-IFC-085** · phase 1 · `V-CONF` `V-E2E-LOCAL` — The dispatcher must pass every `device` upgrade on `/v1/executors/connect` to mameko's executor route with the overlay's `executors.planeId` as the plane id ([MAMEKO-PROTO-002](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executor-protocol.md), [MAMEKO-PROTO-003](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/executor-protocol.md)), and must accept no other device credential.
- **FD-IFC-086** · phase 1 · `V-UNIT` `V-CONF` — When `POST /v1/executors/register` receives a device's identity, the dispatcher must write the device's executor row only through mameko's `registerDevice`, under the profile's `registration` ([MAMEKO-LEASE-093](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/placement-leases.md)).
- **FD-IFC-087** · phase 1 · `V-UNIT` — If `registerDevice` refuses a registration, then the dispatcher must answer 403 `registration_refused` naming the refusal reason and must write no executor row.
- **FD-IFC-088** · phase 1 · `V-UNIT` — If the identity on a `POST /v1/executors/register` request is not in the operator overlay's `operators`, then the dispatcher must answer 403 `forbidden`.

### Well-known and provenance routes

- **FD-IFC-051** · phase 0 · `V-UNIT` — The dispatcher must serve `/.well-known/openid-configuration` and `/.well-known/jwks.json` with `Cache-Control: max-age=3600`, and must answer 503 `not_configured` while no OIDC key is set.
- **FD-IFC-052** · phase 0 · `V-UNIT` — The dispatcher must not include a private key member (`d`) in any JWKS it serves.
- **FD-IFC-053** · phase 4 · `V-UNIT` — Where a repository's GitHub visibility is `public`, the dispatcher must serve its statement lookups, `/v1/provenance/executions/*` and `/v1/provenance/subjects/*`, without identity.
- **FD-IFC-054** · phase 4 · `V-UNIT` — Where a repository's GitHub visibility is other than `public`, the dispatcher must require an Access JWT on its statement lookups.

### Dispatch action

- **FD-IFC-055** · phase 0 · `V-UNIT` `V-LIVE` — The dispatch action must obtain its bearer token from the Actions OIDC token endpoint with the overlay's `dispatch.oidcAudience` and must take no shared-secret input.
- **FD-IFC-056** · phase 0 · `V-UNIT` — The dispatch action must send no `Idempotency-Key`; the commit-scoped dedup key of [intake.md](intake.md) FD-INT-009 dedups its retries (FD-IFC-057).
- **FD-IFC-057** · phase 0 · `V-UNIT` — When a dispatch answers 5xx or fails at the network, the dispatch action must retry it up to 3 attempts in total with a backoff of attempt × 5 s.
- **FD-IFC-058** · phase 0 · `V-UNIT` — If a dispatch answers any 4xx, then the dispatch action must fail the step at once with the error code.
- **FD-IFC-059** · phase 0 · `V-UNIT` `V-E2E-LOCAL` — Where the `wait` input is `true`, the dispatch action must poll the execution with `wait=60` until it is `done` or `wait-timeout` (default 3600 s) passes, and fail the step unless the verdict is `success`.
- **FD-IFC-060** · phase 0 · `V-UNIT` — The dispatch action must output `execution-id`, `details-url` and `logs-url`, and `verdict` when it waits.
- **FD-IFC-061** · phase 0 · `V-UNIT` — If the signals the action collects fail the `signals/v1` caps, then the dispatch action must fail the step naming the failing field before it sends the dispatch.
- **FD-IFC-062** · phase 0 · `V-UNIT` — CI must run the dispatch action's test suite on every pull request that changes the action.

### `fd`

- **FD-IFC-063** · phase 1 · `V-UNIT` `V-DEPLOY` — `fd` must be mameko's `<cli>` built with the command name `fd` from the source archive of `crates/` of the mameko release FlareDispatch pins, with that release's embedded version, and installed in the same device bundle as that release's device executor, local scheduler and key helper ([MAMEKO-REL-036](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md), [MAMEKO-REL-037](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md), [MAMEKO-REL-038](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md), [MAMEKO-REL-049](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md)).
- **FD-IFC-084** · phase 0 · `V-UNIT` — Every `fd` command that mameko's `<cli>` does not define must be an `fd-<subcommand>` executable on `PATH` that `fd` runs with the remaining arguments ([MAMEKO-REL-039](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/releases.md)), each mapped to the one route the `fd` commands table names.
- **FD-IFC-064** · phase 0 · `V-UNIT` — When a command runs with `--json`, `fd` must write exactly one JSON document matching the route's response schema to stdout and every diagnostic to stderr.
- **FD-IFC-065** · phase 0 · `V-UNIT` — `fd` must exit with the code the exit-code table assigns to the outcome.
- **FD-IFC-066** · phase 0 · `V-UNIT` — `fd dispatch` must retry a 5xx or network failure up to 3 attempts in total with a backoff of attempt × 5 s, and must treat every 4xx as final.
- **FD-IFC-067** · phase 0 · `V-UNIT` `V-E2E-LOCAL` — `fd login` must store the Access token only in the operating system's credential store, and `fd` must not write a credential to a file or print one.
- **FD-IFC-068** · phase 0 · `V-UNIT` — If `fd` holds no unexpired Access token for a command that needs one, then `fd` must exit 5 with a message that names `fd login`.
- **FD-IFC-069** · phase 1 · `V-UNIT` — If the local scheduler socket is absent or refuses the connection, then `fd rehearse`, `fd queue` and `fd lease` must exit 5 with `scheduler_unreachable`.
- **FD-IFC-070** · phase 0 · `V-DEPLOY` — `fd deploy` and `fd doctor` must be the only deploy and drift-check paths, with the behavior [operability.md](operability.md) specifies.
- **FD-IFC-071** · phase 4 · `V-UNIT` `V-CONF` — `fd verify` must run the verifier procedure of [provenance.md](provenance.md) with no network access and exit 0 only when the artifact passes.

### `fd local`

- **FD-IFC-108** · phase 2 · `V-UNIT` — `fd local run` must execute `triage-issues`, `next-steps`, `issue-pr` and `pr-review` in its own process on mameko's local runner, journaled in a SQLite file in the execution's directory under the state directory, and must write the execution's intents and verdict beside the journal.
- **FD-IFC-109** · phase 2 · `V-UNIT` — Without `--apply`, `fd local run` must make no GitHub write; with `--apply`, or through `fd local apply <id>` after a `success` verdict, the local applier must make the writes the § `fd local` intent table maps the intents to, in intent order, and must refuse every write of an execution with an intent kind outside that table; `fd local run` and `fd local apply` must exit with the code the exit-code table assigns to the execution's verdict. An `issue-pr` execution recorded with no input names the default branch `issue-<n>` of the worktree it staged in. The applier must read a GitHub answer outside the shape it expects as a failed write, never a crash.
- **FD-IFC-110** · phase 2 · `V-UNIT` — The local applier must keep `pr-review`'s output as one pull-request review per pull request that lists each finding once, posted with event `COMMENT` on the reviewed head commit, because a personal token opens no check run, and updated in place on a later execution when the token user's earlier review carries the marker; a run without `--apply` must print which review it would update, reading GitHub without writing.
- **FD-IFC-113** · phase 2 · `V-UNIT` — `fd local` must post unsigned text: `pr-review`'s heading `## Review: <outcome>` and marker `<!-- review: pr-review -->`, `triage-issues`' marker `<!-- triage: triage-issues -->`, and no footer, so no comment, review, issue or pull request it writes names FlareDispatch.
- **FD-IFC-111** · phase 2 · `V-UNIT` — `fd local run pr-review` must build the `pr-review` input from the pull request's GitHub record, must review a draft as though it carried `request-ai-review`, since the command names the pull request, and must read the review diff in a detached worktree at the head that it removes when the execution ends.
- **FD-IFC-112** · phase 2 · `V-UNIT` — `fd local` must pass the GitHub token to `git` only through `GIT_CONFIG_*` environment variables, never in an argument or a remote URL, and must withhold it from the model client, the edit loop and every check process.
- **FD-IFC-114** · phase 2 · `V-UNIT` — `fd local` must start each `issue-pr` check with an environment built from an allowlist, never from the operator's environment: `PATH`, `TMPDIR`, `LANG`, `NODE_EXTRA_CA_CERTS` and the `LC_*` and `COREPACK_*` variables where the operator's environment sets them, except a variable whose name contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `AUTH`, `CREDENTIAL` or `KEY`, plus `CI=true`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` and `HOME` set to a directory under the execution's directory.
- **FD-IFC-115** · phase 2 · `V-UNIT` — The local applier must make no GitHub write for an execution that returns a `branch.local` intent, and must refuse its plan where it holds any other intent; `fd local run` must print, for each `branch.local` intent, the branch, its head and its worktree, the `git log -p` command that shows the change from the commit it starts at, and the `git push` command that publishes the branch, with opening a draft pull request into the base branch or, in revise mode, the pull request the push updates, each value shell-quoted. A `branch.local` whose start or head is not a 40-character commit ID, whose branch or base is not a branch name, or whose worktree holds a control character must have its plan refused and print nothing.
- **FD-IFC-116** · phase 2 · `V-UNIT` — `fd local` must run every `git` and `wt` command of the `issue-pr` workspace, its staged write and edit loop, the `pr-review` worktree and the local applier with `core.hooksPath=/dev/null` and `core.fsmonitor=false` set through `GIT_CONFIG_*` environment variables or `-c`, which take precedence over every configuration file, so no hook and no fsmonitor command that a repository, a worktree or its git directory configures runs.
- **FD-IFC-117** · phase 2 · `V-UNIT` — Before it pushes a branch or writes a comment for an `issue-pr` execution, the local applier must read from GitHub the issue the execution names, by its input or else its worktree `issue-<n>`, and must fail the write, pushing and posting nothing, where the issue's author's association is outside `OWNER`, `MEMBER` and `COLLABORATOR`, whatever the execution's intents hold; an execution that names no issue must have its plan refused.
- **FD-IFC-118** · phase 2 · `V-UNIT` — `fd local` must run each check of a trusted author's `issue-pr`, and each check its edit loop runs through the check runner, in a sandbox that shows the check no process outside it: on macOS a Linux container through the `docker` CLI, on an internal network with no route out, as a non-root user with every capability dropped, `no-new-privileges` and a read-only root, mounting only the worktree read-write, its `.git` read-only and a `HOME` volume of the execution's, and removed when the check ends; on Linux `bwrap` with every namespace unshared, the system and toolchain directories and the repository's git directories read-only and only the worktree, its `HOME` of FD-IFC-114 and a temporary directory of its own writable, never the worktree's `.git`, ending the check's process group when the check exits. Either sandbox must reach the network only through a proxy that opens a `CONNECT` tunnel to `registry.npmjs.org:443` and each HTTPS registry the `.npmrc` at the base commit names, and refuses every other target. Where the sandbox tool is missing or cannot start, an `issue-pr` workspace that runs checks must fail to open, and a check must fail, so the run concludes `infra: workspace: check sandbox: …` naming the tool and runs no check, unless the operator passes `--unsandboxed-checks`.

### `fd-ci-local`

- **FD-IFC-121** · phase 0 · `V-UNIT` — `pnpm ci:local` and `fd-ci-local` must test the git top level of `--repo` where given, else of the directory the command was invoked from (the directory a package manager reports in `INIT_CWD`, else the working directory), must resolve the ref, `HEAD` by default, in that work tree, and must exit 5 before they start any process if that directory is in no work tree or the ref names no commit.
- **FD-IFC-122** · phase 0 · `V-UNIT` — `fd-ci-local` must take the repository name from `--repository <owner>/<name>`, else from the `origin` remote where it is a GitHub URL in https or ssh form or an ssh remote whose host the user's ssh configuration resolves to `github.com` (`ssh -G`), and must exit 5 before it starts any process, with a message that says to pass `--repository`, if neither gives a name.
- **FD-IFC-123** · phase 0 · `V-UNIT` — `fd-ci-local` must take its commands from `params.steps` of the manifest's `check` entry that lists the `dispatch` trigger, at the commit under test, decoded by the schemas the control plane decodes the manifest and the `check` inputs with, and must exit 5 before it starts any process, printing the entry to add, if the commit has no manifest, no such entry, or steps that do not decode.
- **FD-IFC-124** · phase 0 · `V-UNIT` — The `fd-ci-local` executable must resolve the tool's home from the location of its own file, so that it runs from any directory and through a link to it.

### MCP tools

- **FD-IFC-072** · phase 2 · `V-UNIT` `V-E2E-LOCAL` — The dispatcher must serve an MCP server at `/mcp` over the Streamable HTTP transport with the tools `dispatch`, `get_verdict`, `get_failure_summary` and `cancel`.
- **FD-IFC-073** · phase 2 · `V-UNIT` — If an `/mcp` request carries no valid Access JWT, then the dispatcher must answer 401 `unauthenticated`.
- **FD-IFC-074** · phase 2 · `V-UNIT` — The dispatcher must apply to the MCP `dispatch` tool the same identity, dedup, class and catalog rules as `POST /v1/dispatch/:run`.
- **FD-IFC-075** · phase 1 · `V-UNIT` `V-E2E-LOCAL` — `fd mcp` must serve the union of the dispatcher's and the local scheduler's tools over stdio, routing `rehearse`, `lease_status` and `local-` ids to the local scheduler socket and every other call to the HTTP API with the developer's own Access token.
- **FD-IFC-076** · phase 0 · `V-UNIT` — The local scheduler must issue local execution ids as `local-` followed by a ULID; control-plane execution ids follow [MAMEKO-ADM-032](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/admission-qos.md).
- **FD-IFC-077** · phase 1 · `V-UNIT` — Every MCP tool must take its input and output schemas from the `Schema` of the route or local scheduler operation it wraps.
- **FD-IFC-078** · phase 1 · `V-UNIT` — If `wait_seconds` exceeds 60 on `get_verdict` or `dispatch`, or 600 on `rehearse`, then the MCP tool must return the `invalid_wait` tool error.
- **FD-IFC-079** · phase 1 · `V-UNIT` — Every MCP tool must keep its serialized result at or below 16 KiB.
- **FD-IFC-080** · phase 1 · `V-UNIT` — When a wrapped route or operation answers an error, the MCP tool must return a tool error carrying the error-model code, never an MCP protocol error.
- **FD-IFC-081** · phase 1 · `V-UNIT` — When a tool reports a verdict of a rehearsal or any other capacity-lease work, the tool must set `advisory: true`.

### Manifest and edit loop

- **FD-IFC-119** · phase 2 · `V-UNIT` — The repository manifest must accept an entry for the recipe `issue-pr` that lists the trigger `issue-label` and takes the optional parameter `maintainerLabel`, a label name of at most 50 characters; an entry without `issue-label` or a repository without the entry must start no `issue-pr` execution from a label, and an entry without `maintainerLabel` must admit only an issue from a trusted author.
- **FD-IFC-120** · phase 2 · `V-UNIT` — The edit-loop command of a Container must read its prompt on stdin, edit the checkout it runs in and report nothing else the run acts on; given the argument `--no-shell`, it must offer file tools alone and run no command, and otherwise it must run only the exact commands the JSON list in `FD_EDIT_LOOP_COMMANDS` names, none where the variable is unset.

### Upgrade gate

- **FD-IFC-082** · phase 0 · `V-UNIT` `V-E2E-LOCAL` — A change to the `effect` version must merge only when the HTTP API, `fd-<subcommand>` and MCP test suites pass over the `@stability unstable` modules they use ([MAMEKO-ENG-084](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/engine.md)).

## Open items

- TODO(maintainer): confirm that the MCP server implementation in Effect 4.0.6 serves the Streamable HTTP transport inside a Worker; FD-IFC-072 assumes it.
- TODO(maintainer): the pinned mameko release's local scheduler socket serves `submit`, `queue`, `status`, `cancel` and `lease` but no outcome or failure-summary request, so `get_verdict` and `get_failure_summary` on a `local-` id, and `rehearse` with `wait_seconds`, answer `scheduler_protocol` until mameko serves them. `fd` carries no run catalogue, so a submission sends no pool, memory, model use, labels or declarations, and the scheduler takes them as none.
- TODO(operator): decide whether enrollment stays an operator action under an Access identity or a managed device enrolls itself with an enrollment token; mameko leaves the route's authentication to the application.
