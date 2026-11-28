// The processes local mode starts: `git`, `gh`, `wt`, `claude`, `contextful` and the repository's checks. One service,
// so every Layer that starts a process is tested over a fake.
import { spawn } from "node:child_process";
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

/** `LocalProcess` over `child_process.spawn`, with the timeout's `SIGKILL` and a kill on interruption. */
export const LocalProcessLive = Layer.succeed(LocalProcess, {
  run: (command, args, options) =>
    Effect.callback<ProcessResult>((resume) => {
      let stdout = "";
      let stderr = "";
      const child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
      child.stdout.on("data", (c: Buffer) => {
        if (stdout.length < OUTPUT_CAP) stdout += c.toString("utf8");
      });
      child.stderr.on("data", (c: Buffer) => {
        if (stderr.length < OUTPUT_CAP) stderr += c.toString("utf8");
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        resume(Effect.succeed({ started: false, exitCode: null, stdout, stderr: e.message }));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resume(Effect.succeed({ started: true, exitCode: code, stdout, stderr }));
      });
      child.stdin.on("error", () => {});
      if (options.stdin !== undefined) child.stdin.end(options.stdin);
      else child.stdin.end();
      return Effect.sync(() => {
        clearTimeout(timer);
        child.kill("SIGKILL");
      });
    }),
});

/** The first lines of a process's stderr, or its stdout when stderr is empty, for a failure's detail. */
export const processDetail = (r: ProcessResult, max = 300) =>
  (r.stderr.trim() === "" ? r.stdout : r.stderr).trim().slice(0, max);
