// A trusted author's `issue-pr` checks on macOS run in a Linux container through the `docker` CLI, which Docker Desktop
// and OrbStack both serve (FD-IFC-118). `sandbox-exec` cannot hold a check on macOS: a process reads the environment
// of any other process its user owns through `sysctl(KERN_PROCARGS2)`, which no profile filters. Apple's `container`
// is not used: its `--internal` network is host-only, so the host's listeners answer it, and it sets no
// `no-new-privileges`.
//
// One check run is an internal network with no route out, a volume for the checks' HOME, and a proxy container on that
// network and on an egress network, which tunnels to the package registries alone. Each check is a container on the
// internal network that mounts the worktree read-write, its `.git` read-only and the HOME volume, and nothing else of
// this machine; it is removed when the check ends, so nothing it started outlives it.
import { Effect } from "effect";
import { processDetail, type LocalProcess, type ProcessResult } from "./process.ts";
import {
  proxyEnv,
  refusedNote,
  refusedTargets,
  REGISTRY_PROXY,
  SandboxUnavailable,
} from "./sandbox.ts";

/**
 * The image a check runs in unless the operator names another: the official Node 24 image on Debian bookworm, with git
 * and Corepack, pinned by digest. Node 24 sends its own `fetch`, Corepack's downloads included, through the proxy with
 * no warning on every process, which Node 22 prints.
 */
export const DEFAULT_CHECK_IMAGE =
  "node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f";

/** The user every container of a check run runs as: the official Node images' `node`, whose home holds the HOME volume. */
const CHECK_USER = "1000:1000";
const CHECK_HOME = "/home/node";
const PROXY_PORT = 3128;

/** The confinement every container of a check run starts with: no capability, no privilege gain, a read-only root. */
export const HARDENING = [
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--read-only",
  "--user",
  CHECK_USER,
] as const;

/** The names of one check run's resources. */
export interface CheckRunNames {
  /** The internal network the checks run on, with no route out of it. */
  readonly network: string;
  /** The network the proxy reaches the registries through. */
  readonly egress: string;
  /** The volume that holds the checks' HOME: the package store and Corepack's downloads. */
  readonly home: string;
  readonly proxy: string;
  /** The prefix of each check container's name. */
  readonly check: string;
}

export const checkRunNames = (id: string): CheckRunNames => ({
  network: `fd-check-${id}`,
  egress: `fd-check-${id}-egress`,
  home: `fd-check-${id}-home`,
  proxy: `fd-check-${id}-proxy`,
  check: `fd-check-${id}-run-`,
});

/** The variables of the check environment that name a path of this machine, which no container receives. */
const HOST_PATHS = ["PATH", "HOME", "TMPDIR", "NODE_EXTRA_CA_CERTS", "COREPACK_HOME"] as const;

/**
 * A check container's environment: the check environment of FD-IFC-114 without a variable that names a path of this
 * machine, with HOME at the volume, `PATH` leading with the Corepack shims the check installs there, pnpm's store in
 * HOME, named for pnpm before and after version 11, since a store beside the worktree would land in it, and every proxy
 * variable naming the run's proxy.
 */
export const containerEnv = (checkEnv: NodeJS.ProcessEnv, proxy: string): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = { ...checkEnv };
  for (const key of HOST_PATHS) delete out[key];
  return {
    ...out,
    HOME: CHECK_HOME,
    TMPDIR: "/tmp",
    PATH: `${CHECK_HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    npm_config_store_dir: `${CHECK_HOME}/pnpm-store`,
    pnpm_config_store_dir: `${CHECK_HOME}/pnpm-store`,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    ...proxyEnv(`http://${proxy}:${PROXY_PORT}`, true),
  };
};

/** The check's own script: Corepack's shims into HOME, since the root is read-only, then the check under `sh -c`. */
const ENTRY =
  'mkdir -p "$HOME/.local/bin" && corepack enable --install-directory "$HOME/.local/bin" >/dev/null 2>&1; exec sh -c "$1"';

/** A bind mount whose source holds a comma or a newline, which `--mount` cannot carry; null for such a path. */
const bind = (source: string, target: string, readonly = false) =>
  /[,\n]/.test(source) || /[,\n]/.test(target)
    ? null
    : `type=bind,source=${source},target=${target}${readonly ? ",readonly" : ""}`;

/**
 * The `docker run` arguments of one check: removed when it ends, on the run's internal network, with an init process
 * that reaps the check's children, every confinement of `HARDENING`, a private `/tmp` and a process limit; the HOME
 * volume, the worktree read-write and its `.git` read-only are its only mounts. Null where the worktree's path cannot be
 * mounted.
 */
export const checkContainerArgs = (input: {
  readonly name: string;
  readonly names: CheckRunNames;
  readonly image: string;
  readonly worktree: string;
  readonly env: NodeJS.ProcessEnv;
  readonly command: string;
}): readonly string[] | null => {
  const worktree = bind(input.worktree, input.worktree);
  const dotGit = bind(`${input.worktree}/.git`, `${input.worktree}/.git`, true);
  if (worktree === null || dotGit === null) return null;
  return [
    "run",
    "--rm",
    "--name",
    input.name,
    "--network",
    input.names.network,
    "--init",
    ...HARDENING,
    "--tmpfs",
    "/tmp:rw,exec,nosuid,nodev",
    "--pids-limit",
    "4096",
    "--mount",
    `type=volume,source=${input.names.home},target=${CHECK_HOME}`,
    "--mount",
    worktree,
    "--mount",
    dotGit,
    "--workdir",
    input.worktree,
    ...Object.entries(input.env).flatMap(([k, v]) => (v === undefined ? [] : ["-e", `${k}=${v}`])),
    input.image,
    "sh",
    "-c",
    ENTRY,
    "fd-check",
    input.command,
  ];
};

/** One `docker` command: its arguments and timeout. */
export type Docker = (args: readonly string[], timeoutMs: number) => Effect.Effect<ProcessResult>;

/** The `docker` CLI with `env`, its group of processes ended when it exits. */
export const dockerCli =
  (processes: LocalProcess["Service"], env: NodeJS.ProcessEnv): Docker =>
  (args, timeoutMs) =>
    processes.run("docker", args, { cwd: "/", timeoutMs, env, reapGroup: true });

const must = (docker: Docker, args: readonly string[], timeoutMs = 120_000) =>
  Effect.flatMap(docker(args, timeoutMs), (r) =>
    r.exitCode === 0
      ? Effect.succeed(r.stdout)
      : Effect.fail(
          new SandboxUnavailable({
            detail: `docker ${args.slice(0, 2).join(" ")} ${r.started ? `exited ${r.exitCode ?? "on a signal"}` : "did not start"}: ${processDetail(r)}`,
          }),
        ),
  );

/** Whether `docker` reaches an engine, so a missing runtime fails the run before any check, naming it. */
export const probeDocker = (docker: Docker) =>
  Effect.gen(function* () {
    const r = yield* docker(["version", "--format", "{{.Server.Version}}"], 60_000);
    if (!r.started)
      return yield* new SandboxUnavailable({
        detail: `docker is not available: ${processDetail(r)}`,
      });
    if (r.exitCode !== 0)
      return yield* new SandboxUnavailable({
        detail: `docker cannot reach a container engine: ${processDetail(r)}`,
      });
  });

/**
 * Starts one check run: the image, pulled where this machine lacks it, the internal and egress networks, the HOME
 * volume, and the proxy container on both networks, allowing `registries`; succeeds once the proxy listens.
 */
export const startCheckRun = (
  docker: Docker,
  names: CheckRunNames,
  image: string,
  registries: readonly string[],
) =>
  Effect.gen(function* () {
    const present = yield* docker(["image", "inspect", "--format", "{{.Id}}", image], 60_000);
    if (present.exitCode !== 0) yield* must(docker, ["pull", "--quiet", image], 1_800_000);
    yield* must(docker, ["network", "create", "--internal", names.network]);
    yield* must(docker, ["network", "create", names.egress]);
    yield* must(docker, ["volume", "create", names.home]);
    yield* must(docker, [
      "run",
      "--detach",
      "--name",
      names.proxy,
      "--network",
      names.egress,
      ...HARDENING,
      image,
      "node",
      "-e",
      REGISTRY_PROXY,
      String(PROXY_PORT),
      ...registries,
    ]);
    yield* must(docker, ["network", "connect", names.network, names.proxy]);
    const deadline = Date.now() + 30_000;
    while (!(yield* proxyLog(docker, names)).includes("listening\n")) {
      if (Date.now() > deadline)
        return yield* new SandboxUnavailable({
          detail: "the registry proxy did not start listening",
        });
      yield* Effect.sleep("200 millis");
    }
  });

const proxyLog = (docker: Docker, names: CheckRunNames) =>
  Effect.map(docker(["logs", names.proxy], 60_000), (r) => r.stdout);

/** Removes every resource of one check run, each check container included; a resource already gone is no error. */
export const stopCheckRun = (docker: Docker, names: CheckRunNames) =>
  Effect.gen(function* () {
    const left = yield* docker(
      ["ps", "--all", "--quiet", "--filter", `name=^${names.check}`],
      60_000,
    );
    const containers = left.stdout.split("\n").filter((l) => l.trim() !== "");
    yield* docker(["rm", "--force", names.proxy, ...containers], 120_000);
    yield* docker(["network", "rm", names.network, names.egress], 120_000);
    yield* docker(["volume", "rm", "--force", names.home], 120_000);
  });

/**
 * Runs one check in its own container on the run `names`, removing the container when the check ends, times out or is
 * interrupted. The check's stderr ends with the targets the proxy refused during it. A `docker run` that fails before
 * the check starts, exit 125, is the sandbox's failure, never the check's.
 */
export const runCheckContainer = (
  docker: Docker,
  input: {
    readonly names: CheckRunNames;
    readonly name: string;
    readonly image: string;
    readonly worktree: string;
    readonly env: NodeJS.ProcessEnv;
    readonly command: string;
    readonly timeoutMs: number;
    readonly registries: readonly string[];
  },
) =>
  Effect.gen(function* () {
    const args = checkContainerArgs(input);
    if (args === null)
      return yield* new SandboxUnavailable({
        detail: `the worktree ${input.worktree} has a path docker cannot mount`,
      });
    const before = refusedTargets(yield* proxyLog(docker, input.names)).length;
    const r = yield* Effect.acquireUseRelease(
      Effect.void,
      () => docker(args, input.timeoutMs),
      () => docker(["rm", "--force", input.name], 120_000),
    );
    if (!r.started || r.exitCode === 125)
      return yield* new SandboxUnavailable({
        detail: `docker run ${r.started ? "exited 125" : "did not start"}: ${processDetail(r)}`,
      });
    const refused = refusedTargets(yield* proxyLog(docker, input.names)).slice(before);
    return {
      exitCode: r.exitCode,
      stdout: r.stdout,
      stderr: `${r.stderr}${refusedNote(refused, input.registries)}`,
    };
  });
