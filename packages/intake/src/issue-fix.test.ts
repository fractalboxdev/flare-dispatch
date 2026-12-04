import { IssuePrParams, issueDigest } from "@fractalboxdev/flare-dispatch-agentic";
import {
  GithubHttpError,
  type IssueSummary,
  type LabeledEvent,
} from "@fractalboxdev/flare-dispatch-github";
import type { FakeRepo } from "@fractalboxdev/flare-dispatch-github/testing";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  BASE,
  CATALOG,
  harness,
  manifest,
  REPO,
  repoWithManifest,
  testRun,
  type Harness,
} from "./harness.test-support.ts";
import { FIX_PENDING_LABEL, ISSUE_FIX_EVERY_MINUTES } from "./issue-fix.ts";
import { validateManifest } from "./manifest.ts";
import { planTick, runTickUnit, type TickUnit } from "./tick.ts";

const issuePr = testRun("issue-pr", { params: IssuePrParams, input: Schema.Unknown });
const catalog = (name: string) => (name === "issue-pr" ? issuePr : CATALOG[name]);

const AT = Date.UTC(2026, 10, 4, 12, 0, 0);
const unit: TickUnit = { _tag: "issues", installation: 7, scheduledAt: AT, repoIndex: 0 };

const OPTED_IN = manifest([
  { recipe: "issue-pr", triggers: ["issue-label"], params: { maintainerLabel: "fix-ok" } },
]);
const TRUSTED_ONLY = manifest([{ recipe: "issue-pr", triggers: ["issue-label"] }]);

const ISSUE_TITLE = "Readme lacks a fix";
const ISSUE_BODY = "Append a line.";
const issue = (
  number: number,
  association = "MEMBER",
  labels: string[] = [FIX_PENDING_LABEL],
  updatedAt = "2026-11-04T23:00:00Z",
) =>
  ({
    number,
    authorAssociation: association,
    labels,
    updatedAt,
    title: ISSUE_TITLE,
    body: ISSUE_BODY,
  }) satisfies IssueSummary;

let eventId = 100;
const labeled = (label: string, actor: string | null, createdAt: string): LabeledEvent => ({
  id: ++eventId,
  label,
  actor,
  createdAt,
});
const BEFORE = "2026-11-04T11:00:00Z";
const AFTER = "2026-11-04T12:30:00Z";

const setup = (repo: Partial<FakeRepo>, text = OPTED_IN) =>
  harness({
    repos: { [REPO]: repoWithManifest(text, repo) },
    settings: { catalog },
  });

const admitted = async (h: Harness) => (await h.run(runTickUnit(unit))).outcome.executions;
const inputsOf = (h: Harness) =>
  h
    .rows("select inputs_json, input_associations_json, trigger, sha from intake_records")
    .map((r) => ({
      inputs: JSON.parse(String(r["inputs_json"])) as Record<string, unknown>,
      associations: JSON.parse(String(r["input_associations_json"])) as string[],
      trigger: r["trigger"],
      sha: r["sha"],
    }));
/** Concludes every execution, as the executor does once a run ends. */
const conclude = (h: Harness) =>
  h.rows("update mameko_executions set status = 'success' returning id");

const DIGEST = await Effect.runPromise(issueDigest(ISSUE_TITLE, ISSUE_BODY));

describe("issue fixes", () => {
  it("[FD-AGT-134] plans the issue-fix unit every 5 min and pins its execution to the default branch's head with the issue as input", async () => {
    expect(ISSUE_FIX_EVERY_MINUTES).toBe(5);
    const h = await setup({
      issues: [issue(7)],
      labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
    });
    const ids = await admitted(h);
    expect(ids).toHaveLength(1);
    expect(inputsOf(h)).toEqual([
      {
        inputs: {
          repo: { owner: "acme", name: "app" },
          issue: 7,
          baseBranch: "main",
          issueDigest: DIGEST,
        },
        associations: ["MEMBER"],
        trigger: "cron",
        sha: BASE,
      },
    ]);
    expect(h.executions().map((e) => e.run)).toEqual(["issue-pr"]);
    expect(planTick(AT, [7]).map((u) => u._tag)).toContain("issues");
  });

  it("[FD-AGT-134] [FD-IFC-119] starts nothing in a repository whose manifest opts out: no entry, or an entry without the issue-label trigger", async () => {
    const base = {
      issues: [issue(7)],
      labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
    };
    for (const text of [
      manifest([{ recipe: "lint", triggers: ["push"] }]),
      manifest([{ recipe: "issue-pr", triggers: ["dispatch"] }]),
    ]) {
      const h = await setup(base, text);
      expect(await admitted(h)).toEqual([]);
      expect(h.reads.calls.filter((c) => c.startsWith("labelledIssues"))).toEqual([]);
    }
    const none = await harness({ settings: { catalog } });
    expect(await admitted(none)).toEqual([]);
  });

  it("[FD-IFC-119] decodes the entry's maintainerLabel and refuses a malformed one", () => {
    const text = (params: unknown) =>
      JSON.stringify({
        version: 1,
        runs: [{ recipe: "issue-pr", triggers: ["issue-label"], params }],
      });
    const read = (params: unknown) => validateManifest(text(params), 200, catalog);
    expect(read({ maintainerLabel: "fix-ok" })._tag).toBe("Valid");
    expect(read({})._tag).toBe("Valid");
    expect(read({ maintainerLabel: "" })._tag).toBe("Invalid");
    expect(read({ maintainerLabel: "x\ny" })._tag).toBe("Invalid");
  });

  it("[FD-AGT-135] admits an issue whose author is OWNER, MEMBER or COLLABORATOR with no maintainer label", async () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      const h = await setup(
        {
          issues: [issue(7, association)],
          labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
        },
        TRUSTED_ONLY,
      );
      expect(await admitted(h), association).toHaveLength(1);
      expect(inputsOf(h)[0]?.inputs["allowUntrustedAuthor"]).toBeUndefined();
    }
  });

  it("[FD-AGT-135] admits an untrusted author's issue whose maintainer label a write-access actor applied, and sets allowUntrustedAuthor", async () => {
    const h = await setup({
      issues: [issue(7, "NONE", [FIX_PENDING_LABEL, "fix-ok"])],
      labeledEvents: {
        7: [
          labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE),
          labeled("fix-ok", "maintainer", BEFORE),
        ],
      },
      permissions: { maintainer: "write" },
    });
    expect(await admitted(h)).toHaveLength(1);
    expect(inputsOf(h)).toEqual([
      {
        inputs: {
          repo: { owner: "acme", name: "app" },
          issue: 7,
          baseBranch: "main",
          issueDigest: DIGEST,
          allowUntrustedAuthor: true,
        },
        associations: ["NONE"],
        trigger: "cron",
        sha: BASE,
      },
    ]);
  });

  it("[FD-AGT-135] refuses a maintainer label that the latest applier, a triage-role actor, applied, though an earlier applier held write", async () => {
    const h = await setup({
      issues: [issue(7, "NONE", [FIX_PENDING_LABEL, "fix-ok"])],
      labeledEvents: {
        7: [
          labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE),
          labeled("fix-ok", "maintainer", BEFORE),
          labeled("fix-ok", "triager", BEFORE),
        ],
      },
      // GitHub reports the triage role as `read`.
      permissions: { maintainer: "admin", triager: "read" },
    });
    expect(await admitted(h)).toEqual([]);
    expect(h.records()).toEqual([]);
  });

  it("[FD-AGT-135] refuses an untrusted author's issue with no maintainer label, with a label no actor applied, and in an entry that names none", async () => {
    const events = { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] };
    const permissions = { maintainer: "write" as const };
    const without = await setup({ issues: [issue(7, "NONE")], labeledEvents: events, permissions });
    expect(await admitted(without)).toEqual([]);
    const unapplied = await setup({
      issues: [issue(7, "NONE", [FIX_PENDING_LABEL, "fix-ok"])],
      labeledEvents: events,
      permissions,
    });
    expect(await admitted(unapplied)).toEqual([]);
    const unnamed = await setup(
      {
        issues: [issue(7, "NONE", [FIX_PENDING_LABEL, "fix-ok"])],
        labeledEvents: {
          7: [
            labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE),
            labeled("fix-ok", "maintainer", BEFORE),
          ],
        },
        permissions,
      },
      TRUSTED_ONLY,
    );
    expect(await admitted(unnamed)).toEqual([]);
  });

  it("[FD-AGT-138] refuses the issue when the permission read, the event read, the pull request read or the issue list fails", async () => {
    const failure = new GithubHttpError({
      status: 502,
      message: "bad gateway",
      rateLimited: false,
    });
    const repo: Partial<FakeRepo> = {
      issues: [issue(7, "NONE", [FIX_PENDING_LABEL, "fix-ok"])],
      labeledEvents: {
        7: [
          labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE),
          labeled("fix-ok", "maintainer", BEFORE),
        ],
      },
      permissions: { maintainer: "write" },
    };
    for (const read of ["permission", "labeledEvents", "pullsFromBranch", "labelledIssues"]) {
      const h = await setup(repo);
      h.reads.failures.set(`${read} ${REPO}`, failure);
      expect(await admitted(h), read).toEqual([]);
      expect(h.records(), read).toEqual([]);
      h.reads.failures.delete(`${read} ${REPO}`);
      expect(await admitted(h), read).toHaveLength(1);
    }
  });

  it("[FD-AGT-136] admits one execution per application of the label: a second unit, a running execution and a finished one with no new label start nothing", async () => {
    const h = await setup({
      issues: [issue(7)],
      labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
    });
    expect(await admitted(h)).toHaveLength(1);
    // The execution has not concluded.
    expect(await admitted(h)).toEqual([]);
    conclude(h);
    // It concluded and nothing applied the label again.
    expect(await admitted(h)).toEqual([]);
    expect(h.records()).toHaveLength(1);
  });

  it("[FD-AGT-136] admits the issue again when the label is applied after the earlier execution started, and not while a label applied during it waits", async () => {
    const events = [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)];
    const h = await setup({ issues: [issue(7)], labeledEvents: { 7: events } });
    expect(await admitted(h)).toHaveLength(1);
    // Applied again during the first execution: it waits for the execution to conclude.
    events.push(labeled(FIX_PENDING_LABEL, "app[bot]", AFTER));
    expect(await admitted(h)).toEqual([]);
    conclude(h);
    await h.adjust(45 * 60_000);
    expect(await admitted(h)).toHaveLength(1);
    expect(h.records()).toHaveLength(2);
    // A label applied before the second execution started does not start a third.
    conclude(h);
    expect(await admitted(h)).toEqual([]);
  });

  it("[FD-AGT-136] reads no event for an issue that has not changed since its latest execution started", async () => {
    const h = await setup({
      issues: [issue(7)],
      labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
    });
    expect(await admitted(h)).toHaveLength(1);
    conclude(h);
    // The issue's last change is before the execution started.
    h.reads.repos[REPO]!.issues = [issue(7, "MEMBER", [FIX_PENDING_LABEL], BEFORE)];
    const before = h.reads.calls.length;
    expect(await admitted(h)).toEqual([]);
    expect(h.reads.calls.slice(before).filter((c) => c.startsWith("labeledEvents"))).toEqual([]);
    expect(h.reads.calls.slice(before).filter((c) => c.startsWith("pullsFromBranch"))).toEqual([]);
  });

  it("[FD-AGT-140] pins the run to the digest of the issue's title and body at admission", async () => {
    const h = await setup({
      issues: [issue(7)],
      labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
    });
    await admitted(h);
    expect(inputsOf(h)[0]?.inputs["issueDigest"]).toBe(DIGEST);
    expect(DIGEST).not.toBe(await Effect.runPromise(issueDigest(ISSUE_TITLE, "Append two lines.")));
  });

  it("[FD-AGT-136] reads a label applied before the execution started as already served", async () => {
    const h = await setup({
      issues: [issue(7)],
      labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
    });
    await admitted(h);
    conclude(h);
    // Re-applied, but at a time before the first execution started.
    h.reads.repos[REPO]!.labeledEvents[7]!.push(
      labeled(FIX_PENDING_LABEL, "app[bot]", "2026-11-04T11:59:00Z"),
    );
    expect(await admitted(h)).toEqual([]);
  });

  it("[FD-AGT-137] admits nothing while an open pull request has the issue's branch as its head", async () => {
    const h = await setup({
      issues: [issue(7)],
      labeledEvents: { 7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
      branchPulls: { "flare-dispatch/issue-7": [31] },
    });
    expect(await admitted(h)).toEqual([]);
    expect(h.reads.calls).toContain(`pullsFromBranch ${REPO}`);
    h.reads.repos[REPO]!.branchPulls = {};
    expect(await admitted(h)).toHaveLength(1);
  });

  it("[FD-AGT-134] charges each issue the worst case of its reads and continues a unit that reaches the subrequest bound", async () => {
    const numbers = Array.from({ length: 70 }, (_, i) => i + 1);
    const h = await setup({
      issues: numbers.map((n) => issue(n)),
      branchPulls: Object.fromEntries(numbers.map((n) => [`flare-dispatch/issue-${n}`, [n]])),
    });
    const first = await h.run(runTickUnit(unit));
    expect(first.stoppedAt).toBe("subrequests");
    expect(first.next).toMatchObject({ _tag: "issues", repoIndex: 0 });
    const from = (first.next as { issueIndex: number }).issueIndex;
    expect(from).toBeGreaterThan(55);
    expect(from).toBeLessThan(70);
    const second = await h.run(runTickUnit(first.next!));
    expect(second.next).toBeNull();
    const reads = h.reads.calls.filter((c) => c.startsWith("pullsFromBranch"));
    expect(reads).toHaveLength(70);
  });

  it("[FD-AGT-134] leaves issues that concluded and have not changed out of the window, so they never starve a later one", async () => {
    // 120 labelled issues whose runs concluded, then one that was never run.
    const served = Array.from({ length: 120 }, (_, i) => i + 1);
    const h = await setup({
      issues: [...served.map((n) => issue(n, "MEMBER", [FIX_PENDING_LABEL], BEFORE)), issue(500)],
      labeledEvents: { 500: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)] },
    });
    h.db.sqlite.exec(
      `insert into mameko_executions (id, scope_id, run, class, status, enqueued_at)
         select 'e' || value, 'acme/app', 'issue-pr', 'batch', 'success', 1
         from json_each('${JSON.stringify(served)}')`,
    );
    for (const n of served)
      h.db.sqlite.exec(
        `insert into intake_records (execution_id, trigger, run, repo, sha, ref, inputs_json, class, labels_json,
           attempt, family_root, created_at)
         values ('e${n}', 'cron', 'issue-pr', 'acme/app', '${BASE}', 'refs/heads/main', '{"issue":${n}}', 'batch', '[]',
           1, 'e${n}', ${AT})`,
      );
    expect(await admitted(h)).toHaveLength(1);
    expect(inputsOf(h).at(-1)?.inputs["issue"]).toBe(500);
  });

  it("[FD-AGT-137] admits one execution per repository: of two labelled issues one starts, and the other waits for it to conclude", async () => {
    const h = await setup({
      issues: [issue(7), issue(8)],
      labeledEvents: {
        7: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)],
        8: [labeled(FIX_PENDING_LABEL, "app[bot]", BEFORE)],
      },
    });
    expect(await admitted(h)).toHaveLength(1);
    // A later unit finds the repository's execution live.
    expect(await admitted(h)).toEqual([]);
    expect(h.records().map((r) => JSON.parse(String(r["inputs_json"])).issue)).toEqual([7]);
    conclude(h);
    expect(await admitted(h)).toHaveLength(1);
    expect(h.records().map((r) => JSON.parse(String(r["inputs_json"])).issue)).toEqual([7, 8]);
  });
});
