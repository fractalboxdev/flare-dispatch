# `fd local`

Runs one agentic recipe on this machine through mameko's local runner, with no control plane, Cloudflare account or GitHub App ([specs/interfaces.md § `fd local`](../../specs/interfaces.md)).

```sh
pnpm fd:local run <recipe> --repo <owner/name> [--input <json>] [--apply]
pnpm fd:local apply <execution id>
```

| Recipe          | Needs                                               | Writes with `--apply`                                                                          |
| --------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `triage-issues` | a context store, or GitHub's issue list             | labels, templated comments, duplicate closes                                                   |
| `next-steps`    | a context store                                     | at most two issues labelled `triage:next-step`                                                 |
| `issue-pr`      | `--input '{"issue":<n>}'`, the canonical checkout   | a draft pull request on `issue-<n>`, or `<branchPrefix><n>` with `"branchPrefix"` in the input |
| `pr-review`     | `--input '{"number":<pr>}'`, the canonical checkout | one `COMMENT` review, updated in place on a later run                                          |

| Setting                                      | Flag                   | Variable                                  |
| -------------------------------------------- | ---------------------- | ----------------------------------------- |
| GitHub token                                 |                        | `GH_TOKEN`, else `gh auth token`          |
| Context store (contextful project directory) | `--context`            | `FD_CONTEXTFUL_DIR`                       |
| Canonical checkout                           | `--checkout`           | `FD_CHECKOUT`                             |
| Edit loop, `claude` or `codex`               | `--edit-loop`          | `FD_EDIT_LOOP`                            |
| State directory                              | `--state-dir`          | `FD_STATE_DIR`                            |
| Model per tier                               |                        | `FD_MODEL_TRANSFORM`, `FD_MODEL_JUDGMENT` |
| Image a macOS check runs in                  | `--check-image`        | `FD_CHECK_IMAGE`                          |
| `issue-pr` checks outside the check sandbox  | `--unsandboxed-checks` |                                           |

Model calls run as `claude -p` with no tools from an empty directory, or through the Messages API when `ANTHROPIC_API_KEY` is set. Without `--apply` a run prints its intents and the writes they map to, and writes nothing to GitHub; each execution's journal, intents and artifacts stay under `<state dir>/executions/<id>/`.

`issue-pr` runs a trusted author's checks in a sandbox that shows them no process of this machine: on macOS a Linux container through `docker` (Docker Desktop or OrbStack), unprivileged, on a network whose only way out is a proxy to the package registries, mounting only the worktree, its read-only `.git` and a `HOME` volume; on Linux `bwrap` with its own namespaces and the same proxy. A trusted author's edit loop runs no command but `fd-check`, alone or with one check's name, which hands the checks to that sandbox; the `codex` loop, which runs commands outside it, takes a trusted author's issue only with `--unsandboxed-checks`. Without the sandbox tool the run fails `infra: workspace: check sandbox: …` ([specs/interfaces.md § `fd local`](../../specs/interfaces.md), FD-IFC-118).
