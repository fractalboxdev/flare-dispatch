// The repository under test (specs/interfaces.md § `fd-ci-local`): which git work tree, what GitHub name it goes by
// and which commands its manifest's `check` entry carries. The tool's home, where the control plane and the device
// programs live, is a different directory and never enters here.
import { resolve } from "node:path";
import { CheckInput } from "@fractalboxdev/flare-dispatch-catalog";
import { MANIFEST_PATH, RepoManifest } from "@fractalboxdev/flare-dispatch-intake";
import { Effect, Option, Result, Schema } from "effect";
import { capture } from "./processes.ts";
import type { DevRepository } from "./stack.ts";

export { MANIFEST_PATH };

export type Step = (typeof CheckInput.Type)["steps"][number];

/** The command's inputs do not name a repository to test; the message says what to pass or add. */
export class TargetError extends Schema.TaggedError<TargetError>()("TargetError", {
  detail: Schema.String,
}) {}

/**
 * The directory that selects the target: `--repo`, else the directory the command was invoked from. A package manager
 * that runs the script from another directory reports that directory in `INIT_CWD`.
 */
export const targetStart = (input: {
  readonly repo: Option.Option<string>;
  readonly initCwd: string | undefined;
  readonly cwd: string;
}): string => {
  // A package manager runs the script from another directory and reports the invoking one in `INIT_CWD`.
  const invokedFrom = resolve(
    input.initCwd === undefined || input.initCwd === "" ? input.cwd : input.initCwd,
  );
  return Option.match(input.repo, {
    onSome: (path) => resolve(invokedFrom, path),
    onNone: () => invokedFrom,
  });
};

/** The git top level of `start`, which is the target work tree. */
export const targetRoot = (start: string) =>
  capture("git", ["rev-parse", "--show-toplevel"], { cwd: start, env: process.env }).pipe(
    Effect.map((out) => out.trim()),
    Effect.mapError(
      () =>
        new TargetError({ detail: `${start} is not inside a git work tree; pass --repo <path>` }),
    ),
  );

const GITHUB_REMOTE = [
  // https://github.com/<owner>/<name>(.git), with optional credentials and port.
  /^https?:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
  // ssh://git@github.com/<owner>/<name>(.git)
  /^ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
  // git@github.com:<owner>/<name>(.git)
  /^(?:[^@/]+@)?github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
] as const;

const NAME_PART = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** `<owner>/<name>` of a GitHub remote URL in https or ssh form; none for any other host or shape. */
export const parseGithubRemote = (url: string): Option.Option<string> => {
  const text = url.trim();
  for (const pattern of GITHUB_REMOTE) {
    const match = pattern.exec(text);
    const owner = match?.[1];
    const name = match?.[2];
    if (owner !== undefined && name !== undefined && isRepositoryName(`${owner}/${name}`))
      return Option.some(`${owner}/${name}`);
  }
  return Option.none();
};

/** `--repository` is `<owner>/<name>`, as GitHub spells it. */
export const isRepositoryName = (text: string): boolean => {
  const [owner, name, ...rest] = text.split("/");
  const part = (value: string | undefined): value is string =>
    value !== undefined && NAME_PART.test(value) && !value.startsWith("..");
  return rest.length === 0 && part(owner) && part(name);
};

const NAME_HINT = "pass --repository <owner>/<name>";

/** The repository name: `--repository`, else the `origin` remote when it is a GitHub URL. */
export const repositoryName = (input: {
  readonly flag: Option.Option<string>;
  readonly origin: Option.Option<string>;
}): Effect.Effect<string, TargetError> =>
  Option.match(input.flag, {
    onSome: (name) =>
      isRepositoryName(name)
        ? Effect.succeed(name)
        : Effect.fail(new TargetError({ detail: `--repository ${name} is not <owner>/<name>` })),
    onNone: () =>
      Option.match(input.origin, {
        onSome: (url) =>
          Option.match(parseGithubRemote(url), {
            onSome: Effect.succeed,
            onNone: () =>
              Effect.fail(
                new TargetError({
                  detail: `the origin remote ${url.replace(/\/\/[^@/]+@/, "//")} is not a GitHub URL; ${NAME_HINT}`,
                }),
              ),
          }),
        onNone: () =>
          Effect.fail(
            new TargetError({ detail: `the repository has no origin remote; ${NAME_HINT}` }),
          ),
      }),
  });

/** The `origin` remote's URL, or none where the work tree has no such remote. */
export const originOf = (root: string) =>
  capture("git", ["remote", "get-url", "origin"], { cwd: root, env: process.env }).pipe(
    Effect.map((out) => Option.some(out.trim())),
    Effect.catchTag("CommandFailed", () => Effect.succeed(Option.none<string>())),
  );

const EXAMPLE_ENTRY = `{
  "recipe": "check",
  "triggers": ["dispatch"],
  "params": {
    "steps": [
      { "label": "install", "command": "npm ci", "timeoutSec": 900 },
      { "label": "test", "command": "npm test", "timeoutSec": 1800 }
    ]
  }
}`;

const addEntryHint = `Add this entry to "runs" in ${MANIFEST_PATH}, with your own commands:\n${EXAMPLE_ENTRY}`;

const manifestFile = `{\n  "version": 1,\n  "runs": [\n${EXAMPLE_ENTRY.replace(/^/gm, "    ")}\n  ]\n}`;

const problem = (reason: string, hint: string) => new TargetError({ detail: `${reason}\n${hint}` });

/**
 * The commands of the `check` entry that lists the `dispatch` trigger, decoded by the schemas the control plane
 * decodes the manifest and the run's inputs with (FD-IFC-028). `text` is the manifest at the commit under test, or
 * null where the commit has none.
 */
export const stepsFromManifest = (
  text: string | null,
): Effect.Effect<readonly Step[], TargetError> =>
  Effect.gen(function* () {
    if (text === null)
      return yield* problem(`the commit has no ${MANIFEST_PATH}`, `Create it:\n${manifestFile}`);
    const json = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (e) => problem(`${MANIFEST_PATH} is not JSON: ${String(e)}`, addEntryHint),
    });
    const decoded = Schema.decodeUnknownResult(RepoManifest)(json);
    if (Result.isFailure(decoded))
      return yield* problem(
        `${MANIFEST_PATH} does not decode: ${decoded.failure.message}`,
        addEntryHint,
      );
    const checks = decoded.success.runs.filter((entry) => entry.recipe === "check");
    if (checks.length === 0)
      return yield* problem(`${MANIFEST_PATH} has no \`check\` entry`, addEntryHint);
    const entry = checks.find((candidate) => candidate.triggers.includes("dispatch"));
    if (entry === undefined)
      return yield* problem(
        `the \`check\` entry of ${MANIFEST_PATH} does not list the \`dispatch\` trigger`,
        `Add "dispatch" to its "triggers", as in:\n${EXAMPLE_ENTRY}`,
      );
    const params = Schema.decodeUnknownResult(Schema.Struct({ steps: CheckInput.fields.steps }))(
      entry.params,
    );
    if (Result.isFailure(params))
      return yield* problem(
        `the \`check\` entry's params.steps does not decode: ${params.failure.message}`,
        addEntryHint,
      );
    return params.success.steps;
  });

/** The manifest's text at `sha` in the target, or null where the commit has no manifest. */
export const manifestAt = (root: string, sha: string) =>
  capture("git", ["show", `${sha}:${MANIFEST_PATH}`], { cwd: root, env: process.env }).pipe(
    Effect.map((text): string | null => text),
    Effect.catchTag("CommandFailed", () => Effect.succeed<string | null>(null)),
  );

/**
 * The repository the development deployment reads in place of GitHub: the target, with the commit under test as its
 * default branch's head and the manifest's text at that commit. The device is this machine and runs the job as the
 * user who holds the target, so the run discloses nothing that user does not hold, and the capture is
 * `non-confidential` whatever the repository's visibility (FD-PROF-069); a production deployment reads no capture.
 */
export const captureRepository = (
  repository: string,
  sha: string,
  manifest: string,
): DevRepository => ({
  repository,
  installation: 1,
  default_branch: "main",
  head: sha,
  files: { [MANIFEST_PATH]: Buffer.from(manifest).toString("base64") },
  local: true,
  confidentiality: "non-confidential",
});
