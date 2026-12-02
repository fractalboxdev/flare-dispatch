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

| Setting                                      | Flag          | Variable                                  |
| -------------------------------------------- | ------------- | ----------------------------------------- |
| GitHub token                                 |               | `GH_TOKEN`, else `gh auth token`          |
| Context store (contextful project directory) | `--context`   | `FD_CONTEXTFUL_DIR`                       |
| Canonical checkout                           | `--checkout`  | `FD_CHECKOUT`                             |
| Edit loop, `claude` or `codex`               | `--edit-loop` | `FD_EDIT_LOOP`                            |
| State directory                              | `--state-dir` | `FD_STATE_DIR`                            |
| Model per tier                               |               | `FD_MODEL_TRANSFORM`, `FD_MODEL_JUDGMENT` |

Model calls run as `claude -p` with no tools from an empty directory, or through the Messages API when `ANTHROPIC_API_KEY` is set. Without `--apply` a run prints its intents and the writes they map to, and writes nothing to GitHub; each execution's journal, intents and artifacts stay under `<state dir>/executions/<id>/`.
