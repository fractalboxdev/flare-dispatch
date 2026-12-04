// Cloud commands use the device executor's job-user launcher, including git, scanners and the edit loop.
import { lchown, lstat, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  workspaceFiles,
  type ProcessRun,
  type ProcessResult,
} from "@fractalboxdev/flare-dispatch-agentic/executor";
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
  if (stat.uid === 1001 && stat.gid === 1001) return;
  if (stat.isFile() && stat.nlink !== 1) throw new Error("workspace file has multiple links");
  await lchown(path, 1001, 1001);
};

/** Exec returns output tails; the job-user wrapper retains the complete bounded streams in workspace files. */
const CAPTURE = `
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { constants } = require('node:os');
const { command, args, dir } = JSON.parse(process.argv[1]);
const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
const out = fs.openSync(path.join(dir, 'stdout'), flags, 0o600);
const err = fs.openSync(path.join(dir, 'stderr'), flags, 0o600);
let size = 0;
const capture = (bytes, file, stream) => {
  size += bytes.length;
  if (size <= 64 * 1024 * 1024) fs.writeFileSync(file, bytes);
  return stream.write(bytes);
};
const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'] });
for (const [input, file, output] of [[child.stdout, out, process.stdout], [child.stderr, err, process.stderr]]) {
  input.on('data', bytes => { if (!capture(bytes, file, output)) input.pause(); });
  output.on('drain', () => input.resume());
}
let started = true;
let cleanup;
// The launcher confines this wrapper and every descendant to a process group led by this wrapper. Kill its peers
// when the command exits, so background pipe holders cannot delay the result until the timeout.
const peers = () => process.platform === 'linux'
  ? fs.readdirSync('/proc').filter(name => /^\\d+$/.test(name)).flatMap(name => {
      try {
        const stat = fs.readFileSync('/proc/' + name + '/stat', 'utf8');
        return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) === process.pid ? [Number(name)] : [];
      } catch { return []; }
    })
  : execFileSync('/bin/ps', ['-axo', 'pid=,pgid='], { encoding: 'utf8' }).trim().split('\\n').flatMap(line => {
      const [pid, group] = line.trim().split(/\\s+/).map(Number);
      return group === process.pid ? [pid] : [];
    });
const killPeers = () => {
  for (const pid of peers()) if (pid !== process.pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
};
child.on('error', e => { started = false; capture(Buffer.from(e.message), err, process.stderr); });
child.on('exit', () => { killPeers(); cleanup = setInterval(killPeers, 20); });
child.on('close', (exitCode, signal) => {
  clearInterval(cleanup);
  fs.closeSync(out);
  fs.closeSync(err);
  const code = started ? exitCode ?? 128 + (constants.signals[signal] ?? 0) : null;
  fs.writeFileSync(path.join(dir, 'status'), JSON.stringify({ started, exitCode: code }), { flag: 'wx', mode: 0o600 });
});
`;

const failure = (detail: string): ProcessResult => ({
  started: false,
  exitCode: null,
  stdout: "",
  stderr: detail,
});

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
  const files = workspaceFiles(root);
  return (command, args, options) =>
    Effect.gen(function* () {
      const cwd = relative(root, options.cwd);
      if (cwd === ".." || cwd.startsWith("../"))
        return {
          started: false,
          exitCode: null,
          stdout: "",
          stderr: "command directory leaves job workspace",
        };
      const capture = yield* Effect.tryPromise({
        try: () => files.temporary(".fd-command-"),
        catch: String,
      });
      const streams = async () => {
        const [stdout, stderr] = await Promise.all([
          files.read(join(capture, "stdout"), 64 * 1024 * 1024),
          files.read(join(capture, "stderr"), 64 * 1024 * 1024),
        ]);
        if (stdout.length + stderr.length > 64 * 1024 * 1024)
          throw new Error("captured output exceeds limit");
        return { stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") };
      };
      const interrupted = (failure: "timeout" | "sandbox-lost") =>
        Effect.promise(async (): Promise<ProcessResult> => ({
          failure,
          started: true,
          exitCode: null,
          ...(await streams().catch(() => ({ stdout: "", stderr: "" }))),
        }));
      return yield* Effect.gen(function* () {
        yield* Effect.tryPromise({ try: () => files.checkDirectory(options.cwd), catch: String });
        if (process.env["FD_JOB_USER"] === "1")
          yield* Effect.tryPromise({ try: () => ownFiles(root), catch: String });
        return yield* exec
          .run(`command-${sequence++}`, {
            argv: [
              process.execPath,
              "-e",
              CAPTURE,
              JSON.stringify({ command, args, dir: capture }),
            ],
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
            Effect.flatMap((receipt) =>
              receipt.exitCode !== 0
                ? Effect.succeed(
                    failure(`capture helper exited ${receipt.exitCode}: ${receipt.stderr}`),
                  )
                : Effect.tryPromise({
                    try: async (): Promise<ProcessResult> => {
                      const [output, status] = await Promise.all([
                        streams(),
                        files.read(join(capture, "status"), 1024),
                      ]);
                      const parsed = Schema.decodeUnknownSync(
                        Schema.Struct({
                          started: Schema.Boolean,
                          exitCode: Schema.NullOr(Schema.Int),
                        }),
                      )(JSON.parse(status.toString("utf8")));
                      return { ...parsed, ...output };
                    },
                    catch: (e) => `${String(e)}: ${receipt.stderr}`,
                  }),
            ),
            Effect.catchTags({
              ExecTimeout: () => interrupted("timeout"),
              ExecFailed: (e) =>
                Effect.succeed({ started: false, exitCode: null, stdout: "", stderr: e.reason }),
              SandboxProcessLost: () => interrupted("sandbox-lost"),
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
      }).pipe(Effect.ensuring(Effect.promise(() => files.remove(capture).catch(() => {}))));
    }).pipe(
      Effect.catch((detail) => Effect.succeed(failure(detail))),
      lock.withPermits(1),
    );
};
