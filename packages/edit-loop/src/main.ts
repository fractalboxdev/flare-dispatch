// `fd-edit-loop`: the gate image's coding-agent entry (specs/runs/agentic.md FD-AGT-121). The runner starts it with the
// checkout as its working directory and the prompt on stdin; its exit code is the result. `--version` prints the pinned
// Claude Code's version, which the image build checks.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  anthropicBaseUrl,
  COMMANDS_ENV,
  editLoopArgs,
  editLoopEnv,
  EXIT_UNAVAILABLE,
  exitCodeOf,
  extraCaOf,
  guardSettings,
  EXIT_USAGE,
  GATEWAY_ENV,
  parseArgs,
  USAGE,
  permittedCommands,
} from "./edit-loop.ts";

interface Run {
  readonly started: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
}

/** The pinned package's manifest and its native binary. */
const claudeCode = async () => {
  const manifest = createRequire(import.meta.url).resolve("@anthropic-ai/claude-code/package.json");
  const { version } = JSON.parse(await readFile(manifest, "utf8")) as { version: string };
  return { version, executable: join(dirname(manifest), "bin", "claude.exe") };
};

/** Runs `executable`, writing `stdin` to it and passing its output through; its stdout is also returned. */
const run = (
  executable: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly stdin?: string },
): Promise<Run> =>
  new Promise((resolve) => {
    const child = spawn(executable, [...args], {
      env: options.env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    let stdout = "";
    let started = true;
    child.on("error", () => {
      started = false;
      resolve({ started, exitCode: null, stdout });
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      process.stdout.write(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.on(signal, () => child.kill(signal));
    child.on("close", (exitCode) => resolve({ started, exitCode, stdout }));
  });

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

const main = async (): Promise<number> => {
  const args = parseArgs(process.argv.slice(2));
  if (args === null) {
    console.error(`fd-edit-loop: unknown argument\n${USAGE}`);
    return EXIT_USAGE;
  }
  const claude = await claudeCode().catch(() => null);
  if (args.version) {
    if (claude === null) return fail("the pinned Claude Code is not installed");
    const result = await run(claude.executable, ["--version"], {
      env: { PATH: process.env["PATH"] ?? "" },
    });
    if (!result.started || result.exitCode !== 0 || !result.stdout.startsWith(`${claude.version} `))
      return fail(`the Claude Code binary does not report the pinned version ${claude.version}`);
    return 0;
  }
  if (claude === null) return fail("the pinned Claude Code is not installed");
  const baseUrl = anthropicBaseUrl(process.env[GATEWAY_ENV]);
  if (baseUrl === undefined) return fail(`${GATEWAY_ENV} names no model route`);
  const commands = args.noShell ? [] : permittedCommands(process.env[COMMANDS_ENV]);
  if (commands === null) return fail(`${COMMANDS_ENV} is not a list of exact commands`);
  const prompt = await readStdin();
  // Claude Code's configuration and home live in a directory this run creates and removes, so nothing it writes outlives
  // the loop or lands outside the checkout.
  const configDir = await mkdtemp(join(tmpdir(), "fd-edit-loop-"));
  try {
    let settings: string | undefined;
    if (commands.length > 0) {
      const permittedFile = join(configDir, "permitted.json");
      settings = join(configDir, "guard-settings.json");
      await writeFile(permittedFile, JSON.stringify(commands));
      await writeFile(
        settings,
        guardSettings({
          node: process.execPath,
          script: join(dirname(fileURLToPath(import.meta.url)), "bash-guard.ts"),
          permittedFile,
        }),
      );
    }
    const checkout = await realpath(process.cwd());
    const result = await run(claude.executable, editLoopArgs(commands, checkout, settings), {
      env: editLoopEnv(process.env, {
        baseUrl,
        configDir,
        extraCa: extraCaOf(process.env, existsSync),
      }),
      stdin: prompt,
    });
    return exitCodeOf(result);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
};

const fail = (message: string): number => {
  console.error(`fd-edit-loop: ${message}`);
  return EXIT_UNAVAILABLE;
};

process.exitCode = await main();
