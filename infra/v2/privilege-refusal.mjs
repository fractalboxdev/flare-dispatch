// The pinned executor refuses both startup modes when the job-user filter cannot be installed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chownSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

export async function checkSeccompRefusal(seccompAvailable, unavailableErrno) {
  const scratch = mkdtempSync("/tmp/fd-seccomp-refusal-");
  chmodSync(scratch, 0o711);
  const catalog = "/opt/flare-dispatch/pool-catalog";
  const poolState = "/tmp/fd-executor";
  assert.ok(!existsSync(poolState), "smoke requires a fresh executor state directory");
  const bin = join(scratch, "bin");
  mkdirSync(bin, { mode: 0o755 });
  // The entry's exec preserves these credentials even when the executor refuses startup before /proc inspection.
  const statusFile = join(scratch, "status");
  const argvFile = join(scratch, "argv");
  for (const path of [statusFile, argvFile]) {
    writeFileSync(path, "", { mode: 0o600 });
    chownSync(path, 1000, 1000);
  }
  writeFileSync(
    join(bin, "mameko-device-executor"),
    [
      "#!/bin/sh",
      `cat /proc/$$/status > '${statusFile}'`,
      `printf '%s\\n' "$@" > '${argvFile}'`,
      'exec /usr/local/bin/mameko-device-executor "$@"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  let connections = 0;
  const server = createServer();
  server.on("connection", (socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const listenGuard = createServer();
  try {
    // An occupied pool port makes any bind before privilege refusal fail the test.
    await new Promise((resolve, reject) => {
      listenGuard.once("error", reject);
      listenGuard.listen(8080, "0.0.0.0", resolve);
    });
    for (const mode of ["register", "listen"]) {
      const state = join(scratch, `${mode}-state`);
      const args = [
        "--executor-id",
        "seccomp-refusal",
        "--node",
        "/usr/local/bin/fd-catalog-node",
        "--work-dir",
        state,
        "--job-uid",
        "1001",
        "--job-gid",
        "1001",
        "--job-work-dir",
        join(scratch, `${mode}-jobs`),
        "--catalog-bundle",
        `${catalog}/bundle`,
        "--catalog-sha256",
        readFileSync(`${catalog}/pin`, "utf8").trim(),
        "--catalog-key",
        readFileSync(`${catalog}/key`, "utf8").trim(),
        "--job-runtime",
        "host-process",
        "--allow-host-process",
        "--url",
        `ws://127.0.0.1:${server.address().port}`,
        "--plane-id",
        "smoke",
        "--helper",
        join(scratch, "helper"),
        "--extension",
        "/bin/false",
      ];
      const command =
        mode === "listen" ? "/usr/local/bin/fd-runner" : "/usr/local/bin/mameko-device-executor";
      const commandArgs = mode === "listen" ? [] : args;
      const child = spawn(
        seccompAvailable ? "/opt/flare-dispatch/seccomp-probe" : command,
        seccompAvailable ? ["--deny-seccomp", command, ...commandArgs] : commandArgs,
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            MAMEKO_EXECUTOR_ID: "seccomp-refusal",
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let log = "";
      child.stderr.on("data", (chunk) => {
        log += chunk;
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        const code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        assert.equal(code, 1, `${mode}: ${log}`);
        const errno = seccompAvailable ? "22" : unavailableErrno;
        assert.match(
          log,
          new RegExp(`job-user setpriv: .*\\(os error ${errno}\\)`),
          `${mode}: ${log}`,
        );
        assert.doesNotMatch(log, /cannot listen|job runtime host-process/);
        assert.equal(connections, 0, "startup refusal precedes any registration connection");
        if (mode === "listen") {
          const status = readFileSync(statusFile, "utf8");
          for (const name of ["Uid", "Gid"])
            assert.match(status, new RegExp(`^${name}:\\s*1000\\s+1000\\s+1000\\s+1000$`, "m"));
          assert.match(status, /^NoNewPrivs:\s*1$/m);
          for (const set of ["CapBnd", "CapEff", "CapPrm", "CapInh", "CapAmb"])
            assert.match(status, new RegExp(`^${set}:\\s*00000000000001eb$`, "m"));
          const argv = readFileSync(argvFile, "utf8").trim().split("\n");
          for (const flag of ["--job-uid", "--job-gid"])
            assert.equal(argv[argv.indexOf(flag) + 1], "1001");
          assert.equal(argv[argv.indexOf("--job-work-dir") + 1], "/workspaces");
          console.log("privilege-smoke: pool entry uid and capability assertions pass");
        }
      } finally {
        clearTimeout(timer);
      }
    }
    console.log("privilege-smoke: seccomp refusal before registration and listening pass");
  } finally {
    await new Promise((resolve) => listenGuard.close(resolve));
    server.close();
    rmSync(poolState, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}
