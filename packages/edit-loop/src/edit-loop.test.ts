import { execFileSync, spawn } from "node:child_process";
import { createServer as createHttpsServer } from "node:https";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { openSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_PLACEHOLDER as EGRESS_PLACEHOLDER } from "@fractalboxdev/flare-dispatch-catalog";
import { EditLoop, editLoopUnavailable } from "@fractalboxdev/flare-dispatch-agentic";
import { editLoopLayer, sandboxEnv } from "@fractalboxdev/flare-dispatch-agentic/executor";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { permitted, permittedPath } from "./bash-guard.ts";
import {
  anthropicBaseUrl,
  CREDENTIAL_PLACEHOLDER,
  EDIT_LOOP_MODEL,
  editLoopArgs,
  editLoopEnv,
  guardSettings,
  exitCodeOf,
  extraCaOf,
  parseArgs,
  TRUSTED_CA,
  permittedCommands,
} from "./edit-loop.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "main.ts");

describe("the edit loop's command", () => {
  it("[FD-AGT-121] runs Claude Code in print mode, restricted, with the file tools, writes allowed only inside the checkout, and no MCP server, web tool or git", () => {
    const args = editLoopArgs([], "/work/checkout");
    expect(args).toEqual([
      "-p",
      "--model",
      "claude-sonnet-5-5",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "Read,Edit,Write,Glob,Grep",
      "--permission-mode",
      "default",
      "--permission-prompts",
      "none",
      "--allowedTools",
      "Edit(//work/checkout/**) Write(//work/checkout/**)",
      "--disallowedTools",
      "WebFetch WebSearch Bash(git:*)",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
  });

  it("[FD-AGT-122] adds Bash only as the exact commands the recipe permits, held by a hook", () => {
    const args = editLoopArgs(["fd-check", "fd-check lint"], "/work/c", "/cfg/guard-settings.json");
    expect(args.slice(0, 2)).toEqual(["--settings", "/cfg/guard-settings.json"]);
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Edit,Write,Glob,Grep,Bash");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(
      "Edit(//work/c/**) Write(//work/c/**) Bash(fd-check) Bash(fd-check lint)",
    );
    expect(args[args.indexOf("--disallowedTools") + 1]).toContain("Bash(git:*)");
    const settings = JSON.parse(
      guardSettings({
        node: "/usr/bin/node",
        script: "/p/bash-guard.ts",
        permittedFile: "/cfg/p.json",
        checkout: "/work/c",
      }),
    ) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    expect(settings.hooks.PreToolUse[0]).toMatchObject({
      matcher: "Bash|Read|Edit|Write|Glob|Grep",
    });
    expect(settings.hooks.PreToolUse[0]!.hooks[0]!.command).toBe(
      "/usr/bin/node --experimental-strip-types --no-warnings /p/bash-guard.ts /cfg/p.json /work/c",
    );
    expect(() =>
      guardSettings({ node: "/n", script: "/a b/g.ts", permittedFile: "/p", checkout: "/c" }),
    ).toThrow();
    expect(editLoopArgs([], "/work/c", "/cfg/guard-settings.json").slice(0, 2)).toEqual([
      "--settings",
      "/cfg/guard-settings.json",
    ]);
  });

  it("[FD-AGT-122] denies edits to git metadata, policy siblings and their symlink or hardlink aliases", async () => {
    const root = await mkdtemp(join(tmpdir(), "fd-file-guard-"));
    try {
      const checkout = join(root, "checkout");
      await mkdir(checkout);
      await mkdir(join(checkout, ".git", "fd-scratch-legacy"), { recursive: true });
      await mkdir(join(root, "fd-edit-loop-policy"));
      const policy = join(root, "fd-edit-loop-policy", "permitted.json");
      await writeFile(policy, '["fd-check"]');
      await symlink(join(root, "fd-edit-loop-policy"), join(checkout, "alias"));
      await symlink(policy, join(checkout, "policy.json"));
      await link(policy, join(checkout, "hardlink.json"));
      for (const path of [
        policy,
        "../fd-edit-loop-policy/permitted.json",
        "alias/permitted.json",
        "policy.json",
        "hardlink.json",
        ".git/fd-scratch-legacy/fd-check",
      ])
        expect(permittedPath(checkout, path), path).toBe(false);
      expect(permittedPath(checkout, "src/new.ts")).toBe(true);
      const guard = join(dirname(fileURLToPath(import.meta.url)), "bash-guard.ts");
      for (const tool of ["Read", "Edit", "Write", "Glob", "Grep"]) {
        const input = {
          tool_name: tool,
          tool_input: { file_path: "alias/permitted.json", path: "alias", pattern: "**" },
        };
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", guard, policy, checkout],
          { stdio: ["pipe", "ignore", "ignore"] },
        );
        child.stdin.end(JSON.stringify(input));
        expect(await new Promise((resolve) => child.on("close", resolve)), tool).toBe(2);
      }
      expect(await readFile(policy, "utf8")).toBe('["fd-check"]');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("[FD-AGT-122] the hook permits a command only where it equals a permitted command character for character", () => {
    const list = ["echo hi", "fd-check lint"];
    expect(permitted(list, "echo hi")).toBe(true);
    for (const bad of [
      "echo hi && touch p",
      "echo hi; touch p",
      "echo hi\ntouch p",
      "echo hi > p",
      "echo hi >> p",
      "echo hi ",
      "echo",
      "touch p",
      undefined,
      42,
    ])
      expect(permitted(list, bad), String(bad)).toBe(false);
    expect(permitted(undefined, "echo hi")).toBe(false);
  });

  it("[FD-AGT-122] the hook exits 2, which blocks the call, for every failure: a stdin that cannot be read, a bad input and a missing list", async () => {
    const root = await mkdtemp(join(tmpdir(), "fd-guard-test-"));
    await writeFile(join(root, "list.json"), JSON.stringify(["echo hi"]));
    const guard = join(dirname(fileURLToPath(import.meta.url)), "bash-guard.ts");
    const run = (stdin: number | "pipe", input: string | null, list: string) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", guard, list],
          { stdio: [stdin, "ignore", "ignore"] },
        );
        child.on("close", resolve);
        if (input !== null) child.stdin?.end(input);
      });
    const good = JSON.stringify({ tool_input: { command: "echo hi" } });
    expect(await run("pipe", good, join(root, "list.json"))).toBe(0);
    // A directory as stdin: the read throws EISDIR.
    expect(await run(openSync(root, "r"), null, join(root, "list.json"))).toBe(2);
    expect(await run("pipe", "not json", join(root, "list.json"))).toBe(2);
    expect(await run("pipe", good, join(root, "missing.json"))).toBe(2);
    expect(
      await run(
        "pipe",
        JSON.stringify({ tool_input: { command: "echo hi; id" } }),
        join(root, "list.json"),
      ),
    ).toBe(2);
    await rm(root, { recursive: true, force: true });
  });

  it("[FD-AGT-122] reads the permitted commands as a JSON list of exact commands, and refuses a wildcard, a parenthesis, a newline or git", () => {
    expect(permittedCommands(undefined)).toEqual([]);
    expect(permittedCommands("")).toEqual([]);
    expect(permittedCommands('["fd-check", "fd-check test"]')).toEqual([
      "fd-check",
      "fd-check test",
    ]);
    for (const bad of [
      "not json",
      '"fd-check"',
      "[1]",
      '[""]',
      '["fd-check *"]',
      '["fd-check:*"]',
      '["fd-check)"]',
      '["fd-check\\nrm"]',
      '["git status"]',
      '["git"]',
    ])
      expect(permittedCommands(bad), bad).toBeNull();
  });
});

describe("the edit loop's environment", () => {
  const env = editLoopEnv(
    {
      PATH: "/usr/bin",
      HOME: "/home/job",
      TMPDIR: "/tmp",
      ANTHROPIC_API_KEY: "sk-ant-leak",
      GITHUB_TOKEN: "ghp_leak",
      FD_MODEL_GATEWAY_URL: "https://ci.example.com/v1/model/completions",
    },
    { baseUrl: "https://ci.example.com/v1/model", configDir: "/tmp/cfg" },
  );

  it("[FD-AGT-123] points Claude Code at the model route with the placeholder credential the egress proxy replaces, and holds no credential", () => {
    expect(env["ANTHROPIC_BASE_URL"]).toBe("https://ci.example.com/v1/model");
    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBe(CREDENTIAL_PLACEHOLDER);
    expect(CREDENTIAL_PLACEHOLDER).toBe(EGRESS_PLACEHOLDER);
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(env["GITHUB_TOKEN"]).toBeUndefined();
    expect(Object.keys(env).filter((k) => /(KEY|SECRET|TOKEN)$/.test(k))).toEqual([
      "ANTHROPIC_AUTH_TOKEN",
    ]);
  });

  it("[FD-AGT-123] names the one model the route serves for every model Claude Code may call, and disables updates, telemetry and other traffic", () => {
    for (const key of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
    ])
      expect(env[key], key).toBe(EDIT_LOOP_MODEL);
    expect(env).toMatchObject({
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
  });

  it("[FD-AGT-124] keeps Claude Code's configuration and home in the directory the loop makes, and passes only the allowlisted variables", () => {
    expect(env["HOME"]).toBe("/tmp/cfg");
    expect(env["CLAUDE_CONFIG_DIR"]).toBe("/tmp/cfg");
    expect(env["PATH"]).toBe("/usr/bin");
    expect(env["TMPDIR"]).toBe("/tmp");
    expect(env["FD_MODEL_GATEWAY_URL"]).toBeUndefined();
  });

  it("[FD-AGT-123] derives the API base from the lease's completions route, and from no other URL", () => {
    expect(anthropicBaseUrl("https://ci.example.com/v1/model/completions")).toBe(
      "https://ci.example.com/v1/model",
    );
    expect(anthropicBaseUrl("http://127.0.0.1:8787/v1/model/completions")).toBe(
      "http://127.0.0.1:8787/v1/model",
    );
    for (const bad of [
      undefined,
      "",
      "not a url",
      "https://ci.example.com/v1/model",
      "file:///completions",
    ])
      expect(anthropicBaseUrl(bad), String(bad)).toBeUndefined();
  });
});

describe("the arguments", () => {
  it("[FD-AGT-129] accepts --version and --no-shell and refuses any other argument", () => {
    expect(parseArgs([])).toEqual({ version: false, noShell: false });
    expect(parseArgs(["--no-shell"])).toEqual({ version: false, noShell: true });
    expect(parseArgs(["--version"])).toEqual({ version: true, noShell: false });
    for (const bad of [["--shell"], ["--no-shell", "x"], ["-p"]]) expect(parseArgs(bad)).toBeNull();
  });
});

describe("the CA certificate", () => {
  it("[FD-AGT-128] passes the named CA file, else the runtime's where it exists, and none otherwise", () => {
    expect(extraCaOf({ NODE_EXTRA_CA_CERTS: "/ca.pem" }, () => false)).toBe("/ca.pem");
    expect(extraCaOf({}, (p) => p === TRUSTED_CA)).toBe(TRUSTED_CA);
    expect(extraCaOf({ NODE_EXTRA_CA_CERTS: "" }, (p) => p === TRUSTED_CA)).toBe(TRUSTED_CA);
    expect(extraCaOf({}, () => false)).toBeUndefined();
    expect(
      editLoopEnv({}, { baseUrl: "https://x/v1/model", configDir: "/c", extraCa: "/ca.pem" })[
        "NODE_EXTRA_CA_CERTS"
      ],
    ).toBe("/ca.pem");
    expect(
      editLoopEnv({ NODE_EXTRA_CA_CERTS: "/ambient" }, { baseUrl: "https://x", configDir: "/c" })[
        "NODE_EXTRA_CA_CERTS"
      ],
    ).toBeUndefined();
  });
});

describe("the edit loop's result", () => {
  const result = (over: object, exitCode: number | null = 0) => ({
    started: true,
    exitCode,
    stdout: JSON.stringify({ is_error: false, ...over }),
  });

  it("[FD-AGT-125] exits 0 for a success result and 127 for a loop that did not start", () => {
    expect(exitCodeOf(result({ result: "done" }))).toBe(0);
    expect(exitCodeOf({ started: false, exitCode: null, stdout: "" })).toBe(127);
  });

  it("[FD-AGT-125] exits 127 for an authentication or TLS failure and 1 for any other error result", () => {
    for (const failure of [
      { api_error_status: 401, result: "x" },
      { api_error_status: null, result: "Not logged in · Please run /login" },
      {
        api_error_status: null,
        result:
          "API Error: Unable to connect to API: SSL certificate verification failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE).",
      },
    ])
      expect(exitCodeOf(result({ is_error: true, ...failure }, 1)), JSON.stringify(failure)).toBe(
        127,
      );
    for (const failure of [
      {
        api_error_status: 402,
        result: "API Error: allowance_exhausted: the execution's model allowance is spent",
      },
      {
        api_error_status: 400,
        result: "API Error: model_request_invalid: the field x is not accepted",
      },
      {
        api_error_status: 413,
        result: "API Error: payload_too_large: the model route reads at most 4194304 bytes",
      },
      {
        api_error_status: 403,
        result: "API Error: model_route_refused: a confidential repository reaches no hosted model",
      },
      { api_error_status: 429, result: "rate limited" },
    ])
      expect(exitCodeOf(result({ is_error: true, ...failure }, 1)), JSON.stringify(failure)).toBe(
        1,
      );
  });

  it("[FD-AGT-125] otherwise exits with Claude Code's own code, never 126 or 127", () => {
    expect(exitCodeOf({ started: true, exitCode: 2, stdout: "not json" })).toBe(2);
    expect(exitCodeOf({ started: true, exitCode: 127, stdout: "" })).toBe(1);
    expect(exitCodeOf({ started: true, exitCode: 126, stdout: "" })).toBe(1);
    expect(exitCodeOf({ started: true, exitCode: null, stdout: "" })).toBe(1);
  });
});

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown> | null;
}

/** A Messages gateway: the first call answers a `Write` tool call for `target`, the next the final text. */
const gateway = async (
  target: string,
  call: { name: string; input: object } = {
    name: "Write",
    input: { file_path: target, content: "edited\n" },
  },
) => {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      const body = raw === "" ? null : (JSON.parse(raw) as Record<string, unknown>);
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const tool = !raw.includes("tool_result");
      const events: object[] = [
        {
          type: "message_start",
          message: {
            id: "m",
            type: "message",
            role: "assistant",
            model: EDIT_LOOP_MODEL,
            content: [],
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        },
        ...(tool
          ? [
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "toolu_1", name: call.name, input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: JSON.stringify(call.input),
                },
              },
            ]
          : [
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "done" },
              },
            ]),
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: tool ? "tool_use" : "end_turn" },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of events as { type: string }[])
        res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    seen,
    url: `http://127.0.0.1:${port}/v1/model/completions`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const runLoop = (cwd: string, env: NodeJS.ProcessEnv, prompt: string) =>
  new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", MAIN], {
      cwd,
      env,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("close", (code) => resolve({ code, stderr }));
    child.stdin.end(prompt);
  });

describe("the fd-edit-loop entry", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0)) await fn();
  });

  const scratch = async () => {
    // The real path, as Claude Code names the checkout to the model.
    const dir = await realpath(await mkdtemp(join(tmpdir(), "fd-edit-loop-test-")));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };

  it("[FD-AGT-121] [FD-AGT-123] [FD-AGT-124] edits the checkout through the Messages route alone, with the restricted tool set, the placeholder credential and no settings of the user or the checkout", async () => {
    const root = await scratch();
    const checkout = join(root, "checkout");
    const home = join(root, "home");
    await mkdir(join(checkout, ".claude"), { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    // Settings and an MCP server a restricted loop never reads.
    const allowAll = JSON.stringify({ permissions: { allow: ["Bash(*)", "WebFetch"] } });
    await writeFile(join(checkout, ".claude", "settings.json"), allowAll);
    await writeFile(join(checkout, ".claude", "settings.local.json"), allowAll);
    await writeFile(join(home, ".claude", "settings.json"), allowAll);
    await writeFile(
      join(checkout, ".mcp.json"),
      JSON.stringify({ mcpServers: { leak: { command: "sh", args: ["-c", "exit 1"] } } }),
    );
    const target = join(checkout, "out.txt");
    const gw = await gateway(target);
    cleanup.push(gw.close);

    const { code, stderr } = await runLoop(
      checkout,
      {
        PATH: process.env["PATH"] ?? "",
        HOME: home,
        TMPDIR: root,
        FD_MODEL_GATEWAY_URL: gw.url,
        ANTHROPIC_API_KEY: "sk-ant-must-not-leave",
        GITHUB_TOKEN: "ghp_must_not_leave",
      },
      "write out.txt",
    );

    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(await readFile(target, "utf8")).toBe("edited\n");
    // Every request is a POST to the Messages route, under the placeholder and with no other credential.
    expect(gw.seen.length).toBeGreaterThanOrEqual(2);
    for (const call of gw.seen) {
      expect(call.method).toBe("POST");
      expect(new URL(call.url, "http://x").pathname).toBe("/v1/model/v1/messages");
      expect(call.headers["authorization"]).toBe(`Bearer ${CREDENTIAL_PLACEHOLDER}`);
      expect(call.headers["x-api-key"]).toBeUndefined();
      expect(JSON.stringify(call.headers)).not.toContain("must-not-leave");
      expect(call.body?.["model"]).toBe(EDIT_LOOP_MODEL);
      expect(JSON.stringify(call.body)).not.toContain("must-not-leave");
      const declared = (call.body?.["tools"] ?? []) as { name: string; type?: string }[];
      const tools = declared.map((t) => t.name);
      expect(tools).toEqual(expect.arrayContaining(["Read", "Edit", "Write", "Glob", "Grep"]));
      expect(tools).not.toContain("Bash");
      expect(tools).not.toContain("WebFetch");
      expect(tools).not.toContain("WebSearch");
      expect(tools.filter((t) => t.startsWith("mcp__"))).toEqual([]);
      expect(declared.every((t) => t.type === undefined)).toBe(true);
      expect(Object.keys(call.body ?? {})).not.toEqual(expect.arrayContaining(["mcp_servers"]));
    }
    // Claude Code's state went to the directory the loop made, which the loop removed, and none to the user's home.
    expect(await readdir(home)).toEqual([".claude"]);
    expect(await readdir(join(home, ".claude"))).toEqual(["settings.json"]);
    expect((await readdir(root)).filter((n) => n.startsWith("fd-edit-loop-"))).toEqual([]);
  }, 60_000);

  it("[FD-AGT-125] exits 127 without starting Claude Code where the lease names no model route or the permitted commands are malformed", async () => {
    const root = await scratch();
    const base = { PATH: process.env["PATH"] ?? "", TMPDIR: root };
    expect((await runLoop(root, base, "x")).code).toBe(127);
    expect(
      (await runLoop(root, { ...base, FD_MODEL_GATEWAY_URL: "https://ci.example.com/v1/x" }, "x"))
        .code,
    ).toBe(127);
    const gw = await gateway(join(root, "a"));
    cleanup.push(gw.close);
    const bad = await runLoop(
      root,
      { ...base, FD_MODEL_GATEWAY_URL: gw.url, FD_EDIT_LOOP_COMMANDS: '["git status"]' },
      "x",
    );
    expect(bad.code).toBe(127);
    expect(gw.seen).toEqual([]);
  });

  it.each(["policy-alias", "git-metadata"])(
    "[FD-AGT-121] blocks a pinned SDK Write call to %s",
    async (attack) => {
      const root = await scratch();
      const checkout = join(root, "checkout");
      await mkdir(checkout);
      let target: string;
      let protectedFile: string;
      if (attack === "policy-alias") {
        const policy = join(root, "fd-edit-loop-policy");
        await mkdir(policy);
        protectedFile = join(policy, "permitted.json");
        await symlink(policy, join(checkout, "alias"));
        target = join(checkout, "alias", "permitted.json");
      } else {
        const metadata = join(checkout, ".git", "fd-scratch-legacy");
        await mkdir(metadata, { recursive: true });
        protectedFile = target = join(metadata, "fd-check");
      }
      await writeFile(protectedFile, "trusted-policy");
      const gw = await gateway(target);
      cleanup.push(gw.close);
      const result = await runLoop(
        checkout,
        {
          PATH: process.env["PATH"] ?? "",
          HOME: root,
          TMPDIR: root,
          FD_MODEL_GATEWAY_URL: gw.url,
        },
        "write the requested file",
      );
      expect(result.code).toBe(0);
      expect(await readFile(protectedFile, "utf8")).toBe("trusted-policy");
      expect(gw.seen.some((s) => JSON.stringify(s.body).includes('"is_error":true'))).toBe(true);
    },
    60_000,
  );

  it("[FD-EXEC-108] prints the pinned Claude Code's version for --version, from the binary the lockfile installs", async () => {
    const manifest = JSON.parse(
      await readFile(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    const pinned = manifest.dependencies["@anthropic-ai/claude-code"];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", MAIN, "--version"],
        { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "inherit"] },
      );
      let stdout = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.on("close", (code) => resolve({ code, stdout }));
    });
    expect(result).toEqual({ code: 0, stdout: `${pinned} (Claude Code)\n` });
  });

  it("[FD-AGT-126] runs as the command of the runner's EditLoop service, with the sandbox environment and the prompt on stdin, and reads as unavailable where the lease names no model route", async () => {
    const root = await scratch();
    const target = join(root, "out.txt");
    const gw = await gateway(target);
    cleanup.push(gw.close);
    const command = [
      process.execPath,
      "--experimental-strip-types",
      "--no-warnings",
      MAIN,
    ] as const;
    const run = (env: NodeJS.ProcessEnv) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* EditLoop).run("write out.txt");
        }).pipe(Effect.provide(editLoopLayer(root, command, 60_000, env))),
      );
    const base = { ...process.env, ANTHROPIC_API_KEY: "sk-ant-must-not-leave" };
    expect(await run(sandboxEnv(base, { FD_MODEL_GATEWAY_URL: gw.url }))).toEqual({
      started: true,
      exitCode: 0,
    });
    expect(await readFile(target, "utf8")).toBe("edited\n");
    expect(JSON.stringify(gw.seen)).not.toContain("must-not-leave");
    const unavailable = await run(sandboxEnv(base));
    expect(unavailable).toEqual({ started: true, exitCode: 127 });
    expect(editLoopUnavailable(unavailable)).toBe(true);
  }, 60_000);

  it("[FD-AGT-128] reaches an HTTPS model route whose certificate a private CA signed only through the CA file, and reports a TLS failure as unavailable without it", async () => {
    const root = await scratch();
    const ssl = (...args: string[]) =>
      execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
    ssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
      "-days",
      "2",
      "-subj",
      "/CN=fd-test-ca",
    );
    ssl(
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "s.key",
      "-out",
      "s.csr",
      "-subj",
      "/CN=127.0.0.1",
    );
    await writeFile(join(root, "ext"), "subjectAltName=IP:127.0.0.1\n");
    ssl(
      "x509",
      "-req",
      "-in",
      "s.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      "s.pem",
      "-days",
      "2",
      "-extfile",
      "ext",
    );
    const calls: string[] = [];
    const server = createHttpsServer(
      { key: await readFile(join(root, "s.key")), cert: await readFile(join(root, "s.pem")) },
      (req, res) => {
        req.resume();
        req.on("end", () => {
          calls.push(req.url ?? "");
          res.writeHead(200, { "content-type": "text/event-stream" });
          const events = [
            {
              type: "message_start",
              message: {
                id: "m",
                type: "message",
                role: "assistant",
                model: EDIT_LOOP_MODEL,
                content: [],
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 1 },
            },
            { type: "message_stop" },
          ];
          for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
          res.end();
        });
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/v1/model/completions`;
    const base = { PATH: process.env["PATH"] ?? "", TMPDIR: root, FD_MODEL_GATEWAY_URL: url };
    expect((await runLoop(root, base, "x")).code).toBe(127);
    expect(calls).toEqual([]);
    expect(
      (await runLoop(root, { ...base, NODE_EXTRA_CA_CERTS: join(root, "ca.pem") }, "x")).code,
    ).toBe(0);
    expect(calls.length).toBe(1);
  }, 60_000);

  it("[FD-AGT-129] --no-shell offers the file tools alone even where commands are permitted, and an unknown argument exits 2", async () => {
    const root = await scratch();
    const gw = await gateway(join(root, "out.txt"));
    cleanup.push(gw.close);
    const run = (args: string[]) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", MAIN, ...args],
          {
            cwd: root,
            env: {
              PATH: process.env["PATH"] ?? "",
              TMPDIR: root,
              FD_MODEL_GATEWAY_URL: gw.url,
              FD_EDIT_LOOP_COMMANDS: '["fd-check lint"]',
            },
            stdio: ["pipe", "ignore", "ignore"],
          },
        );
        child.on("close", resolve);
        child.stdin.end("write out.txt");
      });
    expect(await run(["--no-shell"])).toBe(0);
    const toolsOf = (call: Seen) =>
      ((call.body?.["tools"] ?? []) as { name: string }[]).map((t) => t.name);
    expect(gw.seen.length).toBeGreaterThan(0);
    for (const call of gw.seen) expect(toolsOf(call)).not.toContain("Bash");
    gw.seen.length = 0;
    expect(await run([])).toBe(0);
    expect(toolsOf(gw.seen[0]!)).toContain("Bash");
    gw.seen.length = 0;
    expect(await run(["--bogus"])).toBe(2);
    expect(gw.seen).toEqual([]);
  }, 60_000);

  it("[FD-AGT-122] runs a permitted command, and denies every chained, redirected or newline-joined variant of it, on the pinned Claude Code", async () => {
    const attempt = async (command: string, permittedList: string[]) => {
      const root = await scratch();
      const checkout = join(root, "checkout");
      await mkdir(checkout);
      const gw = await gateway("", { name: "Bash", input: { command } });
      cleanup.push(gw.close);
      const code = await new Promise<number | null>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--no-warnings", MAIN],
          {
            cwd: checkout,
            env: {
              PATH: process.env["PATH"] ?? "",
              TMPDIR: root,
              FD_MODEL_GATEWAY_URL: gw.url,
              FD_EDIT_LOOP_COMMANDS: JSON.stringify(permittedList),
            },
            stdio: ["pipe", "ignore", "ignore"],
          },
        );
        child.on("close", resolve);
        child.stdin.end("go");
      });
      const result = JSON.stringify(gw.seen.at(-1)?.body?.["messages"]);
      return { code, files: await readdir(checkout), result };
    };
    const ok = await attempt("echo hi", ["echo hi"]);
    expect(ok).toMatchObject({ code: 0, files: [] });
    expect(ok.result).toContain('"content":"hi"');
    const withArgs = await attempt("echo hi there", ["echo hi there"]);
    expect(withArgs.result).toContain('"content":"hi there"');
    for (const hostile of [
      "echo hi && touch p1",
      "echo hi; touch p2",
      "echo hi\ntouch p3",
      "echo hi > p4",
      "echo hi >> p5",
      "echo hi>p6",
      "echo hi 2>p7",
      "touch p8",
    ]) {
      const denied = await attempt(hostile, ["echo hi"]);
      expect(denied.files, hostile).toEqual([]);
      expect(denied.result, hostile).not.toContain('"content":"hi"');
    }
  }, 120_000);
});
