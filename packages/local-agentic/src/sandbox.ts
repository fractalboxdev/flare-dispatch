// The sandbox a trusted author's `issue-pr` checks run in on this machine (FD-IFC-118): a Linux container on macOS
// (check-container.ts), bubblewrap on Linux (this file). Either way a check sees no other process of the operator's,
// writes only the worktree, its own HOME, which holds its package store, and its own temporary directory, never the
// worktree's `.git`, and reaches the network only through a proxy that opens a tunnel to the package registries alone.
import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { Effect, Schema } from "effect";
import { processDetail, type LocalProcess } from "./process.ts";

/** The sandbox a check runs in on this platform; null where `fd local` has none. */
export type SandboxKind = "docker" | "bwrap";

export const sandboxKind = (platform: NodeJS.Platform): SandboxKind | null =>
  platform === "darwin" ? "docker" : platform === "linux" ? "bwrap" : null;

/** A check sandbox that cannot start on this machine: the tool is missing, or it refuses to start. */
export class SandboxUnavailable extends Schema.TaggedError<SandboxUnavailable>()(
  "SandboxUnavailable",
  { detail: Schema.String },
) {}

/** The paths one Linux check's sandbox mounts. */
export interface SandboxPolicy {
  /** Read and write: the worktree, the check's HOME, its temporary directory and the registry proxy's socket. */
  readonly writable: readonly string[];
  /** Read only under a writable path: the worktree's `.git`, which names the git directory `fd local`'s own git uses. */
  readonly protected: readonly string[];
  /** Read only: the system and toolchain directories, the repository's git directories and single files. */
  readonly readable: readonly string[];
  /** Covered by an empty directory under a readable path: the data, not tools, a package manager's prefix holds. */
  readonly hidden: readonly string[];
}

/** The Linux directories and files every check reads: the system, its libraries, and the name and CA configuration. */
const LINUX_SYSTEM = [
  "/bin",
  "/sbin",
  "/usr",
  "/lib",
  "/lib32",
  "/lib64",
  "/nix/store",
  "/etc/alternatives",
  "/etc/ca-certificates",
  "/etc/group",
  "/etc/hosts",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/pki",
  "/etc/ssl",
] as const;

/** Data directories under a readable prefix: databases and logs a package manager keeps beside its tools. */
const HIDDEN = ["/usr/local/var"] as const;

/** The commands whose install prefix a check reads, wherever `PATH` finds them. */
const TOOLCHAIN_COMMANDS = ["node", "npm", "npx", "pnpm", "corepack", "yarn", "git"] as const;

const real = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Whether `path` is `other` or one of its ancestors. */
const covers = (path: string, other: string) =>
  path === other || other.startsWith(path.endsWith(sep) ? path : `${path}${sep}`);

/** The first executable named `command` along `PATH`, as `PATH` names it. */
const onPath = (command: string, path: string | undefined) => {
  for (const entry of (path ?? "").split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const candidate = join(entry, command);
    if (executable(candidate)) return candidate;
  }
  return null;
};

/**
 * The toolchain a check reads: each absolute `PATH` directory, and the install prefix of each toolchain command `PATH`
 * finds and of the running `node`, where the prefix is the directory above a `bin` that holds the command, else the
 * command's directory. A directory that is, or holds, a path in `avoid` is left out, so no `PATH` entry such as the
 * operator's home directory opens it.
 */
export const toolchainPaths = (
  path: string | undefined,
  execPath: string,
  avoid: readonly string[],
): readonly string[] => {
  const out = new Set<string>();
  const add = (dir: string | null) => {
    const resolved = dir === null ? null : real(dir);
    if (dir === null || resolved === null) return;
    if (!avoid.some((a) => covers(dir, a) || covers(resolved, a))) out.add(resolve(dir));
  };
  for (const entry of (path ?? "").split(delimiter)) if (isAbsolute(entry)) add(entry);
  for (const found of [...TOOLCHAIN_COMMANDS.map((c) => onPath(c, path)), execPath]) {
    const resolved = found === null ? null : real(found);
    if (resolved === null) continue;
    const bin = dirname(resolved);
    add(basename(bin) === "bin" ? dirname(bin) : bin);
  }
  return [...out];
};

export interface SandboxPolicyInput {
  readonly worktree: string;
  /** The check's HOME, a directory under the execution's. */
  readonly home: string;
  /** The check's temporary directory, its own for the one check. */
  readonly tmp: string;
  /** The worktree's git directory and the repository's common one, from `git rev-parse`. */
  readonly gitDirs: readonly string[];
  /** The operator's environment: its `PATH`, `HOME` and `NODE_EXTRA_CA_CERTS` decide what else the check reads. */
  readonly env: NodeJS.ProcessEnv;
  readonly execPath: string;
  /** The directory of the registry proxy's socket. */
  readonly proxyDir: string;
}

/**
 * The paths one Linux check's sandbox mounts, each both as named and as its real path, so a symbolic link such as
 * `/bin` resolves inside the sandbox. A path that does not exist is left out.
 */
export const sandboxPolicy = (input: SandboxPolicyInput): SandboxPolicy => {
  const present = (paths: readonly (string | null | undefined)[]) => [
    ...new Set(
      paths.flatMap((p) => {
        const resolved = p === null || p === undefined ? null : real(p);
        return resolved === null ? [] : [resolve(p as string), resolved];
      }),
    ),
  ];
  const writable = present([input.worktree, input.home, input.tmp, input.proxyDir]);
  const operatorHome = input.env["HOME"] === undefined ? null : real(input.env["HOME"]);
  const avoid = [...writable, ...(operatorHome === null ? [] : [operatorHome])];
  const caFile = input.env["NODE_EXTRA_CA_CERTS"];
  return {
    writable,
    protected: present([join(input.worktree, ".git")]),
    readable: present([
      ...LINUX_SYSTEM,
      ...toolchainPaths(input.env["PATH"], input.execPath, avoid),
      ...input.gitDirs,
      caFile !== undefined && isAbsolute(caFile) ? caFile : null,
    ]),
    hidden: present([...HIDDEN]),
  };
};

/**
 * The `bwrap` options of one check: every namespace its own, so the check sees no process but its own and no
 * `/proc/<pid>/environ` of the operator's, and its loopback is its own; the sandbox dies with `fd local`; a fresh
 * `/proc`, `/dev` and `/tmp`; `readable` and `protected` bound read-only, `writable` read-write, `hidden` covered by an
 * empty directory, and every other path of the sandbox's root read-only; and the worktree as the working directory.
 */
export const bubblewrapArgs = (policy: SandboxPolicy, cwd: string): readonly string[] => [
  "--die-with-parent",
  "--new-session",
  "--unshare-all",
  "--proc",
  "/proc",
  "--dev",
  "/dev",
  "--tmpfs",
  "/tmp",
  ...policy.readable.flatMap((p) => ["--ro-bind", p, p]),
  ...policy.hidden.flatMap((p) => ["--tmpfs", p]),
  ...policy.writable.flatMap((p) => ["--bind", p, p]),
  ...policy.protected.flatMap((p) => ["--ro-bind", p, p]),
  "--remount-ro",
  "/",
  "--chdir",
  cwd,
];

/** The loopback port a Linux check reaches the registry proxy on, inside its own network namespace. */
export const BWRAP_PROXY_PORT = 3128;

/**
 * Runs inside a Linux check's sandbox ahead of the check: listens on loopback at the port its second argument names and
 * forwards each connection to the registry proxy's socket, its first argument, then runs the rest of its arguments as
 * the check and exits with the check's code.
 */
export const BWRAP_FORWARDER = `const net = require("node:net");
const { spawn } = require("node:child_process");
const [socket, port, command, ...args] = process.argv.slice(1);
const server = net.createServer((c) => {
  const u = net.connect(socket);
  c.on("error", () => u.destroy());
  u.on("error", () => c.destroy());
  c.pipe(u).pipe(c);
});
server.listen(Number(port), "127.0.0.1", () => {
  const child = spawn(command, args, { stdio: "inherit" });
  child.on("error", (e) => { process.stderr.write(String(e) + "\\n"); process.exit(127); });
  child.on("exit", (code) => process.exit(code ?? 1));
});`;

/** The command line that runs `command` under `sh -c` in a Linux check's sandbox. */
export const bubblewrapCommand = (
  policy: SandboxPolicy,
  cwd: string,
  command: string,
  proxySocket: string,
  execPath: string,
): readonly [string, ...string[]] => [
  "bwrap",
  ...bubblewrapArgs(policy, cwd),
  "--",
  execPath,
  "-e",
  BWRAP_FORWARDER,
  proxySocket,
  String(BWRAP_PROXY_PORT),
  "sh",
  "-c",
  command,
];

/** Hosts a check never sends through the proxy. */
const LOOPBACK = "localhost,127.0.0.1,::1";

/**
 * The variables that send a check's HTTP traffic through the proxy at `proxyUrl`, and with `nodeFetch` Node's own
 * `fetch` too, which Corepack downloads through; Node 22 prints a warning on every process that sets it, Node 24 none.
 */
export const proxyEnv = (proxyUrl: string, nodeFetch: boolean): NodeJS.ProcessEnv => ({
  HTTPS_PROXY: proxyUrl,
  HTTP_PROXY: proxyUrl,
  https_proxy: proxyUrl,
  http_proxy: proxyUrl,
  NO_PROXY: LOOPBACK,
  no_proxy: LOOPBACK,
  ...(nodeFetch ? { NODE_USE_ENV_PROXY: "1" } : {}),
});

/**
 * A Linux check's environment: the check environment of FD-IFC-114 with `TMPDIR` at the check's own temporary
 * directory, no `COREPACK_HOME`, so Corepack's downloads stay in the check's HOME, pnpm's store in that HOME, and every
 * proxy variable naming the registry proxy, Node's own `fetch` included where `nodeMajor` is 24 or later. The store is
 * named, for pnpm before and after version 11, because bubblewrap mounts the worktree and the HOME apart, and pnpm,
 * which cannot hard-link across mounts, would otherwise put its store in the worktree.
 */
export const sandboxEnv = (
  env: NodeJS.ProcessEnv,
  tmp: string,
  proxyUrl: string,
  nodeMajor: number = Number(process.versions.node.split(".")[0]),
): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = { ...env };
  delete out["COREPACK_HOME"];
  return {
    ...out,
    ...(out["HOME"] === undefined
      ? {}
      : {
          npm_config_store_dir: join(out["HOME"], "pnpm-store"),
          pnpm_config_store_dir: join(out["HOME"], "pnpm-store"),
        }),
    TMPDIR: tmp,
    ...proxyEnv(proxyUrl, nodeMajor >= 24),
  };
};

/** The public npm registry, which every check may reach. */
export const NPM_REGISTRY = "registry.npmjs.org:443";

/**
 * The `host:port` of each package registry a check may reach: the npm registry and each HTTPS `registry` and
 * `@scope:registry` an `.npmrc` names, the repository's at the base commit, so no change on the branch adds one.
 */
export const registryHosts = (npmrc: string | null): readonly string[] => {
  const hosts = new Set([NPM_REGISTRY]);
  for (const line of (npmrc ?? "").split(/\r?\n/)) {
    const m = /^\s*(?:@[^:=\s]+:)?registry\s*=\s*(\S+)\s*$/.exec(line);
    if (m === null) continue;
    try {
      const url = new URL(m[1] as string);
      if (url.protocol === "https:")
        hosts.add(`${url.hostname.toLowerCase()}:${url.port || "443"}`);
    } catch {
      // Not a URL: no host to allow.
    }
  }
  return [...hosts].sort();
};

/**
 * The registry proxy, as the Node program both sandboxes run: an HTTP proxy that opens a `CONNECT` tunnel to a
 * `host:port` among its arguments after the first and answers 403 to any other `CONNECT` and to every plain request,
 * printing `refused <target>` for each. Its first argument is a TCP port, on which it listens on every interface of
 * its container, or a Unix socket path. It prints `listening` once it accepts connections.
 */
export const REGISTRY_PROXY = `const http = require("node:http");
const net = require("node:net");
const [listen, ...allowed] = process.argv.slice(1);
const hosts = new Set(allowed.map((h) => h.toLowerCase()));
const refuse = (target) => process.stdout.write("refused " + JSON.stringify(target) + "\\n");
const server = http.createServer((req, res) => {
  refuse(String(req.url || ""));
  res.writeHead(403).end();
});
server.on("connect", (req, client, head) => {
  client.on("error", () => client.destroy());
  const target = String(req.url || "");
  const m = /^([A-Za-z0-9.-]+):(\\d{1,5})$/.exec(target);
  if (m === null || !hosts.has(m[1].toLowerCase() + ":" + m[2])) {
    refuse(target);
    client.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
    return;
  }
  const upstream = net.connect(Number(m[2]), m[1], () => {
    client.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("close", () => upstream.destroy());
});
server.listen(/^\\d+$/.test(listen) ? { port: Number(listen), host: "0.0.0.0" } : { path: listen }, () =>
  process.stdout.write("listening\\n"),
);`;

/** The targets among a registry proxy's output lines that it refused, in order. */
export const refusedTargets = (output: string): readonly string[] =>
  output.split("\n").flatMap((line) => {
    if (!line.startsWith("refused ")) return [];
    try {
      return [String(JSON.parse(line.slice("refused ".length)))];
    } catch {
      return [];
    }
  });

/** The note a check's stderr ends with where the registry proxy refused a connection during it. */
export const refusedNote = (refused: readonly string[], registries: readonly string[]) =>
  refused.length === 0
    ? ""
    : `\nThe check sandbox refused a connection to ${refused.join(", ")}; a check reaches only ${registries.join(", ")}.`;

/** The registry proxy of one Linux check, running beside it as this machine's process. */
export interface RegistryProxy {
  readonly refused: () => readonly string[];
}

/**
 * Runs the registry proxy on this machine for one Linux check, listening on the Unix socket `socket`, until the scope
 * closes; fails where it does not start listening within 30 s.
 */
export const registryProxy = (allowed: readonly string[], socket: string, execPath: string) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly proxy: RegistryProxy; readonly stop: () => void },
      SandboxUnavailable
    >((resume) => {
      let output = "";
      let started = false;
      const child = spawn(execPath, ["-e", REGISTRY_PROXY, socket, ...allowed], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {},
      });
      const fail = (detail: string) => {
        if (started) return;
        started = true;
        child.kill("SIGKILL");
        resume(Effect.fail(new SandboxUnavailable({ detail: `registry proxy: ${detail}` })));
      };
      const timer = setTimeout(() => fail("it did not start listening"), 30_000);
      child.stdout.on("data", (c: Buffer) => {
        output += c.toString("utf8");
        if (!started && output.includes("listening\n")) {
          started = true;
          clearTimeout(timer);
          resume(
            Effect.succeed({
              proxy: { refused: () => refusedTargets(output) },
              stop: () => child.kill("SIGKILL"),
            }),
          );
        }
      });
      child.stderr.on("data", () => {});
      child.on("error", (e) => fail(e.message));
      child.on("exit", (code) => fail(`it exited ${code ?? "on a signal"}`));
    }),
    ({ stop }) => Effect.sync(stop),
  ).pipe(Effect.map(({ proxy }) => proxy));

/**
 * Starts bubblewrap once around `true`, so a missing tool, or one this machine does not let start, fails the run before
 * any check runs, naming the tool, never letting the check run unsandboxed.
 */
export const probeBubblewrap = (processes: LocalProcess["Service"], env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const r = yield* processes.run(
      "bwrap",
      ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "true"],
      { cwd: "/", timeoutMs: 60_000, env: env["PATH"] === undefined ? {} : { PATH: env["PATH"] } },
    );
    if (!r.started)
      return yield* new SandboxUnavailable({
        detail: `bwrap is not available: ${processDetail(r)}`,
      });
    if (r.exitCode !== 0)
      return yield* new SandboxUnavailable({
        detail: `bwrap cannot start a sandbox here: ${processDetail(r)}`,
      });
  });
