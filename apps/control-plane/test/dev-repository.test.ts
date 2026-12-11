// The captured repository of a local command is read by the `development` deployment alone [FD-PROF-069].
import type { RunCatalog } from "@fractalboxdev/flare-dispatch-intake";
import { describe, expect, it } from "vitest";
import { intakeSettings } from "../src/composition.ts";
import {
  capturedCatalog,
  devRepositoryOf,
  repositoryConfidentiality,
} from "../src/dev-repository.ts";

const capture = JSON.stringify({
  repository: "acme/private-widget",
  installation: 1,
  default_branch: "main",
  head: "a".repeat(40),
  files: {},
  local: true,
  confidentiality: "non-confidential",
});

describe("the captured repository", () => {
  it("[FD-PROF-069] gives a development deployment's repository the captured mode, in any letter case", () => {
    const env = { DEPLOYMENT: "development", FD_DEV_REPOSITORY: capture };
    expect(devRepositoryOf(env)?.repository).toBe("acme/private-widget");
    expect(repositoryConfidentiality(env)("Acme/Private-Widget")).toBe("non-confidential");
  });

  it("[FD-PROF-069] leaves another repository of a development deployment unclassified", () => {
    const env = { DEPLOYMENT: "development", FD_DEV_REPOSITORY: capture };
    expect(repositoryConfidentiality(env)("acme/other")).toBe("unclassified");
  });

  it("[FD-PROF-069] reads no capture under the production deployment", () => {
    const env = { DEPLOYMENT: "production", FD_DEV_REPOSITORY: capture };
    expect(devRepositoryOf(env)).toBeUndefined();
    expect(repositoryConfidentiality(env)("acme/private-widget")).toBe("unclassified");
  });
});

describe("the catalogue of a deployment with a captured repository", () => {
  const run = { name: "check", requiresWorkspace: true } as unknown as ReturnType<RunCatalog>;
  const catalog: RunCatalog = (name) => (name === "check" ? run : undefined);

  it("[FD-INT-075] admits each run without a Workspace requirement under development", () => {
    const env = { DEPLOYMENT: "development", FD_DEV_REPOSITORY: capture };
    expect(capturedCatalog(catalog, env)("check")?.requiresWorkspace).toBe(false);
    expect(capturedCatalog(catalog, env)("absent")).toBeUndefined();
  });

  it("[FD-INT-075] keeps the catalogue for a capture that is not a local work tree", () => {
    const remote = JSON.stringify({ ...JSON.parse(capture), local: undefined });
    expect(
      capturedCatalog(catalog, { DEPLOYMENT: "development", FD_DEV_REPOSITORY: remote })("check"),
    ).toBe(run);
  });

  it("[FD-INT-075] keeps the catalogue under development without a capture and under production", () => {
    expect(capturedCatalog(catalog, { DEPLOYMENT: "development" })("check")).toBe(run);
    expect(
      capturedCatalog(catalog, { DEPLOYMENT: "production", FD_DEV_REPOSITORY: capture })("check"),
    ).toBe(run);
  });
});

describe("intake's catalogue", () => {
  const settings = (env: Record<string, string>) =>
    intakeSettings(env as unknown as Parameters<typeof intakeSettings>[0]);

  it("[FD-INT-075] drops the Workspace requirement for a local capture under development only", () => {
    expect(
      settings({ DEPLOYMENT: "development", FD_DEV_REPOSITORY: capture }).catalog("check")
        ?.requiresWorkspace,
    ).toBe(false);
    expect(
      settings({ DEPLOYMENT: "production", FD_DEV_REPOSITORY: capture }).catalog("check")
        ?.requiresWorkspace,
    ).toBe(true);
  });
});
