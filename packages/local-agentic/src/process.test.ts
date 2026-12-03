import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import { LocalProcess, LocalProcessLive } from "./process.ts";

const running = (pid: number) => {
  const result = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  return result.status === 0 && !result.stdout.trim().startsWith("Z");
};

const waitFor = async (predicate: () => boolean) => {
  const deadline = Date.now() + 1000;
  while (!predicate() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(predicate()).toBe(true);
};

const run = (script: string, cwd: string, timeoutMs: number) =>
  Effect.gen(function* () {
    const process = yield* LocalProcess;
    return yield* process.run("sh", ["-c", script], { cwd, timeoutMs });
  }).pipe(Effect.provide(LocalProcessLive));

describe.skipIf(process.platform === "win32")("local process trees", () => {
  it("answers started: false for an argument list past the system's limit, never a defect", async () => {
    const result = await Effect.runPromise(run(`: ${"x".repeat(4 * 1024 * 1024)}`, tmpdir(), 5000));
    expect(result.started).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain("E2BIG");
  });

  it("[FD-IFC-108] ends descendants retaining stdio when the command times out", async () => {
    const start = Date.now();
    const result = await Effect.runPromise(run("sleep 3 & echo $!; wait", tmpdir(), 50));
    const pid = Number(result.stdout.trim());
    expect(result.started).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - start).toBeLessThan(1500);
    expect(pid).toBeGreaterThan(0);
    await waitFor(() => !running(pid));
  });

  it("[FD-IFC-118] ends what a check left running in the background once it exits, and only where asked", async () => {
    const background = (reapGroup: boolean) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const local = yield* LocalProcess;
          return yield* local.run("sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo $!"], {
            cwd: tmpdir(),
            timeoutMs: 60000,
            reapGroup,
          });
        }).pipe(Effect.provide(LocalProcessLive)),
      ).then((r) => Number(r.stdout.trim()));
    const kept = await background(false);
    try {
      expect(running(kept)).toBe(true);
    } finally {
      process.kill(kept, "SIGKILL");
    }
    const reaped = await background(true);
    await waitFor(() => !running(reaped));
  });

  it("[FD-IFC-108] waits for descendant termination when an execution is interrupted", async () => {
    const root = mkdtempSync(join(tmpdir(), "fd-process-"));
    const pidFile = join(root, "child.pid");
    const fiber = Effect.runFork(run("sleep 30 & echo $! > child.pid; wait", root, 60000));
    let pid = 0;
    try {
      await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
      pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(running(pid)).toBe(true);
      const start = Date.now();
      await Effect.runPromise(Fiber.interrupt(fiber));
      expect(Date.now() - start).toBeLessThan(1500);
      await waitFor(() => !running(pid));
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
      if (pid > 0 && running(pid)) process.kill(pid, "SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });
});
