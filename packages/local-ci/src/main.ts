// `pnpm ci:local` and `fd-ci-local [<git ref>]`: run a repository's CI on this machine through a real execution. A
// control plane under `wrangler dev`, the key helper and the device executor start here; the device takes the lease,
// its runner child runs the `check` run with the commands of the repository's manifest, and the verdict printed is the
// control plane's execution record. The tool lives in the FlareDispatch checkout this file is in; the repository under
// test is any git work tree (./target.ts).
import { mkdirSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Option, Runtime, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { startAccessTeam } from "./access.ts";
import { makeClient, type ControlPlaneClient } from "./client.ts";
import { capture } from "./processes.ts";
import { buildDevicePrograms, startControlPlane, startDevice } from "./stack.ts";
import {
  captureRepository,
  manifestAt,
  MANIFEST_PATH,
  originOf,
  repositoryName,
  stepsFromManifest,
  TargetError,
  targetRoot,
  targetStart,
} from "./target.ts";
import { EXIT_NO_VERDICT, exitCodeOf, verdictLines } from "./verdict.ts";

const ISOLATION_NOTICE =
  "isolation: the device executor runs this check under mameko's host-process development runtime, on the device OS with no job sandbox (isolation:none). Only the development deployment admits it; a production profile rejects a class with isolation none.";

/** The tool's home: the FlareDispatch checkout that holds the control plane, `vendor/mameko` and `.tmp/`. */
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** How long the device has to take a lease before the command stops waiting. */
const LEASE_WAIT_MS = 120_000;
/** How often the command reads the execution record. */
const POLL_MS = 2_000;
const LOG_TAIL_LINES = 40;

/** The command's failure: a process exit code and no second report, since the program printed its own. */
class LocalCiExit extends Schema.TaggedError<LocalCiExit>()("LocalCiExit", {
  code: Schema.Number,
}) {
  get [Runtime.errorExitCode]() {
    return this.code;
  }
  get [Runtime.errorReported]() {
    return false;
  }
}

/** The commit `ref` names in the target; `file://` serves a commit no remote has, and a shallow fetch of it. */
const resolveCommit = (target: string, ref: string) =>
  capture("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
    cwd: target,
    env: process.env,
  }).pipe(Effect.map((sha) => sha.trim()));

/** Follows the coordinator's record until it is `done`. */
const awaitVerdict = (client: ControlPlaneClient, executionId: string) =>
  Effect.gen(function* () {
    const started = Date.now();
    let last = "";
    while (true) {
      const view = yield* client.execution(executionId);
      if (view.status !== last) {
        last = view.status;
        yield* Console.log(`execution ${executionId}: ${view.status}`);
      }
      if (view.status === "done") return view;
      if (view.status === "queued" && Date.now() - started > LEASE_WAIT_MS) {
        yield* Console.error(`no device took the lease within ${LEASE_WAIT_MS / 1000} s`);
        return yield* new LocalCiExit({ code: EXIT_NO_VERDICT });
      }
      yield* Effect.sleep(POLL_MS);
    }
  });

const logTail = (path: string) =>
  readFileSync(path, "utf8").split("\n").slice(-LOG_TAIL_LINES).join("\n");

interface Options {
  readonly ref: string;
  readonly repo: Option.Option<string>;
  readonly repository: Option.Option<string>;
}

const ciLocal = ({ ref, repo, repository: repositoryFlag }: Options) =>
  Effect.gen(function* () {
    yield* Console.log(ISOLATION_NOTICE);
    const target = yield* targetRoot(
      targetStart({ repo, initCwd: process.env["INIT_CWD"], cwd: process.cwd() }),
    );
    const repository = yield* repositoryName({
      flag: repositoryFlag,
      origin: yield* originOf(target),
    });
    const sha = yield* resolveCommit(target, ref).pipe(
      Effect.mapError(() => new TargetError({ detail: `${ref} names no commit in ${target}` })),
    );
    yield* Console.log(`repository: ${repository} (${target})`);
    yield* Console.log(`commit: ${sha} (${ref})`);
    const manifest = yield* manifestAt(target, sha);
    const steps = yield* stepsFromManifest(manifest);
    yield* Console.log(
      `steps from ${MANIFEST_PATH}: ${steps.map((step) => step.label).join(", ")}`,
    );
    yield* Console.log("building the device programs");
    const binaries = yield* buildDevicePrograms(repoRoot);
    const runtimeDir = resolve(repoRoot, ".tmp/local-ci", String(Date.now()));
    mkdirSync(runtimeDir, { recursive: true });
    const workspaceRoot = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "fd-local-ci-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    const team = yield* startAccessTeam;
    const { origin, planeId } = yield* startControlPlane({
      repoRoot,
      runtimeDir,
      team,
      devRepository: captureRepository(repository, sha, manifest ?? ""),
    });
    yield* Console.log(`control plane: ${origin}, plane ${planeId}, deployment development`);
    const client = makeClient(origin, team.jwt);
    const executorId = `local-ci-${hostname().split(".")[0]}`;
    const identity = yield* startDevice({
      repoRoot,
      binaries,
      client,
      origin,
      planeId,
      runtimeDir,
      workspaceRoot,
      executorId,
    });
    yield* Console.log(`enrolled ${executorId} with a ${identity.key_store} key`);
    const { execution_id: executionId, class: className } = yield* client.dispatchCheck({
      repository,
      sha,
      inputs: {
        repo: `file://${target.replace(/\/$/, "")}`,
        sha,
        ref,
        steps,
      },
    });
    yield* Console.log(`submitted check ${executionId}, class ${className}`);
    const view = yield* awaitVerdict(client, executionId);
    for (const line of verdictLines(view)) yield* Console.log(line);
    const code = exitCodeOf(view.verdict);
    if (code !== 0) {
      yield* Console.log(`device log tail:\n${logTail(join(runtimeDir, "device.log"))}`);
      return yield* new LocalCiExit({ code });
    }
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      CommandFailed: (e) => reportAndExit(`${e.command}: ${e.detail}`),
      TargetError: (e) => reportAndExit(e.detail),
      ControlPlaneError: (e) => reportAndExit(`${e.route}: ${e.detail}`),
      SchemaError: (e) => reportAndExit(e.message),
    }),
  );

const reportAndExit = (message: string) =>
  Console.error(`ci:local stopped: ${message}`).pipe(
    Effect.andThen(Effect.fail(new LocalCiExit({ code: EXIT_NO_VERDICT }))),
  );

const command = Command.make(
  "ci:local",
  {
    ref: Argument.String("ref").pipe(Argument.withDefault("HEAD")),
    repo: Flag.String("repo").pipe(
      Flag.withDescription(
        "the git work tree to test; default: the git top level of the directory the command was invoked from",
      ),
      Flag.optional,
    ),
    repository: Flag.String("repository").pipe(
      Flag.withDescription("<owner>/<name>; default: the origin remote when it is a GitHub URL"),
      Flag.optional,
    ),
  },
  (options) => ciLocal(options),
);

/** Runs the command against `process.argv`; `bin/fd-ci-local.mjs` and `pnpm ci:local` both call it. */
export const main = () =>
  Command.run(command, { version: "0.0.1" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
