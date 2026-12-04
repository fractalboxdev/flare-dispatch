import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";

/** The registry action authenticates and configures installs against a fake curl. */
const pin = fileURLToPath(
  new URL("../../../.github/actions/registry-proxy/pin.sh", import.meta.url),
);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const dirs: Array<string> = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Step = {
  uses?: string;
  run?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
  with?: Record<string, string>;
};
type Workflow = {
  jobs: Record<string, { steps?: Step[]; uses?: string; secrets?: Record<string, string> }>;
};
const proxy = /(^|\/)\.github\/actions\/registry-proxy(@\S+)?$/;
const installs = (step: Step): boolean => {
  if (step.uses?.startsWith("./") && !proxy.test(step.uses)) {
    const action = parse(readFileSync(join(root, step.uses, "action.yml"), "utf8")) as {
      runs: { steps: Step[] };
    };
    return action.runs.steps.some(installs);
  }
  return (
    step.uses?.startsWith("pnpm/action-setup@") === true ||
    /\b(?:npm\s+(?:ci|install)|pnpm\s+(?:i|install|add)|npx\b|pip3?\s+install|uv\s+(?:sync|pip\s+install)|corepack\s+(?:enable|prepare|install))\b/.test(
      step.run ?? "",
    )
  );
};

describe("CI registry routing", () => {
  it("[FD-VER-041] authenticates every installing job before bootstrap, including composite installs", () => {
    let jobs = 0;
    for (const file of readdirSync(join(root, ".github/workflows"))) {
      const workflow = parse(
        readFileSync(join(root, ".github/workflows", file), "utf8"),
      ) as Workflow;
      for (const [name, job] of Object.entries(workflow.jobs)) {
        const steps = job.steps ?? [];
        const first = steps.findIndex(installs);
        if (first === -1) continue;
        jobs++;
        const index = steps.findIndex((s) => proxy.test(s.uses ?? ""));
        expect(index, `${file}: ${name}`).toBeGreaterThanOrEqual(0);
        expect(index, `${file}: ${name}`).toBeLessThan(first);
        expect(steps[index]!.with).toEqual({
          url: "${{ vars.REGISTRY_PROXY_URL }}",
          token: "${{ secrets.REGISTRY_PROXY_TOKEN }}",
        });
        expect(steps[index]!.if).toBeUndefined();
        expect(steps[index]!["continue-on-error"]).toBeUndefined();
      }
      for (const job of Object.values(workflow.jobs).filter((j) => j.uses?.includes("v2-ci.yml")))
        expect(job.secrets?.REGISTRY_PROXY_TOKEN).toBe("${{ secrets.REGISTRY_PROXY_TOKEN }}");
    }
    expect(jobs).toBeGreaterThan(20);
  });
});

const fakeCurl = `#!/usr/bin/env bash
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output) out="$2"; shift 2 ;;
    *) echo "$1" >> "$FAKE_DIR/curl-args"; shift ;;
  esac
done
[ -n "$out" ] && printf '{"username":"ci:owner/repo"}' > "$out"
[ "$FAKE_STATUS" = "unreachable" ] && { printf '000'; exit 7; }
printf '%s' "$FAKE_STATUS"
`;

const lockfile = `packages:

  '@acme/private@1.0.0':
    resolution: {integrity: sha512-aa==, tarball: https://npm.pkg.github.com/download/@acme/private/1.0.0/abc123}

  left-pad@1.3.0:
    resolution: {integrity: sha512-bb==}
`;

const runPin = (env: Record<string, string>, status = "200") => {
  mkdirSync(join(root, ".tmp"), { recursive: true });
  const dir = mkdtempSync(join(root, ".tmp", "registry-pin-"));
  dirs.push(dir);
  writeFileSync(join(dir, "curl"), fakeCurl);
  chmodSync(join(dir, "curl"), 0o755);
  writeFileSync(join(dir, "github_env"), "");
  mkdirSync(join(dir, "ws", "sub"), { recursive: true });
  writeFileSync(join(dir, "ws", "pnpm-lock.yaml"), lockfile);
  writeFileSync(join(dir, "ws", "sub", "pnpm-lock.yaml"), lockfile);
  const result = spawnSync("bash", [pin], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env["PATH"] ?? ""}`,
      RUNNER_TEMP: dir,
      GITHUB_ENV: join(dir, "github_env"),
      GITHUB_WORKSPACE: join(dir, "ws"),
      FAKE_DIR: dir,
      FAKE_STATUS: status,
      ...env,
    },
  });
  return {
    dir,
    status: result.status,
    out: `${result.stdout}${result.stderr}`,
    githubEnv: readFileSync(join(dir, "github_env"), "utf8"),
  };
};

const good = {
  REGISTRY_PROXY_URL: "https://proxy.example/",
  REGISTRY_PROXY_TOKEN: "srp_abc-DEF_123",
};

// Each test spawns bash, a stub curl and a few coreutils: about 0.2 s on an idle
// machine, but process start-up stretches to tens of seconds under heavy load.
describe("pin.sh", { timeout: 120_000 }, () => {
  it("[FD-VER-041] points npm, pnpm, Corepack, pip and uv at the proxy and prints neither origin nor token", () => {
    const r = runPin(good);
    expect(r.status).toBe(0);
    expect(r.githubEnv.trim().split("\n")).toEqual([
      `NPM_CONFIG_USERCONFIG=${r.dir}/registry-proxy/npmrc`,
      "NPM_CONFIG_REGISTRY=https://proxy.example/npm/",
      "COREPACK_NPM_REGISTRY=https://proxy.example/npm",
      "COREPACK_NPM_TOKEN=srp_abc-DEF_123",
      "PIP_INDEX_URL=https://ci:srp_abc-DEF_123@proxy.example/pypi/simple/",
      "UV_DEFAULT_INDEX=https://ci:srp_abc-DEF_123@proxy.example/pypi/simple/",
    ]);
    const npmrc = join(r.dir, "registry-proxy", "npmrc");
    expect(readFileSync(npmrc, "utf8")).toBe(
      "registry=https://proxy.example/npm/\n//proxy.example/npm/:_authToken=srp_abc-DEF_123\n",
    );
    expect(statSync(npmrc).mode & 0o777).toBe(0o600);
    const curlArgs = readFileSync(join(r.dir, "curl-args"), "utf8").split("\n");
    expect(curlArgs).toContain("https://proxy.example/npm/-/whoami");
    expect(curlArgs).toContain("Authorization: Bearer srp_abc-DEF_123");
    const printed = r.out.replace("::add-mask::srp_abc-DEF_123", "");
    expect(printed).not.toContain("srp_abc-DEF_123");
    expect(printed).not.toContain("proxy.example");
    expect(printed).toContain("as ci:owner/repo; 2 GitHub Packages lockfile entries");
  });

  it("makes GitHub Packages tarball URLs in every pnpm lockfile relative, so they resolve against the proxy", () => {
    const r = runPin(good);
    for (const lock of ["pnpm-lock.yaml", "sub/pnpm-lock.yaml"]) {
      const text = readFileSync(join(r.dir, "ws", lock), "utf8");
      expect(text).toContain(
        "resolution: {integrity: sha512-aa==, tarball: download/@acme/private/1.0.0/abc123}",
      );
      expect(text).toContain("resolution: {integrity: sha512-bb==}");
      expect(existsSync(join(r.dir, "ws", `${lock}.orig`))).toBe(false);
    }
  });

  it.each([
    ["an empty url", { ...good, REGISTRY_PROXY_URL: "" }, "200", /url input is empty/],
    ["an empty token", { ...good, REGISTRY_PROXY_TOKEN: "" }, "200", /token input is empty/],
    [
      "a url with a path",
      { ...good, REGISTRY_PROXY_URL: "https://proxy.example/npm/" },
      "200",
      /bare https/,
    ],
    ["an http url", { ...good, REGISTRY_PROXY_URL: "http://proxy.example" }, "200", /bare https/],
    [
      "a token with a newline",
      { ...good, REGISTRY_PROXY_TOKEN: "a\nNPM_CONFIG_REGISTRY=x" },
      "200",
      /base64url/,
    ],
    ["a refused token", good, "401", /refused the token/],
    ["an unavailable proxy", good, "502", /answered 502/],
    ["an unreachable proxy", good, "unreachable", /answered unreachable/],
  ])("[FD-VER-042] fails the job on %s and exports nothing", (_, env, status, message) => {
    const r = runPin(env, status);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(message);
    expect(r.out).toContain("does not fall back to a public registry");
    expect(r.out).toContain(
      "A fork pull request needs a maintainer to run it from a branch in this repository",
    );
    expect(r.githubEnv).toBe("");
    expect(readFileSync(join(r.dir, "ws", "pnpm-lock.yaml"), "utf8")).toBe(lockfile);
  });

  it("[FD-VER-042] writes no npmrc before the inputs check out", () => {
    const r = runPin({ ...good, REGISTRY_PROXY_URL: "" });
    expect(existsSync(join(r.dir, "registry-proxy"))).toBe(false);
  });
});
