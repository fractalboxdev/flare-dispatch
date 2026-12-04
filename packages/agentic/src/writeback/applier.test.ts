import { createHash } from "node:crypto";
import type { IntentRow } from "@fractalboxdev/mameko-ports";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import type { Manifest, WritebackSpec } from "../staged-write/manifest.ts";
import { agenticWriteback } from "../recipes/catalog.ts";
import { CI_TRIAGE_BRANCH } from "../recipes/ci-triage-pr.ts";
import { improveBranch } from "../recipes/improve-pr.ts";
import { RELEASE_NOTES_BRANCH } from "../recipes/release-notes.ts";
import { SELF_HEAL_LABELS, selfHealBranch } from "../recipes/self-heal-pr.ts";
import { SPEC_DRIFT_BRANCH } from "../recipes/spec-drift-pr.ts";
import { TRIAGE_PRS_BRANCH } from "../recipes/triage-prs.ts";
import {
  applyPrClose,
  applyPrPropose,
  branchDeclared,
  executionTrailer,
  labelsDeclared,
  lookupPrPropose,
  prProposePayload,
  refusalView,
  StagedWriteReadFailed,
  WritebackRecords,
  type LoadedBlob,
} from "./applier.ts";
import { BASE_SHA, fakeGitLayer, fakeRepo, type FakeRepo } from "./fake-git.test-support.ts";
import { writebackRecordsLayer } from "./records.ts";
import { artifactPath, memoryBucket, recordsDb } from "./records.test-support.ts";
import { DEFAULT_MAX_BYTES, stagedBlobName } from "../staged-write/manifest.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const enc = (text: string) => new TextEncoder().encode(text);

const writeback: WritebackSpec = {
  branch: "flare-dispatch/spec-drift",
  baseBranch: "main",
  allowlist: ["specs/**"],
  allowSensitivePaths: false,
  allowWorkflows: false,
};

const files: Record<string, string> = { "specs/a.md": "# A\n", "specs/b.md": "# B\n" };

const manifest = (over: Partial<Manifest> = {}): Manifest => ({
  branch: "flare-dispatch/spec-drift",
  baseBranch: "main",
  baseCommit: BASE_SHA,
  message: "docs(specs): reconcile",
  pr: { title: "Reconcile specs", body: "Drift found.", draft: true, labels: ["spec-drift"] },
  entries: Object.entries(files).map(([path, text]) => ({
    path,
    mode: "100644",
    digest: sha256(enc(text)),
  })),
  ...over,
});

const row = (m: Manifest): IntentRow => ({
  executionId: "x1",
  scopeId: "scope",
  intentKey: "cp:pr:propose",
  kind: "pr.propose",
  payload: {
    executionId: "x1",
    run: "spec-drift-pr",
    repo: { owner: "o", name: "r" },
    manifest: m,
  },
  payloadDigest: "d",
  effectClass: "adoptable",
  attempts: 0,
});

const recordsLayer = (
  opts: {
    blobs?: Record<string, string>;
    modelCalls?: boolean;
    fail?: boolean;
    /** The run the executions row records; null for no row, `fail` for a failed read. */
    run?: string | null | "fail";
    /** The issue the execution's inputs name; null for none. */
    issue?: number | null | "fail";
  } = {},
) =>
  Layer.succeed(WritebackRecords, {
    blobs: (_x, entries) =>
      opts.fail === true
        ? Effect.fail(new StagedWriteReadFailed({ source: "artifacts", detail: "down" }))
        : Effect.succeed(
            entries.flatMap((e): LoadedBlob[] => {
              const text = (opts.blobs ?? files)[e.path];
              if (text === undefined) return [];
              const bytes = enc(text);
              return [{ path: e.path, digest: sha256(bytes), size: bytes.length, text, bytes }];
            }),
          ),
    modelCalls: () => Effect.succeed(opts.modelCalls ?? false),
    issuedCredentials: () => Effect.succeed([]),
    issueOf: () =>
      opts.issue === "fail"
        ? Effect.fail(new StagedWriteReadFailed({ source: "intake", detail: "down" }))
        : Effect.succeed(opts.issue === undefined ? null : opts.issue),
    runOf: () =>
      opts.run === "fail"
        ? Effect.fail(new StagedWriteReadFailed({ source: "executions", detail: "down" }))
        : Effect.succeed(opts.run === undefined ? "spec-drift-pr" : opts.run),
  });

const config = {
  writebackFor: (run: string) =>
    run === "spec-drift-pr"
      ? { writeback, declaresModel: true, labels: ["spec-drift"] }
      : undefined,
  appLogin: "flare-dispatch[bot]",
};

const apply = (repo: FakeRepo, m: Manifest, records = recordsLayer()) =>
  Effect.runPromise(
    applyPrPropose(config)(row(m)).pipe(Effect.provide(Layer.merge(fakeGitLayer(repo), records))),
  );

const WRITES = [
  "createBlob",
  "createTree",
  "createCommit",
  "createRef",
  "updateRef",
  "createPull",
  "updatePull",
  "addLabels",
];

describe("pr.propose", () => {
  it("[FD-AGT-034] the binding returns the manifest of a success result with a staged write, and none otherwise", () => {
    const base = { executionId: "x1", run: "spec-drift-pr", repo: { owner: "o", name: "r" } };
    expect(prProposePayload({ ...base, outcome: "success", stagedWrite: manifest() })).toEqual({
      _tag: "payload",
      payload: { ...base, manifest: manifest() },
    });
    expect(prProposePayload({ ...base, outcome: "success" })).toEqual({ _tag: "none" });
    expect(prProposePayload({ ...base, outcome: "failure", stagedWrite: manifest() })).toEqual({
      _tag: "none",
    });
  });

  it("[FD-AGT-035] [FD-AGT-013] [FD-GH-083] commits each blob byte for byte on the base commit and opens a draft pull request", async () => {
    const repo = fakeRepo();
    const answer = await apply(repo, manifest());
    expect(answer).toEqual({ _tag: "applied", externalRef: "https://github.com/o/r/pull/1" });
    expect([...repo.blobs.values()].map((b) => new TextDecoder().decode(b)).sort()).toEqual([
      "# A\n",
      "# B\n",
    ]);
    const head = repo.refs.get("flare-dispatch/spec-drift") as string;
    const commit = repo.commits.get(head);
    expect(commit?.parents).toEqual([BASE_SHA]);
    expect(commit?.message).toContain(executionTrailer("x1"));
    expect(repo.pulls[0]).toMatchObject({
      draft: true,
      base: "main",
      head: "flare-dispatch/spec-drift",
      labels: ["spec-drift"],
    });
  });

  describe("issue-pr", () => {
    const issuePr = {
      writebackFor: (run: string) => (run === "issue-pr" ? agenticWriteback(run) : undefined),
      appLogin: "flare-dispatch[bot]",
    };
    const fix = (branch: string) =>
      manifest({
        branch,
        message: "fix(specs): correct the table",
        pr: { title: "fix(specs): correct the table", body: "Closes #7", draft: true, labels: [] },
      });
    const issueRow = (m: Manifest): IntentRow => ({
      ...row(m),
      payload: { executionId: "x1", run: "issue-pr", repo: { owner: "o", name: "r" }, manifest: m },
    });
    const applyIssue = (repo: FakeRepo, m: Manifest, issue: number | null = 7) =>
      Effect.runPromise(
        applyPrPropose(issuePr)(issueRow(m)).pipe(
          Effect.provide(Layer.merge(fakeGitLayer(repo), recordsLayer({ run: "issue-pr", issue }))),
        ),
      );
    const repoWith = (association: string) => {
      const repo = fakeRepo();
      repo.issueAssociations.set(7, association);
      return repo;
    };

    it("[FD-GH-109] opens a draft pull request from flare-dispatch/issue-<n> to the base branch, and refuses the local branch issue-<n>", async () => {
      const repo = repoWith("MEMBER");
      expect(await applyIssue(repo, fix("flare-dispatch/issue-7"))).toEqual({
        _tag: "applied",
        externalRef: "https://github.com/o/r/pull/1",
      });
      expect(repo.pulls[0]).toMatchObject({
        draft: true,
        base: "main",
        head: "flare-dispatch/issue-7",
      });
      const local = repoWith("MEMBER");
      expect(await applyIssue(local, fix("issue-7"))).toMatchObject({ _tag: "refused" });
      expect(local.calls.filter((c) => WRITES.includes(c))).toEqual([]);
    });

    it("[FD-AGT-139] refuses a write for an issue whose author GitHub no longer reports as trusted, before any write", async () => {
      for (const association of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR"]) {
        const repo = repoWith(association);
        expect(await applyIssue(repo, fix("flare-dispatch/issue-7"))).toEqual({
          _tag: "refused",
          reason: "writeback: author-not-trusted",
        });
        expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
      }
      for (const association of ["OWNER", "MEMBER", "COLLABORATOR"])
        expect((await applyIssue(repoWith(association), fix("flare-dispatch/issue-7")))._tag).toBe(
          "applied",
        );
    });

    it("[FD-AGT-139] leaves the row retryable, with no write, when the issue or author read fails, and refused on a 4xx", async () => {
      for (const status of [0, 429, 500, 503]) {
        const repo = repoWith("MEMBER");
        repo.failNext = { call: "issueAuthorAssociation", status };
        expect(await applyIssue(repo, fix("flare-dispatch/issue-7"))).toMatchObject({
          _tag: "retryable",
        });
        expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
      }
      const gone = repoWith("MEMBER");
      gone.failNext = { call: "issueAuthorAssociation", status: 404 };
      expect(await applyIssue(gone, fix("flare-dispatch/issue-7"))).toMatchObject({
        _tag: "refused",
      });
      expect(gone.calls.filter((c) => WRITES.includes(c))).toEqual([]);
      // The recorded input that cannot be read leaves the row retryable too.
      const unread = repoWith("MEMBER");
      const answer = await Effect.runPromise(
        applyPrPropose(issuePr)(issueRow(fix("flare-dispatch/issue-7"))).pipe(
          Effect.provide(
            Layer.merge(fakeGitLayer(unread), recordsLayer({ run: "issue-pr", issue: "fail" })),
          ),
        ),
      );
      expect(answer).toMatchObject({ _tag: "retryable" });
      expect(unread.calls.filter((c) => WRITES.includes(c))).toEqual([]);
    });

    it("[FD-AGT-139] refuses a branch other than the one of the issue the inputs name, and an execution whose inputs name none", async () => {
      const other = repoWith("MEMBER");
      expect(await applyIssue(other, fix("flare-dispatch/issue-8"))).toEqual({
        _tag: "refused",
        reason: "writeback: branch-invalid",
      });
      const none = repoWith("MEMBER");
      expect(await applyIssue(none, fix("flare-dispatch/issue-7"), null)).toMatchObject({
        _tag: "refused",
        reason: "writeback: branch-invalid",
      });
      expect([...other.calls, ...none.calls].filter((c) => WRITES.includes(c))).toEqual([]);
    });
  });

  it("[FD-AGT-013] commits the blobs read back from the artifact store byte for byte, and refuses a swapped one", async () => {
    const db = recordsDb();
    db.exec(
      "insert into mameko_placements values ('x1', 'accepted', 1, 'e1', 1); insert into mameko_executors values ('e1', 'cloudflare')",
    );
    const bucket = memoryBucket();
    const binary = Uint8Array.from([0, 255, 10, 13, 128, 7]);
    const crlf = enc("# A\r\nno newline at end");
    for (const bytes of [binary, crlf])
      bucket.objects.set(artifactPath("x1", 1, stagedBlobName(sha256(bytes))), bytes);
    const live = writebackRecordsLayer({
      db,
      artifacts: bucket,
      artifactPath,
      issuedCredentials: () => Effect.succeed([]),
    });
    const m = manifest({
      entries: [
        { path: "specs/a.md", mode: "100644", digest: sha256(crlf) },
        { path: "specs/logo.bin", mode: "100644", digest: sha256(binary) },
      ],
    });
    const repo = fakeRepo();
    expect((await apply(repo, m, live))._tag).toBe("applied");
    expect([...repo.blobs.values()]).toEqual([crlf, binary]);

    bucket.objects.set(artifactPath("x1", 1, stagedBlobName(sha256(binary))), enc("swapped"));
    const swapped = fakeRepo();
    const refused = await apply(swapped, m, live);
    expect(refused).toMatchObject({ _tag: "refused" });
    expect((refused as { reason: string }).reason).toMatch(/^writeback: digest-mismatch/);
    expect(swapped.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  });

  it("[FD-AGT-026] refuses a staged blob larger than maxBytes as too-large without reading its bytes", async () => {
    const db = recordsDb();
    db.exec(
      "insert into mameko_placements values ('x1', 'accepted', 1, 'e1', 1); insert into mameko_executors values ('e1', 'cloudflare')",
    );
    const bucket = memoryBucket();
    const big = new Uint8Array(DEFAULT_MAX_BYTES + 1);
    bucket.objects.set(artifactPath("x1", 1, stagedBlobName(sha256(big))), big);
    const live = writebackRecordsLayer({
      db,
      artifacts: bucket,
      artifactPath,
      issuedCredentials: () => Effect.succeed([]),
    });
    const m = manifest({
      entries: [{ path: "specs/big.bin", mode: "100644", digest: sha256(big) }],
    });
    const repo = fakeRepo();
    const refused = await apply(repo, m, live);
    expect(refused).toMatchObject({ _tag: "refused" });
    expect((refused as { reason: string }).reason).toMatch(/^writeback: too-large/);
    expect(bucket.reads).toEqual([]);
    expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  });

  it("[FD-GH-083] reuses the open pull request whose head is the manifest's branch", async () => {
    const repo = fakeRepo();
    await apply(repo, manifest());
    const second = await apply(
      repo,
      manifest({ pr: { title: "Again", body: "B2", draft: true, labels: [] } }),
    );
    expect(second).toEqual({ _tag: "applied", externalRef: "https://github.com/o/r/pull/1" });
    expect(repo.pulls).toHaveLength(1);
    expect(repo.pulls[0]?.title).toBe("Again");
  });

  it("[FD-AGT-041] sanitizes a model-authored title and body before it opens or updates the pull request", async () => {
    const hostile = {
      title: "Ping @octocat <b>now</b>",
      body: "cc @org/team <img src=x>\nSee [docs](specs/a.md)\n```\nopen",
      draft: true,
      labels: [],
    };
    const repo = fakeRepo();
    await apply(repo, manifest({ pr: hostile }));
    expect(repo.pulls[0]).toMatchObject({
      title: "Ping `@octocat` now",
      body: "cc `@org/team` \nSee `[docs](specs/a.md)`\n```\nopen\n```",
    });
    await apply(repo, manifest({ pr: { ...hostile, title: "Again @octocat", body: "<i>@x</i>" } }));
    expect(repo.pulls).toHaveLength(1);
    expect(repo.pulls[0]).toMatchObject({ title: "Again `@octocat`", body: "`@x`" });
  });

  it("passes the title and body of a run with no model call through unchanged", async () => {
    const plain = {
      writebackFor: (run: string) =>
        run === "spec-drift-pr"
          ? { writeback, declaresModel: false, labels: ["spec-drift"] }
          : undefined,
      appLogin: "flare-dispatch[bot]",
    };
    const repo = fakeRepo();
    const pr = {
      title: "Bump <x>",
      body: "See [run](https://ci.example/1)",
      draft: true,
      labels: [],
    };
    await Effect.runPromise(
      applyPrPropose(plain)(row(manifest({ pr }))).pipe(
        Effect.provide(Layer.merge(fakeGitLayer(repo), recordsLayer({ modelCalls: false }))),
      ),
    );
    expect(repo.pulls[0]).toMatchObject({ title: pr.title, body: pr.body });
  });

  it("[FD-AGT-016] [FD-AGT-018] a rejected manifest is refused with every reason before any GitHub call", async () => {
    const repo = fakeRepo();
    const bad = manifest({
      branch: "main",
      entries: [
        ...manifest().entries,
        { path: "runs/x.ts", mode: "100644", digest: sha256(enc("x")) },
      ],
    });
    const answer = await apply(repo, bad, recordsLayer({ blobs: { ...files, "runs/x.ts": "x" } }));
    expect(answer._tag).toBe("refused");
    const reason = (answer as { reason: string }).reason;
    expect(reason.startsWith("writeback: branch-invalid; ")).toBe(true);
    expect(refusalView(reason)).toEqual({
      firstKind: "branch-invalid",
      reasons: ["branch-invalid", "protected-path runs/x.ts", "outside-allowlist runs/x.ts"],
    });
    expect(repo.calls).toEqual([]);
  });

  it("[FD-AGT-032] a URL host present in the file at the base commit is read back before any write and accepted", async () => {
    const repo = fakeRepo();
    repo.files.set("specs/a.md", enc("see https://kept.example/x\n"));
    const text = "see https://kept.example/x\nmore https://kept.example/y\n";
    const m = manifest({
      entries: [{ path: "specs/a.md", mode: "100644", digest: sha256(enc(text)) }],
    });
    const answer = await apply(repo, m, recordsLayer({ blobs: { "specs/a.md": text } }));
    expect(answer._tag).toBe("applied");
    expect(repo.calls.slice(0, 1)).toEqual(["fileAt"]);
    const refused = await apply(fakeRepo(), m, recordsLayer({ blobs: { "specs/a.md": text } }));
    expect((refused as { reason: string }).reason).toMatch(/^writeback: url-not-allowed/);
  });

  it("[FD-GH-084] refuses a branch holding a commit whose author is not the App, and leaves it unchanged", async () => {
    const repo = fakeRepo();
    repo.commits.set("h".repeat(40), {
      sha: "h".repeat(40),
      message: "human",
      authorLogin: "dev",
      tree: "t",
      parents: [BASE_SHA],
    });
    repo.refs.set("flare-dispatch/spec-drift", "h".repeat(40));
    expect(await apply(repo, manifest())).toEqual({
      _tag: "refused",
      reason: "writeback: human-commits-present",
    });
    expect(repo.refs.get("flare-dispatch/spec-drift")).toBe("h".repeat(40));
    expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  });

  it("[FD-GH-082] refuses a protected branch under the prefix", async () => {
    const repo = fakeRepo();
    repo.protectedBranches.add("flare-dispatch/spec-drift");
    expect(await apply(repo, manifest())).toEqual({
      _tag: "refused",
      reason: "writeback: branch-invalid",
    });
    expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  });

  it("[FD-AGT-042] a failed record read answers retryable, never an empty staged write", async () => {
    const answer = await apply(fakeRepo(), manifest(), recordsLayer({ fail: true }));
    expect(answer).toEqual({ _tag: "retryable", reason: "writeback: read artifacts" });
  });

  it("[FD-AGT-038] a refusal leaves only the row's answer: the applier has no outcome to change", async () => {
    const answer = await apply(fakeRepo(), manifest({ branch: "feature/x" }));
    expect(Object.keys(answer).sort()).toEqual(["_tag", "reason"]);
  });

  it("a GitHub 5xx is retryable and a 4xx is refused", async () => {
    const repo = fakeRepo();
    repo.failNext = { call: "createTree", status: 502 };
    expect((await apply(repo, manifest()))._tag).toBe("retryable");
    const repo2 = fakeRepo();
    repo2.failNext = { call: "createPull", status: 422 };
    expect((await apply(repo2, manifest()))._tag).toBe("refused");
  });

  it("lookup finds the applier's commit for this execution and its open pull request", async () => {
    const repo = fakeRepo();
    const layer = fakeGitLayer(repo);
    const look = () =>
      Effect.runPromise(lookupPrPropose(row(manifest())).pipe(Effect.provide(layer)));
    expect(await look()).toEqual({ _tag: "absent" });
    await apply(repo, manifest());
    expect(await look()).toEqual({ _tag: "found", externalRef: "https://github.com/o/r/pull/1" });
  });
});

describe("pr.propose against the recipe's declaration", () => {
  /** A commit on `parent` that no branch of the repository reaches, as a fork's pull-request head is. */
  const unreachable = (repo: FakeRepo, sha: string, parent = BASE_SHA) =>
    void repo.commits.set(sha, {
      sha,
      message: "fork",
      authorLogin: "dev",
      tree: "t",
      parents: [parent],
    });

  it("[FD-GH-105] refuses a branch the recipe does not declare, after the gate and before any write", async () => {
    for (const branch of [
      "flare-dispatch/improve-size",
      "flare-dispatch/spec-drift-x/y",
      "flare-dispatch/spec-driftx",
    ]) {
      const repo = fakeRepo();
      expect(await apply(repo, manifest({ branch })), branch).toEqual({
        _tag: "refused",
        reason: "writeback: branch-invalid",
      });
      expect(
        repo.calls.filter((c) => WRITES.includes(c)),
        branch,
      ).toEqual([]);
    }
    // The declared branch with one `-<suffix>` segment is the recipe's, as a per-item pull request names it.
    expect((await apply(fakeRepo(), manifest({ branch: `${SPEC_DRIFT_BRANCH}-2` })))._tag).toBe(
      "applied",
    );
  });

  it("[FD-GH-105] refuses a label the recipe does not declare, and admits device-signed only on a draft", async () => {
    for (const pr of [
      { draft: true, labels: ["spec-drift", "automerge"] },
      { draft: false, labels: ["device-signed"] },
    ]) {
      const repo = fakeRepo();
      const m = manifest();
      expect(await apply(repo, { ...m, pr: { ...m.pr, ...pr } }), pr.labels.join()).toEqual({
        _tag: "refused",
        reason: "writeback: label-not-declared",
      });
      expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
    }
    const repo = fakeRepo();
    const m = manifest();
    const signed = { ...m, pr: { ...m.pr, draft: true, labels: ["device-signed"] } };
    expect((await apply(repo, signed))._tag).toBe("applied");
    expect(repo.pulls[0]!.labels).toEqual(["device-signed"]);
  });

  it("[FD-GH-105] refuses a base branch other than the declared or default one, and one that does not exist", async () => {
    const repo = fakeRepo();
    repo.refs.set("release", BASE_SHA);
    expect(await apply(repo, manifest({ baseBranch: "release" }))).toEqual({
      _tag: "refused",
      reason: "writeback: base-invalid",
    });
    expect(await apply(repo, manifest({ baseBranch: "pull/7/head" }))).toEqual({
      _tag: "refused",
      reason: "writeback: base-invalid",
    });
    repo.refs.delete("main");
    expect(await apply(repo, manifest())).toEqual({
      _tag: "refused",
      reason: "writeback: base-invalid",
    });
    expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  });

  it("[FD-GH-105] refuses a base commit the base branch does not reach, and applies one it is behind", async () => {
    const fork = "f".repeat(40);
    const repo = fakeRepo();
    unreachable(repo, fork);
    expect(await apply(repo, manifest({ baseCommit: fork }))).toEqual({
      _tag: "refused",
      reason: "writeback: base-commit-unreachable",
    });
    expect(repo.calls.filter((c) => WRITES.includes(c))).toEqual([]);
    // A commit GitHub cannot resolve in the repository is refused too, with GitHub's answer.
    expect((await apply(fakeRepo(), manifest({ baseCommit: "e".repeat(40) })))._tag).toBe(
      "refused",
    );
    // The base branch moved past the base commit: the commit is still on it.
    const moved = fakeRepo();
    unreachable(moved, "c".repeat(40));
    moved.refs.set("main", "c".repeat(40));
    expect((await apply(moved, manifest()))._tag).toBe("applied");
    expect(moved.commits.get(moved.refs.get(SPEC_DRIFT_BRANCH)!)?.parents).toEqual([BASE_SHA]);
  });

  it("[FD-GH-105] every recipe's own branch and pull-request labels pass its declaration", () => {
    const own: Readonly<Record<string, { branch: string; labels: readonly string[] }>> = {
      "improve-pr": {
        branch: improveBranch({
          name: "size",
          measure: "true",
          better: "lower",
          materialityFloor: 1,
          verify: "true",
        }),
        labels: ["improve-pr"],
      },
      "self-heal-pr": { branch: selfHealBranch("ci-acme-app-1234"), labels: SELF_HEAL_LABELS },
      "spec-drift-pr": { branch: SPEC_DRIFT_BRANCH, labels: ["spec-drift"] },
      "triage-prs": { branch: TRIAGE_PRS_BRANCH, labels: ["triage-prs"] },
      "ci-triage-pr": { branch: CI_TRIAGE_BRANCH, labels: ["ci-triage"] },
      "release-notes": { branch: RELEASE_NOTES_BRANCH, labels: ["release"] },
    };
    for (const [run, { branch, labels }] of Object.entries(own)) {
      const declaration = agenticWriteback(run);
      expect(declaration, run).toBeDefined();
      expect(branchDeclared(branch, declaration!.writeback.branch), run).toBe(true);
      expect(
        labelsDeclared({ ...manifest().pr, labels, draft: false }, declaration!.labels),
        run,
      ).toBe(true);
    }
  });
});

describe("pr.close", () => {
  const closeRow = (branch: string, pull?: number): IntentRow => ({
    ...row(manifest()),
    scopeId: "o/r",
    kind: "pr.close",
    intentKey: "run:close:0",
    payload: {
      repo: { owner: "o", name: "r" },
      branch,
      base: "main",
      ...(pull === undefined ? {} : { pull }),
    },
  });
  const close = (
    repo: FakeRepo,
    branch: string,
    pull?: number,
    records = recordsLayer(),
    base = "main",
  ) => {
    const r = closeRow(branch, pull);
    return Effect.runPromise(
      applyPrClose(config)({ ...r, payload: { ...(r.payload as object), base } }).pipe(
        Effect.provide(Layer.merge(fakeGitLayer(repo), records)),
      ),
    );
  };

  it("[FD-AGT-088] a close that names a pull request closes that one, and leaves another open on the branch", async () => {
    const repo = fakeRepo();
    await apply(repo, manifest());
    const open = repo.pulls[0]!;
    expect(await close(repo, "flare-dispatch/spec-drift", open.number + 1)).toEqual({
      _tag: "applied",
      externalRef: "closed:flare-dispatch/spec-drift",
    });
    expect(open.open).toBe(true);
    expect((await close(repo, "flare-dispatch/spec-drift", open.number))._tag).toBe("applied");
    expect(open.open).toBe(false);
  });

  it("[FD-GH-087] [FD-AGT-070] closes the App's pull request, and refuses one carrying a human commit", async () => {
    const repo = fakeRepo();
    await apply(repo, manifest());
    expect((await close(repo, "flare-dispatch/spec-drift"))._tag).toBe("applied");
    expect(repo.pulls[0]?.open).toBe(false);

    const held = fakeRepo();
    await apply(held, manifest());
    const appHead = held.refs.get("flare-dispatch/spec-drift") as string;
    held.commits.set("h".repeat(40), {
      sha: "h".repeat(40),
      message: "human",
      authorLogin: "dev",
      tree: "t",
      parents: [appHead],
    });
    held.refs.set("flare-dispatch/spec-drift", "h".repeat(40));
    expect(await close(held, "flare-dispatch/spec-drift")).toEqual({
      _tag: "refused",
      reason: "writeback: human-commits-present",
    });
    expect(await close(held, "feature/x")).toEqual({
      _tag: "refused",
      reason: "writeback: branch-invalid",
    });
  });

  it("[FD-GH-107] closes only the row's recipe's own branch, read from the executions row, and leaves another open", async () => {
    const repo = fakeRepo();
    repo.pulls.push({
      number: 7,
      url: "https://github.com/o/r/pull/7",
      head: "flare-dispatch/ci-triage",
      base: "main",
      title: "t",
      body: "b",
      draft: true,
      open: true,
      labels: [],
    });
    expect(await close(repo, "flare-dispatch/ci-triage")).toEqual({
      _tag: "refused",
      reason: "writeback: branch-invalid",
    });
    expect(
      await close(repo, "flare-dispatch/ci-triage", undefined, recordsLayer({ run: null })),
    ).toEqual({
      _tag: "refused",
      reason: "writeback: no-writeback-block",
    });
    expect(
      await close(repo, "flare-dispatch/ci-triage", undefined, recordsLayer({ run: "fail" })),
    ).toEqual({ _tag: "retryable", reason: "writeback: read executions" });
    expect(repo.pulls[0]!.open).toBe(true);
    expect(repo.calls).not.toContain("closePull");
  });

  it("[FD-GH-107] refuses a payload naming a repository other than the row's scope, before any GitHub call", async () => {
    const repo = fakeRepo();
    await apply(repo, manifest());
    const r = closeRow(SPEC_DRIFT_BRANCH);
    const elsewhere = {
      ...r,
      payload: { ...(r.payload as object), repo: { owner: "o", name: "other" } },
    };
    const calls = repo.calls.length;
    expect(
      await Effect.runPromise(
        applyPrClose(config)(elsewhere).pipe(
          Effect.provide(Layer.merge(fakeGitLayer(repo), recordsLayer())),
        ),
      ),
    ).toEqual({ _tag: "refused", reason: "writeback: repo-invalid" });
    expect(repo.calls.slice(calls)).toEqual([]);
    expect(repo.pulls[0]!.open).toBe(true);
    // The same row in its own repository, in any letter case, closes the pull request.
    const own = { ...r, scopeId: "O/R" };
    expect(
      (
        await Effect.runPromise(
          applyPrClose(config)(own).pipe(
            Effect.provide(Layer.merge(fakeGitLayer(repo), recordsLayer())),
          ),
        )
      )._tag,
    ).toBe("applied");
  });

  it("[FD-GH-107] reads the base from the pull request, so a payload base cannot hide a human commit", async () => {
    const held = fakeRepo();
    await apply(held, manifest());
    const appHead = held.refs.get(SPEC_DRIFT_BRANCH) as string;
    held.commits.set("h".repeat(40), {
      sha: "h".repeat(40),
      message: "human",
      authorLogin: "dev",
      tree: "t",
      parents: [appHead],
    });
    held.refs.set(SPEC_DRIFT_BRANCH, "h".repeat(40));
    // The payload names the branch itself as the base; the pull request's own base is `main`.
    expect(
      await close(held, SPEC_DRIFT_BRANCH, undefined, recordsLayer(), SPEC_DRIFT_BRANCH),
    ).toEqual({ _tag: "refused", reason: "writeback: human-commits-present" });
    expect(held.pulls[0]!.open).toBe(true);
  });
});
