import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  accessCovers,
  HUMAN_PATHS,
  isMachinePath,
  MACHINE_PATHS,
  pathMatches,
  samplePath,
} from "./access-application.ts";
import { MERGE_GATE_CHECKS } from "./drift.ts";

const ROOT = join(import.meta.dirname, "../../..");
type Step = {
  name?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string | number | boolean>;
};
type Job = {
  needs?: string | string[];
  if?: string;
  steps?: Step[];
  uses?: string;
  permissions?: Record<string, string>;
  secrets?: string | Record<string, string>;
  environment?: string;
};
type Workflow = {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": unknown };
  jobs: Record<string, Job>;
};
const workflow = (name: string) =>
  parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8")) as Workflow;
const deploy = workflow("v2-deploy.yml");
const ci = workflow("v2-ci.yml");
const nightly = workflow("v2-nightly.yml");
const stepIndex = (job: Job, match: (s: Step) => boolean) => (job.steps ?? []).findIndex(match);

/** A GitHub Actions path filter or a vitest glob as a regular expression over a repo-relative path. */
const GLOB_TOKENS: Record<string, string> = {
  "**/": "(?:.*/)?",
  "**": ".*",
  "*": "[^/]*",
  "?": "[^/]",
};
const globRegExp = (glob: string) =>
  new RegExp(
    `^${glob
      .split(/(\*\*\/|\*\*|\*|\?)/)
      .map((part) => GLOB_TOKENS[part] ?? part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
      .join("")}$`,
  );
const matchesAny = (globs: readonly string[], path: string) =>
  globs.some((g) => globRegExp(g).test(path));

type PackageJson = {
  name: string;
  exports?: Record<string, string>;
  scripts?: Record<string, string>;
};
const readJson = (path: string) =>
  JSON.parse(readFileSync(join(ROOT, path), "utf8")) as PackageJson;
const workspacePackages = new Map(
  readdirSync(join(ROOT, "packages"))
    .filter((d) => existsSync(join(ROOT, "packages", d, "package.json")))
    .map((d) => [readJson(`packages/${d}/package.json`).name, `packages/${d}`] as const),
);

/**
 * Every repo file the dispatch action runs: its `action.yml`, the lockfile its install step reads, and the transitive
 * closure of `main.ts` over relative and workspace-package imports, with each reached package's `package.json`.
 */
const dispatchActionFiles = () => {
  const files = new Set(["packages/fd/action/action.yml", "pnpm-lock.yaml"]);
  const queue = ["packages/fd/src/action/main.ts"];
  const resolve = (from: string, spec: string): string | undefined => {
    if (spec.startsWith(".")) return relative(ROOT, join(ROOT, dirname(from), spec));
    const pkg = [...workspacePackages.keys()].find((n) => spec === n || spec.startsWith(`${n}/`));
    if (pkg === undefined) return undefined;
    const dir = workspacePackages.get(pkg)!;
    files.add(`${dir}/package.json`);
    const target = readJson(`${dir}/package.json`).exports?.[`.${spec.slice(pkg.length)}`];
    if (target === undefined) throw new Error(`${spec} is not an export of ${pkg}`);
    return join(dir, target);
  };
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(join(ROOT, file), "utf8");
    for (const [, spec] of source.matchAll(/\b(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const target = resolve(file, spec!);
      if (target !== undefined) queue.push(target);
    }
  }
  return [...files].sort();
};
const vitestInclude = async (dir: string) =>
  (
    (await import(join(ROOT, dir, "vitest.config.ts"))) as {
      default: { test: { include: string[] } };
    }
  ).default.test.include;

describe("deploy workflow", () => {
  it("[FD-OPS-008] reads the overlay from one repository secret and fails before its first deploy step without it", () => {
    const job = deploy.jobs["deploy"]!;
    const read = stepIndex(job, (s) => s.name === "Read the operator overlay");
    const run = stepIndex(job, (s) => s.name === "fd deploy");
    expect(read).toBe(0);
    expect(run).toBeGreaterThan(read);
    const step = job.steps![read]!;
    expect(step.env).toEqual({ FD_OPERATOR_OVERLAY: "${{ secrets.FD_OPERATOR_OVERLAY }}" });
    expect(step.run).toContain('if [ -z "$FD_OPERATOR_OVERLAY" ]');
    expect(step.run).toContain("exit 1");
  });

  it("[FD-OPS-011] runs at most one deploy at a time and never cancels a started one", () => {
    expect(deploy.concurrency).toEqual({
      group: "flare-dispatch-v2-deploy",
      "cancel-in-progress": false,
    });
  });

  it("[FD-OPS-030] [FD-OPS-007] a push to the default branch runs the CI commands first, then fd deploy through the one renderer", () => {
    expect(deploy.on["push"]).toEqual({ branches: ["main"] });
    expect(deploy.jobs["ci"]!.uses).toBe("./.github/workflows/v2-ci.yml");
    expect(deploy.jobs["deploy"]!.needs).toBe("ci");
    expect(ci.on).toHaveProperty("workflow_call");
    const run = deploy.jobs["deploy"]!.steps!.find((s) => s.name === "fd deploy")!.run!;
    expect(run).toContain("packages/ops/scripts/fd-operability.ts deploy");
  });

  it("passes the CI it calls each secret by name, and runs deploy and doctor in the production environment", () => {
    const call = deploy.jobs["ci"]!;
    expect(call.secrets).toEqual({
      MAMEKO_DEPLOY_KEY: "${{ secrets.MAMEKO_DEPLOY_KEY }}",
      CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
      FD_R2_CONFORMANCE_API_TOKEN: "${{ secrets.FD_R2_CONFORMANCE_API_TOKEN }}",
    });
    // The called workflow declares every secret its jobs name, so none reads as unset by omission.
    const declared = (ci.on["workflow_call"] as { secrets: Record<string, unknown> }).secrets;
    const named = new Set(
      [...JSON.stringify(ci.jobs).matchAll(/secrets\.(\w+)/g)].map((m) => m[1]!),
    );
    expect(new Set(Object.keys(declared))).toEqual(named);
    for (const name of Object.keys(call.secrets as Record<string, string>))
      expect(named).toContain(name);
    for (const job of ["deploy", "doctor"])
      expect(deploy.jobs[job]!.environment).toBe("production");
    expect(deploy.permissions).toEqual({});
    expect(call.permissions).toEqual({ contents: "read" });
  });

  it("[FD-OPS-025] runs fd doctor every 24 h and raises drift when a check fails", () => {
    expect(deploy.on["schedule"]).toEqual([{ cron: "17 6 * * *" }]);
    const doctor = deploy.jobs["doctor"]!;
    expect(doctor.if).toBe("github.event_name == 'schedule'");
    expect(doctor.steps!.at(-1)!.run).toContain("doctor --overlay");
    expect(doctor.steps!.at(-1)!.run).toContain("--alarm-on-drift");
  });
});

describe("merge gate and nightly", () => {
  it("[FD-OPS-026] [FD-OPS-027] [FD-VER-023] CI runs a job per merge-gate check and a not-required fallback over all of them", () => {
    for (const check of MERGE_GATE_CHECKS) expect(Object.keys(ci.jobs)).toContain(check);
    expect(ci.on).toHaveProperty("pull_request");
    const fallback = ci.jobs["fallback-ci"]!;
    expect(new Set(fallback.needs)).toEqual(
      new Set(
        Object.keys(ci.jobs).filter(
          (j) =>
            j !== "fallback-ci" &&
            j !== "phase-gate" &&
            j !== "phase-gate-records" &&
            j !== "conf-r2",
        ),
      ),
    );
    expect(MERGE_GATE_CHECKS as readonly string[]).not.toContain("fallback-ci");
  });

  it("[FD-VER-028] [FD-VER-029] the phase-gate job fetches the control plane's records into the file the gate reads", () => {
    // The records job holds the credentials and runs the base commit's code; the gate runs the pull request's code
    // over the records it uploads, and holds no credential.
    const records = ci.jobs["phase-gate-records"]!;
    const gate = ci.jobs["phase-gate"]!;
    expect(records.if).toBe("github.event_name == 'pull_request'");
    expect(gate.needs).toBe("phase-gate-records");
    expect(gate.if).toBe("${{ !cancelled() && github.event_name == 'pull_request' }}");

    const checkoutAt = stepIndex(records, (s) => s.uses?.startsWith("actions/checkout@") === true);
    const fetchAt = stepIndex(records, (s) => (s.run ?? "").includes("--fetch"));
    expect(records.steps![checkoutAt]!.with?.["ref"]).toBe(
      "${{ github.event.pull_request.base.sha }}",
    );
    expect(checkoutAt).toBeLessThan(fetchAt);
    // The pull request's phase is read before the checkout, as data, through the API.
    const phaseAt = stepIndex(records, (s) => s.name === "The phase the pull request moves to");
    expect(phaseAt).toBeLessThan(checkoutAt);
    expect(records.steps![phaseAt]!.run).toContain("contents/.github/phase?ref=$GITHUB_SHA");

    const fetchStep = records.steps![fetchAt]!;
    expect(fetchStep.run).toContain(
      'phase-gate.ts --base "$BASE" --to "$TO" --fetch --records "$RUNNER_TEMP/phase-gate/records.json"',
    );
    expect(Object.keys(fetchStep.env ?? {}).sort()).toEqual([
      "BASE",
      "FD_ACCESS_CLIENT_ID",
      "FD_ACCESS_CLIENT_SECRET",
      "FD_OPERATOR_OVERLAY",
      "TO",
    ]);
    // The overlay is the one the deploy reads, so the records come from the control plane it targets.
    expect(fetchStep.env!["FD_OPERATOR_OVERLAY"]).toBe("${{ secrets.FD_OPERATOR_OVERLAY }}");
    const upload = records.steps!.at(-1)!;
    expect(upload.uses).toMatch(/^actions\/upload-artifact@/);
    expect(upload.with).toMatchObject({
      name: "phase-gate-records",
      path: "${{ runner.temp }}/phase-gate/records.json",
    });

    const download = gate.steps!.find((s) => s.uses?.startsWith("actions/download-artifact@"));
    expect(download?.with).toMatchObject({
      pattern: "phase-gate-records",
      path: "${{ runner.temp }}/phase-gate",
    });
    const gateAt = stepIndex(gate, (s) => s.name === "phase-gate");
    expect(gate.steps![gateAt]!.run).toContain('--records "$RUNNER_TEMP/phase-gate/records.json"');
    expect(gate.steps![gateAt]!.run).not.toContain("--fetch");
    expect(JSON.stringify(gate).match(/secrets\.\w+/g)).toEqual(["secrets.MAMEKO_DEPLOY_KEY"]);
  });

  it("[FD-OPS-031] CI renders every spec diagram and builds the documentation site", () => {
    const runs = ci.jobs["docs"]!.steps!.map((s) => s.run ?? "");
    expect(runs).toContain(
      "shopt -s globstar && node apps/docs/scripts/check-diagrams.mjs specs/**/*.md",
    );
    expect(runs).toContain("pnpm --filter @fractalboxdev/flare-dispatch-docs run build");
  });

  it("[FD-VER-020] [FD-VER-021] [FD-VER-024] nightly runs 1,000,000 traces and 10,000 seeds and proposes what fails", () => {
    const diff = nightly.jobs["diff"]!.steps!.map((s) => s.run ?? "").join("\n");
    expect(diff).toContain("harness.ts diff --traces 1000000");
    const sim = nightly.jobs["sim"]!.steps!.map((s) => s.run ?? "").join("\n");
    expect(sim).toContain("harness.ts sim --seeds 10000");
    // A harness job keeps what it found as an artifact; the propose job, which alone can push, opens the pull request.
    for (const job of ["diff", "sim"]) {
      const kept = nightly.jobs[job]!.steps!.at(-1)!;
      expect(kept.uses, job).toMatch(/^actions\/upload-artifact@/);
      expect(kept.with?.["name"], job).toBe(`nightly-${job}`);
    }
    const propose = nightly.jobs["propose"]!;
    expect(propose.needs).toEqual(["diff", "sim"]);
    expect(propose.if).toBe("failure()");
    const proposed = propose.steps!.map((s) => (s.run ?? "").replace(/\\\n\s*/g, " ")).join("\n");
    expect(proposed).toContain(">> formal/regressions.jsonl");
    expect(proposed).toContain(">> test/sim/seeds.jsonl");
    expect(proposed).toContain("gh pr create");
    // It runs no code of the repository: no install, no setup action, and no commit hook.
    expect(propose.steps!.map((s) => s.uses ?? "").filter((u) => u.startsWith("./"))).toEqual([]);
    expect(proposed).not.toMatch(/\bpnpm\b|\bnode\b|\bnpx\b/);
    const commits = [...proposed.matchAll(/\bgit (.*)\bcommit\b/g)].map((m) => m[1]!);
    expect(commits).toHaveLength(2);
    for (const flags of commits) expect(flags).toContain("-c core.hooksPath=/dev/null");
    // Write permissions belong to it alone.
    for (const [name, job] of Object.entries(nightly.jobs))
      if (name !== "propose") expect(job.permissions, name).toEqual({ contents: "read" });
    expect(propose.permissions).toEqual({ contents: "write", "pull-requests": "write" });
    expect(nightly.permissions).toEqual({});
    expect(ci.jobs["diff"]!.steps!.at(-1)!.run).toContain("harness.ts diff --traces 10000");
    expect(ci.jobs["sim"]!.steps!.at(-1)!.run).toContain("harness.ts sim");
    expect(ci.jobs["replay"]!.steps!.at(-1)!.run).toContain("harness.ts replay");
  });

  it("the e2e-local job runs every suite under the control plane's test/e2e-local on every pull request", async () => {
    const job = ci.jobs["e2e-local"]!;
    expect(job.if).toBeUndefined();
    expect(job.steps!.at(-1)!.run).toContain(
      "pnpm --filter @fractalboxdev/flare-dispatch-control-plane run test:e2e-local",
    );
    const app = readJson("apps/control-plane/package.json");
    expect(app.scripts?.["test:e2e-local"]).toBe("vitest run --config vitest.e2e.config.ts");
    const e2e = (
      (await import(join(ROOT, "apps/control-plane/vitest.e2e.config.ts"))) as {
        default: { test: { include: string[] } };
      }
    ).default.test.include;
    expect(matchesAny(e2e, "test/e2e-local/api.test.ts")).toBe(true);
    // `pnpm test` leaves the stack to this job.
    const unit = (
      (await import(join(ROOT, "apps/control-plane/vitest.config.ts"))) as {
        default: { test: { exclude: string[] } };
      }
    ).default.test.exclude;
    expect(matchesAny(unit, "test/e2e-local/api.test.ts")).toBe(true);
  });

  it("[FD-VER-032] the conf job runs mameko's suite on the composed control plane", () => {
    expect(ci.jobs["conf"]!.steps!.at(-1)!.run).toBe(
      "pnpm --filter @fractalboxdev/flare-dispatch-conformance test",
    );
  });

  it("[FD-CACHE-041] the manifest commit's conformance test runs on a real R2 bucket on every event but a pull request, and on Miniflare on every one", () => {
    const conf = ci.jobs["conf"]!;
    expect(conf.if).toBeUndefined();
    expect(conf.steps!.every((s) => s.env === undefined)).toBe(true);
    const real = ci.jobs["conf-r2"]!;
    expect(real.if).toBe("github.event_name != 'pull_request'");
    for (const event of ["push", "merge_group", "workflow_dispatch", "workflow_call"])
      expect(ci.on).toHaveProperty(event);
    const leg = real.steps!.at(-1)!;
    expect(Object.keys(leg.env ?? {}).sort()).toEqual([
      "FD_R2_CONFORMANCE_ACCOUNT_ID",
      "FD_R2_CONFORMANCE_API_TOKEN",
      "FD_R2_CONFORMANCE_BUCKET",
    ]);
    const filter =
      /^pnpm --filter @fractalboxdev\/flare-dispatch-conformance exec vitest run (\S+) -t "([^"]+)"$/.exec(
        leg.run ?? "",
      );
    expect(filter).not.toBeNull();
    // The name filter selects the real-R2 test and leaves the Miniflare one to the conf job.
    const suite = readFileSync(join(ROOT, "packages/conformance", filter![1]!), "utf8");
    const titles = [...suite.matchAll(/"(\[FD-CACHE-041\][^"]*)"/g)].map((m) => m[1]!);
    expect(titles.filter((t) => t.includes(filter![2]!))).toEqual([
      "[FD-CACHE-041] keeps the first committed manifest for a key and answers every later commit duplicate (real R2)",
    ]);
    expect(titles).toHaveLength(2);
  });
});

describe("dispatch action and upgrade gate", () => {
  const fdAction = workflow("fd-action.yml");

  it("[FD-IFC-062] runs the dispatch action's test suite on every pull request that changes a file the action runs", async () => {
    expect(Object.keys(fdAction.on)).toEqual(["pull_request"]);
    const trigger = fdAction.on["pull_request"] as Record<string, unknown>;
    expect(Object.keys(trigger)).toEqual(["paths"]);
    const paths = trigger["paths"] as string[];

    const files = dispatchActionFiles();
    expect(files).toEqual(
      expect.arrayContaining([
        "packages/fd/src/action/run.ts",
        "packages/fd/src/client.ts",
        "packages/api/src/declaration.ts",
        "packages/api/package.json",
      ]),
    );
    expect(files.filter((f) => !matchesAny(paths, f))).toEqual([]);
    expect(matchesAny(paths, "packages/fd/src/action/run.test.ts")).toBe(true);
    expect(matchesAny(paths, ".github/workflows/fd-action.yml")).toBe(true);

    const job = fdAction.jobs["test"]!;
    expect(job.if).toBeUndefined();
    expect(job.steps!.at(-1)!.run).toBe("pnpm --filter @fractalboxdev/flare-dispatch-fd test");
    expect(workspacePackages.get("@fractalboxdev/flare-dispatch-fd")).toBe("packages/fd");
    expect(readJson("packages/fd/package.json").scripts?.["test"]).toBe("vitest run");
    expect(matchesAny(await vitestInclude("packages/fd"), "src/action/run.test.ts")).toBe(true);
  });

  it("[FD-IFC-082] every pull request, an effect version change among them, must pass the HTTP API, fd-<subcommand> and MCP suites over the real effect modules", async () => {
    expect(ci.on["pull_request"] ?? {}).toEqual({});
    const unit = ci.jobs["unit"]!;
    expect(unit.if).toBeUndefined();
    expect(unit.steps!.at(-1)!.run).toBe("pnpm test");
    expect(MERGE_GATE_CHECKS as readonly string[]).toContain("unit");
    expect(readJson("package.json").scripts?.["test"]).toMatch(/^vitest run\b/);

    const projects = ((await import(join(ROOT, "vitest.workspace.ts"))) as { default: string[] })
      .default;
    const suites = {
      "packages/api": ["src/router.test.ts", "src/worker.test.ts", "src/mcp/server.test.ts"],
      "packages/fd": ["src/commands.test.ts", "src/mcp-shim.test.ts"],
    };
    for (const [dir, tests] of Object.entries(suites)) {
      expect(matchesAny(projects, dir)).toBe(true);
      const include = await vitestInclude(dir);
      for (const test of tests) {
        expect(existsSync(join(ROOT, dir, test))).toBe(true);
        expect(matchesAny(include, test)).toBe(true);
      }
    }

    // Each surface is built on the unstable module it names, and no suite replaces an effect module with a mock.
    const imports = (path: string) => readFileSync(join(ROOT, path), "utf8");
    expect(imports("packages/api/src/declaration.ts")).toContain('from "effect/http-api"');
    expect(imports("packages/fd/src/commands.ts")).toContain('from "effect/cli"');
    expect(imports("packages/api/src/mcp/server.ts")).toContain('from "effect/ai"');
    const testFiles = Object.keys(suites).flatMap((dir) =>
      (readdirSync(join(ROOT, dir, "src"), { recursive: true }) as string[])
        .filter((f) => f.endsWith(".test.ts"))
        .map((f) => join(dir, "src", f)),
    );
    expect(testFiles.length).toBeGreaterThan(5);
    expect(testFiles.filter((f) => /vi\.(?:do)?[mM]ock\(\s*["']effect/.test(imports(f)))).toEqual(
      [],
    );
  });
});

describe("Access configuration", () => {
  it("[FD-OPS-088] lists as machine paths every surface whose identity is not the Access JWT alone", () => {
    expect(MACHINE_PATHS.map((m) => m.surface)).toEqual([
      "health",
      "well-known",
      "webhook",
      "dispatch",
      "executor connect",
      "executions list",
      "log",
      "artifact",
      "compile-cache",
      "deploy-claim",
      "model-gateway",
      "provenance executions",
      "provenance subjects",
    ]);
    for (const path of [
      "/v1/webhooks/github",
      "/v1/dispatch/check",
      "/v1/executors/connect",
      "/health",
      "/.well-known/openid-configuration",
      "/v1/executions",
      "/v1/logs/e1",
      "/v1/logs/e1/run.log",
      "/v1/artifacts/a1",
      "/v1/compile-cache/obj/abc",
      "/v1/deploy-claims/e1",
      "/v1/model/completions",
      "/v1/provenance/executions/e1",
      "/v1/provenance/subjects/sha256:abc",
    ])
      expect({ path, machine: isMachinePath(path) }).toEqual({ path, machine: true });
    for (const path of [
      "/",
      "/dashboard",
      "/dashboard/executions/e1",
      "/v1/executions/e1",
      "/v1/executions/e1/failure-summary",
      "/v1/executions/e1/cancel",
      "/v1/executions/e1/artifacts",
      "/v1/executors/register",
      "/v1/ops/health",
      "/v1/github/install/new",
      "/v1/provenance-policy",
      "/v1/provenance-policy/key-history",
      "/v1/provenance/log/checkpoint",
      "/mcp",
    ])
      expect({ path, machine: isMachinePath(path) }).toEqual({ path, machine: false });
  });

  it("[FD-OPS-088] no human path falls under a machine pattern, and no Access application on a human path covers a machine path", () => {
    for (const h of HUMAN_PATHS)
      for (const m of MACHINE_PATHS) {
        expect({
          human: h.path,
          machine: m.path,
          under: pathMatches(m.path, samplePath(h.path)),
        }).toEqual({
          human: h.path,
          machine: m.path,
          under: false,
        });
        expect({
          human: h.path,
          machine: m.path,
          covers: accessCovers(h.path, samplePath(m.path)),
        }).toEqual({
          human: h.path,
          machine: m.path,
          covers: false,
        });
      }
    // The executions list is the exact path; one execution is the wildcard below it.
    expect(accessCovers("/v1/executions/*", "/v1/executions")).toBe(false);
    expect(accessCovers("/v1/executions/*", "/v1/executions/e1/cancel")).toBe(true);
  });

  it("[FD-OPS-088] an Access application path covers what Cloudflare Access covers: itself and every path below it, the bare hostname everything", () => {
    expect(accessCovers("", "/v1/webhooks/github")).toBe(true);
    expect(accessCovers("/*", "/health")).toBe(true);
    expect(accessCovers("/v1/executions", "/v1/executions/e1/cancel")).toBe(true);
    expect(accessCovers("/v1/ops/*", "/v1/ops")).toBe(false);
    expect(accessCovers("/v1/ops/*", "/v1/ops/halt")).toBe(true);
    expect(accessCovers("/dashboard", "/dashboards")).toBe(false);
    expect(accessCovers("/v1/provenance-policy", "/v1/provenance/log/x")).toBe(false);
  });
});
