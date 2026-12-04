import {
  ExecFailed,
  ExecTimeout,
  OutputLimitExceeded,
  SandboxProcessLost,
  type Exec,
} from "@fractalboxdev/mameko-run";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { jobProcess, jobRoot } from "./job-process.ts";

describe("cloud job commands", () => {
  it("[FD-EXEC-109] dispatches stdin and environment through Exec, refuses an outside cwd, and serializes commands until cleanup completes", async () => {
    const calls: { step: string; command: Parameters<Exec["Service"]["run"]>[1] }[] = [];
    let active = 0;
    let peak = 0;
    const exec: Exec["Service"] = {
      endSetup: () => Effect.void,
      run: (step, command) =>
        Effect.gen(function* () {
          active++;
          peak = Math.max(peak, active);
          calls.push({ step, command });
          yield* Effect.sleep(5);
          active--;
          return { handle: step, exitCode: 0, stdout: "ok", stderr: "" };
        }),
    };
    const run = jobProcess(exec, "/workspace");
    const options = {
      cwd: "/workspace/subdir",
      timeoutMs: 1000,
      stdin: "prompt",
      env: { PATH: "/bin", ABSENT: undefined },
    };
    await Effect.runPromise(
      Effect.all([run("git", ["status"], options), run("fd-edit-loop", [], options)], {
        concurrency: "unbounded",
      }),
    );
    expect(peak).toBe(1);
    expect(calls.map((c) => c.step)).toEqual(["command-0", "command-1"]);
    expect(calls[1]?.command).toEqual({
      argv: ["fd-edit-loop"],
      cwd: "subdir",
      timeoutMs: 1000,
      env: { PATH: "/bin" },
      stdin: new TextEncoder().encode("prompt"),
    });
    expect(await Effect.runPromise(run("sh", [], { ...options, cwd: "/outside" }))).toMatchObject({
      started: false,
    });
    expect(calls).toHaveLength(2);
  });

  it.each([
    [new ExecTimeout({ command: "test" }), "timeout"],
    [new SandboxProcessLost({ command: "test" }), "sandbox-lost"],
    [new OutputLimitExceeded({ command: "test" }), "output-limit"],
  ] as const)("preserves the termination cause %s", async (error, failure) => {
    const run = jobProcess(
      { run: () => Effect.fail(error), endSetup: () => Effect.void },
      "/workspace",
    );
    expect(
      await Effect.runPromise(run("test", [], { cwd: "/workspace", env: {}, timeoutMs: 1 })),
    ).toMatchObject({ started: true, exitCode: null, failure });
  });

  it("refuses workspace resolution when the executor cannot start its probe", async () => {
    const result = await Effect.runPromise(
      Effect.result(
        jobRoot({
          run: () =>
            Effect.fail(new ExecFailed({ command: "pwd", exitCode: -1, reason: "not started" })),
          endSetup: () => Effect.void,
        }),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "JobWorkspaceUnavailable" } });
  });
});
