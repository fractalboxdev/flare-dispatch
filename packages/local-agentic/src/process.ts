// The processes local mode starts: `git`, `gh`, `wt`, `claude`, `contextful` and the repository's checks. One service,
// so every Layer that starts a process is tested over a fake.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";

/** What a finished process answers. `started` is false when the executable could not start. */
export interface ProcessResult {
  readonly started: boolean;
  /** Null when the process could not start, or a signal such as the timeout's ended it. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProcessOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly stdin?: string;
  /** The environment; the local process's own when absent. */
  readonly env?: NodeJS.ProcessEnv;
  /** On POSIX, ends the command's process group once the command exits too, so nothing it started outlives it. */
  readonly reapGroup?: boolean;
}

export class LocalProcess extends Context.Service<
  LocalProcess,
  {
    readonly run: (
      command: string,
      args: readonly string[],
      options: ProcessOptions,
    ) => Effect.Effect<ProcessResult>;
  }
>()("@fractalboxdev/flare-dispatch-local-agentic/LocalProcess") {}

/** Output past 16 MiB per stream is dropped. */
const OUTPUT_CAP = 16 * 1024 * 1024;

/**
 * `LocalProcess` terminates the command's process group on POSIX and its process tree on Windows on a timeout or an
 * interruption, and after the command exits where `reapGroup` asks for it.
 */
export const LocalProcessLive = Layer.succeed(LocalProcess, {
  run: (command, args, options) =>
    Effect.callback<ProcessResult>((resume) => {
      let stdout = "";
      let stderr = "";
      let finished = false;
      let closed!: () => void;
      const completion = new Promise<void>((resolve) => {
        closed = resolve;
      });
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(command, [...args], {
          cwd: options.cwd,
          env: options.env ?? process.env,
          detached: process.platform !== "win32",
        });
      } catch (e) {
        // A spawn that throws, such as an argument list past the system's limit (`E2BIG`), started nothing.
        resume(Effect.succeed({ started: false, exitCode: null, stdout, stderr: String(e) }));
        return;
      }
      const terminate = (force = false) => {
        if ((finished && !force) || child.pid === undefined) return;
        if (process.platform === "win32") {
          const killer = spawn(
            join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "taskkill.exe"),
            ["/PID", String(child.pid), "/T", "/F"],
            { stdio: "ignore", windowsHide: true },
          );
          killer.on("error", () => child.kill("SIGKILL"));
        } else {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
          }
        }
      };
      const timer = setTimeout(() => terminate(), options.timeoutMs);
      child.stdout.on("data", (c: Buffer) => {
        if (stdout.length < OUTPUT_CAP) stdout += c.toString("utf8");
      });
      child.stderr.on("data", (c: Buffer) => {
        if (stderr.length < OUTPUT_CAP) stderr += c.toString("utf8");
      });
      child.on("error", (e) => {
        finished = true;
        closed();
        clearTimeout(timer);
        resume(Effect.succeed({ started: false, exitCode: null, stdout, stderr: e.message }));
      });
      child.on("close", (code) => {
        finished = true;
        closed();
        clearTimeout(timer);
        // The group outlives its leader while a member lives; on Windows the exited PID may already name another tree.
        if (options.reapGroup === true && process.platform !== "win32") terminate(true);
        resume(Effect.succeed({ started: true, exitCode: code, stdout, stderr }));
      });
      child.stdin.on("error", () => {});
      if (options.stdin !== undefined) child.stdin.end(options.stdin);
      else child.stdin.end();
      return Effect.promise(async () => {
        clearTimeout(timer);
        if (!finished) {
          terminate();
          await completion;
        }
      });
    }),
});

/** The first lines of a process's stderr, or its stdout when stderr is empty, for a failure's detail. */
export const processDetail = (r: ProcessResult, max = 300) =>
  (r.stderr.trim() === "" ? r.stdout : r.stderr).trim().slice(0, max);
