import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_PLACEHOLDER as EGRESS_PLACEHOLDER } from "@fractalboxdev/flare-dispatch-catalog";
import { EditLoop, editLoopUnavailable } from "@fractalboxdev/flare-dispatch-agentic";
import { editLoopLayer, sandboxEnv } from "@fractalboxdev/flare-dispatch-agentic/executor";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  anthropicBaseUrl,
  CREDENTIAL_PLACEHOLDER,
  EDIT_LOOP_MODEL,
  editLoopArgs,
  editLoopEnv,
  exitCodeOf,
  permittedCommands,
} from "./edit-loop.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "main.ts");

describe("the edit loop's command", () => {
  it("[FD-AGT-121] runs Claude Code in print mode, restricted, with the file tools and no MCP server, web tool or git", () => {
    const args = editLoopArgs([]);
    expect(args).toEqual([
      "-p",
      "--model",
      "claude-sonnet-5-5",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "Read,Edit,Write,Glob,Grep",
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "--disallowedTools",
      "WebFetch WebSearch Bash(git:*)",
      "--no-session-persistence",
      "--output-format",
      "json",
    ]);
    // No rule allows a file tool: the checkout's confinement is Claude Code's own for tools no rule allows.
    expect(args).not.toContain("--allowedTools");
  });

  it("[FD-AGT-122] adds Bash only as the exact commands the recipe permits", () => {
    const args = editLoopArgs(["fd-check", "fd-check lint"]);
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Edit,Write,Glob,Grep,Bash");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Bash(fd-check) Bash(fd-check lint)");
    expect(args[args.indexOf("--disallowedTools") + 1]).toContain("Bash(git:*)");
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

describe("the edit loop's result", () => {
  it("[FD-AGT-125] exits 0 for a success result, 127 for an error result or a loop that did not start, and Claude Code's own code otherwise, never 126 or 127", () => {
    const ok = JSON.stringify({ is_error: false, result: "done" });
    expect(exitCodeOf({ started: true, exitCode: 0, stdout: ok })).toBe(0);
    expect(exitCodeOf({ started: true, exitCode: 0, stdout: '{"is_error":true}' })).toBe(127);
    expect(exitCodeOf({ started: true, exitCode: 1, stdout: '{"is_error":true}' })).toBe(127);
    expect(exitCodeOf({ started: false, exitCode: null, stdout: "" })).toBe(127);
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
const gateway = async (target: string) => {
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
                content_block: { type: "tool_use", id: "toolu_1", name: "Write", input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: JSON.stringify({ file_path: target, content: "edited\n" }),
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
    const dir = await mkdtemp(join(tmpdir(), "fd-edit-loop-test-"));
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
});
