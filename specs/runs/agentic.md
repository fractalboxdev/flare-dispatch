# Agentic recipes

Agentic recipes are the recipes in the catalog whose steps call a model: `pr-review`, `improve-pr`, `self-heal-pr`, `spec-drift-pr`, `triage-issues`, `triage-prs`, `ci-triage-pr`, `release-notes` and `issue-pr`. Model output is data. A recipe never writes to GitHub itself; it returns intents, and file changes reach a repository only as a staged write that the `pr.propose` applier checks against a path allowlist, a deny list and a secret and URL scan before any GitHub call. No run combines private data, untrusted input and outbound access. This file specifies each recipe's behavior, the staged-write gate, the trifecta rule and the credential boundary that keeps every write key in the control plane.

## Scope

This file covers the nine agentic recipes, the staged write and its gate, model-authored text in comments and pull requests, the trifecta rule, the author-trust filter and the suppression ledger. It depends on:

- [../model-gateway.md](../model-gateway.md) for task tiers, confidentiality routing and allowances;
- [../run-model.md](../run-model.md) for `defineRun`, the verdict partition and intents;
- [../github-output.md](../github-output.md) for the outbox, the check-run lifecycle, the quota and how the drain applies the `pr.propose`, `pr.close`, `comment`, `review`, `issue`, `label`, `release.draft` and `release.publish` intent kinds;
- [../profile.md](../profile.md) for classes, queue age and the staleness point, and mameko's [admission-qos.md](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/admission-qos.md) for `deadline_at` and supersession;
- [../isolation-egress.md](../isolation-egress.md) for the job sandbox, the `setup` and `agent` egress profiles and per-lease credentials;
- [../cache-artifacts.md](../cache-artifacts.md) for the artifact store that holds staged-write blobs;
- [../provenance.md](../provenance.md) for the record of model-authored changes.

[ADR-0016](../adr/0016-run-catalog-scope.md) records why these recipes ship in the tree; mameko's [ADR-0014](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/adr/0014-model-routing.md) records the model routing they rely on; [ADR-0018](../adr/0018-formal-models.md) records the formal model of the staged-write path allowlist.

Not specified: `finops-audit`, a model-written cost report, because the reservation and usage rows in D1 ([../spend.md](../spend.md)) hold the same numbers deterministically; `org-spec-audit`; a separate pull-request metadata file that overrides the staged write's `pr` field.

## Model

An **agentic recipe** declares, in its catalogue entry ([../run-model.md](../run-model.md) § Run definitions):

- the task tier of each model call site;
- `needsModel`, true when the recipe produces no verdict without a model call;
- its data classes `privateData`, `untrustedInput` and `outbound` (below);
- the intent kinds it may return;
- the labels it may put on an issue or pull request, which its staged writes' pull requests and its `label` and `issue` intents carry alone ([../github-output.md](../github-output.md) FD-GH-105, FD-GH-106);
- for a recipe that proposes file changes, a `writeback` block: branch, base branch, path allowlist, `allowSensitivePaths`, `allowWorkflows`, `maxFiles` and `maxBytes`.

The **edit loop** is the process inside the job sandbox that calls models, edits the checkout and runs the recipe's verify command. It reaches the model gateway and the local route only through the egress proxy, which attaches the execution's per-lease token ([isolation-egress.md](../isolation-egress.md)). The job sandbox holds no credential: no per-lease token, no GitHub App key, no write-scoped installation token and no provider key.

A **staged write** is the set of file changes an execution proposes: a manifest (branch, base branch, base commit, commit message, `pr` title, body, draft flag and labels, and entries of path, mode and SHA-256 blob digest) plus the blobs, stored byte for byte in the artifact store under the execution. A staged write is **model-authored** when the recipe declares a model call site, when the model gateway recorded at least one call for the execution, or when the device executor reported at least one local model call for it. The control plane decides this from its own records, never from the run's result.

The **staged-write gate** is the pure function `stagedWriteGate(manifest, writebackSpec, modelAuthored) → accept | reject(reasons)`, run by FlareDispatch's `pr.propose` applier on the manifest before any GitHub call. It evaluates every check on every entry and returns all rejection reasons at once.

A staged write reaches the outbox as one `pr.propose` row that the control plane generates `on: accepted` when it accepts a `success` result that carries one, keyed `cp:pr:propose` ([MAMEKO-OUT-060](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/outbox.md), [profile.md](../profile.md) § Intent kinds). Because the gate runs in the applier, a rejected manifest ends that row `refused` and leaves the execution's outcome as accepted ([MAMEKO-OUT-015](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/outbox.md)).

```mermaid
stateDiagram-v2
  accTitle: Staged write lifecycle
  [*] --> produced: run stages files and the producing command exits 0
  produced --> queued: success accepted, pr.propose row generated
  queued --> validating: drainer calls apply on the row
  validating --> rejected: any entry or text fails the gate
  validating --> applied: every check passes, commit and pull request written
  validating --> held: branch carries a commit the App did not author
  validating --> applyFailed: GitHub refuses the write
  rejected --> [*]
  applied --> [*]
  held --> [*]
  applyFailed --> [*]
  class rejected danger
  class applyFailed danger
  class applied ok
  class held warn
```

*Staged write · a rejection, a hold and an apply failure each end the `pr.propose` row `refused` and leave the verdict unchanged.*

```mermaid
flowchart TB
  accTitle: Checks the staged-write gate runs on every entry
  in[Staged write of a pr.propose row] --> norm{Path well formed?}
  norm -->|yes| deny{Model-authored and on the deny list?}
  deny -->|no| sens{Sensitive path without its opt-in?}
  sens -->|no| allow{Inside the recipe path allowlist?}
  allow -->|yes| size{Within maxFiles and maxBytes?}
  size -->|yes| scan{Secret, URL and encoded-run scans clean?}
  scan -->|yes| ok([Commit and pull request through the Git Data API])
  norm e1@-->|no| rej[Refuse the row with every reason]
  deny e2@-->|yes| rej
  sens e3@-->|yes| rej
  allow e4@-->|no| rej
  size e5@-->|no| rej
  scan e6@-->|no| rej
  class in accent
  class norm,deny,sens,allow,size,scan warn
  class rej danger
  class ok ok
  class e1,e2,e3,e4,e5,e6 failure
```

*Staged-write gate · every check runs on every entry; one failed check rejects the manifest and the refusal lists all reasons.*

A model-authored change travels from the edit loop to GitHub without any write credential leaving the control plane.

```mermaid
sequenceDiagram
  accTitle: Model-authored change from lease to pull request
  participant C as Control plane
  participant A as Device executor
  participant V as Edit loop in the job sandbox
  participant P as Egress proxy
  participant G as Model gateway
  participant H as GitHub
  C->>A: execution lease, epoch, per-lease token
  A->>V: start the sandbox under the setup profile, then the agent profile
  loop edit, build, verify
    V->>P: model call, no credential
    P->>G: model call with the per-lease token attached
    G-->>V: completion
  end
  V->>A: verify command exit 0 and staged write
  A->>C: result with manifest and blob digests
  C->>C: accept success, insert pr.propose row
  C->>C: pr.propose applier runs stagedWriteGate on the manifest
  C->>H: applier writes commit and pull request with the installation token
```

*Write path · the job sandbox holds no credential and the device executor no GitHub write credential; only the control plane's appliers write to GitHub.*

### Data classes and the trifecta rule

Each execution has three data classes, computed by the control plane at admission:

| Class | True when |
| --- | --- |
| `privateData` | The repository is not public, or its confidentiality mode is not `non-confidential` |
| `untrustedInput` | The input holds text authored by a principal whose `author_association` is not `OWNER`, `MEMBER` or `COLLABORATOR`, or the head of a fork pull request |
| `outbound` | The egress profile admits a host other than the model gateway and the execution repository's git remote, or an intent targets a repository other than the execution's own |

```mermaid
flowchart LR
  accTitle: Trifecta check at admission
  decl[Run declaration and execution input] --> pd{privateData}
  decl --> ui{untrustedInput}
  decl --> ob{outbound}
  pd --> all{All three true?}
  ui --> all
  ob --> all
  all -->|no| adm([Admitted])
  all e1@-->|yes| ref["Concluded failure: policy trifecta"]
  class decl accent
  class pd,ui,ob,all warn
  class adm ok
  class ref danger
  class e1 failure
```

*Trifecta rule · the registry validator rejects a declaration that sets all three classes, and admission refuses an execution whose computed classes are all true.*

### Recipes

| Recipe | Trigger | Default class | Model calls | Output |
| --- | --- | --- | --- | --- |
| `pr-review` | Pull request opened, synchronized or ready for review; Actions dispatch | `interactive` | `transform` retrieval and pre-pass, `judgment` reviewers | One review comment, check-run annotations |
| `improve-pr` | Cron or dispatch, per dimension in the repo manifest | `batch` | `judgment` interpretation and edits | Draft pull request |
| `self-heal-pr` | Dispatch with an `incident/v1` pack | `interactive` | `judgment` edit loop | Draft pull request on a green verify |
| `spec-drift-pr` | Cron, default `0 5 * * *` | `batch` | `judgment` reconciliation | Rolling draft pull request on `specs/**` |
| `triage-issues` | Cron or dispatch | `batch` | `transform` classification | Labels, templated comments, duplicate close |
| `triage-prs` | Cron or dispatch | `batch` | `transform` digest lines | One digest staged write |
| `ci-triage-pr` | Cron, default `0 6 * * *` | `batch` | `transform` classification, `judgment` write-up | Rolling draft pull request |
| `release-notes` | Cron per repo manifest, default `0 9 * * 1`, or dispatch; approval of its release pull request starts the publish execution | `batch` | `judgment` notes | Release pull request; the publish execution returns `release.draft`, `release.publish` and `pr.close` intents |
| `issue-pr` | An open issue labelled `triage:fix-pending` in a repository whose manifest opts in (FD-AGT-134); dispatch; `fd local run` | `batch` | `judgment` edit loop and acceptance; `transform` description | Draft pull request on `flare-dispatch/issue-<n>` for a trusted author's issue; for an untrusted author's, the change as an execution artifact alone |

### Local recipes

`next-steps` ships in a local catalogue beside the nine: `fd local run` ([../interfaces.md](../interfaces.md) § `fd local`) serves it on the operator's machine, and the run registry holds no entry for it, so no executor of the composed control plane is offered it. `fd local run` also serves `issue-pr`, which the run registry holds too (§ `issue-pr` on a Container). Their services read the repository's context store and its canonical checkout, which only that machine holds.

| Recipe | Input | Default class | Model calls | Output |
| --- | --- | --- | --- | --- |
| `next-steps` | The repository; `maxItems` 1 or 2 | `batch` | `judgment` proposal | At most two issues labelled `triage:next-step` |
| `issue-pr` | The repository and one issue number; `baseBranch`; `branchPrefix`, `issue-` by default; `revise`, an open pull request to revise from its review | `batch` | `judgment` edit loop, acceptance and revision matching; `transform` description | A draft pull request on `<branchPrefix><n>` that closes or refers to the issue; in revise mode, a commit on the pull request's head branch, its body rebuilt and one revision comment |

The context store is a contextful project whose tables hold the repository's issues (`issues_<owner>_<name>`), its default-branch commits (`github_commits_<owner>_<name>`) and its spec documents split by section (`specs_documents`). `fd local` reads it in two ways:

- SQL through `contextful query --json`, run in the project directory with no credential: the open issues, the roadmap (`specs/roadmap.md`), the `TODO(<owner>):` lines of every spec section, the recent commits, the spec paths and which requirement IDs the specs name;
- ranked retrieval through the `corpus.retrieve` tool of `contextful mcp`, with the project's read token, over the specs and commits tables: `pr-review`'s `retrieval` call site and `next-steps`' grounding.

`issue-pr`'s workspace is a worktree of the canonical checkout made by `wt add issue-<n> -b <branchPrefix><n> origin/<base>`, so it lands under the operator's worktree root and never inside the checkout. Its edit loop is headless Claude Code in restricted mode with the file tools confined to the worktree and, for a trusted author's issue, `Bash` held to the repository's check commands; it loads no MCP server and no settings file, so neither the operator's additional directories, plugins and hooks nor any `.claude/` settings or hooks in the worktree apply; an operator whose Claude Code authenticates through an `apiKeyHelper` passes that command alone with `--claude-api-key-helper`. `codex exec` sandboxed to the worktree is the alternative for a trusted author. Neither has a web tool or the GitHub token. The checks come from the base commit's package manifest, and a change to a sensitive or protected path fails the run before any check runs.

### Cloud edit loop

A recipe that edits a checkout in a Container pool runs `fd-edit-loop`, the gate image's command for `EditLoop`. The runner starts it as the job user with the checkout as its working directory and the prompt on stdin, and the exit code is the result. `fd-edit-loop` runs the Claude Code release `packages/edit-loop` pins, headless and restricted as `fd local`'s loop is (FD-AGT-116): it loads no user, project or local settings file, confines the file tools to the checkout, loads no MCP server and has no web tool. It reaches models through one route: the Messages route of the control plane ([../model-gateway.md](../model-gateway.md) § Messages calls), under the per-lease token that the egress proxy attaches (FD-AGT-010). The sandbox holds only a placeholder in the credential variable Claude Code requires, which the proxy replaces.

### `issue-pr` on a Container

A Container pool serves `issue-pr` with the Container as the job sandbox. The setup egress phase reads the issue through GitHub's issue route to a file outside the checkout; the agent phase reads that file, so the edit loop beside an untrusted author's text reaches no GitHub host. The executor-prepared source, at the lease's commit, occupies a child checkout of the job workspace; scratch files, staged writes, `HOME`, temporary files and edit-loop policy occupy sibling paths beneath that workspace. The edit loop is the image's coding-agent command with the prompt on its stdin, started with `--no-shell` for an issue from an untrusted author ([../interfaces.md](../interfaces.md) FD-IFC-120). A trusted author's checks come from the base commit's package manifest and run in the Container through a check runner script outside the checkout; an untrusted author's issue runs none. A file-tool hook denies paths outside the checkout, git metadata and symbolic-link or hardlink aliases, so the loop cannot rewrite the check runner or its own policy.

The branch is `flare-dispatch/issue-<n>`, because the drain accepts a staged write only on a branch under `flare-dispatch/` (FD-AGT-028). A trusted author's staged write is uploaded for the `pr.propose` applier, which opens the draft pull request ([../github-output.md](../github-output.md) FD-GH-109). An untrusted author's change is uploaded as the `issue-pr.change.diff` artifact and no staged write, so nothing of it reaches GitHub; the operator reads the artifact and decides. A Container serves no revise mode.

Intake starts the run from a label. Every 5 min the tick plans one unit per installation; for each repository whose default-branch manifest lists `issue-pr` with the `issue-label` trigger ([../interfaces.md](../interfaces.md) FD-IFC-119), the unit lists the open issues labelled `triage:fix-pending` (FD-AGT-075) and admits at most one:

| Check, in order | Refusal |
| --- | --- |
| No `issue-pr` execution of the repository has concluded: held ones count | `repository-busy` |
| The issue's author is `OWNER`, `MEMBER` or `COLLABORATOR`, or the entry's `maintainerLabel` is on the issue | `author-untrusted`, `maintainer-label-absent` |
| The issue has changed since its latest execution started, which reads no event | `already-run` |
| No open pull request has `flare-dispatch/issue-<n>` as its head | `open-pull-request` |
| The latest `labeled` event of `triage:fix-pending` is later than the start of the issue's latest execution | `already-run` |
| For a maintainer-label admission, the actor of that label's latest `labeled` event holds `write`, `maintain` or `admin`, which GitHub's collaborator permission route reports as `write` or `admin`; `triage` reports `read` | `maintainer-label-actor-without-write`, `maintainer-label-actor-unknown` |

A read that fails refuses the issue with `read-failed`. The run is pinned to the SHA-256 of the issue's title and body at admission (FD-AGT-140), and the `pr.propose` applier reads the issue's author again before it writes (FD-AGT-139).

## Requirements

### Declaration and catalog

- **FD-AGT-001** · phase 2 · `V-UNIT` — The run catalog must ship the agentic recipes `pr-review`, `improve-pr`, `self-heal-pr`, `spec-drift-pr`, `triage-issues`, `triage-prs`, `ci-triage-pr`, `release-notes` and `issue-pr`.
- **FD-AGT-118** · phase 2 · `V-UNIT` — When a cron tick matches a schedule of a repo manifest entry for `triage-issues`, `triage-prs`, `spec-drift-pr` or `ci-triage-pr` that lists the `cron` trigger, intake must request one execution of that recipe for the manifest's repository, pinned to the head of the branch the schedule names, with that branch as the input's `baseBranch` where the recipe's input has one.
- **FD-AGT-002** · phase 0 · `V-UNIT` `V-DEPLOY` — If an agentic recipe's catalogue entry omits the task tier of a model call site, its data classes or its intent kinds, then the registry validator must reject the spec at deploy.
- **FD-AGT-003** · phase 0 · `V-UNIT` — If a run returns an intent whose kind its spec does not declare, then the control plane must apply none of that result's intents and must conclude the execution `failure` with the reason `intent: undeclared kind`.

### Trifecta rule

- **FD-AGT-004** · phase 4 · `V-DEPLOY` `V-PROOF` — If a run declaration sets `privateData`, `untrustedInput` and `outbound` together, then the registry validator must reject it at deploy.
- **FD-AGT-005** · phase 2 · `V-UNIT` `V-SIM` — If an execution's computed `privateData`, `untrustedInput` and `outbound` classes are all true, then the control plane must conclude it `failure` with the reason `policy: trifecta` before placement.
- **FD-AGT-006** · phase 2 · `V-UNIT` — The run must pass text from a principal outside `OWNER`, `MEMBER` and `COLLABORATOR` to a model only inside the user message, in a delimited block marked as untrusted data, and never in the system message.
- **FD-AGT-007** · phase 2 · `V-UNIT` — Where a recipe declares `untrustedInput` false, the run must drop text authored by a principal outside `OWNER`, `MEMBER` and `COLLABORATOR` before any model call.

### Credential boundary

- **FD-AGT-008** · phase 0 · `V-UNIT` `V-CONF` — The control plane must not send the GitHub App private key or a write-scoped installation token to an executor, the device executor or a job sandbox.
- **FD-AGT-009** · phase 0 · `V-UNIT` `V-CONF` — The control plane must apply every repository write of an agentic recipe as an intent through the outbox, of the kinds `comment`, `review`, `issue`, `label`, `pr.propose`, `pr.close`, `release.draft` and `release.publish` ([../run-model.md](../run-model.md) § Intents).
- **FD-AGT-010** · phase 2 · `V-UNIT` `V-E2E-LOCAL` — The edit loop must reach models only through the egress proxy to the model gateway or the local route, with the per-lease token the proxy attaches, and the job sandbox must hold no per-lease token and no provider credential.
- **FD-AGT-011** · phase 0 · `V-UNIT` — The run must not place a clone token, a per-lease token or any other credential in a model request.
- **FD-AGT-117** · phase 2 · `V-UNIT` — The control plane must place no per-lease token in the `credentials` of a lease it sends to a pool's executor, because the Container's outbound handler attaches the credentials the pool controller mints for that launch ([MAMEKO-HOST-050](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/hosts.md)); a lease to a `device` executor carries its per-lease tokens in `credentials`, where the device's egress proxy reads them.

### Cloud edit loop

- **FD-AGT-121** · phase 2 · `V-UNIT` — `fd-edit-loop` must read the prompt from stdin and run the pinned Claude Code in print mode in its working directory with `--restricted`, `--strict-mcp-config`, the tools `Read`, `Edit`, `Write`, `Glob` and `Grep`, the permission mode `default` with no permission prompts, `WebFetch`, `WebSearch` and `Bash(git:*)` denied, no session persistence and JSON output, and the only file-tool rules `Edit` and `Write` confined to the checkout's absolute path. Every file tool must pass a `PreToolUse` hook that rejects paths outside the checkout, git metadata and symbolic-link or hardlink aliases. No user, project or local settings file, MCP server or web tool may apply.
- **FD-AGT-122** · phase 2 · `V-UNIT` — `fd-edit-loop` must give Claude Code `Bash` only as the exact commands the JSON list in `FD_EDIT_LOOP_COMMANDS` names, each allowed as one `Bash(<command>)` rule and held by a `PreToolUse` hook that blocks every `Bash` call whose command is not, character for character, one of them, so that no chained command, redirection or line break rides along, with the hook failing closed by exiting 2 on every error and a 10 s timeout (a hook that does not start or times out leaves the `default` permission layer in force, which denies chained commands and passes only a redirection confined to the checkout), and none where the variable is unset; if the variable is not a list of commands that hold no wildcard, parenthesis or line break and do not start with `git`, then it must exit 127 without starting Claude Code.
- **FD-AGT-123** · phase 2 · `V-UNIT` — `fd-edit-loop` must set Claude Code's `ANTHROPIC_BASE_URL` to the lease's model route without its `/completions` suffix, `<origin>/v1/model`, from `FD_MODEL_GATEWAY_URL`; must set `ANTHROPIC_AUTH_TOKEN` to the egress placeholder `fd-egress-attached`; must name `claude-sonnet-5-5` for every model Claude Code may call; must disable its update check, telemetry, error reporting and other non-essential traffic; and must pass on no provider or repository credential of its own environment. If `FD_MODEL_GATEWAY_URL` is unset or does not end in `/completions`, then it must exit 127 without starting Claude Code.
- **FD-AGT-124** · phase 2 · `V-UNIT` — `fd-edit-loop` must give Claude Code only the locale, path, terminal, temporary-directory, time-zone and user variables of its own environment, with its home and configuration directory in a new directory that it removes when Claude Code ends, so that Claude Code's state neither outlives the loop nor reaches the user's home.
- **FD-AGT-125** · phase 2 · `V-UNIT` — `fd-edit-loop` must exit 0 only where Claude Code exits 0 with a result that is not an error; it must exit 127, which `EditLoop` reads as unavailable (FD-AGT-067), only where Claude Code does not start or its JSON result reports an authentication or TLS failure; it must exit 1 for any other error result, a refused request or an exhausted allowance among them; and it must exit with Claude Code's own code otherwise, 1 where that code is 126 or 127 or a signal ended the process.
- **FD-AGT-126** · phase 2 · `V-UNIT` — The gate image's runner must start `fd-edit-loop` as its `EditLoop` command (`EDIT_LOOP_COMMAND`), with the sandbox environment of FD-AGT-010 and the lease's `FD_MODEL_GATEWAY_URL`, so that an edit loop that starts and edits the checkout reports `started` with exit code 0.
- **FD-AGT-127** · phase 2 · `V-UNIT` — The cloud executor must start the edit loop in a process group of its own, end the whole group with SIGKILL when the loop's timeout expires, the run is interrupted or the loop exits, and report the loop's result only after the kill, or after 5 s where a process outside the group still holds the loop's pipes, so that no process the loop started edits the checkout or calls the model route after the result.
- **FD-AGT-128** · phase 2 · `V-UNIT` — `fd-edit-loop` must give Claude Code `NODE_EXTRA_CA_CERTS` naming the CA certificate file its own environment names, else the file the Containers runtime's CA is installed at where that file exists, so that Claude Code trusts the egress proxy's HTTPS interception; where Claude Code cannot verify the model route's certificate, `fd-edit-loop` must exit 127.
- **FD-AGT-129** · phase 2 · `V-UNIT` — `fd-edit-loop` must accept the arguments `--version` and `--no-shell` alone and exit 2 with a usage message, without starting Claude Code, for any other argument; with `--no-shell` it must give Claude Code the file tools alone and no `Bash`, even where `FD_EDIT_LOOP_COMMANDS` names commands.

### Staged write

- **FD-AGT-012** · phase 0 · `V-UNIT` `V-CONF` — The executor must build the staged write from the tracked changes against the base commit plus untracked files not matched by `.gitignore`, and must exclude its own staging directory.
- **FD-AGT-013** · phase 0 · `V-UNIT` `V-CONF` — The executor must store each blob byte for byte with its SHA-256 digest, a symbolic link as its target path and never the file it points to, and the control plane must commit each blob byte for byte.
- **FD-AGT-014** · phase 0 · `V-UNIT` — If a stored blob's SHA-256 digest differs from its manifest entry, then the staged-write gate must reject the manifest with reason `digest-mismatch`.
- **FD-AGT-016** · phase 0 · `V-UNIT` `V-PROOF` `V-DIFF` — When the drainer calls `apply` on a `pr.propose` row, the applier must run `stagedWriteGate` on the row's manifest before any GitHub call.
- **FD-AGT-017** · phase 0 · `V-UNIT` `V-PROOF` `V-DIFF` — If any entry fails any check, then the staged-write gate must reject the whole manifest and return every reason for every entry in one result.
- **FD-AGT-018** · phase 0 · `V-UNIT` `V-SIM` — If the staged-write gate rejects a manifest, then the applier must answer `refused` with the reason `writeback: <first reason kind>` and every reason in the refusal, and the control plane must show every reason on the execution's dashboard page.
- **FD-AGT-019** · phase 0 · `V-UNIT` `V-DIFF` — If an entry's path is absolute, is longer than 1024 bytes, contains a `..`, `.` or empty segment, a `.git` segment in any letter case, a backslash or a NUL byte, then the staged-write gate must reject it with reason `path-invalid`.
- **FD-AGT-020** · phase 0 · `V-PROOF` `V-DIFF` — If a staged write is model-authored, then the staged-write gate must reject every entry under `runs/`, `infra/` or `.github/workflows/`, and every entry whose file name is `wrangler.jsonc`, comparing paths without regard to letter case, whatever the recipe's opt-ins.
- **FD-AGT-021** · phase 0 · `V-UNIT` `V-DIFF` — If a staged write is model-authored, then the staged-write gate must reject every entry whose file name is `wrangler.json` or `wrangler.toml`, comparing without regard to letter case.
- **FD-AGT-022** · phase 0 · `V-UNIT` `V-DIFF` — If a staged write that is not model-authored has an entry under `.github/workflows/` and the recipe does not set `allowWorkflows`, then the staged-write gate must reject that entry with reason `workflows-not-opted-in`.
- **FD-AGT-023** · phase 0 · `V-UNIT` `V-DIFF` — If an entry is a sensitive path and the recipe does not set `allowSensitivePaths`, then the staged-write gate must reject it with reason `sensitive-not-opted-in`, where a sensitive path is a package manifest, a lockfile, a package-registry configuration file, a Dockerfile, a path under `.github/actions/` or `.circleci/`, `.gitlab-ci.yml`, `Jenkinsfile`, `azure-pipelines.yml`, a coding-agent instruction file (`AGENTS.md`, `CLAUDE.md`) or a path under a `.claude/` or `.codex/` directory, compared without regard to letter case.
- **FD-AGT-024** · phase 0 · `V-UNIT` `V-DIFF` — If an entry's path matches no glob in the recipe's path allowlist, then the staged-write gate must reject it with reason `outside-allowlist`, and an empty allowlist must reject every entry.
- **FD-AGT-025** · phase 0 · `V-UNIT` — If a manifest has more entries than `maxFiles`, default 200, then the staged-write gate must reject it with reason `too-many-files`.
- **FD-AGT-026** · phase 0 · `V-UNIT` — If a manifest's blobs total more than `maxBytes`, default 5 MiB, then the staged-write gate must reject it with reason `too-large`.
- **FD-AGT-027** · phase 0 · `V-UNIT` — If an entry's mode is not `100644` or `100755`, then the staged-write gate must reject it with reason `mode-invalid`.
- **FD-AGT-028** · phase 0 · `V-UNIT` — If the manifest's branch does not start with the `writeback` block's `branchPrefix`, or with `flare-dispatch/`, the prefix the drain enforces ([../github-output.md](../github-output.md) FD-GH-082), where the block names none, then the staged-write gate must reject it with reason `branch-invalid`.

### Secret and URL scan

- **FD-AGT-029** · phase 2 · `V-UNIT` — If an added line of a blob, the commit message, the pull-request title or the pull-request body matches a credential pattern (GitHub token prefixes `ghp_`, `gho_`, `ghs_`, `ghu_`, `ghr_` and `github_pat_`, an AWS access key id, a PEM private-key header, a Slack token prefix `xox`, a JSON Web Token) or contains a credential the control plane issued to the execution, then the staged-write gate must reject the manifest with reason `secret-detected`.
- **FD-AGT-030** · phase 2 · `V-UNIT` — When the staged-write gate reports `secret-detected`, it must name the path and line and must not include the matched value.
- **FD-AGT-031** · phase 2 · `V-UNIT` — If the commit message, the pull-request title or the pull-request body of a model-authored staged write contains a URL whose host is not in the recipe's link allowlist, then the staged-write gate must reject the manifest with reason `url-not-allowed`, where the link allowlist always holds the repository's GitHub host.
- **FD-AGT-032** · phase 2 · `V-UNIT` — If an added line of a model-authored blob contains a URL whose host appears neither in the link allowlist nor in that file at the base commit, then the staged-write gate must reject the manifest with reason `url-not-allowed`.
- **FD-AGT-033** · phase 2 · `V-UNIT` — If the commit message, the pull-request title or the pull-request body of a model-authored staged write contains a run of at least 64 base64 or hexadecimal characters, then the staged-write gate must reject the manifest with reason `encoded-run`.

### Applying a staged write

- **FD-AGT-034** · phase 0 · `V-UNIT` `V-REPLAY` — When the control plane accepts a `success` result that carries a staged write, the `pr.propose` payload binding must return the manifest, so that the control plane inserts exactly one `pr.propose` row for that execution ([MAMEKO-OUT-060](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/outbox.md)); for a result with no staged write it must return `none`.
- **FD-AGT-035** · phase 0 · `V-UNIT` — When the staged-write gate accepts a manifest, the `pr.propose` applier must create the blobs, the tree and the commit on the base commit, then create or update the branch ref and open or reuse the pull request.
- **FD-AGT-037** · phase 0 · `V-UNIT` — An agentic recipe must set the `draft` flag of every staged write it returns to true, except `release-notes`, which sets it to false on its release pull request ([../github-output.md](../github-output.md) FD-GH-083).
- **FD-AGT-038** · phase 0 · `V-UNIT` — If the `pr.propose` row ends `refused` or `expired`, then the control plane must show the reason on the execution's dashboard page and must not change the execution's verdict ([MAMEKO-OUT-015](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/outbox.md)).
- **FD-AGT-039** · phase 0 · `V-UNIT` — The control plane must offer no merge intent kind, and a recipe must not merge a model-authored pull request.
- **FD-AGT-040** · phase 4 · `V-UNIT` — When the `pr.propose` applier writes a model-authored commit, it must add a `Drafted-With:` trailer whose model entry ids come from the model gateway's records and the device executor's local-call report, never from the run's result.

### Model-authored text

- **FD-AGT-041** · phase 0 · `V-UNIT` — Before model-authored text enters a comment, a review, a check summary or a pull-request body, the control plane must escape every `@` that would form a mention, strip HTML tags, render link markup as inline code and close any open code fence.
- **FD-AGT-042** · phase 0 · `V-UNIT` — If a read that a recipe decides on fails (GitHub, the executions table, the suppression ledger), then the run must fail with the read's error and must not treat the read as empty.

### Suppression ledger

A proposal's **suppression key** is `<owner>/<name>:<head branch>`: the repository and the head branch of the pull request the recipe opens or refreshes, for example `acme/app:flare-dispatch/improve-bundle-size`. The **suppression ledger** is the `fd_suppressions` table in the control plane's D1 database, one row per key, holding whether a maintainer declined the key and the `closed_at` of the matching pull request that closed unmerged. The ledger compares keys as exact strings, letter case included. `improve-pr`, `spec-drift-pr` and `ci-triage-pr` read the ledger before any other step, so a suppressed key spends no measurement, edit loop or model call and concludes `success`.

- **FD-AGT-043** · phase 3 · `V-UNIT` — Before a recipe opens a pull request or an issue, the run must look up the proposal's exact suppression key in the suppression ledger, and must open nothing while the key is declined or within the cooldown, default 30 days from the matching pull request's `closed_at`.
- **FD-AGT-044** · phase 3 · `V-UNIT` — If the suppression ledger read fails, then the run must open no pull request or issue and must conclude `failure` with the reason `suppression: read failed`.

### `pr-review`

`pr-review` reports model findings in either mode. The security merge check is `flare-dispatch/security-gate` ([gate.md](gate.md)), and a repository does not rely on `pr-review` for security, in `advisory` or `gating` mode.

- **FD-AGT-045** · phase 2 · `V-UNIT` — When a pull request is opened, synchronized or marked ready for review, or an Actions dispatch names `pr-review`, intake must start a `pr-review` execution for the head commit.
- **FD-AGT-046** · phase 2 · `V-UNIT` — If the pull request is a draft without the label `request-ai-review`, carries the label `skip-ai-review`, or has an author whose login ends in `[bot]`, then `pr-review` must conclude `skipped` with the reason `not-applicable: draft-pr`, `not-applicable: not-configured` or `not-applicable: author-excluded` respectively, under the narrowing of FD-AGT-091, FD-AGT-092 and FD-AGT-093.
- **FD-AGT-047** · phase 2 · `V-UNIT` `V-SIM` — `pr-review` must run in class `interactive` by default, with that class's claim deadline of 300 s ([../profile.md](../profile.md) § Class catalogue) and a run ceiling of 1500 s set in the repo manifest.
- **FD-AGT-049** · phase 2 · `V-UNIT` — The executor must build the review diff with `git diff --no-ext-diff --no-textconv --text` in the checkout, so that no `.gitattributes` in the checkout hides a file's changes, drop lockfile, generated and vendored paths, cap it at `maxDiffChars` from the repo manifest, which must be at most 1,000,000, and add the lint grounding of FD-AGT-111 over at most 60 files, cut at 8000 characters so that each file keeps an equal share of the characters the files with shorter findings leave. It must take the changed paths from `git diff --name-only -z` over the same range, never from the diff's body, and drop each path that is absolute, holds a `..`, `.`, empty or `.git` segment, a backslash or a control character, or exceeds 1024 bytes.
- **FD-AGT-111** · phase 2 · `V-UNIT` — `pr-review` must take its lint grounding only from the executor's review lint and must run no linter that the checkout or a package registry resolves; an executor that provides no review lint must review the diff without lint grounding. Local mode and the cloud executor must each provide the review lint: the oxlint the agentic package pins at an exact version, installed from the lockfile with its integrity checked and resolved only once published for 3 days, in local mode's install and in the gate image at build time. Node must run it in the checkout with the configuration file the executor ships, `--disable-nested-config`, `--no-ignore` and only the locale and temporary-directory variables, so that no configuration file, `jsPlugins` entry, ignore file or executable in the checkout changes what it runs or reports. It must pass only paths that name a regular file in the checkout with no symbolic link on the way, at most 64 KiB of them, and stop after 120 s. A lint that does not start, that its time limit or a signal ends, or that exits other than 0 or 1 or without oxlint's findings summary must fail, never answer no findings; `pr-review` must then log the failure and state in every reviewer's prompt and in the review comment that the lint did not run, and why.
- **FD-AGT-050** · phase 2 · `V-UNIT` — `pr-review` must classify the change as `full`, `lite` or `trivial` and run 7, 4 or 1 reviewers respectively, each reviewer in its own `Activity`.
- **FD-AGT-051** · phase 2 · `V-UNIT` — If one reviewer fails, then `pr-review` must keep the other reviewers' findings, and a step retry must re-run only the failed reviewer.
- **FD-AGT-052** · phase 2 · `V-UNIT` — `pr-review` must coordinate findings deterministically: any `failure` finding yields `request-changes`, otherwise any `warning` finding yields `comment`, otherwise `approve`.
- **FD-AGT-053** · phase 2 · `V-UNIT` `V-REPLAY` — `pr-review` must keep one review comment per pull request, identified by the marker `<!-- flare-dispatch: pr-review -->` and updated in place, holding at most 25 findings.
- **FD-AGT-054** · phase 2 · `V-UNIT` — `pr-review` must emit each finding that names a path and line as a check-run annotation, at most 50 per execution.
- **FD-AGT-055** · phase 2 · `V-UNIT` — While the repo manifest sets `pr-review` to `advisory`, the default, `pr-review` must conclude `success` whatever its coordinated outcome.
- **FD-AGT-056** · phase 2 · `V-UNIT` — While the repo manifest sets `pr-review` to `gating`, `pr-review` must conclude `failure` with the reason `review: changes requested` when its coordinated outcome is `request-changes`.
- **FD-AGT-057** · phase 2 · `V-UNIT` `V-SIM` — If every reviewer's call ends `rate-limited` after its wait bound, then `pr-review` must conclude `failure` with the reason `capacity: model unavailable` ([mameko admission-qos.md § Capacity outcomes](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/admission-qos.md#capacity-outcomes)).
- **FD-AGT-058** · phase 2 · `V-UNIT` — If every reviewer's call ends `context-overflow` after the shrink retries, then `pr-review` must conclude `failure` with the reason `capacity: context overflow`.
- **FD-AGT-059** · phase 2 · `V-UNIT` — `pr-review` must store its diff artifact readable only through the dashboard's authenticated artifact route.

### Finding identity

- **FD-AGT-089** · phase 2 · `V-UNIT` — `pr-review` must set each finding's `ruleId` to `pr-review/<reviewer>`.
- **FD-AGT-090** · phase 2 · `V-UNIT` — `pr-review` must set each finding's `fingerprint` to the SHA-256 of the canonical JSON of its `ruleId`, `path` and `startLine`.
- **FD-AGT-091** · phase 2 · `V-UNIT` — Where the repo manifest's `prReview.reviewBots` lists a pull request's author login, `pr-review` must not conclude `not-applicable: author-excluded` for that pull request.
- **FD-AGT-092** · phase 2 · `V-UNIT` — While `pr-review`'s check name is in the target branch's required set, `pr-review` must ignore the label `skip-ai-review`.
- **FD-AGT-093** · phase 2 · `V-UNIT` — While `pr-review`'s check name is in the target branch's required set, if the pull request's author login ends in `[bot]` and `prReview.reviewBots` does not list it, then `pr-review` must conclude `failure` with the reason `review: bot author not in reviewBots`, and must start no reviewer.

### `improve-pr`

- **FD-AGT-060** · phase 2 · `V-UNIT` — For each dimension in the repo manifest, `improve-pr` must run that dimension's measurement command in the executor and pass only the measurement output to the model.
- **FD-AGT-061** · phase 2 · `V-UNIT` — If a dimension's measured gain is below its materiality floor in the repo manifest, then `improve-pr` must open no pull request and conclude `success`.
- **FD-AGT-062** · phase 2 · `V-UNIT` — `improve-pr` must stage a write only after the recipe's verify command exits 0 on the edited checkout, and must put the measurement in the pull-request body.

### `self-heal-pr`

- **FD-AGT-063** · phase 3 · `V-UNIT` — If a `self-heal-pr` dispatch carries no `incident/v1` pack of class `ci` with a command repro, then intake must reject it with HTTP `400`.
- **FD-AGT-064** · phase 3 · `V-UNIT` `V-E2E-LOCAL` — `self-heal-pr` must run the edit loop in the job sandbox under the `agent` egress profile, then re-run the repro command in the same job sandbox with a timeout of 600 s by default.
- **FD-AGT-065** · phase 3 · `V-UNIT` — When the repro command exits 0 after the edit loop, `self-heal-pr` must stage a write labelled `self-heal` and `self-heal:verified`.
- **FD-AGT-066** · phase 3 · `V-UNIT` — If the repro command exits non-zero after the edit loop, then `self-heal-pr` must open no pull request and conclude `failure` with the reason `no-fix`.
- **FD-AGT-067** · phase 3 · `V-UNIT` — If the edit loop's executable is missing or exits 126 or 127, then `self-heal-pr` must conclude `failure` with the reason `infra: edit loop unavailable`.

### `spec-drift-pr`

- **FD-AGT-068** · phase 2 · `V-UNIT` — For each repository its repo manifest enrolls, `spec-drift-pr` must read at most 40,000 characters of `specs/`, 12,000 characters of the file tree and 25 commit-log entries, and make one structured `judgment` call.
- **FD-AGT-069** · phase 2 · `V-UNIT` — `spec-drift-pr` must stage its write on the branch `flare-dispatch/spec-drift` with the path allowlist `specs/**`, refreshing the open pull request in place.
- **FD-AGT-070** · phase 2 · `V-UNIT` — When `spec-drift-pr` finds the specs in sync, it must return a `pr.close` intent for its open pull request, which the drain refuses while that branch carries a commit the GitHub App did not author ([../github-output.md](../github-output.md) FD-GH-087).

### `ci-triage-pr`

- **FD-AGT-071** · phase 2 · `V-UNIT` — `ci-triage-pr` must read failed executions from the executions table and their failed job logs over the last 24 h, classify each failure with a `transform` call and write one triage report with a `judgment` call; in a Container it reads them from `GET /v1/executions` and `GET /v1/executions/:id/logs` under its lease's control-plane read token, which the egress proxy attaches under the `control-plane-read` grant ([../interfaces.md](../interfaces.md) FD-IFC-102, FD-IFC-103).
- **FD-AGT-072** · phase 2 · `V-UNIT` — `ci-triage-pr` must stage the report as `.flare-dispatch/ci-triage-<YYYY-MM-DD>.md` on the branch `flare-dispatch/ci-triage` with the path allowlist `.flare-dispatch/**`.
- **FD-AGT-073** · phase 2 · `V-UNIT` — When the executions read succeeds and returns no failure in the window, `ci-triage-pr` must return a `pr.close` intent for its open pull request, which the drain refuses while that branch carries a commit the GitHub App did not author ([../github-output.md](../github-output.md) FD-GH-087).

### `triage-issues`

- **FD-AGT-074** · phase 3 · `V-UNIT` — `triage-issues` must classify each open issue that carries none of the labels FD-AGT-075 names with one `transform` call into exactly one of `duplicate`, `needs-repro`, `feature`, `question`, `bug-with-repro`, `bug-without-repro` and `unclassified`, considering at most 40 duplicate candidates.
- **FD-AGT-119** · phase 2 · `V-UNIT` — `triage-issues` must make each classification one decide call ([../model-gateway.md](../model-gateway.md) § Decide calls) whose state is its prompt's user message and whose questions are `verdict`, over the verdicts of FD-AGT-074, and, where the issue has candidate originals, `original`, over `none` and each candidate's number.
- **FD-AGT-120** · phase 2 · `V-UNIT` — Where the deploy holds the GitHub App, the pool controller must mint the `github-api-read` grant's credential for each launch as an App installation token scoped to the lease's repository with the read permissions its run needs alone (`issues` for `triage-issues`; `pull_requests` and `checks` for `triage-prs`; no token for any other run), expiring no later than the lease's `deadline_at`, and must fail the launch for a repository with no installation.
- **FD-AGT-075** · phase 3 · `V-UNIT` — `triage-issues` must map verdicts to intents: `duplicate` to a templated comment naming the original and a close as duplicate; `needs-repro` to the label `triage:needs-repro` and a templated request; `feature` and `question` to `triage:not-actionable`; `bug-with-repro` whose body holds a command block to `triage:fix-pending` with that repro and the reporter's `author_association`, and one whose body holds none to `triage:needs-human`; `bug-without-repro` to `triage:needs-human`; `unclassified` to no intent.
- **FD-AGT-076** · phase 3 · `V-UNIT` — `triage-issues` must build every comment from a template, taking from model output only the verdict and the original issue number.
- **FD-AGT-077** · phase 3 · `V-UNIT` — `triage-issues` must close an issue only for the verdict `duplicate` whose original stays open after every close of the same execution, and never an issue whose `state_reason` is `reopened`.
- **FD-AGT-094** · phase 2 · `V-UNIT` — On a Container, `triage-issues` must read its repository's open issues under the `setup` phase's `github-api-read` grant, `GET` under `/repos/` alone, to a file in its workspace before the setup phase ends, and its `agent` phase must read the issues only from that file and reach no host but the model gateway (FD-AGT-005); a failed setup read must fail the run's issue read, never answer an empty list.

### `triage-prs`

`triage-prs` reads check health from the head commit's check runs and the review state from each reviewer's latest approval or change request. It takes the first route that matches:

| Order | State | Route |
| --- | --- | --- |
| 1 | Draft, or a label `do-not-merge`, `wip`, `blocked` or `on-hold` | `ask` |
| 2 | A check failed, or a check is still pending 1 day or more after the last update | `unstick` |
| 3 | At least one check passed, none failed or is pending, a reviewer approved, and no reviewer's latest review requests changes | `auto-merge` |
| 4 | No standing approval (none, or a change request), and 3 days or more since the last update | `nudge` |
| 5 | Any other state | `ask` |

- **FD-AGT-078** · phase 3 · `V-UNIT` — `triage-prs` must derive each open pull request's state (check health, review state, days since last update, labels) without a model call, and route it to exactly one of `auto-merge`, `nudge`, `unstick` and `ask`.
- **FD-AGT-079** · phase 3 · `V-UNIT` — `triage-prs` may write each pull request's digest line with one `transform` call, and the route must not depend on that call's output.
- **FD-AGT-080** · phase 3 · `V-UNIT` — `triage-prs` must report its routes as one staged write to the repository its repo manifest names, with the path allowlist `.flare-dispatch/triage/**`, and must return no merge, assignment or close intent.

### `release-notes`

A `release-notes` execution either proposes a release or publishes an approved one. The approved commit is the merge commit for a merge, and the head of the commit range the marker names for a `release:approve` label. The publish execution reads the version's notes file at the release pull request's head as of the approval, and closes a release pull request that a label approved, so the next proposal opens its own pull request with its own creation time and dedup key. Only intake builds a publish input: a dispatch, an MCP call, a local submit or a follow-on intent whose inputs name `publish` is refused.

- **FD-AGT-081** · phase 3 · `V-UNIT` — `release-notes` must read the commit range from the newest `v<semver>` tag reachable from the default branch to the default-branch head inside an `Activity`.
- **FD-AGT-082** · phase 3 · `V-UNIT` — If the commit range is empty, then `release-notes` must conclude `skipped` with the reason `not-applicable: empty-range`.
- **FD-AGT-083** · phase 3 · `V-UNIT` — `release-notes` must compute the next version from Conventional Commits: a `!` or `BREAKING CHANGE` footer bumps major, `feat` bumps minor, and any other type bumps patch.
- **FD-AGT-084** · phase 3 · `V-UNIT` — `release-notes` must stage the notes as a release pull request with `draft` false on the branch `flare-dispatch/release`, with a marker naming its execution id, the computed version and the head of the commit range, and must then conclude `success`.
- **FD-AGT-085** · phase 3 · `V-UNIT` — When a principal with write permission merges the release pull request or applies the label `release:approve` within the approval window, default 72 h from the pull request's creation, intake must start one `release-notes` publish execution for the version in the marker at the approved commit.
- **FD-AGT-086** · phase 3 · `V-UNIT` — When a principal with write permission closes the release pull request unmerged or applies the label `release:reject`, intake must start no publish execution for that pull request.
- **FD-AGT-087** · phase 3 · `V-UNIT` — If a merge or a `release:approve` label arrives after the approval window, then intake must start no publish execution for that pull request.
- **FD-AGT-088** · phase 3 · `V-UNIT` — The publish execution must return one `release.draft` intent with the notes for the version in the marker at the approved commit, followed by one `release.publish` intent for that tag and one `pr.close` intent for the release pull request, and the drain must leave a published release unchanged ([../github-output.md](../github-output.md) FD-GH-085, FD-GH-086).

### `next-steps`

- **FD-AGT-095** · phase 2 · `V-UNIT` — `next-steps` must make one `judgment` call over the repository's roadmap, its specs' `TODO(<owner>):` lines, its open issues and its 40 most recent default-branch commits, and must return one `issue` intent labelled `triage:next-step` for each of at most two proposed items, and none for an answer that does not decode.
- **FD-AGT-096** · phase 2 · `V-UNIT` — `next-steps` must keep only the spec paths the context store holds and the requirement IDs its specs name, must drop an item left citing no spec path, and must build each issue body from a template of the problem, the cited paths and requirement IDs, the acceptance criteria as a task list and a marker, with model text passed through the model-authored text sanitizer.
- **FD-AGT-097** · phase 2 · `V-UNIT` — `next-steps` must return no intent for an item that an open issue covers: one whose body carries the item's marker, whose normalized title equals the item's, or whose title or body names one of the item's requirement IDs.

### `issue-pr`

- **FD-AGT-098** · phase 2 · `V-UNIT` — `issue-pr` must read its issue from GitHub at the start of the execution, conclude `skipped` with `not-applicable: issue-closed` for a closed issue and with `not-applicable: author-not-trusted` for an issue whose author's association is outside `OWNER`, `MEMBER` and `COLLABORATOR` unless the operator's `--allow-untrusted-author` flag or, on a Container, a maintainer-label admission (FD-AGT-135) allows it, in which case the edit loop runs with file tools alone, no check runs and nothing is pushed (FD-AGT-110), run the edit loop in a new worktree on the branch `<branchPrefix><n>` from the base branch, `issue-<n>` where the input names no prefix, and stage a draft pull request whose body closes the issue; an edit loop that does not start fails the run `infra: edit loop unavailable`, and an empty change fails it `no-fix`.
- **FD-AGT-099** · phase 2 · `V-UNIT` — On `fd local`, `issue-pr` must make its worktree with `wt add` from the canonical checkout, or reuse the worktree `issue-<n>` that an earlier execution for the same issue left, with its uncommitted edits, its branch renamed to the requested one and its merge-base with the base branch as the base commit; and must run `stagedWriteGate` on the staged write, as model-authored, with its `writeback` block and the input's branch prefix, before it commits the worktree on the branch; a refused staged write fails the run with the gate's reason and commits nothing, and a failed run leaves the worktree in place. A changed path that is invalid, protected or sensitive must fail the run with that gate reason before any check runs, and before the edit loop runs in a reused worktree.
- **FD-AGT-116** · phase 2 · `V-UNIT` — On `fd local`, `issue-pr`'s Claude Code edit loop must run with `--restricted`, which loads no user, project or local settings file and confines the file tools to the worktree, with no MCP server and no web tool; no permission rule may allow a file tool, and only for a trusted author's issue may it have `Bash`, allowed only as exact commands of the check runner `fd local` writes under the execution's directory, alone or with one check's name, so no argument matches a rule and a second command or an outside command is denied; under the `acceptEdits` mode the loop runs in, Claude Code also approves a redirection or a chained file-system command confined to the worktree, and for no other command; `git`, whose `--output` writes any path, must be denied by a rule, since Claude Code approves a read-only command with none; the runner runs the checks the base commit defines, all in order or the one named, in the check sandbox of FD-IFC-118 with the check environment of FD-IFC-114, never with the loop's own, and the loop's prompt names it as the only way to run the checks. The Codex edit loop, which runs any command in its own sandbox with the whole disk readable, must run for a trusted author's issue only where the operator passes `--unsandboxed-checks`; otherwise the workspace must fail to open, so the run concludes `infra: workspace: …`. Where the operator names a Claude API key helper, the loop must read `--settings` from a file in the execution's directory that `fd local` writes holding that `apiKeyHelper` alone, never a settings file of the operator's. A loop whose Claude Code result is an error, or that exits non-zero reporting it is not logged in, must fail the run `infra: edit loop unavailable`, never `no-fix`.
- **FD-AGT-104** · phase 2 · `V-UNIT` — `issue-pr` must head its commit and pull request `<type>(<scopes>): <summary>`, with the type `docs` for a Markdown-only change, `fix` for an issue labelled as a bug and `feat` otherwise, one scope per changed unit up to 4, and the issue title as the summary, or, where that header exceeds 100 characters, a present-tense subject of at most 72 characters from the `transform` call below, with the title cut at a word boundary only where that call gives none that fits; its body must hold the issue reference of FD-AGT-105, one line per changed unit with its files and a sentence from one `transform` call over the diff, the requirement IDs the diff adds and the checks that passed, or the statement of FD-AGT-110, and no text that names the tool or the process that produced the change.
- **FD-AGT-105** · phase 2 · `V-UNIT` — `issue-pr` must reference its issue as `Closes #<n>` in the commit message and the pull request body only when one `judgment` call over the issue and the diff finds every acceptance criterion met, and as `Refs #<n>`, with the unmet criteria listed, otherwise; a failed call, an answer that does not decode and a complete answer that lists an unmet criterion must each read as not met.
- **FD-AGT-106** · phase 2 · `V-UNIT` — When its input names `revise`, `issue-pr` must read that pull request and the latest review on it by the token's own user that carries the `pr-review` marker, read no other user's review, parse each finding the review lists once, and conclude `skipped` with `not-applicable: pull-request-closed`, `not-applicable: no-review` or `not-applicable: no-findings` where those hold, and fail a pull request whose head branch is in another repository.
- **FD-AGT-107** · phase 2 · `V-UNIT` — In revise mode, `issue-pr` must run the edit loop on the pull request's own head branch at its head commit, with the findings as untrusted data and the rules to fix every `failure` and `warning`, to fix a `notice` only inside the files the pull request already changes and to skip a finding it judges wrong, and must commit the verified change on top of that head so the push is a fast-forward.
- **FD-AGT-108** · phase 2 · `V-UNIT` — In revise mode, `issue-pr` must apply the untrusted-author rule of FD-AGT-098, the pre-check refusal of FD-AGT-099 and the checks of FD-AGT-100 and FD-AGT-110 as it does for a new pull request.
- **FD-AGT-109** · phase 2 · `V-UNIT` — In revise mode, `issue-pr` must match each finding to the revision with one `judgment` call over the findings and the revision's diff, as fixed, skipped when the call judges the finding wrong with a reason about its substance, or unresolved otherwise, a reason that only describes the code's state counting as no judgment; must give the `failure` and `warning` findings left unresolved one more edit-loop cycle that names them alone, then verify and match again; and must report the findings fixed with the new commit, skipped with their reasons and unresolved, in one pull-request comment marked `<!-- revision: issue-pr -->` and updated in place. It must rebuild the pull request's body over the whole change with the issue reference of FD-AGT-105, a `failure` or `warning` still unresolved making it `Refs` and adding a line to "Not yet covered", and keep the title. Each edit-loop cycle's report must go to the execution's `issue-pr.edit-loop.log` artifact.
- **FD-AGT-100** · phase 2 · `V-UNIT` — For an issue whose author's association is `OWNER`, `MEMBER` or `COLLABORATOR`, `issue-pr` must run the install and the package scripts the base commit's package manifest names, never the worktree's: the install, then each of its `lint`, `typecheck` and `test` package scripts, then `rust:check` where the repository defines it and the change touches `crates/`, in the worktree after the edit loop, running a failing command once more; when it fails twice, the edit loop must get one fix cycle with the last 6000 characters of its output, after which every check runs again, and a command that still fails twice must fail the run `verify: <command> exited <code>` and stage nothing. Every command's exit code and output tail must go to the execution's `issue-pr.verify.log` artifact.
- **FD-AGT-110** · phase 2 · `V-UNIT` — For an issue whose author's association is outside `OWNER`, `MEMBER` and `COLLABORATOR`, `issue-pr` must run none of the repository's commands and push nothing, in a new pull request and in revise mode: no install, no package script and no fix cycle of FD-AGT-100, and no `pr.propose` and no revision comment. It must commit the gated change on the local issue branch in the worktree and return one `branch.local` intent with the repository, the worktree, the branch, the base branch, the commit the change starts at, the head, the changed paths, the pull request in revise mode, and the title and body of FD-AGT-104, whose Checks section states that the checks did not run because the issue's author is untrusted and lists the checks FD-AGT-100 names for the change; the same statement and list must go to the execution's `issue-pr.verify.log` artifact.
- **FD-AGT-131** · phase 2 · `V-UNIT` — On a Container, `issue-pr` must read its issue through GitHub's issue route while the setup grants hold, write it to a file outside the checkout, and read it from that file in the agent phase; a read that fails, a number that names a pull request and a file that holds another issue must each conclude the run `infra: read issue: <detail>`.
- **FD-AGT-132** · phase 2 · `V-UNIT` — On a Container, `issue-pr` must run its edit loop in the checkout the lease holds, with the prompt on stdin and with `--no-shell` as an argument for an issue from an untrusted author and, for a trusted author, `FD_EDIT_LOOP_COMMANDS` set to the JSON list of the exact commands `fd local` allows under FD-AGT-116, the check runner alone and with each check's name; must run the repository's checks only for a trusted author, from the base commit's package manifest, in the Container through a check runner script outside the checkout; and must conclude `infra: workspace: revise mode is not served on a Container` for a request that names `revise`.
- **FD-AGT-133** · phase 2 · `V-UNIT` — On a Container, `issue-pr` must pass its staged write through `stagedWriteGate` on the branch `flare-dispatch/issue-<n>` before it keeps anything; for a trusted author it must upload the staged write for the `pr.propose` applier, and for an untrusted author it must upload the change as the `issue-pr.change.diff` artifact and no staged write, and return no `branch.local` intent.
- **FD-AGT-134** · phase 2 · `V-UNIT` — Every 5 min, for each repository whose default-branch manifest lists `issue-pr` with the `issue-label` trigger, intake must request one `issue-pr` execution for each open issue labelled `triage:fix-pending` that FD-AGT-135 to FD-AGT-138 admit, pinned to the default branch's head with `{ repo, issue, baseBranch, issueDigest }` as the input and the issue author's association as the input's association, reading the labelled issues oldest first, skipping an issue whose latest execution concluded and that has not changed since it started, and paging until 100 issues remain or 10 pages of 100 are read, so a repository has at most 1000 labelled issues read per unit; and it must request none for a repository whose manifest lists no such entry.
- **FD-AGT-135** · phase 2 · `V-UNIT` — Intake must admit an `issue-pr` execution only when the issue author's association is `OWNER`, `MEMBER` or `COLLABORATOR`, or when the manifest entry's `maintainerLabel` is on the issue and the actor of that label's latest `labeled` event holds `write`, `maintain` or `admin` permission on the repository, read through the collaborator permission route, where `maintain` and `write` both read as `write`; an actor with the `triage` role, an actor that read answers no permission for and a label with no `labeled` event must each refuse the issue, and a maintainer-label admission must set `allowUntrustedAuthor` in the input.
- **FD-AGT-136** · phase 2 · `V-UNIT` — Intake must request at most one `issue-pr` execution per issue that has not concluded, and one execution per application of `triage:fix-pending`: after an execution for the issue starts, it must request another only when the label's latest `labeled` event is later than that start.
- **FD-AGT-137** · phase 2 · `V-UNIT` — Intake must admit no `issue-pr` execution for an issue while an open pull request has `flare-dispatch/issue-<n>` as its head, and none for a repository that has an `issue-pr` execution that has not concluded, and must admit at most one per repository in one planned unit.
- **FD-AGT-138** · phase 2 · `V-UNIT` — If a read that an `issue-pr` admission depends on fails, then intake must refuse the issue and request no execution: the list of labelled issues, the label's events, the actor's permission, the open pull requests and the repository's executions.
- **FD-AGT-139** · phase 2 · `V-UNIT` — When the drain applies a `pr.propose` row of `issue-pr`, the applier must read the execution's recorded input for its issue number and the issue's author association from GitHub before any write, and must answer `refused` with `writeback: branch-invalid` unless the manifest's branch is exactly `flare-dispatch/issue-<n>` for that number, and with `writeback: author-not-trusted` unless the association is `OWNER`, `MEMBER` or `COLLABORATOR`; if the read of the recorded input or of the issue fails, it must leave the row retryable with no write before the retry, except that a 4xx answer from GitHub must end the row `refused`.
- **FD-AGT-140** · phase 2 · `V-UNIT` — Intake must record the SHA-256 of the issue's title and body as the `issueDigest` of an `issue-pr` request it admits from a label, and `issue-pr` must conclude `skipped` with `not-applicable: issue-changed` when the issue it reads has a title or body of another digest.

### Context store

- **FD-AGT-101** · phase 2 · `V-UNIT` — Where a `Retrieval` service is provided, `pr-review`'s `retrieval` call site must read the passages nearest the changed paths into every reviewer's prompt; when the read fails, the reviewers must read the diff alone, and no verdict may depend on the passages.
- **FD-AGT-102** · phase 2 · `V-UNIT` — `fd local` must read the open issues, the roadmap, the open items, the commits, the spec paths and the named requirement IDs through `contextful query --json` in the project directory, and a query that exits non-zero or answers no table must fail the read, never answer an empty list.
- **FD-AGT-103** · phase 2 · `V-UNIT` — `fd local` must retrieve passages through `corpus.retrieve` on `contextful mcp` over the specs and commits tables, with `CONTEXTFUL_TOKEN` and `CONTEXTFUL_ISSUER_PUBKEY`, else the project's `.contextful/read.token` and `.contextful/issuer.pub.txt`.

## Open items

- TODO(maintainer): decide whether the URL scan of added blob lines (FD-AGT-032) also accepts hosts present elsewhere in the repository at the base commit, which lowers false rejections on documentation edits.
- TODO(maintainer): set the default `maxDiffChars` for `pr-review` from measured diff sizes on enrolled repositories.
- TODO(operator): name the repository that receives the `triage-prs` digest in its repo manifest.
- TODO(maintainer): decide whether `fd local` refreshes the context store's issues table before `next-steps` reads it, since an issue opened since the last refresh is invisible to the coverage check of FD-AGT-097.
- TODO(maintainer): Until mameko gates an `on: accepted` kind before acceptance (mameko [outbox.md § Open items](https://github.com/fractalboxdev/mameko/blob/afaee88794e2c2d1cf56d527aaba0d800490d96a/specs/outbox.md#open-items)), `pr.propose` is keyed `cp:pr:propose`, the staged-write gate runs in its applier, and a rejected manifest ends the row `refused` while the outcome stands; with that gate, the row is keyed `cp:writeback:<branch>` and a rejected manifest concludes the execution `failure` with `writeback: <first reason kind>`.
