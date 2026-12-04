// The run catalogue of a Container pool's device executor, the module `scripts/build-pool-catalog.ts` bundles with the
// runner (MAMEKO-EXEC-171). It exports `runs`: every run whose catalogue entry lists `cloud` and that is no host
// execution, with the Container as the job sandbox.
//
// - The cloud gate runs take the device's Layers for processes, artifacts and GitHub reads, with the setup egress phase
//   ended through mameko's `Exec`, and the deploy ledger the control plane holds, since a Container's file system does
//   not outlive a reclaim.
// - The agentic recipes and the scan runs take Layers built inside each execution from its lease
//   (`container-layers.ts`): the values the control plane writes into the lease's input under `cloudLease`, and the
//   payload's execution id and epoch, workspace and artifact store the runner gives the run. A lease without those
//   values ends the run `infra: CloudLeaseMissing`.
import type { ReviewLintTool } from "@fractalboxdev/flare-dispatch-agentic/executor";
import type { Deployment } from "@fractalboxdev/flare-dispatch-profile";
import { Layer } from "effect";
import { containerAgenticLayers, containerScanLayers } from "./container-layers.ts";
import { containerGateLayers, runsFor } from "./runs.ts";
import { deploymentOf } from "./spec.ts";
import { httpDeployLedger } from "./worker-deploy.ts";

/**
 * The edit loop's command: the image's coding-agent entry, `infra/v2/fd-edit-loop`, which runs the pinned Claude Code
 * headless in the checkout (FD-AGT-121). A loop that does not start or cannot reach its model route exits unavailable,
 * and a recipe that needs it records `infra: edit loop unavailable` (FD-AGT-067). `issue-pr` starts it with `--no-shell` for an
 * issue from an untrusted author, and with `FD_EDIT_LOOP_COMMANDS` for a trusted author's (FD-IFC-120).
 */
export const EDIT_LOOP_COMMAND: readonly [string, ...string[]] = ["fd-edit-loop"];

/**
 * The review lint `infra/v2/Dockerfile.gate` installs at build time: the agentic package's pinned oxlint, linked from
 * the lockfile install, and its configuration (FD-AGT-111).
 */
export const REVIEW_LINT: ReviewLintTool = {
  executable: "/opt/flare-dispatch/review-lint/oxlint/bin/oxlint",
  config: "/opt/flare-dispatch/review-lint/review-lint.json",
};

/** The process's `fetch` at the time of each request; every request leaves through the Container's outbound handler. */
const jobFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);

/** The runs a Container pool's device executor serves under a deployment, with the edit loop `editLoop` names. */
export const cloudRuns = (
  deployment: Deployment,
  editLoop: readonly [string, ...string[]] = EDIT_LOOP_COMMAND,
) =>
  runsFor(deployment, {
    kind: "cloud",
    gate: Layer.merge(containerGateLayers, httpDeployLedger(globalThis.fetch)),
    layers: containerAgenticLayers({
      fetch: jobFetch,
      env: process.env,
      editLoop,
      reviewLint: REVIEW_LINT,
    }),
    scan: containerScanLayers(jobFetch),
  });

export const runs = cloudRuns(deploymentOf(process.env["FD_DEPLOYMENT"]));
