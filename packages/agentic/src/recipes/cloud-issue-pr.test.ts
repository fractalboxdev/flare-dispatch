import { describe, expect, it } from "vitest";
import { checkRunnerScript, editLoopCommands } from "./cloud-issue-pr.ts";

describe("issue-pr's workspace on a Container", () => {
  it("[FD-AGT-132] names the check runner alone and with each check's name as the loop's only commands", () => {
    const checks = ["npm ci", "npm run lint", "npm run typecheck", "npm run test"];
    expect(editLoopCommands("/scratch/fd-check", checks)).toEqual([
      "/scratch/fd-check",
      "/scratch/fd-check install",
      "/scratch/fd-check lint",
      "/scratch/fd-check typecheck",
      "/scratch/fd-check test",
    ]);
    expect(editLoopCommands("/scratch/fd-check", [])).toEqual(["/scratch/fd-check"]);
  });

  it("[FD-AGT-132] writes a runner that runs every check in order, stops at the first failure and runs one by name", () => {
    const script = checkRunnerScript("/work/it's", ["npm ci", "npm run lint"]);
    expect(script).toContain("cd '/work/it'\\''s' || exit 1");
    expect(script.indexOf("npm ci || exit $?")).toBeLessThan(
      script.indexOf("npm run lint || exit $?"),
    );
    expect(script).toContain("'install')");
    expect(script).toContain("'lint')");
    expect(script).toContain("unknown check");
  });
});
