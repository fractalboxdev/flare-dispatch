// `fd-ci-local` against scratch repositories outside this checkout: one whose `check` steps pass and one whose steps
// fail, each a private-looking repository with portable shell commands. The run starts the whole stack, the control
// plane under `wrangler dev` and the device executor, so the first run builds mameko's device programs (minutes).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const bin = fileURLToPath(new URL("../bin/fd-ci-local.mjs", import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "fd-ci-local-e2e-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "scratch",
      GIT_AUTHOR_EMAIL: "scratch@example.invalid",
      GIT_COMMITTER_NAME: "scratch",
      GIT_COMMITTER_EMAIL: "scratch@example.invalid",
    },
  }).trim();

/** A git work tree holding a manifest with one `check` entry and a file the steps read; no remote GitHub knows. */
const scratchRepository = (name: string, steps: readonly object[]) => {
  const dir = join(scratch, name);
  execFileSync("mkdir", ["-p", dir]);
  git(dir, "init", "-q", "-b", "main");
  execFileSync("mkdir", ["-p", join(dir, ".github")]);
  writeFileSync(join(dir, "data.txt"), "scratch\n");
  writeFileSync(
    join(dir, ".github/flare-dispatch.json"),
    JSON.stringify({
      version: 1,
      runs: [{ recipe: "check", triggers: ["dispatch"], params: { steps } }],
    }),
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "scratch");
  return dir;
};

const fdCiLocal = (cwd: string, ...args: string[]) => {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
};

describe("fd-ci-local on a repository outside the FlareDispatch checkout", () => {
  it("passes when every step of the manifest passes, naming the repository with --repository", () => {
    const dir = scratchRepository("passing", [
      { label: "read", command: "test -f data.txt && grep -q scratch data.txt", timeoutSec: 60 },
      { label: "env", command: 'test "$CI" = true && test -n "$FD_SHA"', timeoutSec: 60 },
    ]);
    const { code, out } = fdCiLocal(dir, "--repository", "scratch/passing");
    expect(out).toContain("repository: scratch/passing");
    expect(out).toContain("verdict: success");
    expect(code).toBe(0);
  });

  it("fails on the first failing step, taking the repository from the origin remote", () => {
    const dir = scratchRepository("failing", [
      { label: "ok", command: "true", timeoutSec: 60 },
      { label: "broken", command: "echo boom >&2; exit 7", timeoutSec: 60 },
      { label: "never", command: "true", timeoutSec: 60 },
    ]);
    git(dir, "remote", "add", "origin", "git@github.com:scratch/failing.git");
    const { code, out } = fdCiLocal(dir, "HEAD");
    expect(out).toContain("repository: scratch/failing");
    // The reason is the failing command's exit code; the device log tail names the step that ran it.
    expect(out).toContain("verdict: failure (exit: 7)");
    expect(out).toContain("[broken] echo boom");
    expect(out).not.toContain("[never]");
    expect(code).toBe(1);
  });

  it("stops before starting anything when the manifest has no check entry listing dispatch", () => {
    const dir = scratchRepository("undeclared", [{ label: "x", command: "true" }]);
    writeFileSync(
      join(dir, ".github/flare-dispatch.json"),
      JSON.stringify({
        version: 1,
        runs: [
          {
            recipe: "check",
            triggers: ["pull_request"],
            params: { steps: [{ label: "x", command: "true" }] },
          },
        ],
      }),
    );
    git(dir, "commit", "-q", "-am", "no dispatch");
    const { code, out } = fdCiLocal(dir, "--repository", "scratch/undeclared");
    expect(out).toContain("does not list the `dispatch` trigger");
    expect(out).not.toContain("building the device programs");
    expect(code).toBe(5);
  });
});
