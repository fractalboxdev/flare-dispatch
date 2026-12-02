// The sandbox a trusted author's `issue-pr` checks run in on this machine (FD-IFC-118): `sandbox-exec` with a profile
// generated for each check on macOS, bubblewrap on Linux. A check reads the system and toolchain directories, the
// repository's git directories and what it writes; it writes the worktree, its own HOME, which holds its package store,
// and its own temporary directory; and it reaches the network only through a proxy `fd local` runs beside it, which
// opens a tunnel to the package registries alone.
import { accessSync, constants, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { Effect, Schema } from "effect";
import { processDetail, type LocalProcess } from "./process.ts";

/** The tool that sandboxes a check on this platform; null where `fd local` has none. */
export type SandboxKind = "sandbox-exec" | "bwrap";

export const sandboxKind = (platform: NodeJS.Platform): SandboxKind | null =>
  platform === "darwin" ? "sandbox-exec" : platform === "linux" ? "bwrap" : null;

/** macOS's `sandbox-exec`, by its absolute path, so no `PATH` entry stands in for it. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** A check sandbox that cannot start on this machine: the tool is missing, or it refuses to start. */
export class SandboxUnavailable extends Schema.TaggedError<SandboxUnavailable>()(
  "SandboxUnavailable",
  { detail: Schema.String },
) {}

/** The paths one check's sandbox opens, each a real path. */
export interface SandboxPolicy {
  /** Read and write: the worktree, the check's HOME and its temporary directory. */
  readonly writable: readonly string[];
  /** Read only under a writable path: the worktree's `.git`, which names the git directory `fd local`'s own git uses. */
  readonly protected: readonly string[];
  /** Read only: the system and toolchain directories, the repository's git directories and single files. */
  readonly readable: readonly string[];
  /** Neither read nor written under a readable path: the data, not tools, a package manager's prefix holds. */
  readonly hidden: readonly string[];
}

/** The macOS directories and files every check reads: the system, its shell selection, and the developer tools. */
const DARWIN_SYSTEM = [
  "/bin",
  "/sbin",
  "/usr",
  "/System",
  "/Library/Apple",
  "/Library/Developer/CommandLineTools",
  "/Library/Preferences/com.apple.dt.Xcode.plist",
  "/opt/homebrew",
  "/nix/store",
  "/private/etc",
  "/private/var/db/timezone",
  "/private/var/select",
] as const;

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
const HIDDEN = ["/usr/local/var", "/opt/homebrew/var"] as const;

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
  readonly platform: NodeJS.Platform;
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
  /**
   * The active developer directory on macOS, `xcode-select -p`; null elsewhere or without one. Where it is an Xcode
   * bundle's, the check reads the whole bundle, whose frameworks `xcrun` loads.
   */
  readonly developerDir: string | null;
  /** Read and written on Linux only: the directory of the registry proxy's socket. */
  readonly proxyDir?: string;
}

/**
 * The paths one check's sandbox opens, each both as named and as its real path: `sandbox-exec` matches a real path,
 * and bubblewrap mounts a path where it is named, so a symbolic link such as `/bin` resolves inside the sandbox. A path
 * that does not exist is left out.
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
  const system = input.platform === "darwin" ? DARWIN_SYSTEM : LINUX_SYSTEM;
  const caFile = input.env["NODE_EXTRA_CA_CERTS"];
  return {
    writable,
    protected: present([join(input.worktree, ".git")]),
    readable: present([
      ...system,
      ...toolchainPaths(input.env["PATH"], input.execPath, avoid),
      ...input.gitDirs,
      input.developerDir === null
        ? null
        : input.developerDir.replace(/(\.app)\/Contents\/Developer\/?$/, "$1"),
      caFile !== undefined && isAbsolute(caFile) ? caFile : null,
    ]),
    hidden: present([...HIDDEN]),
  };
};

const sbplString = (path: string) => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/** One rule over `paths`, or none where `paths` is empty: an SBPL rule with no filter matches every path. */
const rule = (verb: "allow" | "deny", operations: string, paths: readonly string[]) =>
  paths.length === 0
    ? []
    : [`(${verb} ${operations} ${paths.map((p) => `(subpath ${sbplString(p)})`).join(" ")})`];

/**
 * The `sandbox-exec` profile of one check. Everything not allowed is denied: file reads outside `readable` and
 * `writable` (a path's metadata excepted, so a path resolves), writes outside `writable` and into `protected`, every
 * Mach service but the system's own, `launchctl`, which would hand the check the operator's `SSH_AUTH_SOCK`, and every
 * socket but loopback TCP and Unix sockets under `writable`. Loopback stays open because a test suite talks to the
 * servers it starts, which macOS cannot tell from another process's (FD-IFC-118).
 */
export const seatbeltProfile = (policy: SandboxPolicy): string =>
  [
    "(version 1)",
    "(deny default)",
    '(import "system.sb")',
    "(allow process-fork process-exec)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow ipc-posix-sem)",
    "(allow pseudo-tty)",
    '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))',
    "(allow file-read-metadata file-test-existence)",
    ...rule("allow", "file-read*", policy.readable),
    ...rule("allow", "file-read* file-write*", policy.writable),
    ...rule("deny", "file-write*", policy.protected),
    ...rule("deny", "file-read* file-write*", policy.hidden),
    '(deny process-exec (literal "/bin/launchctl"))',
    "(allow system-socket)",
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
    ...rule("allow", "network*", policy.writable),
  ].join("\n");

/**
 * The `bwrap` options of one check: every namespace its own, the network one included, so the check's loopback is its
 * own; a fresh `/proc`, `/dev` and `/tmp`; `readable` and `protected` bound read-only, `writable` read-write, `hidden`
 * covered by an empty directory, and every other path of the sandbox's root read-only; and the worktree as the working
 * directory.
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

/** Where the registry proxy listens: a loopback port on macOS, a Unix socket a Linux check's forwarder reaches. */
export type ProxyAddress = { readonly port: number } | { readonly path: string };

/** The command line that runs `command` under `sh -c` in the sandbox `kind` with `policy`. */
export const sandboxedCommand = (
  kind: SandboxKind,
  policy: SandboxPolicy,
  cwd: string,
  command: string,
  proxy: ProxyAddress,
  execPath: string,
): readonly [string, ...string[]] =>
  kind === "sandbox-exec"
    ? [SANDBOX_EXEC, "-p", seatbeltProfile(policy), "sh", "-c", command]
    : [
        "bwrap",
        ...bubblewrapArgs(policy, cwd),
        "--",
        execPath,
        "-e",
        BWRAP_FORWARDER,
        "path" in proxy ? proxy.path : "",
        String(BWRAP_PROXY_PORT),
        "sh",
        "-c",
        command,
      ];

/** Hosts a check never sends through the proxy. */
const LOOPBACK = "localhost,127.0.0.1,::1";

/**
 * A sandboxed check's environment: the check environment of FD-IFC-114 with `TMPDIR` at the check's own temporary
 * directory, no `COREPACK_HOME`, so Corepack's downloads stay in the check's HOME, pnpm's store in that HOME, and every
 * proxy variable naming the registry proxy. The store is named because bubblewrap mounts the worktree and the HOME
 * apart, and pnpm, which cannot hard-link across mounts, would otherwise put its store in the worktree.
 * On macOS, where `/usr/bin/git` runs `xcrun`, whose cache the sandbox does not let it write, `PATH` names the active
 * developer directory's `usr/bin` just ahead of `/usr/bin`, so `git` is the binary `xcrun` would run.
 */
export const sandboxEnv = (
  env: NodeJS.ProcessEnv,
  tmp: string,
  proxyUrl: string,
  developerDir: string | null,
): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = { ...env };
  delete out["COREPACK_HOME"];
  if (developerDir !== null && out["PATH"] !== undefined) {
    const entries = out["PATH"].split(delimiter);
    const at = entries.indexOf("/usr/bin");
    if (at >= 0) entries.splice(at, 0, join(developerDir, "usr", "bin"));
    out["PATH"] = entries.join(delimiter);
  }
  return {
    ...out,
    ...(out["HOME"] === undefined ? {} : { npm_config_store_dir: join(out["HOME"], "pnpm-store") }),
    TMPDIR: tmp,
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: LOOPBACK,
    no_proxy: LOOPBACK,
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

/** The registry proxy of one check: where it listens, and each `CONNECT` target it refused. */
export interface RegistryProxy {
  readonly address: ProxyAddress;
  readonly refused: () => readonly string[];
}

/**
 * An HTTP proxy for one check, closed with its scope: it opens a `CONNECT` tunnel to a `host:port` in `allowed` and
 * answers 403 to any other `CONNECT` and to every plain request, so the check reaches the registries and no other host.
 * It listens on a loopback port, or on the Unix socket `path` names.
 */
export const registryProxy = (
  allowed: readonly string[],
  listen: { readonly path: string } | "loopback",
) =>
  Effect.acquireRelease(
    Effect.callback<
      { readonly proxy: RegistryProxy; readonly close: () => Promise<void> },
      SandboxUnavailable
    >((resume) => {
      const hosts = new Set(allowed);
      const sockets = new Set<Socket>();
      const refused: string[] = [];
      const track = (s: Socket) => {
        sockets.add(s);
        s.on("close", () => sockets.delete(s));
      };
      const server = createServer((_req, res) => {
        res.writeHead(403).end();
      });
      server.on("connection", track);
      server.on("connect", (req, client: Socket, head: Buffer) => {
        // A check that resets its connection ends its tunnel, never this process.
        client.on("error", () => client.destroy());
        const target = String(req.url ?? "");
        const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(target);
        if (m === null || !hosts.has(`${(m[1] as string).toLowerCase()}:${m[2]}`)) {
          refused.push(target);
          client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
          return;
        }
        const upstream = connect(Number(m[2]), m[1] as string, () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        track(upstream);
        upstream.on("error", () => client.destroy());
        client.on("close", () => upstream.destroy());
      });
      const close = () =>
        new Promise<void>((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        });
      let listening = false;
      server.on("error", (e) => {
        if (!listening)
          resume(Effect.fail(new SandboxUnavailable({ detail: `registry proxy: ${e.message}` })));
      });
      server.listen(
        listen === "loopback" ? { port: 0, host: "127.0.0.1" } : { path: listen.path },
        () => {
          listening = true;
          const bound = server.address();
          resume(
            Effect.succeed({
              proxy: {
                address:
                  listen === "loopback"
                    ? { port: typeof bound === "object" && bound !== null ? bound.port : 0 }
                    : { path: listen.path },
                refused: () => [...refused],
              },
              close,
            }),
          );
        },
      );
    }),
    ({ close }) => Effect.promise(close),
  ).pipe(Effect.map(({ proxy }) => proxy));

/**
 * Starts the sandbox `kind` once around `true`, so a missing tool, or one this machine does not let start, fails the
 * run before any check runs, naming the tool, never letting the check run unsandboxed.
 */
export const probeSandbox = (
  kind: SandboxKind,
  processes: LocalProcess["Service"],
  env: NodeJS.ProcessEnv,
) =>
  Effect.gen(function* () {
    const [command, ...args] =
      kind === "sandbox-exec"
        ? [SANDBOX_EXEC, "-p", "(version 1)(allow default)", "/usr/bin/true"]
        : ["bwrap", "--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "true"];
    const r = yield* processes.run(command as string, args, {
      cwd: "/",
      timeoutMs: 60_000,
      env: env["PATH"] === undefined ? {} : { PATH: env["PATH"] },
    });
    if (!r.started)
      return yield* new SandboxUnavailable({
        detail: `${kind} is not available: ${processDetail(r)}`,
      });
    if (r.exitCode !== 0)
      return yield* new SandboxUnavailable({
        detail: `${kind} cannot start a sandbox here: ${processDetail(r)}`,
      });
  });
