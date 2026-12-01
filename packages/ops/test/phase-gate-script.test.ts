// The phase-gate script's command line (packages/ops/scripts/phase-gate.ts): the phase-gate CI job runs it on a
// checkout of the base commit, so the phase the pull request moves to arrives as `--to` rather than from the working
// tree.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT } from "../scripts/repo.ts";

const SCRIPT = join(ROOT, "packages/ops/scripts/phase-gate.ts");
const PHASE = Number(readFileSync(join(ROOT, ".github/phase"), "utf8").trim());

/** Runs the script from the repository root with no credential in its environment. */
const phaseGate = (...argv: string[]) => {
  const env: Record<string, string> = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", SCRIPT, ...argv],
    { cwd: ROOT, env, encoding: "utf8" },
  );
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
};

describe("the phase-gate script", () => {
  it("gates nothing when --to names the base commit's phase", () => {
    const run = phaseGate(
      "--base",
      "HEAD",
      "--to",
      String(PHASE),
      "--fetch",
      "--records",
      "x.json",
    );
    expect(run).toEqual({
      status: 0,
      output: `phase-gate: .github/phase stays at ${PHASE}; nothing to gate\n`,
    });
  }, 30_000);

  it("fetches the base phase's records when --to moves the phase, though the working tree's phase stays", () => {
    // The working tree is the base commit, as on the job's checkout; without credentials the fetch fails before any
    // request.
    const run = phaseGate(
      "--base",
      "HEAD",
      "--to",
      String(PHASE + 1),
      "--fetch",
      "--records",
      "x.json",
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain(
      "the phase-gate records need FD_OPERATOR_OVERLAY with hostnames.dispatcher, FD_ACCESS_CLIENT_ID and FD_ACCESS_CLIENT_SECRET",
    );
    // Without --to the working tree's phase is the base's, and there is nothing to fetch.
    expect(phaseGate("--base", "HEAD", "--fetch", "--records", "x.json").status).toBe(0);
  }, 30_000);

  it("judges a move --to names with the working tree's specs and harness entries, and a missing record fails it", () => {
    const run = phaseGate("--base", "HEAD", "--to", String(PHASE + 1), "--records", "absent.json");
    expect(run.status).toBe(1);
    expect(run.output).toMatch(
      new RegExp(`phase-gate ${PHASE} → ${PHASE + 1}: [1-9]\\d* finding\\(s\\)`),
    );
  }, 30_000);

  it("refuses a --to that is not a phase number", () => {
    for (const to of ["", "1a", "-1"]) {
      const run = phaseGate("--base", "HEAD", ...(to === "" ? ["--to"] : ["--to", to]));
      expect(run.status, to).toBe(2);
      expect(run.output, to).toContain("--to <n> names the phase the pull request moves to");
    }
  }, 30_000);
});
