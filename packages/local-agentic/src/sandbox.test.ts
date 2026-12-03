import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkName } from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Schedule } from "effect";
import { describe, expect, it } from "vitest";
import {
  checkContainerArgs,
  checkRunNames,
  containerEnv,
  DEFAULT_CHECK_IMAGE,
  HARDENING,
} from "./check-container.ts";
import { selectChecks } from "./check-runner.ts";
import {
  BWRAP_FORWARDER,
  BWRAP_PROXY_PORT,
  bubblewrapArgs,
  bubblewrapCommand,
  refusedNote,
  registryHosts,
  registryProxy,
  sandboxEnv,
  sandboxKind,
  sandboxPolicy,
  toolchainPaths,
  type SandboxPolicy,
} from "./sandbox.ts";

const policy: SandboxPolicy = {
  writable: ["/w/tree", "/state/e1/check-home"],
  protected: ["/w/tree/.git"],
  readable: ["/usr", "/repo/.git"],
  hidden: ["/usr/local/var"],
};

/** One CONNECT through the proxy at the Unix socket `socket`: the status line, and what the tunnel echoes of `probe`. */
const tunnel = (socket: string, target: string, probe = "ping") =>
  new Promise<{ status: string; echoed: string }>((done, fail) => {
    const s = connect(socket, () => s.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
    let text = "";
    let status = "";
    s.on("data", (c) => {
      text += c.toString("utf8");
      if (status === "") {
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) return;
        status = text.slice(0, text.indexOf("\r\n"));
        if (!status.includes(" 200 ")) {
          s.destroy();
          done({ status, echoed: "" });
          return;
        }
        text = text.slice(end + 4);
        s.write(probe);
      }
      if (text.length >= probe.length) {
        s.destroy();
        done({ status, echoed: text });
      }
    });
    s.on("error", fail);
  });

describe("the check sandbox", () => {
  it("[FD-IFC-118] runs a macOS check in a container and a Linux one under bubblewrap, and has none elsewhere", () => {
    expect(sandboxKind("darwin")).toBe("docker");
    expect(sandboxKind("linux")).toBe("bwrap");
    expect(sandboxKind("win32")).toBeNull();
  });

  it("[FD-IFC-118] runs a macOS check in a removed, unprivileged container on the run's internal network, mounting only the worktree, its read-only .git and the HOME volume", () => {
    const names = checkRunNames("ab12cd34");
    const args =
      checkContainerArgs({
        name: `${names.check}1`,
        names,
        image: DEFAULT_CHECK_IMAGE,
        worktree: "/w/tree",
        env: { CI: "true", HOME: "/home/node" },
        command: "pnpm test",
      }) ?? [];
    expect(args.slice(0, 8)).toEqual([
      "run",
      "--rm",
      "--name",
      "fd-check-ab12cd34-run-1",
      "--network",
      "fd-check-ab12cd34",
      "--init",
      ...HARDENING.slice(0, 1),
    ]);
    expect(args.join(" ")).toContain(
      "--cap-drop ALL --security-opt no-new-privileges --read-only --user 1000:1000",
    );
    const mounts = args.flatMap((a, i) => (a === "--mount" ? [`${args[i + 1]}`] : []));
    expect(mounts).toEqual([
      "type=volume,source=fd-check-ab12cd34-home,target=/home/node",
      "type=bind,source=/w/tree,target=/w/tree",
      "type=bind,source=/w/tree/.git,target=/w/tree/.git,readonly",
    ]);
    expect(args).not.toContain("-v");
    expect(args).not.toContain("--volume");
    expect(args).not.toContain("--privileged");
    expect(args).toContain("--pids-limit");
    expect(args.slice(-2)).toEqual(["fd-check", "pnpm test"]);
    expect(args[args.indexOf(DEFAULT_CHECK_IMAGE) - 2]).toBe("-e");
    expect(
      checkContainerArgs({
        name: "n",
        names,
        image: "i",
        worktree: "/w/a,readonly=false",
        env: {},
        command: "true",
      }),
    ).toBeNull();
  });

  it("[FD-IFC-118] gives a container check no path of this machine and sends it through the run's proxy", () => {
    expect(
      containerEnv(
        {
          PATH: "/usr/bin:/bin",
          HOME: "/state/e1/check-home",
          TMPDIR: "/var/folders/x/T/",
          NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
          COREPACK_HOME: "/Users/op/.cache/node/corepack",
          LANG: "en_US.UTF-8",
          CI: "true",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        "fd-check-ab12cd34-proxy",
      ),
    ).toEqual({
      LANG: "en_US.UTF-8",
      CI: "true",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      HOME: "/home/node",
      TMPDIR: "/tmp",
      PATH: "/home/node/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      npm_config_store_dir: "/home/node/pnpm-store",
      pnpm_config_store_dir: "/home/node/pnpm-store",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      HTTPS_PROXY: "http://fd-check-ab12cd34-proxy:3128",
      HTTP_PROXY: "http://fd-check-ab12cd34-proxy:3128",
      https_proxy: "http://fd-check-ab12cd34-proxy:3128",
      http_proxy: "http://fd-check-ab12cd34-proxy:3128",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
      NODE_USE_ENV_PROXY: "1",
    });
  });

  it("[FD-IFC-118] runs a Linux check in its own namespaces, network and PID included, with the worktree's .git read-only", () => {
    const args = bubblewrapArgs(policy, "/w/tree");
    expect(args.slice(0, 3)).toEqual(["--die-with-parent", "--new-session", "--unshare-all"]);
    expect(args).not.toContain("--share-net");
    expect(args.slice(3, 5)).toEqual(["--proc", "/proc"]);
    const pairs = (flag: string) => args.flatMap((a, i) => (a === flag ? [`${args[i + 1]}`] : []));
    expect(pairs("--ro-bind")).toEqual(["/usr", "/repo/.git", "/w/tree/.git"]);
    expect(pairs("--bind")).toEqual(["/w/tree", "/state/e1/check-home"]);
    expect(pairs("--tmpfs")).toEqual(["/tmp", "/usr/local/var"]);
    // The read-only `.git` is mounted after the read-write worktree, so it stays read-only.
    expect(args.lastIndexOf("/w/tree/.git")).toBeGreaterThan(args.indexOf("/w/tree"));
    expect(args.slice(-4)).toEqual(["--remount-ro", "/", "--chdir", "/w/tree"]);

    const argv = bubblewrapCommand(policy, "/w/tree", "pnpm test", "/p/s", "/n/bin/node");
    expect(argv.slice(argv.indexOf("--"))).toEqual([
      "--",
      "/n/bin/node",
      "-e",
      BWRAP_FORWARDER,
      "/p/s",
      String(BWRAP_PROXY_PORT),
      "sh",
      "-c",
      "pnpm test",
    ]);
  });

  it("[FD-IFC-118] reads a Linux toolchain from PATH and each command's prefix, never a directory that holds the operator's home or the worktree", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fd-tc-")));
    const home = join(root, "home");
    const prefix = join(root, "opt", "node-22");
    const bin = join(home, ".local", "bin");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(prefix, "bin", "node"), "", { mode: 0o755 });
    symlinkSync(join(prefix, "bin", "node"), join(bin, "node"));
    const worktree = join(root, "wt", "issue-1");
    mkdirSync(worktree, { recursive: true });
    const paths = toolchainPaths(
      [bin, home, root, join(root, "wt"), "relative/bin", "/"].join(":"),
      join(prefix, "bin", "node"),
      [home, worktree],
    );
    expect(paths).toEqual([bin, prefix]);
  });

  it("[FD-IFC-118] mounts each Linux policy path as named and as its real path", () => {
    const root = mkdtempSync(join(tmpdir(), "fd-pol-"));
    const [worktree, home, tmp, proxyDir] = ["wt", "home", "tmp", "proxy"].map((d) => {
      mkdirSync(join(root, d));
      return join(root, d);
    }) as [string, string, string, string];
    writeFileSync(join(worktree, ".git"), "gitdir: x\n");
    const p = sandboxPolicy({
      worktree,
      home,
      tmp,
      proxyDir,
      gitDirs: [join(root, "missing")],
      env: { PATH: "", HOME: root },
      execPath: "/nonexistent/node",
    });
    expect(p.writable).toEqual([
      ...new Set([worktree, home, tmp, proxyDir].flatMap((d) => [d, realpathSync(d)])),
    ]);
    expect(p.protected).toEqual([
      ...new Set([join(worktree, ".git"), realpathSync(join(worktree, ".git"))]),
    ]);
    expect(p.readable).toContain("/usr");
    expect(p.readable.some((r) => r.startsWith(root) || r.startsWith(realpathSync(root)))).toBe(
      false,
    );
  });

  it("[FD-IFC-118] allows the npm registry and each HTTPS registry the base commit's .npmrc names", () => {
    expect(registryHosts(null)).toEqual(["registry.npmjs.org:443"]);
    expect(
      registryHosts(
        [
          "registry=https://npm.example.com/",
          "@acme:registry = https://pkgs.example.org:8443/npm/",
          "@old:registry=http://insecure.example.net/",
          "//npm.example.com/:_authToken=${NPM_TOKEN}",
          "proxy=http://evil.example:8080",
        ].join("\n"),
      ),
    ).toEqual(["npm.example.com:443", "pkgs.example.org:8443", "registry.npmjs.org:443"]);
  });

  it("[FD-IFC-118] tunnels a CONNECT to an allowed registry, refuses every other host and plain request, and reports each refusal", async () => {
    const echo = createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    const echoPort = (echo.address() as AddressInfo).port;
    const socket = join(mkdtempSync(join(tmpdir(), "fd-px-")), "s");
    try {
      const out = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const proxy = yield* registryProxy([`localhost:${echoPort}`], socket, process.execPath);
            const allowed = yield* Effect.promise(() => tunnel(socket, `LOCALHOST:${echoPort}`));
            const other = yield* Effect.promise(() => tunnel(socket, "example.com:443"));
            const otherPort = yield* Effect.promise(() =>
              tunnel(socket, `localhost:${echoPort + 1}`),
            );
            const plain = yield* Effect.promise(
              () =>
                new Promise<string>((done) => {
                  const s = connect(socket, () =>
                    s.write("GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n"),
                  );
                  s.once("data", (d) => {
                    s.destroy();
                    done(d.toString("utf8").split("\r\n")[0] ?? "");
                  });
                }),
            );
            const refused = yield* Effect.sync(() => proxy.refused()).pipe(
              Effect.repeat({ until: (r) => r.length >= 3, schedule: Schedule.spaced("10 millis") }),
              Effect.timeout("5 seconds"),
            );
            return { allowed, other, otherPort, plain, refused };
          }),
        ),
      );
      expect(out.allowed).toEqual({
        status: "HTTP/1.1 200 Connection Established",
        echoed: "ping",
      });
      expect(out.other.status).toBe("HTTP/1.1 403 Forbidden");
      expect(out.otherPort.status).toBe("HTTP/1.1 403 Forbidden");
      expect(out.plain).toBe("HTTP/1.1 403 Forbidden");
      expect(out.refused).toEqual([
        "example.com:443",
        `localhost:${echoPort + 1}`,
        "http://example.com/",
      ]);
      expect(refusedNote(out.refused.slice(0, 1), ["registry.npmjs.org:443"])).toBe(
        "\nThe check sandbox refused a connection to example.com:443; a check reaches only registry.npmjs.org:443.",
      );
    } finally {
      echo.close();
    }
  });

  it("[FD-IFC-118] gives a Linux check its own temporary directory, no COREPACK_HOME, pnpm's store in its HOME, and the registry proxy", () => {
    const env = sandboxEnv(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/state/e1/check-home",
        TMPDIR: "/tmp/",
        COREPACK_HOME: "/home/op/.cache/node/corepack",
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        CI: "true",
      },
      "/tmp/fd-check-1",
      "http://127.0.0.1:3128",
      24,
    );
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/state/e1/check-home",
      npm_config_store_dir: "/state/e1/check-home/pnpm-store",
      pnpm_config_store_dir: "/state/e1/check-home/pnpm-store",
      TMPDIR: "/tmp/fd-check-1",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      CI: "true",
      HTTPS_PROXY: "http://127.0.0.1:3128",
      HTTP_PROXY: "http://127.0.0.1:3128",
      https_proxy: "http://127.0.0.1:3128",
      http_proxy: "http://127.0.0.1:3128",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
      NODE_USE_ENV_PROXY: "1",
    });
    // Node 22 warns on every process that sets it, so a Linux toolchain before Node 24 keeps its own fetch direct.
    expect(sandboxEnv({ HOME: "/h" }, "/t", "http://127.0.0.1:3128", 22)).not.toHaveProperty(
      "NODE_USE_ENV_PROXY",
    );
  });

  it("[FD-AGT-116] serves the edit loop every check in order, or the one a name selects, and nothing else", () => {
    const checks = ["pnpm install --frozen-lockfile", "pnpm lint", "pnpm test"];
    expect(checks.map(checkName)).toEqual(["install", "lint", "test"]);
    expect(checkName("npm ci")).toBe("install");
    expect(checkName("npm run typecheck")).toBe("typecheck");
    expect(selectChecks(checks, [])).toEqual({ commands: checks });
    expect(selectChecks(checks, ["test"])).toEqual({ commands: ["pnpm test"] });
    expect(selectChecks(checks, ["curl"])).toEqual({
      usage: "usage: fd-check [install | lint | test]\n",
    });
    expect(selectChecks(checks, ["test", "&&", "curl"])).toHaveProperty("usage");
  });
});
