// The GitHub reads local mode makes with the operator's token: one issue for `issue-pr`, the open issues where no
// context store is configured, and the pull request `pr-review` reviews, checked out as a detached worktree.
import {
  IssueRead,
  IssuesRead,
  ReadFailed,
  RevisionRead,
  type MarkedReview,
  type PullDetail,
  type OpenIssue,
  type PrReviewInput,
} from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Layer, Schema } from "effect";
import { gitEnv, GithubApi, gitTokenEnv, httpsRemote, type GithubFailed } from "./github.ts";
import { LocalProcess, processDetail } from "./process.ts";

const readFailed = (e: GithubFailed) =>
  new ReadFailed({
    source: "github",
    detail: `${e.method} ${e.path} answered ${e.status}: ${e.detail}`,
  });

const Issue = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  state: Schema.Literals(["open", "closed"]),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  author_association: Schema.String,
  labels: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ name: Schema.String })])),
  state_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pull_request: Schema.optionalKey(Schema.Unknown),
});
const decodeIssue = Schema.decodeUnknownEffect(Issue);
const labelName = (l: string | { readonly name: string }) => (typeof l === "string" ? l : l.name);

/** `IssueRead` over `GET /repos/{repo}/issues/{n}`; a pull request's number is not an issue and fails the read. */
export const githubIssueReadLayer: Layer.Layer<IssueRead, never, GithubApi> = Layer.effect(
  IssueRead,
  Effect.gen(function* () {
    const github = yield* GithubApi;
    return {
      issue: (repository, number) =>
        Effect.gen(function* () {
          const r = yield* github
            .request("GET", `/repos/${repository}/issues/${number}`)
            .pipe(Effect.mapError(readFailed));
          const i = yield* decodeIssue(r.body).pipe(
            Effect.mapError(
              () => new ReadFailed({ source: "github", detail: `issue ${number} does not decode` }),
            ),
          );
          if (i.pull_request !== undefined)
            return yield* new ReadFailed({
              source: "github",
              detail: `#${number} is a pull request`,
            });
          return {
            number: i.number,
            title: i.title,
            body: i.body ?? "",
            state: i.state,
            author: i.user?.login ?? "ghost",
            authorAssociation: i.author_association,
            labels: i.labels.map(labelName),
          };
        }),
    };
  }),
);

/** Pages of 100 the open-issue read takes at most. */
const MAX_PAGES = 10;

/** `IssuesRead` over GitHub's issue list with the token, for a repository with no context store configured. */
export const githubTokenIssuesReadLayer: Layer.Layer<IssuesRead, never, GithubApi> = Layer.effect(
  IssuesRead,
  Effect.gen(function* () {
    const github = yield* GithubApi;
    return {
      openIssues: (repository) =>
        Effect.gen(function* () {
          const out: OpenIssue[] = [];
          for (let page = 1; page <= MAX_PAGES; page++) {
            const r = yield* github
              .request(
                "GET",
                `/repos/${repository}/issues?state=open&sort=created&direction=desc&per_page=100&page=${page}`,
              )
              .pipe(Effect.mapError(readFailed));
            const items = yield* Schema.decodeUnknownEffect(Schema.Array(Issue))(r.body).pipe(
              Effect.mapError(
                () => new ReadFailed({ source: "github", detail: "issue page does not decode" }),
              ),
            );
            for (const i of items)
              if (i.pull_request === undefined)
                out.push({
                  number: i.number,
                  title: i.title,
                  body: i.body ?? "",
                  author: i.user?.login ?? "ghost",
                  authorAssociation: i.author_association,
                  labels: i.labels.map(labelName),
                  stateReason: i.state_reason ?? null,
                });
            if (items.length < 100) break;
          }
          return out;
        }),
    };
  }),
);

const PullRequest = Schema.Struct({
  number: Schema.Number,
  draft: Schema.optionalKey(Schema.Boolean),
  state: Schema.String,
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  author_association: Schema.String,
  head: Schema.Struct({
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({ sha: Schema.String, repo: Schema.Struct({ full_name: Schema.String }) }),
});

/** The review diff's cap a local run uses unless its input names one. */
export const LOCAL_MAX_DIFF_CHARS = 200_000;

/** The label that asks `pr-review` to review a draft (FD-AGT-046). */
export const REQUEST_AI_REVIEW = "request-ai-review";

/**
 * The `pr-review` input for one pull request, from `GET /repos/{repo}/pulls/{n}`. A local run names the pull request it
 * reviews, so a draft is reviewed as though it carried `request-ai-review` (FD-IFC-111). `extra` may set `mode` and
 * `maxDiffChars`.
 */
export const prReviewInputFor = (
  repo: { readonly owner: string; readonly name: string },
  number: number,
  extra: { readonly mode?: "advisory" | "gating"; readonly maxDiffChars?: number },
) =>
  Effect.gen(function* () {
    const github = yield* GithubApi;
    const repository = `${repo.owner}/${repo.name}`;
    const r = yield* github.request("GET", `/repos/${repository}/pulls/${number}`);
    const pr = yield* Schema.decodeUnknownEffect(PullRequest)(r.body).pipe(
      Effect.mapError(
        () =>
          new ReadFailed({ source: "github", detail: `pull request ${number} does not decode` }),
      ),
    );
    const labels = pr.labels.map((l) => l.name);
    const draft = pr.draft ?? false;
    return {
      repo,
      number,
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
      draft,
      labels:
        draft && !labels.includes(REQUEST_AI_REVIEW) ? [...labels, REQUEST_AI_REVIEW] : labels,
      authorLogin: pr.user?.login ?? "",
      authorAssociation: pr.author_association,
      forkHead:
        (pr.head.repo?.full_name ?? "").toLowerCase() !== pr.base.repo.full_name.toLowerCase(),
      maxDiffChars: extra.maxDiffChars ?? LOCAL_MAX_DIFF_CHARS,
      ...(extra.mode === undefined ? {} : { mode: extra.mode }),
    } satisfies PrReviewInput;
  });

export class CheckoutFailed extends Schema.TaggedError<CheckoutFailed>()("CheckoutFailed", {
  detail: Schema.String,
}) {}

/**
 * A detached worktree of the canonical checkout at the pull request's head, with its base commit fetched, for the
 * review diff and its lint; removed when the scope closes. Both commits are fetched over HTTPS with the token.
 */
export const reviewCheckout = (input: {
  readonly checkout: string;
  readonly repository: string;
  readonly number: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly name: string;
  readonly env: NodeJS.ProcessEnv;
}) =>
  Effect.gen(function* () {
    const processes = yield* LocalProcess;
    const github = yield* GithubApi;
    const fetched = yield* processes.run(
      "git",
      [
        "fetch",
        "--no-tags",
        httpsRemote(input.repository),
        `+refs/pull/${input.number}/head:refs/remotes/origin/pr/${input.number}`,
        input.baseSha,
      ],
      { cwd: input.checkout, timeoutMs: 600_000, env: gitTokenEnv(input.env, github.token) },
    );
    if (fetched.exitCode !== 0)
      return yield* new CheckoutFailed({
        detail: `git fetch exited ${fetched.exitCode}: ${processDetail(fetched)}`,
      });
    return yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const added = yield* processes.run("wt", ["add", input.name, "--detach", input.headSha], {
          cwd: input.checkout,
          timeoutMs: 600_000,
          env: gitEnv(input.env),
        });
        const dir = added.stdout.trim().split("\n").at(-1)?.trim() ?? "";
        if (added.exitCode !== 0 || dir === "")
          return yield* new CheckoutFailed({
            detail: `wt add exited ${added.exitCode}: ${processDetail(added)}`,
          });
        return dir;
      }),
      (dir) =>
        processes
          .run("git", ["worktree", "remove", "--force", dir], {
            cwd: input.checkout,
            timeoutMs: 120_000,
            env: gitEnv(input.env),
          })
          .pipe(Effect.asVoid),
    );
  });

const RevisedPull = Schema.Struct({
  number: Schema.Number,
  state: Schema.Literals(["open", "closed"]),
  title: Schema.String,
  head: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({ ref: Schema.String }),
});

const Reviews = Schema.Array(
  Schema.Struct({
    id: Schema.Number,
    body: Schema.NullOr(Schema.String),
    user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  }),
);

/** Review pages of 100 the marked-review read takes at most. */
const REVIEW_PAGES = 10;

/**
 * `RevisionRead` over GitHub with the token: the pull request, and the latest review by the token's own user that
 * carries one of the markers. A review by any other user is never read, since review text is untrusted input
 * (FD-AGT-106).
 */
export const githubRevisionReadLayer: Layer.Layer<RevisionRead, never, GithubApi> = Layer.effect(
  RevisionRead,
  Effect.gen(function* () {
    const github = yield* GithubApi;
    const get = <S extends Schema.Decoder<unknown>>(schema: S, path: string) =>
      github.request("GET", path).pipe(
        Effect.mapError(readFailed),
        Effect.flatMap((r) =>
          Schema.decodeUnknownEffect(schema)(r.body).pipe(
            Effect.mapError(
              () =>
                new ReadFailed({
                  source: "github",
                  detail: `GET ${path} answered an unexpected shape`,
                }),
            ),
          ),
        ),
      );
    return {
      pull: (repository, number) =>
        Effect.map(get(RevisedPull, `/repos/${repository}/pulls/${number}`), (p): PullDetail => ({
          number: p.number,
          state: p.state,
          title: p.title,
          headBranch: p.head.ref,
          headSha: p.head.sha,
          headRepository: p.head.repo?.full_name ?? null,
          baseBranch: p.base.ref,
        })),
      review: (repository, number, markers) =>
        Effect.gen(function* () {
          const me = String(
            ((yield* get(Schema.Struct({ login: Schema.String }), "/user")) as { login: string })
              .login,
          );
          let found: MarkedReview | null = null;
          for (let page = 1; page <= REVIEW_PAGES; page++) {
            const items = yield* get(
              Reviews,
              `/repos/${repository}/pulls/${number}/reviews?per_page=100&page=${page}`,
            );
            for (const r of items)
              if (r.user?.login === me && markers.some((m) => r.body?.includes(m) === true))
                found = { id: r.id, body: r.body ?? "" };
            if (items.length < 100) break;
          }
          return found;
        }),
    };
  }),
);
