import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "@fractalboxdev/flare-dispatch-agentic/executor";
import {
  ExecFailed,
  ExecTimeout,
  OutputLimitExceeded,
  SandboxProcessLost,
  type Exec,
} from "@fractalboxdev/mameko-run";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { jobProcess, jobRoot } from "./job-process.ts";

const roots: string[] = [];
const workspace = async () => {
  const root = await mkdtemp(join(tmpdir(), "fd-command-test-"));
  roots.push(root);
  return root;
};
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** The launcher's process group, stdin and receipt tails, without its uid switch. */
const localExec = (root: string): Exec["Service"] => ({
  endSetup: () => Effect.void,
  run: (step, command) =>
    runProcess(command.argv[0]!, command.argv.slice(1), {
      cwd: join(root, command.cwd ?? ""),
      timeoutMs: command.timeoutMs ?? 30_000,
      env: { ...process.env, ...command.env },
      ...(command.stdin === undefined ? {} : { stdin: new TextDecoder().decode(command.stdin) }),
      group: true,
    }).pipe(
      Effect.map((r) => ({
        handle: step,
        exitCode: r.exitCode ?? 137,
        stdout: r.stdout.slice(-16 * 1024),
        stderr: r.stderr.slice(-4 * 1024),
      })),
    ),
});

describe("cloud job commands", () => {
  it("[FD-EXEC-109] dispatches stdin and environment through Exec, refuses an outside cwd, and serializes commands until cleanup completes", async () => {
    const root = await workspace();
    await mkdir(join(root, "subdir"));
    const real = localExec(root);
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
          const result = yield* real.run(step, command);
          active--;
          return result;
        }),
    };
    const run = jobProcess(exec, root);
    const options = {
      cwd: join(root, "subdir"),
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
    expect(calls[1]?.command).toMatchObject({
      cwd: "subdir",
      timeoutMs: 1000,
      env: { PATH: "/bin" },
      stdin: new TextEncoder().encode("prompt"),
    });
    expect(JSON.parse(calls[1]!.command.argv[3]!)).toMatchObject({
      command: "fd-edit-loop",
      args: [],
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
    const root = await workspace();
    const run = jobProcess({ run: () => Effect.fail(error), endSetup: () => Effect.void }, root);
    expect(
      await Effect.runPromise(run("test", [], { cwd: root, env: {}, timeoutMs: 1 })),
    ).toMatchObject({ started: true, exitCode: null, failure });
  });

  it("retains stdout and stderr beyond the receipt tails, passes stdin, and preserves an ordinary failure", async () => {
    const root = await workspace();
    const run = jobProcess(localExec(root), root);
    const result = await Effect.runPromise(
      run(
        process.execPath,
        [
          "-e",
          "process.stdin.on('data', b=>process.stdout.write(b));process.stdout.write('a'.repeat(24000));process.stderr.write('b'.repeat(9000));process.exitCode=7",
        ],
        { cwd: root, timeoutMs: 2000, env: {}, stdin: "prompt" },
      ),
    );
    expect(result).toEqual({
      started: true,
      exitCode: 7,
      stdout: "a".repeat(24000) + "prompt",
      stderr: "b".repeat(9000),
    });
  });

  it("reports an absent executable as unstarted and a signal as the launcher's numeric exit convention", async () => {
    const root = await workspace();
    const run = jobProcess(localExec(root), root);
    const options = { cwd: root, timeoutMs: 2000, env: {} };
    expect(await Effect.runPromise(run("/no/such/fd-command", [], options))).toMatchObject({
      started: false,
      exitCode: null,
    });
    const killed = await Effect.runPromise(run("/bin/sh", ["-c", "kill -9 $$"], options));
    expect(killed.stderr).toBe("");
    expect(killed).toMatchObject({ started: true, exitCode: 137 });
  });

  it("ends background pipe holders when their successful parent exits and drains the parent's output", async () => {
    const root = await workspace();
    const run = jobProcess(localExec(root), root);
    const result = await Effect.runPromise(
      run("/bin/sh", ["-c", "sleep 30 & echo $! > background-pid; printf 'done'"], {
        cwd: root,
        timeoutMs: 2000,
        env: {},
      }),
    );
    expect(result).toMatchObject({ started: true, exitCode: 0, stdout: "done" });
    const pid = Number(await readFile(join(root, "background-pid"), "utf8"));
    if (process.platform === "linux") {
      const state = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      expect(state === "" || state.slice(state.lastIndexOf(")") + 2).startsWith("Z")).toBe(true);
    } else expect(() => process.kill(pid, 0)).toThrow();
  });

  it("retains captured progress on a real timeout while preserving the timeout classification", async () => {
    const root = await workspace();
    const exec: Exec["Service"] = {
      endSetup: () => Effect.void,
      run: (_step, command) =>
        runProcess(command.argv[0]!, command.argv.slice(1), {
          cwd: root,
          timeoutMs: command.timeoutMs!,
          group: true,
        }).pipe(Effect.andThen(Effect.fail(new ExecTimeout({ command: "timed command" })))),
    };
    const result = await Effect.runPromise(
      jobProcess(exec, root)(
        "/bin/sh",
        ["-c", "printf progress; printf diagnostic >&2; sleep 30"],
        { cwd: root, timeoutMs: 200, env: {} },
      ),
    );
    expect(result).toEqual({
      started: true,
      exitCode: null,
      failure: "timeout",
      stdout: "progress",
      stderr: "diagnostic",
    });
  });

  it("rejects a failed capture helper even if it leaves a valid status file", async () => {
    const root = await workspace();
    const real = localExec(root);
    const exec: Exec["Service"] = {
      ...real,
      run: (step, command) =>
        real.run(step, command).pipe(Effect.map((r) => ({ ...r, exitCode: 1 }))),
    };
    const result = await Effect.runPromise(
      jobProcess(exec, root)("/bin/sh", ["-c", "echo done"], {
        cwd: root,
        timeoutMs: 1000,
        env: {},
      }),
    );
    expect(result).toMatchObject({ started: false, stdout: "", exitCode: null });
    expect(result.stderr).toContain("capture helper exited 1");
  });

  it("does not expose executor state when a command replaces its output spool with an external symlink", async () => {
    const root = await workspace();
    const outside = await workspace();
    const state = join(outside, "private-state");
    await writeFile(state, "executor-private");
    const command = `const fs=require('node:fs'),p=require('node:path');const dir=fs.readdirSync('.').find(n=>n.startsWith('.fd-command-'));const file=p.join(dir,'stdout');fs.unlinkSync(file);fs.symlinkSync(process.argv[1],file);`;
    const result = await Effect.runPromise(
      jobProcess(localExec(root), root)(process.execPath, ["-e", command, state], {
        cwd: root,
        timeoutMs: 1000,
        env: {},
      }),
    );
    expect(result).toMatchObject({ started: false, stdout: "" });
    expect(result.stderr).not.toContain("executor-private");
    expect(await readFile(state, "utf8")).toBe("executor-private");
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
