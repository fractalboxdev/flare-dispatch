// The local applier: one local execution's intents as GitHub writes made with the operator's token (specs/interfaces.md
// § `fd local`). `planWrites` maps the intents to writes without any call, so a run without `--apply` prints exactly what
// `--apply` would write; `applyWrites` makes them in order.
import {
  BRANCH_LOCAL,
  DEFAULT_BRANCH_PREFIX,
  TRUSTED_ASSOCIATIONS,
  issueBranch,
  IssuePrInput,
  NEUTRAL_PR_REVIEW_MARKER,
  NEXT_STEP_MARKER_PREFIX,
  PR_REVIEW_MARKER,
  PrReviewInput,
} from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Match, Schema } from "effect";
import { GithubApi, GithubFailed, gitTokenEnv, httpsRemote } from "./github.ts";
import type { LocalIntent } from "./intents.ts";
import { LocalProcess, processDetail } from "./process.ts";

const Repo = Schema.Struct({ owner: Schema.String, name: Schema.String });

const LabelPayload = Schema.Struct({
  repo: Schema.optionalKey(Repo),
  issue_number: Schema.Number,
  add: Schema.optionalKey(Schema.Array(Schema.String)),
  remove: Schema.optionalKey(Schema.Array(Schema.String)),
});
const CommentPayload = Schema.Struct({
  repo: Schema.optionalKey(Repo),
  issue_number: Schema.Number,
  body: Schema.String,
  marker: Schema.optionalKey(Schema.String),
});
const IssuePayload = Schema.Struct({
  repo: Schema.optionalKey(Repo),
  number: Schema.optionalKey(Schema.Number),
  close_as_duplicate_of: Schema.optionalKey(Schema.Number),
  title: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.Array(Schema.String)),
});
const AnnotationsPayload = Schema.Struct({
  head_sha: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  annotations: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      start_line: Schema.Number,
      annotation_level: Schema.String,
      title: Schema.String,
      message: Schema.String,
    }),
  ),
});
/** `issue-pr`'s kept branch: an untrusted author's commit on the local issue branch, never pushed (FD-AGT-110). */
const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const BranchName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/));

export const BranchLocal = Schema.Struct({
  repo: Repo,
  /** A path with no control character, so printing it writes no terminal escape. */
  worktree: Schema.String.check(Schema.isPattern(/^\P{Cc}+$/u)),
  branch: BranchName,
  base: BranchName,
  from: Sha,
  head: Sha,
  paths: Schema.Array(Schema.String),
  title: Schema.String,
  body: Schema.String,
  pull: Schema.optionalKey(Schema.Number),
});

export const LocalPrPropose = Schema.Struct({
  repo: Repo,
  worktree: Schema.String,
  branch: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)),
  base: Schema.String,
  head: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
  title: Schema.String,
  body: Schema.String,
  draft: Schema.Boolean,
  labels: Schema.Array(Schema.String),
  /** Revise mode: the open pull request whose head branch the push extends and whose body the write updates. */
  pull: Schema.optionalKey(Schema.Number),
});

/** One GitHub write. */
/** One issue of a repository. */
export interface IssueRef {
  readonly repository: string;
  readonly issue: number;
}

export type Write =
  | {
      readonly _tag: "Labels";
      readonly repository: string;
      readonly issue: number;
      readonly add: readonly string[];
      readonly remove: readonly string[];
    }
  | {
      readonly _tag: "Comment";
      readonly repository: string;
      readonly issue: number;
      readonly body: string;
      readonly marker: string | undefined;
      /** The issue whose author must be trusted before the write is made (FD-IFC-117). */
      readonly authorOf?: IssueRef;
    }
  | {
      readonly _tag: "CloseIssue";
      readonly repository: string;
      readonly issue: number;
      readonly duplicateOf: number | undefined;
    }
  | {
      readonly _tag: "CreateIssue";
      readonly repository: string;
      readonly title: string;
      readonly body: string;
      readonly labels: readonly string[];
      /** The recipe's marker in the body, which an open issue of the token user carrying it already answers. */
      readonly marker: string | undefined;
    }
  | {
      readonly _tag: "ProposePr";
      readonly repository: string;
      readonly worktree: string;
      readonly branch: string;
      readonly base: string;
      readonly head: string;
      readonly title: string;
      readonly body: string;
      readonly draft: boolean;
      readonly labels: readonly string[];
      /** Revise mode: the pull request whose head branch is `branch`; its body is updated and its title kept. */
      readonly pull: number | undefined;
      /** The issue whose author must be trusted before the branch is pushed (FD-IFC-117). */
      readonly authorOf?: IssueRef;
    }
  | {
      readonly _tag: "Review";
      readonly marker: string;
      readonly repository: string;
      readonly pull: number;
      readonly commitId: string | undefined;
      readonly body: string;
    };

export class PlanRefused extends Schema.TaggedError<PlanRefused>()("PlanRefused", {
  key: Schema.String,
  detail: Schema.String,
}) {}

const decode = <S extends Schema.Decoder<unknown>>(schema: S, intent: LocalIntent) =>
  Schema.decodeUnknownEffect(schema)(intent.payload).pipe(
    Effect.mapError(
      () => new PlanRefused({ key: intent.key, detail: `${intent.kind} payload does not decode` }),
    ),
  );

const repositoryOf = (
  repo: { readonly owner: string; readonly name: string } | undefined,
  fallback: string,
) => (repo === undefined ? fallback : `${repo.owner}/${repo.name}`);

/**
 * The annotations of a `check.annotations` intent that the review comment does not already list, as one section of the
 * review body: a finding appears once, whether the comment shows it or only the annotations carry it (FD-IFC-110). The
 * comment lists a finding as `` `<path>:<line>` <title> ``, so an annotation whose location and title it holds is shown.
 */
export const annotationsSection = (a: typeof AnnotationsPayload.Type, comment: string) => {
  const rest = a.annotations.filter(
    (x) => !comment.includes(`\`${x.path.replaceAll("`", "'")}:${x.start_line}\` ${x.title}`),
  );
  return rest.length === 0
    ? ""
    : [
        "",
        "",
        "### More findings",
        "",
        ...rest.map(
          (x) =>
            `- **${x.annotation_level}** \`${x.path.replaceAll("`", "'")}:${x.start_line}\` ${x.title}: ${x.message}`,
        ),
      ].join("\n");
};

/**
 * The writes one execution's intents ask for, in intent order. A `label` adds and removes labels; a `comment` with a
 * marker updates the comment carrying it; an `issue` closes (as a duplicate where it names the original) or creates;
 * a `pr.propose` pushes its branch and opens a draft pull request. `pr-review`'s marked comment becomes one pull-request
 * review posted as `COMMENT`, its `check.annotations` folded into the review's body, since a token opens no check run
 * (FD-IFC-110). A `branch.local` makes no write, and an execution that returns one makes none at all: every other intent
 * of it refuses the plan, so nothing of an untrusted author's change is pushed or proposed (FD-IFC-115). Any other kind
 * refuses the whole plan, so nothing is applied in part.
 */
export const planWrites = (
  recipe: string,
  repository: string,
  intents: readonly LocalIntent[],
  input: unknown = undefined,
) =>
  Effect.gen(function* () {
    const annotations = intents.find((i) => i.kind === "check.annotations");
    const review =
      recipe === "pr-review" && annotations !== undefined
        ? yield* decode(AnnotationsPayload, annotations)
        : undefined;
    const savedReview =
      recipe === "pr-review" && input !== undefined
        ? yield* Schema.decodeUnknownEffect(PrReviewInput)(input).pipe(
            Effect.mapError(
              () => new PlanRefused({ key: "input", detail: "pr-review input does not decode" }),
            ),
          )
        : undefined;
    const reviewedSha = savedReview?.headSha ?? review?.head_sha;
    // Every write of an `issue-pr` execution waits on its issue's author being trusted when it is made (FD-IFC-117).
    const authorOf = (
      worktree: string | undefined,
    ): Effect.Effect<IssueRef | undefined, PlanRefused> => {
      if (recipe !== "issue-pr") return Effect.succeed(undefined);
      const issue = issueOf(input, worktree);
      return issue === null
        ? Effect.fail(
            new PlanRefused({ key: "input", detail: "the execution names no issue to check" }),
          )
        : Effect.succeed({ repository, issue });
    };
    if (intents.some((i) => i.kind === BRANCH_LOCAL)) {
      for (const intent of intents) {
        if (intent.kind !== BRANCH_LOCAL)
          return yield* new PlanRefused({
            key: intent.key,
            detail: "the execution keeps its branch local, so it writes nothing to GitHub",
          });
        yield* decode(BranchLocal, intent);
      }
      return [] as Write[];
    }
    const writes: Write[] = [];
    for (const intent of intents) {
      const write = yield* Match.value(intent.kind).pipe(
        Match.when("label", () =>
          Effect.map(decode(LabelPayload, intent), (p): Write[] => [
            {
              _tag: "Labels",
              repository: repositoryOf(p.repo, repository),
              issue: p.issue_number,
              add: p.add ?? [],
              remove: p.remove ?? [],
            },
          ]),
        ),
        Match.when("comment", () =>
          Effect.gen(function* () {
            const p = yield* decode(CommentPayload, intent);
            if (recipe === "pr-review" && p.marker !== undefined && isPrReviewMarker(p.marker)) {
              if (reviewedSha === undefined || !/^[0-9a-f]{40}$/.test(reviewedSha))
                return yield* new PlanRefused({
                  key: intent.key,
                  detail: "the reviewed commit is missing or invalid",
                });
              if (
                savedReview !== undefined &&
                (savedReview.number !== p.issue_number ||
                  repositoryOf(savedReview.repo, repository) !== repository ||
                  repositoryOf(p.repo, repository) !== repository ||
                  (review !== undefined && review.head_sha !== savedReview.headSha))
              )
                return yield* new PlanRefused({
                  key: intent.key,
                  detail: "the review does not match the saved input",
                });
              return [
                {
                  _tag: "Review",
                  marker: p.marker,
                  repository: repositoryOf(p.repo, repository),
                  pull: p.issue_number,
                  commitId: reviewedSha,
                  body: [
                    p.body,
                    review === undefined ? "" : annotationsSection(review, p.body),
                    `\n\nReviewed at \`${reviewedSha.slice(0, 7)}\`.`,
                  ].join(""),
                },
              ] satisfies Write[];
            }
            const trust = yield* authorOf(undefined);
            return [
              {
                _tag: "Comment",
                repository: repositoryOf(p.repo, repository),
                issue: p.issue_number,
                body: p.body,
                marker: p.marker,
                ...(trust === undefined ? {} : { authorOf: trust }),
              },
            ] satisfies Write[];
          }),
        ),
        Match.when("issue", () =>
          Effect.flatMap(decode(IssuePayload, intent), (p): Effect.Effect<Write[], PlanRefused> => {
            const repo = repositoryOf(p.repo, repository);
            if (p.number !== undefined && p.title === undefined)
              return Effect.succeed([
                {
                  _tag: "CloseIssue",
                  repository: repo,
                  issue: p.number,
                  duplicateOf: p.close_as_duplicate_of,
                },
              ]);
            if (p.number === undefined && p.title !== undefined)
              return Effect.succeed([
                {
                  _tag: "CreateIssue",
                  repository: repo,
                  title: p.title,
                  body: p.body ?? "",
                  labels: p.labels ?? [],
                  marker: recipeMarker(p.body ?? ""),
                },
              ]);
            return Effect.fail(
              new PlanRefused({ key: intent.key, detail: "an issue update is not a local write" }),
            );
          }),
        ),
        Match.when("pr.propose", () =>
          Effect.flatMap(decode(LocalPrPropose, intent), (p) => {
            // Revise mode extends the head branch of the pull request the input names; apply checks that branch.
            const revise = reviseOf(recipe, input);
            if (revise !== null || p.pull !== undefined)
              return revise !== null && p.pull === revise
                ? Effect.succeed(p)
                : Effect.fail(
                    new PlanRefused({
                      key: intent.key,
                      detail: `the push names pull request ${p.pull ?? "none"}, the input ${revise ?? "none"}`,
                    }),
                  );
            const expected = expectedBranch(recipe, input, p.worktree);
            return expected === p.branch
              ? Effect.succeed(p)
              : Effect.fail(
                  new PlanRefused({
                    key: intent.key,
                    detail:
                      expected === null
                        ? `${recipe} proposes no branch from this execution's input`
                        : `the branch ${p.branch} is not ${expected}, the branch the input names`,
                  }),
                );
          }).pipe(
            Effect.flatMap((p) => Effect.map(authorOf(p.worktree), (trust) => ({ p, trust }))),
            Effect.map(({ p, trust }): Write[] => [
              {
                _tag: "ProposePr",
                repository: `${p.repo.owner}/${p.repo.name}`,
                worktree: p.worktree,
                branch: p.branch,
                base: p.base,
                head: p.head,
                title: p.title,
                body: p.body,
                draft: p.draft,
                labels: p.labels,
                pull: p.pull,
                ...(trust === undefined ? {} : { authorOf: trust }),
              },
            ]),
          ),
        ),
        Match.when("check.annotations", () =>
          recipe === "pr-review"
            ? Effect.succeed<Write[]>([])
            : Effect.fail(
                new PlanRefused({ key: intent.key, detail: "a token opens no check run" }),
              ),
        ),
        Match.orElse((kind) =>
          Effect.fail(new PlanRefused({ key: intent.key, detail: `${kind} is not a local write` })),
        ),
      );
      writes.push(...write);
    }
    return writes;
  });

/** The one marker a local write searches for: `next-steps`' issue marker; any other hidden comment is no marker. */
export const recipeMarker = (body: string): string | undefined =>
  (body.match(/<!--[\s\S]*?-->/g) ?? []).find((m) => m.startsWith(NEXT_STEP_MARKER_PREFIX));

/**
 * The branch `issue-pr`'s input names, `<branchPrefix><issue>` with `issue-` where it names no prefix. An execution
 * recorded before its input was kept has none; its issue is the number of the worktree it staged in, `issue-<n>`, and
 * its branch the default `issue-<n>`. Null for any other recipe or an input that does not decode, so `fd local apply`
 * pushes no branch a replayed or edited journal names (FD-IFC-109).
 */
export const expectedBranch = (recipe: string, input: unknown, worktree: string): string | null => {
  if (recipe !== "issue-pr") return null;
  if (input === undefined) {
    const n = /(?:^|\/)issue-(\d+)$/.exec(worktree.replace(/\/+$/, ""))?.[1];
    return n === undefined ? null : issueBranch(Number(n), DEFAULT_BRANCH_PREFIX);
  }
  const decoded = Schema.decodeUnknownOption(IssuePrInput)(input);
  return decoded._tag === "None"
    ? null
    : issueBranch(decoded.value.issue, decoded.value.branchPrefix ?? DEFAULT_BRANCH_PREFIX);
};

/**
 * The issue an `issue-pr` execution answers: its input's, or, for one recorded before its input was kept, the number
 * of the worktree it staged in, `issue-<n>`; null when neither names one.
 */
export const issueOf = (input: unknown, worktree: string | undefined): number | null => {
  if (input !== undefined) {
    const decoded = Schema.decodeUnknownOption(IssuePrInput)(input);
    return decoded._tag === "None" ? null : decoded.value.issue;
  }
  const n = /(?:^|\/)issue-(\d+)$/.exec((worktree ?? "").replace(/\/+$/, ""))?.[1];
  return n === undefined ? null : Number(n);
};

/** The pull request an `issue-pr` input revises; null for a new pull request or another recipe. */
export const reviseOf = (recipe: string, input: unknown): number | null => {
  if (recipe !== "issue-pr" || input === undefined) return null;
  const decoded = Schema.decodeUnknownOption(IssuePrInput)(input);
  return decoded._tag === "None" ? null : (decoded.value.revise ?? null);
};

/** The markers of `pr-review`'s one review: the signed one and the neutral one `fd local` posts. */
export const isPrReviewMarker = (marker: string) =>
  marker === PR_REVIEW_MARKER || marker === NEUTRAL_PR_REVIEW_MARKER;

/** One write as a line of the plan. */
export const describeWrite = (w: Write): string =>
  Match.value(w).pipe(
    Match.tagsExhaustive({
      Labels: (x) =>
        `label ${x.repository}#${x.issue}${x.add.length > 0 ? ` +${x.add.join(" +")}` : ""}${x.remove.length > 0 ? ` -${x.remove.join(" -")}` : ""}`,
      Comment: (x) =>
        `comment ${x.repository}#${x.issue}${x.marker === undefined ? "" : " (updated in place by its marker)"}`,
      CloseIssue: (x) =>
        `close ${x.repository}#${x.issue}${x.duplicateOf === undefined ? "" : ` as a duplicate of #${x.duplicateOf}`}`,
      CreateIssue: (x) =>
        `open issue on ${x.repository}: ${x.title}${x.labels.length > 0 ? ` [${x.labels.join(", ")}]` : ""}`,
      ProposePr: (x) =>
        x.pull === undefined
          ? `push ${x.branch} at ${x.head.slice(0, 7)} and open a ${x.draft ? "draft " : ""}pull request on ${x.repository} into ${x.base}: ${x.title}`
          : `push ${x.branch} to ${x.head.slice(0, 7)}, fast-forward, and update the body of ${x.repository}#${x.pull}`,
      Review: (x) => `review ${x.repository}#${x.pull} as COMMENT`,
    }),
  );

export class ApplyFailed extends Schema.TaggedError<ApplyFailed>()("ApplyFailed", {
  write: Schema.String,
  detail: Schema.String,
}) {}

const failed = (w: Write) => (e: GithubFailed) =>
  new ApplyFailed({
    write: describeWrite(w),
    detail: `${e.method} ${e.path} answered ${e.status}: ${e.detail}`,
  });

const Marked = Schema.Array(
  Schema.Struct({
    id: Schema.Number,
    body: Schema.NullOr(Schema.String),
    user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
    html_url: Schema.optionalKey(Schema.String),
    commit_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const Issues = Schema.Array(
  Schema.Struct({
    number: Schema.Number,
    body: Schema.NullOr(Schema.String),
    html_url: Schema.String,
    pull_request: Schema.optionalKey(Schema.Unknown),
    user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  }),
);
const Pulls = Schema.Array(Schema.Struct({ number: Schema.Number, html_url: Schema.String }));
const urlOf = (body: unknown) => String((body as { html_url?: unknown } | null)?.html_url ?? "");

/** A GitHub answer decoded with `schema`; an answer outside the shape is `GithubFailed`, never a defect. */
const decodeBody = <S extends Schema.Decoder<unknown>>(
  schema: S,
  method: string,
  path: string,
  body: unknown,
) =>
  Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      () =>
        new GithubFailed({
          method,
          path,
          status: 200,
          detail: "the answer is not the expected shape",
        }),
    ),
  );

/** Pages of 100 a marker search reads before it stops. */
const MARKER_PAGES = 10;

/** The token user's login. */
const tokenUser = Effect.gen(function* () {
  const github = yield* GithubApi;
  const r = yield* github.request("GET", "/user");
  return String((r.body as { login?: unknown } | null)?.login ?? "");
});

/**
 * The token user's comment or review on one issue or pull request that carries `marker`, read page by page from
 * `path`; undefined when there is none.
 */
const findMarked = (path: string, marker: string) =>
  Effect.gen(function* () {
    const github = yield* GithubApi;
    const me = yield* tokenUser;
    for (let page = 1; page <= MARKER_PAGES; page++) {
      const pagePath = `${path}?per_page=100&page=${page}`;
      const r = yield* github.request("GET", pagePath);
      const items = yield* decodeBody(Marked, "GET", pagePath, r.body);
      const mine = items.find((c) => c.user?.login === me && c.body?.includes(marker) === true);
      if (mine !== undefined) return mine;
      if (items.length < 100) break;
    }
    return undefined;
  });

/**
 * The token user's open issue whose body carries `marker`; undefined when there is none or no marker is given. An
 * issue someone else opened never answers it, so no other author can suppress the write (FD-IFC-109).
 */
const findIssueWithMarker = (repository: string, marker: string | undefined) =>
  Effect.gen(function* () {
    const github = yield* GithubApi;
    if (marker === undefined) return undefined;
    const me = yield* tokenUser;
    for (let page = 1; page <= MARKER_PAGES; page++) {
      const pagePath = `/repos/${repository}/issues?state=open&creator=${encodeURIComponent(me)}&per_page=100&page=${page}`;
      const r = yield* github.request("GET", pagePath);
      const issues = yield* decodeBody(Issues, "GET", pagePath, r.body);
      const found = issues.find(
        (i) =>
          i.pull_request === undefined && i.user?.login === me && i.body?.includes(marker) === true,
      );
      if (found !== undefined) return found;
      if (issues.length < 100) break;
    }
    return undefined;
  });

const withMarker = (body: string, marker: string | undefined) =>
  marker === undefined || body.includes(marker) ? body : `${body}\n\n${marker}`;

const commentsPath = (x: { readonly repository: string; readonly issue: number }) =>
  `/repos/${x.repository}/issues/${x.issue}/comments`;
const reviewsPath = (x: { readonly repository: string; readonly pull: number }) =>
  `/repos/${x.repository}/pulls/${x.pull}/reviews`;

/**
 * What a write would do, read from GitHub without writing: the comment or review its marker would update, the open
 * issue that already carries its marker. A run without `--apply` prints it beside the plan.
 */
export const previewWrite = (w: Write) =>
  Match.value(w).pipe(
    Match.tags({
      Comment: (x) =>
        x.marker === undefined
          ? Effect.succeed("creates a comment")
          : Effect.map(findMarked(commentsPath(x), x.marker), (c) =>
              c === undefined ? "creates a comment" : `updates comment ${c.id} in place`,
            ),
      Review: (x) =>
        Effect.map(findMarked(reviewsPath(x), x.marker), (r) =>
          r === undefined
            ? "posts a new review"
            : `updates review ${r.id}${r.commit_id === undefined || r.commit_id === null ? "" : ` (at ${r.commit_id.slice(0, 7)})`} in place`,
        ),
      CreateIssue: (x) =>
        Effect.map(findIssueWithMarker(x.repository, x.marker), (i) =>
          i === undefined ? "opens a new issue" : `exists ${i.html_url}`,
        ),
    }),
    Match.orElse(() => Effect.succeed("")),
  );

/** One write applied; the answer says what it wrote or found. */
export const applyWrite = (w: Write, env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const github = yield* GithubApi;
    const processes = yield* LocalProcess;
    const fail = failed(w);
    if ((w._tag === "ProposePr" || w._tag === "Comment") && w.authorOf !== undefined)
      yield* requireTrustedAuthor(w, w.authorOf).pipe(
        Effect.catchTag("GithubFailed", (e) => Effect.fail(fail(e))),
      );
    return yield* Match.value(w)
      .pipe(
        Match.tagsExhaustive({
          Labels: (x) =>
            Effect.gen(function* () {
              if (x.add.length > 0)
                yield* github.request("POST", `/repos/${x.repository}/issues/${x.issue}/labels`, {
                  labels: x.add,
                });
              for (const l of x.remove)
                yield* github
                  .request(
                    "DELETE",
                    `/repos/${x.repository}/issues/${x.issue}/labels/${encodeURIComponent(l)}`,
                  )
                  .pipe(
                    Effect.catchTag("GithubFailed", (e) =>
                      e.status === 404 ? Effect.void : Effect.fail(e),
                    ),
                  );
              return "labelled";
            }),
          Comment: (x) =>
            Effect.gen(function* () {
              const body = withMarker(x.body, x.marker);
              const earlier =
                x.marker === undefined ? undefined : yield* findMarked(commentsPath(x), x.marker);
              if (earlier !== undefined) {
                const u = yield* github.request(
                  "PATCH",
                  `/repos/${x.repository}/issues/comments/${earlier.id}`,
                  { body },
                );
                return `updated ${urlOf(u.body)}`;
              }
              const c = yield* github.request("POST", commentsPath(x), { body });
              return `commented ${urlOf(c.body)}`;
            }),
          CloseIssue: (x) =>
            Effect.gen(function* () {
              const reason = x.duplicateOf === undefined ? "completed" : "duplicate";
              yield* github
                .request("PATCH", `/repos/${x.repository}/issues/${x.issue}`, {
                  state: "closed",
                  state_reason: reason,
                })
                .pipe(
                  Effect.catchTag("GithubFailed", (e) =>
                    e.status === 422 && reason === "duplicate"
                      ? github.request("PATCH", `/repos/${x.repository}/issues/${x.issue}`, {
                          state: "closed",
                          state_reason: "not_planned",
                        })
                      : Effect.fail(e),
                  ),
                );
              return "closed";
            }),
          CreateIssue: (x) =>
            Effect.gen(function* () {
              const found = yield* findIssueWithMarker(x.repository, x.marker);
              if (found !== undefined) return `exists ${found.html_url}`;
              const c = yield* github.request("POST", `/repos/${x.repository}/issues`, {
                title: x.title,
                body: x.body,
                labels: x.labels,
              });
              return `opened ${urlOf(c.body)}`;
            }),
          ProposePr: (x) =>
            Effect.gen(function* () {
              if (x.branch === x.base || x.branch.includes(".."))
                return yield* new ApplyFailed({
                  write: describeWrite(x),
                  detail: `the branch ${x.branch} is the base branch or not a branch name`,
                });
              if (x.pull !== undefined) {
                // Revise mode pushes only onto the open pull request's own head branch in this repository.
                const pullPath = `/repos/${x.repository}/pulls/${x.pull}`;
                const pr = yield* decodeBody(
                  Schema.Struct({
                    state: Schema.String,
                    head: Schema.Struct({
                      ref: Schema.String,
                      repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
                    }),
                  }),
                  "GET",
                  pullPath,
                  (yield* github.request("GET", pullPath)).body,
                );
                if (
                  pr.state !== "open" ||
                  pr.head.ref !== x.branch ||
                  (pr.head.repo?.full_name ?? "").toLowerCase() !== x.repository.toLowerCase()
                )
                  return yield* new ApplyFailed({
                    write: describeWrite(x),
                    detail: `#${x.pull} is not an open pull request from ${x.branch} in ${x.repository}`,
                  });
              }
              // A protected branch is never pushed to, whatever the prefix allows.
              const branchPath = `/repos/${x.repository}/branches/${encodeURIComponent(x.branch)}`;
              const branch = yield* github.request("GET", branchPath).pipe(
                Effect.flatMap((r) =>
                  decodeBody(
                    Schema.Struct({ protected: Schema.Boolean }),
                    "GET",
                    branchPath,
                    r.body,
                  ),
                ),
                Effect.catchTag("GithubFailed", (e) =>
                  e.status === 404 ? Effect.succeed({ protected: false }) : Effect.fail(e),
                ),
              );
              if (branch.protected)
                return yield* new ApplyFailed({
                  write: describeWrite(x),
                  detail: `the branch ${x.branch} is protected`,
                });
              // A plain push: a branch someone else moved fails here instead of being overwritten.
              const pushed = yield* processes.run(
                "git",
                [
                  "push",
                  "--no-verify",
                  httpsRemote(x.repository),
                  `${x.head}:refs/heads/${x.branch}`,
                ],
                { cwd: x.worktree, timeoutMs: 600_000, env: gitTokenEnv(env, github.token) },
              );
              if (pushed.exitCode !== 0)
                return yield* new ApplyFailed({
                  write: describeWrite(x),
                  detail: `git push exited ${pushed.exitCode}: ${processDetail(pushed)}`,
                });
              if (x.pull !== undefined) {
                const updated = yield* github.request(
                  "PATCH",
                  `/repos/${x.repository}/pulls/${x.pull}`,
                  { body: x.body },
                );
                return `pushed ${x.head.slice(0, 7)} and updated ${urlOf(updated.body)}`;
              }
              const owner = x.repository.split("/")[0] ?? "";
              const pullsPath = `/repos/${x.repository}/pulls?state=open&head=${encodeURIComponent(`${owner}:${x.branch}`)}`;
              const open = yield* decodeBody(
                Pulls,
                "GET",
                pullsPath,
                (yield* github.request("GET", pullsPath)).body,
              );
              const existing = open[0];
              const pr =
                existing !== undefined
                  ? (yield* github.request(
                      "PATCH",
                      `/repos/${x.repository}/pulls/${existing.number}`,
                      { title: x.title, body: x.body },
                    )).body
                  : (yield* github.request("POST", `/repos/${x.repository}/pulls`, {
                      title: x.title,
                      head: x.branch,
                      base: x.base,
                      body: x.body,
                      draft: x.draft,
                    })).body;
              const { number } = yield* decodeBody(
                Schema.Struct({ number: Schema.Number }),
                existing === undefined ? "POST" : "PATCH",
                `/repos/${x.repository}/pulls`,
                pr,
              );
              if (x.labels.length > 0)
                yield* github.request("POST", `/repos/${x.repository}/issues/${number}/labels`, {
                  labels: x.labels,
                });
              return `${existing === undefined ? "opened" : "updated"} ${urlOf(pr)}`;
            }),
          Review: (x) =>
            Effect.gen(function* () {
              const body = withMarker(x.body, x.marker);
              const earlier = yield* findMarked(reviewsPath(x), x.marker);
              if (earlier !== undefined) {
                const u = yield* github.request("PUT", `${reviewsPath(x)}/${earlier.id}`, { body });
                return `updated ${urlOf(u.body)}`;
              }
              const r = yield* github.request("POST", reviewsPath(x), {
                event: "COMMENT",
                body,
                ...(x.commitId === undefined ? {} : { commit_id: x.commitId }),
              });
              return `reviewed ${urlOf(r.body)}`;
            }),
        }),
      )
      .pipe(Effect.catchTag("GithubFailed", (e) => Effect.fail(fail(e))));
  });

const AuthorAssociation = Schema.Struct({ author_association: Schema.String });

/**
 * Reads the issue fresh and fails the write where its author's association is outside `OWNER`, `MEMBER` and
 * `COLLABORATOR`, whatever the execution's intents hold, so nothing an untrusted issue steered is pushed or posted
 * (FD-IFC-117).
 */
const requireTrustedAuthor = (w: Write, ref: IssueRef) =>
  Effect.gen(function* () {
    const github = yield* GithubApi;
    const path = `/repos/${ref.repository}/issues/${ref.issue}`;
    const { author_association } = yield* decodeBody(
      AuthorAssociation,
      "GET",
      path,
      (yield* github.request("GET", path)).body,
    );
    if (!TRUSTED_ASSOCIATIONS.has(author_association))
      return yield* new ApplyFailed({
        write: describeWrite(w),
        detail: `the author of ${ref.repository}#${ref.issue} is ${author_association}, outside OWNER, MEMBER and COLLABORATOR`,
      });
  });

/** Every write in order; the first failure stops the rest. */
export const applyWrites = (writes: readonly Write[], env: NodeJS.ProcessEnv) =>
  Effect.forEach(writes, (w) =>
    Effect.map(applyWrite(w, env), (outcome) => ({ write: describeWrite(w), outcome })),
  );

/** Every write with what it would do, read without writing. */
export const previewWrites = (writes: readonly Write[]) =>
  Effect.forEach(writes, (w) =>
    Effect.map(previewWrite(w), (outcome) => ({ write: describeWrite(w), outcome })),
  );
