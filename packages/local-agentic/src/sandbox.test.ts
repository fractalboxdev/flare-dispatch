import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect as tcpConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  BWRAP_FORWARDER,
  BWRAP_PROXY_PORT,
  bubblewrapArgs,
  registryHosts,
  registryProxy,
  sandboxedCommand,
  sandboxEnv,
  sandboxPolicy,
  seatbeltProfile,
  toolchainPaths,
  type SandboxPolicy,
} from "./sandbox.ts";

const policy: SandboxPolicy = {
  writable: ["/w/tree", "/state/e1/check-home"],
  protected: ["/w/tree/.git"],
  readable: ["/usr", "/repo/.git"],
  hidden: ["/usr/local/var"],
};

/** One CONNECT through the proxy at `port`: the status line, and what the tunnel echoes of `probe`. */
const tunnel = (port: number, target: string, probe = "ping") =>
  new Promise<{ status: string; echoed: string }>((done, fail) => {
    const s = tcpConnect(port, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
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
  it("[FD-IFC-118] generates a macOS profile that denies by default and opens only the policy's paths and loopback", () => {
    const profile = seatbeltProfile(policy);
    const lines = profile.split("\n");
    expect(lines.slice(0, 3)).toEqual(["(version 1)", "(deny default)", '(import "system.sb")']);
    expect(lines).toContain('(allow file-read* (subpath "/usr") (subpath "/repo/.git"))');
    expect(lines).toContain(
      '(allow file-read* file-write* (subpath "/w/tree") (subpath "/state/e1/check-home"))',
    );
    expect(lines).toContain('(deny file-write* (subpath "/w/tree/.git"))');
    expect(lines).toContain('(deny file-read* file-write* (subpath "/usr/local/var"))');
    expect(lines).toContain('(deny process-exec (literal "/bin/launchctl"))');
    expect(lines).toContain('(allow network-outbound (remote ip "localhost:*"))');
    // A deny of `.git` must follow the allow of the worktree: the last matching rule decides.
    expect(lines.indexOf('(deny file-write* (subpath "/w/tree/.git"))')).toBeGreaterThan(
      lines.findIndex((l) => l.startsWith("(allow file-read* file-write* (subpath")),
    );
    // No rule other than the profile's own fixed ones opens a whole operation without a path filter.
    expect(lines.filter((l) => /^\(allow (file-read\*|file-write\*|network\*)\)$/.test(l))).toEqual(
      [],
    );
  });

  it("[FD-IFC-118] emits no rule for an empty path list, since an SBPL rule without a filter matches every path", () => {
    const profile = seatbeltProfile({ writable: [], protected: [], readable: [], hidden: [] });
    expect(profile).not.toMatch(/\(allow file-read\*\s*\)/);
    expect(profile).not.toMatch(/\(allow file-read\* file-write\*\s*\)/);
    expect(profile).not.toMatch(/\(allow network\*\s*\)/);
  });

  it("[FD-IFC-118] quotes a path in the profile, so a path cannot add a rule", () => {
    const profile = seatbeltProfile({ ...policy, writable: ['/w/a") (allow default) ("'] });
    expect(profile).toContain('(subpath "/w/a\\") (allow default) (\\"")');
  });

  it("[FD-IFC-118] runs a Linux check in its own namespaces, network included, with the worktree's .git read-only", () => {
    const args = bubblewrapArgs(policy, "/w/tree");
    expect(args.slice(0, 3)).toEqual(["--die-with-parent", "--new-session", "--unshare-all"]);
    expect(args).not.toContain("--share-net");
    const pairs = (flag: string) => args.flatMap((a, i) => (a === flag ? [`${args[i + 1]}`] : []));
    expect(pairs("--ro-bind")).toEqual(["/usr", "/repo/.git", "/w/tree/.git"]);
    expect(pairs("--bind")).toEqual(["/w/tree", "/state/e1/check-home"]);
    expect(pairs("--tmpfs")).toEqual(["/tmp", "/usr/local/var"]);
    // The read-only `.git` is mounted after the read-write worktree, so it stays read-only.
    expect(args.lastIndexOf("/w/tree/.git")).toBeGreaterThan(args.indexOf("/w/tree"));
    expect(args.slice(-4)).toEqual(["--remount-ro", "/", "--chdir", "/w/tree"]);

    const argv = sandboxedCommand(
      "bwrap",
      policy,
      "/w/tree",
      "pnpm test",
      { path: "/p/s" },
      "/n/bin/node",
    );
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
    expect(
      sandboxedCommand("sandbox-exec", policy, "/w/tree", "pnpm test", { port: 1 }, "n"),
    ).toEqual(["/usr/bin/sandbox-exec", "-p", seatbeltProfile(policy), "sh", "-c", "pnpm test"]);
  });

  it("[FD-IFC-118] reads a toolchain from PATH and each command's prefix, never a directory that holds the operator's home or the worktree", () => {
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

  it("[FD-IFC-118] opens each policy path as named and as its real path", () => {
    const root = mkdtempSync(join(tmpdir(), "fd-pol-"));
    const worktree = join(root, "wt");
    const home = join(root, "home");
    const tmp = join(root, "tmp");
    mkdirSync(worktree);
    mkdirSync(home);
    mkdirSync(tmp);
    writeFileSync(join(worktree, ".git"), "gitdir: x\n");
    const p = sandboxPolicy({
      platform: "linux",
      worktree,
      home,
      tmp,
      gitDirs: [join(root, "missing")],
      env: { PATH: "", HOME: root },
      execPath: "/nonexistent/node",
      developerDir: null,
    });
    expect(p.writable).toEqual([
      ...new Set([
        worktree,
        realpathSync(worktree),
        home,
        realpathSync(home),
        tmp,
        realpathSync(tmp),
      ]),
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

  it("[FD-IFC-118] tunnels a CONNECT to an allowed registry and refuses every other host", async () => {
    const echo = createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    const echoPort = (echo.address() as AddressInfo).port;
    try {
      const out = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const proxy = yield* registryProxy([`localhost:${echoPort}`], "loopback");
            const port = "port" in proxy.address ? proxy.address.port : 0;
            const allowed = yield* Effect.promise(() => tunnel(port, `LOCALHOST:${echoPort}`));
            const other = yield* Effect.promise(() => tunnel(port, "example.com:443"));
            const otherPort = yield* Effect.promise(() =>
              tunnel(port, `localhost:${echoPort + 1}`),
            );
            return { allowed, other, otherPort, refused: proxy.refused() };
          }),
        ),
      );
      expect(out.allowed).toEqual({
        status: "HTTP/1.1 200 Connection Established",
        echoed: "ping",
      });
      expect(out.other.status).toBe("HTTP/1.1 403 Forbidden");
      expect(out.otherPort.status).toBe("HTTP/1.1 403 Forbidden");
      expect(out.refused).toEqual(["example.com:443", `localhost:${echoPort + 1}`]);
    } finally {
      echo.close();
    }
  });

  it("[FD-IFC-118] reads the whole Xcode bundle of the active developer directory", () => {
    const p = sandboxPolicy({
      platform: "darwin",
      worktree: "/nonexistent/w",
      home: "/nonexistent/h",
      tmp: "/nonexistent/t",
      gitDirs: [],
      env: {},
      execPath: "/nonexistent/node",
      developerDir: tmpdir(),
    });
    expect(p.readable).toContain(realpathSync(tmpdir()));
    const bundle = mkdtempSync(join(tmpdir(), "fd-x-"));
    mkdirSync(join(bundle, "Xcode.app", "Contents", "Developer"), { recursive: true });
    const xcode = sandboxPolicy({
      platform: "darwin",
      worktree: "/nonexistent/w",
      home: "/nonexistent/h",
      tmp: "/nonexistent/t",
      gitDirs: [],
      env: {},
      execPath: "/nonexistent/node",
      developerDir: join(bundle, "Xcode.app", "Contents", "Developer"),
    });
    expect(xcode.readable).toContain(realpathSync(join(bundle, "Xcode.app")));
  });

  it("[FD-IFC-118] gives a sandboxed check its own temporary directory, no COREPACK_HOME, and the registry proxy", () => {
    const env = sandboxEnv(
      {
        PATH: "/opt/homebrew/bin:/usr/bin:/bin",
        HOME: "/state/e1/check-home",
        TMPDIR: "/var/folders/x/T/",
        COREPACK_HOME: "/Users/op/.cache/node/corepack",
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        CI: "true",
      },
      "/var/folders/x/T/fd-check-1",
      "http://127.0.0.1:5000",
      "/Applications/Xcode.app/Contents/Developer",
    );
    expect(env).toEqual({
      PATH: "/opt/homebrew/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:/usr/bin:/bin",
      HOME: "/state/e1/check-home",
      npm_config_store_dir: "/state/e1/check-home/pnpm-store",
      TMPDIR: "/var/folders/x/T/fd-check-1",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      CI: "true",
      HTTPS_PROXY: "http://127.0.0.1:5000",
      HTTP_PROXY: "http://127.0.0.1:5000",
      https_proxy: "http://127.0.0.1:5000",
      http_proxy: "http://127.0.0.1:5000",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    });
  });
});
