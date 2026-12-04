// Runs through the catalogue's command service and mameko's job-user launcher.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

const [mode, executor, state] = process.argv.slice(2);
assert.equal(process.getuid(), 1001);
assert.equal(process.getgid(), 1001);
assert.deepEqual(process.getgroups(), [1001]);
const status = readFileSync("/proc/self/status", "utf8");
assert.match(status, /^NoNewPrivs:\s*1$/m);
for (const set of ["CapBnd", "CapEff", "CapPrm", "CapInh", "CapAmb"])
  assert.match(status, new RegExp(`^${set}:\\s*0{16}$`, "m"));
for (const signal of [0, "SIGCONT"])
  assert.throws(() => process.kill(Number(executor), signal), { code: "EPERM" });
assert.throws(() => readFileSync(`/proc/${executor}/environ`), { code: "EACCES" });
assert.throws(() => readdirSync(state), { code: "EACCES" });
assert.throws(() => readFileSync(join(state, "private-state")), { code: "EACCES" });
assert.throws(() => writeFileSync(join(state, "private-state"), "changed"), { code: "EACCES" });
assert.throws(() => writeFileSync(join(state, "job-write"), "changed"), { code: "EACCES" });
assert.match(process.env.HOME, /^\/workspaces\/w-/);
assert.equal(tmpdir(), process.env.HOME);
const cwd = relative(process.env.HOME, process.cwd());
assert.ok(cwd !== ".." && !cwd.startsWith("../") && !isAbsolute(cwd));
const scratch = mkdtempSync(join(tmpdir(), ".smoke-"));
writeFileSync(join(scratch, "working-file"), "job");
rmSync(scratch, { recursive: true });
if (mode === "install") {
  mkdirSync("install-links", { mode: 0o700 });
  writeFileSync("install-links/value", "installed", { mode: 0o600 });
  linkSync("install-links/value", "install-links/alias");
  process.exit(0);
}
assert.equal(statSync("install-links/value").uid, 1001);
assert.equal(statSync("install-links/value").nlink, 2);
if (mode === "timeout") {
  process.on("SIGTERM", () => {});
  // A nonleader descendant cannot escape through setsid.
  const escape = spawnSync("sh", ["-c", "setsid true"], { encoding: "utf8" });
  assert.notEqual(escape.status, 0);
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"],
    { stdio: "inherit" },
  );
  assert.ok(child.pid);
  writeFileSync(join(process.env.HOME, "timeout-pids"), `${process.pid} ${child.pid}`);
  setInterval(() => {}, 1000);
} else {
  if (mode === "restore") {
    assert.equal(readFileSync("cache-data/value", "utf8"), "cached");
    assert.equal(statSync("cache-data/value").uid, 1001);
    writeFileSync("cache-data/value", "restored");
  } else {
    mkdirSync("cache-data", { mode: 0o700 });
    writeFileSync("cache-data/value", "cached", { mode: 0o600 });
  }
  const version = spawnSync("fd-edit-loop", ["--version"], { encoding: "utf8" });
  assert.equal(version.status, 0, version.stderr);
  const pin = JSON.parse(
    readFileSync("/opt/flare-dispatch/packages/edit-loop/package.json", "utf8"),
  ).dependencies["@anthropic-ai/claude-code"];
  assert.equal(version.stdout.trim(), `${pin} (Claude Code)`);
  assert.equal(spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" }).status, 0);
  writeFileSync("job-result", "job-user-ok");
}
