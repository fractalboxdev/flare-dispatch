// Cloud commands use the device executor's job-user launcher, including git, scanners and the edit loop.
import { lchown, lstat, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { ProcessRun } from "@fractalboxdev/flare-dispatch-agentic/executor";
import type { Exec } from "@fractalboxdev/mameko-run";
import { Effect, Schema, Semaphore } from "effect";

export class JobWorkspaceUnavailable extends Schema.TaggedError<JobWorkspaceUnavailable>()(
  "JobWorkspaceUnavailable",
  { detail: Schema.String },
) {}

/** Runner-created working files belong to fd-job before any command reaches them; links keep their targets' owner. */
const ownFiles = async (path: string): Promise<void> => {
  const stat = await lstat(path);
  if (stat.isDirectory()) for (const name of await readdir(path)) await ownFiles(join(path, name));
  await lchown(path, 1001, 1001);
};

/** The workspace root as one job command reads it. */
export const jobRoot = (exec: Exec["Service"]) =>
  exec.run("workspace-root", { argv: ["pwd"] }).pipe(
    Effect.flatMap((r) =>
      r.exitCode === 0 && r.stdout.trim().startsWith("/")
        ? Effect.succeed(r.stdout.trim())
        : Effect.fail(new JobWorkspaceUnavailable({ detail: "job workspace is unavailable" })),
    ),
    Effect.mapError((e) => new JobWorkspaceUnavailable({ detail: String(e) })),
  );

/** One invocation gets one receipt handle; all descendants remain in the launcher's supervised process group. */
export const jobProcess = (exec: Exec["Service"], root: string): ProcessRun => {
  let sequence = 0;
  const lock = Semaphore.makeUnsafe(1);
  return (command, args, options) =>
    Effect.gen(function* () {
      if (process.env["FD_JOB_USER"] === "1") yield* Effect.promise(() => ownFiles(root));
      const cwd = relative(root, options.cwd);
      if (cwd === ".." || cwd.startsWith("../"))
        return {
          started: false,
          exitCode: null,
          stdout: "",
          stderr: "command directory leaves job workspace",
        };
      return yield* exec
        .run(`command-${sequence++}`, {
          argv: [command, ...args],
          cwd,
          timeoutMs: options.timeoutMs,
          env: Object.fromEntries(
            Object.entries(options.env).filter((e): e is [string, string] => e[1] !== undefined),
          ),
          ...(options.stdin === undefined
            ? {}
            : { stdin: new TextEncoder().encode(options.stdin) }),
        })
        .pipe(
          Effect.map((r) => ({
            started: true,
            exitCode: r.exitCode,
            stdout: r.stdout,
            stderr: r.stderr,
          })),
          Effect.catchTags({
            ExecTimeout: () =>
              Effect.succeed({
                failure: "timeout" as const,
                started: true,
                exitCode: null,
                stdout: "",
                stderr: "ExecTimeout",
              }),
            ExecFailed: (e) =>
              Effect.succeed({ started: false, exitCode: null, stdout: "", stderr: e.reason }),
            SandboxProcessLost: () =>
              Effect.succeed({
                failure: "sandbox-lost" as const,
                started: true,
                exitCode: null,
                stdout: "",
                stderr: "SandboxProcessLost",
              }),
            OutputLimitExceeded: () =>
              Effect.succeed({
                failure: "output-limit" as const,
                started: true,
                exitCode: null,
                stdout: "",
                stderr: "OutputLimitExceeded",
              }),
          }),
        );
    }).pipe(lock.withPermits(1));
};
