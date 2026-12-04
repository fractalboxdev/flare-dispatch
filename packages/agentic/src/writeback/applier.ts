// The `pr.propose` payload binding and applier, and the `pr.close` applier (specs/runs/agentic.md § Applying a staged
// write, specs/github-output.md FD-GH-082 to FD-GH-084, FD-GH-087). The applier runs `stagedWriteGate` on the row's
// manifest before any GitHub call, and a rejection ends the row `refused` while the execution's outcome stands.
import type { ApplyAnswer, IntentRow, LookupAnswer } from "@fractalboxdev/mameko-ports";
import { Context, Effect, Exit, Match, Schema } from "effect";
import { sanitizeModelText } from "../boundary.ts";
import { TRUSTED_ASSOCIATIONS } from "../declaration.ts";
import { CLOUD_ISSUE_BRANCH_PREFIX, ISSUE_PR_RUN } from "../recipes/issue-pr.ts";
import { stagedWriteGate } from "../staged-write/gate.ts";
import {
  BRANCH_PREFIX,
  DEFAULT_MAX_BYTES,
  DEVICE_SIGNED_LABEL,
  Manifest,
  refusalReason,
  type GateVerdict,
  type ManifestEntry,
  type StoredBlob,
  type WritebackSpec,
} from "../staged-write/manifest.ts";
import { GitData, type GitDataError, type Repo } from "./git-data.ts";

export const RepoRef = Schema.Struct({ owner: Schema.String, name: Schema.String });

/** The `pr.propose` row's payload: the manifest of one execution's accepted staged write. */
export const PrProposePayload = Schema.Struct({
  executionId: Schema.String,
  run: Schema.String,
  repo: RepoRef,
  manifest: Manifest,
});
export type PrProposePayload = typeof PrProposePayload.Type;

/** What an accepted result carries for the binding to read. */
export interface AcceptedResult {
  readonly executionId: string;
  readonly run: string;
  readonly repo: typeof RepoRef.Type;
  readonly outcome: string;
  readonly stagedWrite?: Manifest;
}

/**
 * The `prProposePayload` binding: the manifest of a `success` result that carries a staged write, else `none`, so the
 * coordinator inserts at most one `pr.propose` row per execution (FD-AGT-034, MAMEKO-OUT-060).
 */
export const prProposePayload = (
  result: AcceptedResult,
): { readonly _tag: "payload"; readonly payload: PrProposePayload } | { readonly _tag: "none" } =>
  result.outcome === "success" && result.stagedWrite !== undefined
    ? {
        _tag: "payload",
        payload: {
          executionId: result.executionId,
          run: result.run,
          repo: result.repo,
          manifest: result.stagedWrite,
        },
      }
    : { _tag: "none" };

export class StagedWriteReadFailed extends Schema.TaggedError<StagedWriteReadFailed>()(
  "StagedWriteReadFailed",
  { source: Schema.String, detail: Schema.String },
) {}

export interface LoadedBlob extends StoredBlob {
  readonly bytes: Uint8Array;
}

/** The control plane's records an applier decides on. A failed read fails the call; it never answers empty. */
export class WritebackRecords extends Context.Service<
  WritebackRecords,
  {
    /**
     * The blobs of the execution's staged write from the artifact store, each with the digest of the bytes read. When
     * the distinct blobs together exceed `maxBytes`, no bytes are read: each blob carries its stored size, empty
     * bytes, an empty digest and no text, for the gate to reject as `too-large`.
     */
    readonly blobs: (
      executionId: string,
      entries: readonly ManifestEntry[],
      maxBytes: number,
    ) => Effect.Effect<readonly LoadedBlob[], StagedWriteReadFailed>;
    /** Whether the gateway recorded a model call for the execution or the device executor reported a local one. */
    readonly modelCalls: (executionId: string) => Effect.Effect<boolean, StagedWriteReadFailed>;
    readonly issuedCredentials: (
      executionId: string,
    ) => Effect.Effect<readonly string[], StagedWriteReadFailed>;
    /** The run of the execution, from the control plane's executions row; null for an execution with no row. */
    readonly runOf: (executionId: string) => Effect.Effect<string | null, StagedWriteReadFailed>;
    /**
     * The issue number of the `issue` field of the execution's recorded inputs; null for an execution whose inputs name
     * none (FD-AGT-139).
     */
    readonly issueOf: (executionId: string) => Effect.Effect<number | null, StagedWriteReadFailed>;
  }
>()("@fractalboxdev/flare-dispatch-agentic/WritebackRecords") {}

/**
 * The catalogue's view a writeback needs: the run's `writeback` block, whether it declares a model call site, and the
 * labels its pull requests may carry.
 */
export interface WritebackDeclaration {
  readonly writeback: WritebackSpec;
  readonly declaresModel: boolean;
  readonly labels: readonly string[];
}

export interface ApplierConfig {
  readonly writebackFor: (run: string) => WritebackDeclaration | undefined;
  /** The App's bot login, `<app slug>[bot]`; any other commit author holds the branch. */
  readonly appLogin: string;
  readonly githubHost?: string;
}

/** The trailer naming the execution in each commit the applier writes, read back by `lookup`. */
export const executionTrailer = (executionId: string) => `Flare-Dispatch-Execution: ${executionId}`;

const decodePayload = Schema.decodeUnknownExit(PrProposePayload);

/** The bytes as UTF-8 text, or null when they are not valid UTF-8. */
export const textOf = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
};

const fromGitError = (e: GitDataError): ApplyAnswer =>
  e.status === 0 || e.status === 429 || e.status >= 500
    ? { _tag: "retryable", reason: `github ${e.call}: ${e.status}` }
    : { _tag: "refused", reason: `writeback: github-refused; ${e.call} ${e.status}` };

const repoOf = (row: IntentRow, payload: PrProposePayload): Repo => ({
  scopeId: row.scopeId,
  owner: payload.repo.owner,
  name: payload.repo.name,
});

/** Whether the branch holds a commit since the base whose author is not the App (FD-GH-084, FD-GH-087). */
const humanCommits = (repo: Repo, base: string, head: string, appLogin: string) =>
  Effect.gen(function* () {
    const git = yield* GitData;
    const commits = yield* git.commitsSince(repo, base, head);
    return commits.some((c) => c.authorLogin !== appLogin);
  });

/**
 * Whether the manifest's branch is the recipe's declared branch, or that branch with a `-<suffix>` of one path segment,
 * as a recipe that keeps one pull request per item names it (FD-GH-105).
 */
export const branchDeclared = (branch: string, declared: string): boolean => {
  if (branch === declared) return true;
  const suffix = branch.startsWith(`${declared}-`) ? branch.slice(declared.length + 1) : "";
  return suffix !== "" && !suffix.includes("/");
};

/**
 * Whether every label is one the recipe declares, or `device-signed` on a draft, the mark the writeback gate requires
 * of a device's local writeback (FD-GH-105, FD-LOCAL-087).
 */
export const labelsDeclared = (pr: Manifest["pr"], declared: readonly string[]): boolean =>
  pr.labels.every((l) => declared.includes(l) || (l === DEVICE_SIGNED_LABEL && pr.draft));

/**
 * The refusal of a base the recipe did not name, or none: the base branch must be the recipe's declared base branch or
 * the repository's default branch, must exist, and must reach the base commit, which GitHub's compare of the commit
 * against the branch head answers `identical` or `behind` (FD-GH-105).
 */
const baseRefusal = (repo: Repo, manifest: Manifest, declared: string, defaultBranch: string) =>
  Effect.gen(function* () {
    const git = yield* GitData;
    if (manifest.baseBranch !== declared && manifest.baseBranch !== defaultBranch)
      return "writeback: base-invalid";
    const head = yield* git.refSha(repo, manifest.baseBranch);
    if (head === null) return "writeback: base-invalid";
    const status = yield* git.compareStatus(repo, head, manifest.baseCommit);
    return status === "identical" || status === "behind"
      ? null
      : "writeback: base-commit-unreachable";
  });

/** A write is model-authored when the recipe declares a model call site or the records hold a model call. */
const modelAuthorship = (declaration: WritebackDeclaration, executionId: string) =>
  Effect.gen(function* () {
    if (declaration.declaresModel) return true;
    const records = yield* WritebackRecords;
    return yield* records.modelCalls(executionId);
  });

/**
 * Runs `stagedWriteGate` on a manifest with the blobs read back from the artifact store. The first verdict treats
 * every blob line as added, so no GitHub call precedes it; only a reason on a blob line can change once the base
 * commit's text is known, so for those files the base is read and the gate runs again, before any write.
 */
export const gateStagedWrite = (input: {
  readonly executionId: string;
  readonly repo: Repo;
  readonly manifest: Manifest;
  readonly writeback: WritebackSpec;
  readonly modelAuthored: boolean;
  readonly githubHost: string;
}) =>
  Effect.gen(function* () {
    const records = yield* WritebackRecords;
    const git = yield* GitData;
    const { manifest } = input;
    const blobs = yield* records.blobs(
      input.executionId,
      manifest.entries,
      input.writeback.maxBytes ?? DEFAULT_MAX_BYTES,
    );
    const issued = yield* records.issuedCredentials(input.executionId);
    const runGate = (baseText: (path: string) => string | null) =>
      stagedWriteGate(manifest, input.writeback, input.modelAuthored, {
        blobs,
        baseText,
        issuedCredentials: issued,
        githubHost: input.githubHost,
      });
    const verdict = yield* Match.value(runGate(() => null)).pipe(
      Match.tag("accept", (v) => Effect.succeed<GateVerdict>(v)),
      Match.tag("reject", (v) =>
        Effect.gen(function* () {
          const lineScoped = [
            ...new Set(
              v.reasons
                .filter(
                  (r) => r.line !== undefined && manifest.entries.some((e) => e.path === r.path),
                )
                .map((r) => r.path as string),
            ),
          ];
          if (lineScoped.length === 0) return v as GateVerdict;
          const baseTexts = new Map<string, string | null>();
          for (const path of lineScoped) {
            const bytes = yield* git.fileAt(input.repo, manifest.baseCommit, path);
            baseTexts.set(path, bytes === null ? null : textOf(bytes));
          }
          return runGate((path) => baseTexts.get(path) ?? null);
        }),
      ),
      Match.exhaustive,
    );
    return { verdict, blobs };
  });

/**
 * `apply` on a `pr.propose` row: decode, gate, the recipe's branch and labels, the base, then blobs, tree and commit on
 * the base commit, the branch ref, and the pull request reused or opened (FD-AGT-016, FD-AGT-018, FD-AGT-035, FD-GH-082
 * to FD-GH-084, FD-GH-105). A model-authored pull request's title and body pass through `sanitizeModelText` first
 * (FD-AGT-041).
 */
export const applyPrPropose = (config: ApplierConfig) => (row: IntentRow) =>
  Effect.gen(function* () {
    const decoded = decodePayload(row.payload);
    if (Exit.isFailure(decoded))
      return { _tag: "refused", reason: "writeback: payload-invalid" } satisfies ApplyAnswer;
    const payload = decoded.value;
    const { manifest } = payload;
    const declaration = config.writebackFor(payload.run);
    if (declaration === undefined)
      return { _tag: "refused", reason: "writeback: no-writeback-block" } satisfies ApplyAnswer;

    const git = yield* GitData;
    const repo = repoOf(row, payload);
    const modelAuthored = yield* modelAuthorship(declaration, payload.executionId);
    const { verdict, blobs } = yield* gateStagedWrite({
      executionId: payload.executionId,
      repo,
      manifest,
      writeback: declaration.writeback,
      modelAuthored,
      githubHost: config.githubHost ?? "github.com",
    });
    if (verdict._tag === "reject")
      return { _tag: "refused", reason: refusalReason(verdict.reasons) } satisfies ApplyAnswer;
    // An `issue-pr` write stands only for the issue its inputs name, whose author GitHub still reports as trusted: the
    // branch and the association are read here, never taken from the job sandbox (FD-AGT-139).
    if (payload.run === ISSUE_PR_RUN) {
      const issue = yield* (yield* WritebackRecords).issueOf(payload.executionId);
      if (issue === null || manifest.branch !== `${CLOUD_ISSUE_BRANCH_PREFIX}${issue}`)
        return { _tag: "refused", reason: "writeback: branch-invalid" } satisfies ApplyAnswer;
      const author = yield* git.issueAuthorAssociation(repo, issue);
      if (!TRUSTED_ASSOCIATIONS.has(author))
        return { _tag: "refused", reason: "writeback: author-not-trusted" } satisfies ApplyAnswer;
    }
    // The job sandbox wrote the manifest: the branch and labels it names stand only where the recipe declares them.
    if (!branchDeclared(manifest.branch, declaration.writeback.branch))
      return { _tag: "refused", reason: "writeback: branch-invalid" } satisfies ApplyAnswer;
    if (!labelsDeclared(manifest.pr, declaration.labels))
      return { _tag: "refused", reason: "writeback: label-not-declared" } satisfies ApplyAnswer;

    const defaultBranch = yield* git.defaultBranch(repo);
    if (
      !manifest.branch.startsWith(BRANCH_PREFIX) ||
      manifest.branch === defaultBranch ||
      (yield* git.branchProtected(repo, manifest.branch))
    )
      return { _tag: "refused", reason: "writeback: branch-invalid" } satisfies ApplyAnswer;
    const base = yield* baseRefusal(
      repo,
      manifest,
      declaration.writeback.baseBranch,
      defaultBranch,
    );
    if (base !== null) return { _tag: "refused", reason: base } satisfies ApplyAnswer;

    const existing = yield* git.refSha(repo, manifest.branch);
    if (
      existing !== null &&
      (yield* humanCommits(repo, manifest.baseCommit, existing, config.appLogin))
    )
      return { _tag: "refused", reason: "writeback: human-commits-present" } satisfies ApplyAnswer;

    const byPath = new Map(blobs.map((b) => [b.path, b]));
    const tree = [];
    for (const entry of manifest.entries) {
      const blob = byPath.get(entry.path) as LoadedBlob;
      tree.push({
        path: entry.path,
        mode: entry.mode,
        sha: yield* git.createBlob(repo, blob.bytes),
      });
    }
    const baseTree = (yield* git.commit(repo, manifest.baseCommit)).tree;
    const treeSha = yield* git.createTree(repo, baseTree, tree);
    const commitSha = yield* git.createCommit(repo, {
      message: `${manifest.message}\n\n${executionTrailer(payload.executionId)}`,
      tree: treeSha,
      parents: [manifest.baseCommit],
    });
    if (existing === null) yield* git.createRef(repo, manifest.branch, commitSha);
    else yield* git.updateRef(repo, manifest.branch, commitSha);

    const text = modelAuthored
      ? { title: sanitizeModelText(manifest.pr.title), body: sanitizeModelText(manifest.pr.body) }
      : { title: manifest.pr.title, body: manifest.pr.body };
    const open = yield* git.openPull(repo, manifest.branch);
    const pull =
      open ??
      (yield* git.createPull(repo, {
        head: manifest.branch,
        base: manifest.baseBranch,
        ...text,
        draft: manifest.pr.draft,
      }));
    if (open !== null) yield* git.updatePull(repo, open.number, text);
    yield* git.addLabels(repo, pull.number, manifest.pr.labels);
    return { _tag: "applied", externalRef: pull.url } satisfies ApplyAnswer;
  }).pipe(
    Effect.catchTags({
      GitDataError: (e) => Effect.succeed(fromGitError(e)),
      StagedWriteReadFailed: (e) =>
        Effect.succeed({
          _tag: "retryable",
          reason: `writeback: read ${e.source}`,
        } satisfies ApplyAnswer),
    }),
  );

/** `lookup` on a `pr.propose` row: found when the branch head is the applier's commit for this execution. */
export const lookupPrPropose = (row: IntentRow) =>
  Effect.gen(function* () {
    const decoded = decodePayload(row.payload);
    if (Exit.isFailure(decoded)) return { _tag: "absent" } satisfies LookupAnswer;
    const payload = decoded.value;
    const git = yield* GitData;
    const repo = repoOf(row, payload);
    const head = yield* git.refSha(repo, payload.manifest.branch);
    if (head === null) return { _tag: "absent" } satisfies LookupAnswer;
    const commit = yield* git.commit(repo, head);
    if (!commit.message.includes(executionTrailer(payload.executionId)))
      return { _tag: "absent" } satisfies LookupAnswer;
    const pull = yield* git.openPull(repo, payload.manifest.branch);
    return pull === null
      ? ({ _tag: "absent" } satisfies LookupAnswer)
      : ({ _tag: "found", externalRef: pull.url } satisfies LookupAnswer);
  }).pipe(
    Effect.catchTag("GitDataError", (e) =>
      Effect.succeed({
        _tag: "undetermined",
        reason: `github ${e.call}: ${e.status}`,
      } satisfies LookupAnswer),
    ),
  );

export const PrClosePayload = Schema.Struct({
  repo: RepoRef,
  branch: Schema.String,
  /** Not read: the applier takes the base from the pull request it closes. */
  base: Schema.optionalKey(Schema.String),
  /** The pull request to close; when the branch's open pull request is another one, it stays open. */
  pull: Schema.optionalKey(Schema.Number),
});

const decodeClose = Schema.decodeUnknownExit(PrClosePayload);

/**
 * `apply` on a `pr.close` row: closes the open pull request only when its head branch is the row's recipe's declared
 * branch, or that branch with one `-<suffix>` segment, under `flare-dispatch/`, and carries no commit since the pull
 * request's own base whose author is not the App (FD-GH-087, FD-GH-107). The run comes from the control plane's
 * executions row and the repository from the row's scope, never from the payload. A row that names a pull request
 * closes that one alone: a branch with no open pull request, or whose open one is another, is left as it is.
 */
export const applyPrClose =
  (config: Pick<ApplierConfig, "appLogin" | "writebackFor">) => (row: IntentRow) =>
    Effect.gen(function* () {
      const decoded = decodeClose(row.payload);
      if (Exit.isFailure(decoded))
        return { _tag: "refused", reason: "writeback: payload-invalid" } satisfies ApplyAnswer;
      const { repo: r, branch, pull: named } = decoded.value;
      // The run wrote the payload; the row's scope, which the control plane set, names the repository it may close in.
      if (`${r.owner}/${r.name}`.toLowerCase() !== row.scopeId.toLowerCase())
        return { _tag: "refused", reason: "writeback: repo-invalid" } satisfies ApplyAnswer;
      const repo: Repo = { scopeId: row.scopeId, owner: r.owner, name: r.name };
      const git = yield* GitData;
      if (!branch.startsWith(BRANCH_PREFIX))
        return { _tag: "refused", reason: "writeback: branch-invalid" } satisfies ApplyAnswer;
      const records = yield* WritebackRecords;
      const run = row.executionId === null ? null : yield* records.runOf(row.executionId);
      const declaration = run === null ? undefined : config.writebackFor(run);
      if (declaration === undefined)
        return { _tag: "refused", reason: "writeback: no-writeback-block" } satisfies ApplyAnswer;
      if (!branchDeclared(branch, declaration.writeback.branch))
        return { _tag: "refused", reason: "writeback: branch-invalid" } satisfies ApplyAnswer;
      const pull = yield* git.openPull(repo, branch);
      if (pull === null || (named !== undefined && pull.number !== named))
        return { _tag: "applied", externalRef: `closed:${branch}` } satisfies ApplyAnswer;
      const head = yield* git.refSha(repo, branch);
      const baseSha = yield* git.refSha(repo, pull.base);
      if (baseSha === null)
        return { _tag: "refused", reason: "writeback: base-invalid" } satisfies ApplyAnswer;
      if (head !== null && (yield* humanCommits(repo, baseSha, head, config.appLogin)))
        return {
          _tag: "refused",
          reason: "writeback: human-commits-present",
        } satisfies ApplyAnswer;
      yield* git.closePull(repo, pull.number);
      return { _tag: "applied", externalRef: pull.url } satisfies ApplyAnswer;
    }).pipe(
      Effect.catchTags({
        GitDataError: (e) => Effect.succeed(fromGitError(e)),
        StagedWriteReadFailed: (e) =>
          Effect.succeed({
            _tag: "retryable",
            reason: `writeback: read ${e.source}`,
          } satisfies ApplyAnswer),
      }),
    );

/** A refusal's reasons as the execution's dashboard page lists them (FD-AGT-018, FD-AGT-038). */
export const refusalView = (
  lastError: string,
): { readonly firstKind: string; readonly reasons: readonly string[] } | null => {
  const match = /^writeback: ([^;]+)(?:; (.*))?$/.exec(lastError);
  if (match === null) return null;
  const first = match[1] as string;
  return { firstKind: first, reasons: match[2] === undefined ? [first] : match[2].split("; ") };
};

/** The answer kinds the outbox reads; exported so a composite applier can route by kind. */
export const answerKind = Match.type<ApplyAnswer>().pipe(
  Match.tagsExhaustive({
    applied: () => "applied" as const,
    refused: () => "refused" as const,
    retryable: () => "retryable" as const,
    unknown: () => "unknown" as const,
  }),
);
