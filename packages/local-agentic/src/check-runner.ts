// `fd-check`, the one command a trusted author's edit loop runs besides read-only git (FD-AGT-116). The loop's shell
// holds the operator's environment, so the command itself runs nothing: it asks `fd local` over a Unix socket, and
// `fd local` runs the check the request names through the workspace's check sandbox with the check environment of
// FD-IFC-114 (FD-IFC-118), then answers its output and exit code.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkName,
  type CommandResult,
  type WorkspaceFailed,
} from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Fiber } from "effect";

/** The client `fd-check` runs: it sends its arguments over the socket and prints the answer, exiting with its code. */
export const CHECK_RUNNER_CLIENT = `const net = require("node:net");
const [socket, ...args] = process.argv.slice(2);
let answer = "";
const c = net.connect(socket);
c.on("connect", () => c.write(JSON.stringify({ args }) + "\\n"));
c.on("data", (d) => (answer += d));
c.on("error", (e) => { process.stderr.write("fd-check: " + e.message + "\\n"); process.exit(1); });
c.on("end", () => {
  let r;
  try { r = JSON.parse(answer); } catch { process.stderr.write("fd-check: no answer\\n"); process.exit(1); }
  process.stdout.write(String(r.stdout || ""));
  process.stderr.write(String(r.stderr || ""), () => process.exit(typeof r.exitCode === "number" ? r.exitCode : 1));
});
`;

const shellWord = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** What one `fd-check` call runs: every check in order with no argument, the one a name selects, else a usage. */
export const selectChecks = (
  checks: readonly string[],
  args: readonly string[],
): { readonly commands: readonly string[] } | { readonly usage: string } => {
  if (args.length === 0) return { commands: checks };
  const named = args.length === 1 ? checks.find((c) => checkName(c) === args[0]) : undefined;
  return named !== undefined
    ? { commands: [named] }
    : { usage: `usage: fd-check [${checks.map(checkName).join(" | ")}]\n` };
};

/** One `fd-check` call's answer: each check's output under its command, the first failing one ending the call. */
const answer = (
  commands: readonly string[],
  run: (command: string) => Effect.Effect<CommandResult, WorkspaceFailed>,
) =>
  Effect.gen(function* () {
    let stdout = "";
    let stderr = "";
    for (const command of commands) {
      stdout += `$ ${command}\n`;
      const r = yield* run(command).pipe(
        Effect.catchTag("WorkspaceFailed", (e) => Effect.succeed({ unavailable: e.detail })),
      );
      if ("unavailable" in r)
        return { stdout, stderr: `${stderr}fd-check: ${r.unavailable}\n`, exitCode: 1 };
      stdout += r.stdout;
      stderr += r.stderr;
      if (r.exitCode !== 0) return { stdout, stderr, exitCode: r.exitCode ?? 1 };
    }
    return { stdout, stderr, exitCode: 0 };
  });

/**
 * Serves `fd-check` at `path` for as long as the scope lives: writes the command, which runs this machine's `node` on
 * the client beside it, and answers each call by running `checks` through `run`. A call in flight when the scope closes
 * is interrupted, which ends its check.
 */
export const checkRunner = (input: {
  readonly path: string;
  readonly execPath: string;
  readonly checks: readonly string[];
  readonly run: (command: string) => Effect.Effect<CommandResult, WorkspaceFailed>;
}) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const socketDir = await mkdtemp(join(tmpdir(), "fd-runner-"));
      const socket = join(socketDir, "s");
      const fibers = new Set<Fiber.Fiber<unknown, unknown>>();
      const serve = (conn: Socket) => {
        let request = "";
        conn.on("error", () => conn.destroy());
        conn.on("data", (d: Buffer) => {
          request += d.toString("utf8");
          if (!request.includes("\n")) return;
          conn.removeAllListeners("data");
          let args: readonly string[] = [];
          try {
            const parsed = JSON.parse(request.slice(0, request.indexOf("\n"))) as {
              args?: unknown;
            };
            if (Array.isArray(parsed.args)) args = parsed.args.map(String);
          } catch {
            args = ["?"];
          }
          const selected = selectChecks(input.checks, args);
          if ("usage" in selected) {
            conn.end(JSON.stringify({ stdout: "", stderr: selected.usage, exitCode: 2 }));
            return;
          }
          const fiber = Effect.runFork(
            Effect.tap(answer(selected.commands, input.run), (r) =>
              Effect.sync(() => conn.end(JSON.stringify(r))),
            ),
          );
          fibers.add(fiber);
          fiber.addObserver(() => {
            fibers.delete(fiber);
            if (!conn.writableEnded)
              conn.end(JSON.stringify({ stderr: "fd-check: interrupted\n", exitCode: 1 }));
          });
        });
      };
      const server: Server = createServer(serve);
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen(socket, () => done());
      });
      const client = join(dirname(input.path), "fd-check.cjs");
      await mkdir(dirname(input.path), { recursive: true });
      await writeFile(client, CHECK_RUNNER_CLIENT, { mode: 0o600 });
      await writeFile(
        input.path,
        `#!/bin/sh\nexec ${shellWord(input.execPath)} ${shellWord(client)} ${shellWord(socket)} "$@"\n`,
      );
      await chmod(input.path, 0o700);
      return { server, socketDir, fibers };
    }),
    ({ server, socketDir, fibers }) =>
      Effect.gen(function* () {
        for (const fiber of fibers) yield* Fiber.interrupt(fiber);
        yield* Effect.promise(
          () =>
            new Promise<void>((done) => {
              server.close(() => done());
            }),
        );
        yield* Effect.promise(() => rm(socketDir, { recursive: true, force: true }));
      }),
  );
