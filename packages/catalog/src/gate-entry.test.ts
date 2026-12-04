// The gate image's entry and its privilege smoke command (specs/executors.md § Container pools). The entry runs from
// the checkout under `sh` with `id`, `install`, `setpriv` and `mameko-device-executor` stubs on PATH that record how
// they were run, so the suite checks the privilege drop without root; the image build runs the smoke command against
// the real entry.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const ENTRY = join(ROOT, "infra/v2/fd-runner");
const SMOKE = "/opt/flare-dispatch/privilege-smoke.sh";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the entry with `id -u` answering `uid`; each stub records its argv, one argument per line. */
const runEntry = async (uid: number, args: readonly string[], env: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "fd-gate-entry-"));
  scratch.push(dir);
  const stub = (name: string, body: string) => {
    writeFileSync(
      join(dir, name),
      ["#!/bin/sh", `printf '%s\\n' "$@" >> '${dir}/${name}.argv'`, body, ""].join("\n"),
    );
    chmodSync(join(dir, name), 0o755);
  };
  stub("id", `echo ${uid}`);
  stub("install", "exit 0");
  stub("setpriv", "exit 0");
  stub("mameko-device-executor", "exit 0");
  const { status, stderr } = await new Promise<{ status: number | null; stderr: string }>(
    (resolve) =>
      execFile(
        "sh",
        [ENTRY, ...args],
        {
          env: {
            PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`,
            ...env,
          },
        },
        (error, _stdout, stderr) =>
          resolve({
            status: error === null ? 0 : typeof error.code === "number" ? error.code : null,
            stderr,
          }),
      ),
  );
  const argv = (name: string) =>
    existsSync(join(dir, `${name}.argv`))
      ? readFileSync(join(dir, `${name}.argv`), "utf8")
          .split("\n")
          .slice(0, -1)
      : undefined;
  return {
    status,
    stderr,
    install: argv("install"),
    setpriv: argv("setpriv"),
    executor: argv("mameko-device-executor"),
  };
};

const DROP = [
  "--reuid=node",
  "--regid=node",
  "--init-groups",
  "--no-new-privs",
  "--bounding-set=-all",
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "env",
  "HOME=/home/node",
];

describe("gate image entry", () => {
  it("[FD-EXEC-104] started as root by a Container pool, creates the work directory and re-runs itself as node with no privilege to gain", async () => {
    const run = await runEntry(0, [], { MAMEKO_EXECUTOR_ID: "pool-1" });
    expect(run.status).toBe(0);
    expect(run.install).toEqual([
      "-d",
      "-o",
      "node",
      "-g",
      "node",
      "-m",
      "0700",
      "/tmp/fd-executor",
      "-d",
      "-o",
      "node",
      "-g",
      "node",
      "-m",
      "0711",
      "/workspaces",
    ]);
    const caps = "-all,+chown,+dac_override,+fowner,+kill,+setgid,+setuid,+setpcap";
    expect(run.setpriv).toEqual([
      ...DROP.map((arg) => (arg.endsWith("=-all") ? arg.replace("=-all", `=${caps}`) : arg)),
      ENTRY,
    ]);
    expect(run.executor).toBeUndefined();
  });

  it("[FD-EXEC-104] started as root for a cloud lease, re-runs itself as node with no privilege to gain and its arguments", async () => {
    const run = await runEntry(0, ["--journal", "/tmp/j"], {});
    expect(run.status).toBe(0);
    expect(run.install).toBeUndefined();
    expect(run.setpriv).toEqual([...DROP, ENTRY, "--journal", "/tmp/j"]);
  });

  it("[FD-EXEC-107] started as another user, starts the device executor only where the process already has no_new_privs and no capability", async () => {
    const run = await runEntry(1000, [], { MAMEKO_EXECUTOR_ID: "pool-1" });
    expect(run.setpriv).toBeUndefined();
    expect(run.install).toBeUndefined();
    {
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("fd-runner: start as root");
      expect(run.executor).toBeUndefined();
    }
  });

  it("[FD-EXEC-105] [FD-EXEC-109] [FD-EXEC-110] [FD-EXEC-111] the gate image build and its smoke commands check real job isolation", () => {
    const manifest = JSON.parse(
      readFileSync(join(ROOT, ".github/flare-dispatch.json"), "utf8"),
    ) as {
      readonly runs: readonly {
        readonly recipe: string;
        readonly params?: {
          readonly images?: readonly {
            readonly dockerfile: string;
            readonly smoke: readonly string[];
          }[];
        };
      }[];
    };
    const gate = manifest.runs
      .flatMap((r) => (r.recipe === "sandbox-image" ? (r.params?.images ?? []) : []))
      .find((i) => i.dockerfile === "infra/v2/Dockerfile.gate");
    expect(gate?.smoke).toContain(SMOKE);
    const dockerfile = readFileSync(join(ROOT, "infra/v2/Dockerfile.gate"), "utf8");
    expect(dockerfile).toContain(`COPY infra/v2/privilege-smoke.sh ${SMOKE}`);
    expect(dockerfile).toMatch(new RegExp(`^RUN ${SMOKE} --build$`, "m"));
    expect(dockerfile).toMatch(/useradd --uid 1001 --gid fd-job [^\n]*fd-job\n/);
    // The image declares no `USER`, so the smoke command and the Container runtime start as root.
    expect(dockerfile).not.toMatch(/^USER /m);
    const smoke = readFileSync(join(ROOT, "infra/v2/privilege-smoke.mjs"), "utf8");
    expect(smoke).toContain('MAMEKO_EXECUTOR_ID: "privilege-smoke"');
    expect(smoke).toContain('type: "exec.lease"');
    expect(smoke).toContain('"00000000000001eb"');
    const entry = readFileSync(ENTRY, "utf8");
    expect(entry).toContain("--job-uid 1001 --job-gid 1001 --job-work-dir /workspaces");
  });
});
