# `pnpm ci:local` and `fd-ci-local`

`pnpm ci:local [<git ref>]` and the `fd-ci-local [<git ref>]` executable run a repository's CI on this machine as a real execution through mameko's control plane and device executor. The repository is any git work tree: FlareDispatch itself, or another project. The ref defaults to `HEAD`, and any commit in the repository works, pushed or not. The run tests the commit, not the working tree, so uncommitted changes are not in it.

## Run it on another project

The commands are the project's own: the `check` entry of its manifest, `.github/flare-dispatch.json`, at the commit under test. Add the entry, with the project's commands, and commit it:

```json
{
  "version": 1,
  "runs": [
    {
      "recipe": "check",
      "triggers": ["dispatch"],
      "params": {
        "steps": [
          { "label": "install", "command": "npm ci", "timeoutSec": 900 },
          { "label": "test", "command": "npm test", "timeoutSec": 1800 }
        ]
      }
    }
  ]
}
```

The entry must list the `dispatch` trigger. Each step runs in order in a clean checkout of the commit, and the first non-zero exit ends the run. A project with no manifest, no `check` entry or no `dispatch` trigger stops before anything starts, and the message prints the entry to add.

Then run it from the project:

```sh
# From anywhere in the project; the target is the git top level of the directory you are in.
pnpm -C <flare-dispatch checkout> ci:local
node <flare-dispatch checkout>/packages/local-ci/bin/fd-ci-local.mjs
fd-ci-local                      # after `pnpm link --global` in packages/local-ci
fd-ci-local --repo ../other-project
fd-ci-local --repository acme/widget some-branch
```

| Input          | Meaning                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<ref>`        | The commit to test, resolved in the target; `HEAD` by default                                                                                                                                                                                                |
| `--repo`       | The target work tree. Without it, the git top level of the directory the command was invoked from: `INIT_CWD` under `pnpm`, otherwise the working directory. Inside FlareDispatch the target is FlareDispatch                                                |
| `--repository` | `<owner>/<name>`, which names the repository in the run's record. Without it, the `origin` remote when it is a GitHub URL (https or ssh form) or an ssh host alias that `ssh -G` resolves to `github.com`; otherwise the command stops and asks for the flag |

### What a project commits and what the machine needs

A project commits `.github/flare-dispatch.json` with `version: 1` and one `runs` entry holding `recipe: "check"`, `triggers` that include `"dispatch"`, and `params.steps`. Each step has a `label` (letters, digits, `.`, `_`, `-`; at most 32 characters), a `command` and an optional `timeoutSec`. Commit it before running: the run reads the file at the commit under test, so an uncommitted manifest is not seen. A private repository runs the same way as a public one (see Isolation), and the project needs no `.github/workflows` directory.

The machine needs, beyond the project's own toolchain:

- `git`, Node 22.13 or later and `pnpm` in the FlareDispatch checkout, which has run `pnpm install` so that `wrangler` is present;
- `cargo`, for the first run, which builds mameko's device programs;
- on the `PATH` the job inherits (or `PNPM_HOME`), every program the steps call: the project's package manager, and any linter or build tool its commands run.

The job runs on the host with no sandbox and no egress control, so `pnpm install` and other network steps reach whatever the machine reaches, through the `HOME` of the user who runs the command: an `.npmrc` or registry login there applies. Credentials in other environment variables are not passed (the allowlist under Isolation), and the control plane holds no Cloudflare or GitHub credential. Steps do run as you, so the files under `HOME` (`~/.ssh`, `~/.config/gh`) are readable to them: run only repositories you trust.

A script gates on the exit code: 0 on `success`, 1 on `failure`, 5 where no verdict exists. Logs land in the FlareDispatch checkout under `.tmp/local-ci/<timestamp>/`: `device.log` holds each step's command line and output, and on a failing run the command prints its last 40 lines.

A repository with local submodules is not supported: the job resolves submodules over HTTPS and git refuses the `file` transport for them.

The tool lives in the FlareDispatch checkout: its control plane, the device programs in `.tmp/target` and each run's state and logs under `.tmp/local-ci/` stay there whatever the target is.

## Isolation

MAMEKO-ISO-001 forbids job code on the device OS, and no conformant macOS runtime exists yet. The local CI run therefore executes on the host, under your own user, and the command says so when it starts. It is reachable only under the `development` deployment:

- the Worker's committed `DEPLOYMENT` is `production`, whose catalogue leaves out a host execution, so its dispatch answers `404 run_not_found`, and only this command overrides it locally;
- the runner entry takes `development` only from `FD_DEPLOYMENT=development`; any other value empties its catalogue, so a lease answers `RunNotInCatalog`;
- the repository's confidentiality mode is `non-confidential` whatever its visibility, so a private project reaches the host-process device (MAMEKO-LEASE-086): the device is this machine, the job runs as the user who already holds the work tree, and the control plane holds no credential, so the run exposes nothing that user does not hold. `production` reads no such capture (FD-PROF-069);
- from phase 1, the `production` profile refuses the key helper's software key at registration with `registration_refused`; in phase 0 no verifier exists, so production admits software keys and the first two rules carry the guarantee.

## What runs

| Stage         | Process or route                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Control plane | `apps/control-plane` under `wrangler dev`: local D1 and Durable Objects in a fresh state directory. It deploys nothing and needs no Cloudflare or GitHub credential; the command removes such variables from every child's environment.                                                                                                                |
| Enrollment    | `mameko-key-helper --allow-software-key`, `mameko-cli identity`, then `POST /v1/executors/register`, which calls mameko's `registerDevice` under the `development` profile.                                                                                                                                                                            |
| Identity      | The command's own Access team: an RS256 key whose JWKS it serves on a local port at Access's certs path. The deployment's `ACCESS_TEAM_DOMAIN` points there, and every request carries the operator's signed Access JWT, which the control plane verifies as it verifies Cloudflare Access's.                                                          |
| Repository    | The deployment reads the target in place of GitHub: the commit under test as the default branch's head, and `.github/flare-dispatch.json` at that commit, whose `check` entry the dispatch must be listed in (FD-IFC-028).                                                                                                                             |
| Device        | `mameko-device-executor` with `--free '{"batch":1}'`, the runner entry and the device extension from `packages/catalog`.                                                                                                                                                                                                                               |
| Submit        | `POST /v1/dispatch/check`, class `batch`. The inputs carry the commit and the commands. A `batch` execution waits as a D1 row; the executor channel starts its `Execution` workflow at the winning claim (MAMEKO-ARCH-037).                                                                                                                            |
| Run           | The device takes the lease and its runner child runs `check`: a shallow fetch of the commit from the target into a clean directory under the OS temporary directory, then the manifest's steps in order, stopping at the first that fails. For FlareDispatch they are `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck` and `pnpm test`. |
| Verdict       | The result returns over `exec.result` and the `Execution` workflow writes the `executions` row, which is what the command prints.                                                                                                                                                                                                                      |

Each step runs in its own process group with a timeout, with only `PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TMPDIR` and `PNPM_HOME` (where set) from the environment, plus `CI` and the `FD_*` fields. The runner assumes no package manager.

The first run builds the device programs into `.tmp/target`. Each run keeps its logs and control-plane state under `.tmp/local-ci/<timestamp>`: `control-plane.log`, `key-helper.log`, and `device.log`, which holds the output of every step.

## Result

```text
verdict: failure (exit: 1)
record: execution 01K..., run check, class batch, executor local-ci-mac, epoch 2, accepted epoch 2
github: output skipped, the control plane has no GitHub App; the failure conclusion stays in the outbox
```

| Exit code | Meaning                                                                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | The verdict is `success`                                                                                                                                                                                    |
| 1         | The verdict is `failure`; the reason is the failing command's exit code, and the device log tail names its step                                                                                             |
| 3         | The verdict is `cancelled`                                                                                                                                                                                  |
| 4         | The verdict is `skipped`                                                                                                                                                                                    |
| 5         | No verdict: the target, the ref, the repository name or the manifest does not allow a run, a process failed to start, no device took the lease within 120 s, or the execution ended `deferred` or `expired` |

The command stops every process it started on each of these paths, and on Ctrl-C, which exits 130. A failure of the checkout is `infra: checkout: ...`, an infrastructure failure rather than a finding about the commit.

GitHub output is skipped: the control plane holds no credentials, so nothing drains the outcome intent the `Execution` workflow writes to the outbox.
