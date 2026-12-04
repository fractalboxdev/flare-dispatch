// The image's entry, trusted runner and commands execute real gate-job leases over the pool socket.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chownSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { checkSeccompRefusal } from "./privilege-refusal.mjs";

assert.equal(process.getuid(), 0, "privilege smoke starts as the Container runtime's root user");
const probe = spawnSync("/opt/flare-dispatch/seccomp-probe", [], { encoding: "utf8" });
assert.ok(probe.status === 0 || probe.status === 77, probe.error?.message ?? probe.stderr);
process.stdout.write(probe.stdout);
process.stderr.write(probe.stderr);
await checkSeccompRefusal(probe.status === 0, /errno=(\d+)/.exec(probe.stderr)?.[1]);
if (probe.status === 77) {
  assert.ok(process.argv.includes("--build"), "runtime smoke requires seccomp filter installation");
  assert.ok(
    !process.env.FD_REQUIRE_SECCOMP,
    "native amd64 CI requires seccomp filter installation",
  );
  console.log(`privilege-smoke: skipping job-user launch assertions: ${probe.stderr.trim()}`);
  process.exit(0);
}
const state = "/tmp/fd-executor";
assert.ok(!existsSync(state), "smoke requires a fresh executor state directory");
const scratch = mkdtempSync("/tmp/fd-privilege-");
chmodSync(scratch, 0o711);
const repo = join(scratch, "repo");
execFileSync("git", ["init", "-q", repo]);
writeFileSync(join(repo, "README.md"), "smoke\n");
execFileSync("git", ["-C", repo, "add", "."]);
execFileSync("git", [
  "-C",
  repo,
  "-c",
  "user.name=Smoke",
  "-c",
  "user.email=smoke@example.com",
  "commit",
  "-qm",
  "fixture",
]);
const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
execFileSync("chown", ["-R", "1001:1001", repo]);
const definition = JSON.parse(
  readFileSync("/opt/flare-dispatch/pool-catalog/bundle/manifest.json", "utf8"),
).runs.find((r) => r.name === "gate-job");
assert.ok(definition);
const field = (pid, name) =>
  new RegExp(`^${name}:\\s*(.+)$`, "m")
    .exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]
    .trim();
const live = (pid) => existsSync(`/proc/${pid}/status`) && field(pid, "State")[0] !== "Z";
let archive;
let cacheEntry = null;
let commits = 0;
const store = createServer((request, response) => {
  if (request.method === "PUT") {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      archive = Buffer.concat(chunks);
      response.end();
    });
  } else response.end(archive);
});
await new Promise((resolve) => store.listen(0, "127.0.0.1", resolve));
const objectUrl = `http://127.0.0.1:${store.address().port}/cache`;

try {
  for (const mode of ["success", "restore", "timeout"]) {
    let log = "";
    const child = spawn("/usr/local/bin/fd-runner", [], {
      env: { ...process.env, MAMEKO_EXECUTOR_ID: "privilege-smoke" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", (b) => {
      log += b;
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    let socket;
    try {
      for (let n = 0; ; n++) {
        assert.ok(child.exitCode === null && child.signalCode === null, log);
        if (readFileSync("/proc/net/tcp", "utf8").includes("00000000:1F90 00000000:0000 0A")) break;
        assert.ok(n < 600, `executor did not listen: ${log}`);
        await delay(100);
      }
      for (const name of ["Uid", "Gid"])
        assert.equal(field(child.pid, name).split(/\s+/).join(" "), "1000 1000 1000 1000");
      assert.equal(field(child.pid, "NoNewPrivs"), "1");
      for (const set of ["CapBnd", "CapEff", "CapPrm", "CapInh", "CapAmb"])
        assert.equal(field(child.pid, set), "00000000000001eb");
      const argv = readFileSync(`/proc/${child.pid}/cmdline`, "utf8").split("\0");
      for (const flag of ["--job-uid", "--job-gid"])
        assert.equal(argv[argv.indexOf(flag) + 1], "1001");
      assert.equal(argv[argv.indexOf("--job-work-dir") + 1], "/workspaces");
      writeFileSync(join(state, "private-state"), "executor-private", { mode: 0o600 });
      chownSync(join(state, "private-state"), 1000, 1000);
      socket = new WebSocket("ws://127.0.0.1:8080");
      let runnerChecked = false;
      let pids = [];
      const poll = setInterval(() => {
        const children = readdirSync(`/proc/${child.pid}/task`).flatMap((tid) => {
          try {
            return readFileSync(`/proc/${child.pid}/task/${tid}/children`, "utf8")
              .trim()
              .split(/\s+/)
              .filter(Boolean);
          } catch {
            return [];
          }
        });
        for (const pid of children) {
          if (!existsSync(`/proc/${pid}/status`) || field(pid, "CapEff") !== "000000000000000b")
            continue;
          assert.equal(field(pid, "NoNewPrivs"), "1");
          for (const set of ["CapBnd", "CapPrm", "CapInh", "CapAmb"])
            assert.equal(field(pid, set), "000000000000000b");
          runnerChecked = true;
        }
        for (const dir of readdirSync("/workspaces")) {
          const marker = join("/workspaces", dir, "timeout-pids");
          if (existsSync(marker)) pids = readFileSync(marker, "utf8").trim().split(" ").map(Number);
        }
      }, 20);
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`lease did not finish: ${log}`)), 60_000);
        socket.onerror = () => reject(new Error(`pool socket failed: ${log}`));
        socket.onmessage = ({ data }) => {
          const m = JSON.parse(data);
          const send = (frame) => socket.send(JSON.stringify(frame));
          switch (m.type) {
            case "session.hello":
              send({
                type: "session.welcome",
                id: "welcome",
                version: 1,
                server_now: Date.now(),
                heartbeat_ms: 1000,
                lease_ttl_ms: 90_000,
                held: [],
                drain: false,
              });
              break;
            case "exec.claim":
              send({
                type: "exec.lease",
                id: "lease",
                execution_id: `privilege-${mode}`,
                epoch: 1,
                run: definition.name,
                run_digest: definition.run_digest,
                run_version: definition.version ?? "2.0.0",
                workflow_version: 1,
                attempt: 0,
                request_context: null,
                image_digest: "sha256:smoke",
                scope_id: "smoke/repo",
                class: "batch",
                deadline_at: Date.now() + 60_000,
                server_now: Date.now(),
                progress_timeout_ms: 0,
                credentials: {},
                cache_namespaces: { read: ["exec/smoke"], write: "exec/smoke" },
                upload_grant: null,
                nonce: "fixture",
                checkpoints: null,
                inputs: {
                  repo,
                  sha,
                  ref: "refs/heads/main",
                  trigger: "push-default",
                  key: "privilege",
                  timeoutSec: mode === "timeout" ? 3 : 30,
                  ...(mode === "timeout"
                    ? {}
                    : { cache: [{ key: "privilege", paths: ["cache-data"] }] }),
                  command: `node /opt/flare-dispatch/privilege-job.mjs ${mode} ${child.pid} ${state}`,
                  install: `node /opt/flare-dispatch/privilege-job.mjs install ${child.pid} ${state}`,
                },
              });
              break;
            case "exec.egress":
              send({ type: "exec.egress.ack", id: "egress", ref: m.id, status: "accepted" });
              break;
            case "exec.cache.lookup":
              send({ type: "exec.cache.lookup.ack", id: "lookup", ref: m.id, entry: cacheEntry });
              break;
            case "exec.presign":
              send({
                type: "exec.presign.ack",
                id: "presign",
                ref: m.id,
                urls: [{ url: objectUrl }],
              });
              break;
            case "exec.cache.commit":
              cacheEntry = m.manifest;
              commits++;
              send({ type: "exec.cache.commit.ack", id: "commit", ref: m.id, status: "accepted" });
              break;
            case "exec.result":
              send({ type: "exec.result.ack", id: "result", ref: m.id, status: "accepted" });
              clearTimeout(timer);
              resolve(m.outcome);
              break;
          }
        };
      }).finally(() => clearInterval(poll));
      assert.ok(
        runnerChecked,
        `the trusted catalogue child drops identity and signalling capabilities: ${JSON.stringify(result)}\n${log}`,
      );
      assert.equal(readFileSync(join(state, "private-state"), "utf8"), "executor-private");
      if (mode !== "timeout")
        assert.equal(result.status, "success", `${JSON.stringify(result)}\n${log}`);
      else {
        assert.equal(result.status, "failure", JSON.stringify(result));
        assert.equal(result.reason, "timeout: job", `${JSON.stringify(result)}\n${log}`);
        assert.equal(pids.length, 2, `timeout command did not start its process tree: ${log}`);
        for (const pid of pids) assert.ok(!live(pid), `timed-out descendant ${pid} remains alive`);
      }
    } finally {
      socket?.close();
      child.kill("SIGTERM");
      await exited;
      rmSync(state, { recursive: true, force: true });
    }
  }
  assert.equal(commits, 2, "both successful jobs save their job-owned cache");
  console.log(
    "privilege-smoke: job uid, private state, empty job capabilities and whole-tree timeout pass",
  );
} finally {
  store.close();
  rmSync(scratch, { recursive: true, force: true });
}
