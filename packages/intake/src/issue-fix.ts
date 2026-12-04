// The admission of an `issue-pr` execution from a labelled issue: an open issue that triage labelled
// `triage:fix-pending` in a repository whose manifest lists `issue-pr` with the `issue-label` trigger starts one fix
// when the issue's author or the actor who applied the maintainer label is trusted, and no execution, pull request or
// other fix of the repository is in the way (specs/intake.md § Issue fixes, FD-INT-075 to FD-INT-078). A read that
// fails refuses the issue, so no decision rests on an answer that was never read.
import {
  CLOUD_ISSUE_BRANCH_PREFIX,
  issueBranch,
  issueDigest,
  TRIAGE_LABELS,
  TRUSTED_ASSOCIATIONS,
} from "@fractalboxdev/flare-dispatch-agentic";
import {
  canWrite,
  ISSUE_EVENT_PAGES,
  GithubRead,
  type GithubReadError,
  type IssueSummary,
  type LabeledEvent,
} from "@fractalboxdev/flare-dispatch-github";
import { Effect } from "effect";
import { IntakeStore, type RecordWithStatus, type StoreUnavailable } from "./store.ts";

/** The label that asks for a fix: triage's verdict on a bug with a repro command (FD-AGT-075). */
export const FIX_PENDING_LABEL = TRIAGE_LABELS.fixPending;

/** The manifest trigger of an entry that lists `issue-pr` for labelled issues (FD-INT-075). */
export const ISSUE_LABEL_TRIGGER = "issue-label";

/** The recipe the trigger starts. */
export const ISSUE_FIX_RUN = "issue-pr";

/** How often the minute tick plans the issue-fix unit. */
export const ISSUE_FIX_EVERY_MINUTES = 5;

/** The GitHub requests one issue's checks make at most: the open pull requests, every event page and the permission. */
export const ISSUE_FIX_READS = ISSUE_EVENT_PAGES + 2;

/** The most executions of the recipe one repository holds that have not concluded (FD-INT-077). */
export const ISSUE_FIX_REPO_CAP = 1;

/** Why one issue is not admitted, or the facts its admission records. */
export type IssueFixDecision =
  | {
      readonly _tag: "Admit";
      /** The `labeled` event of `triage:fix-pending` the execution answers; its id keys the request (FD-INT-076). */
      readonly labelEventId: number;
      /** Whether the maintainer label, not the author's association, admitted the issue (FD-INT-075). */
      readonly maintainerAdmitted: boolean;
      readonly authorAssociation: string;
      /** The digest of the issue's title and body the run is pinned to (FD-AGT-140). */
      readonly issueDigest: string;
    }
  | { readonly _tag: "Refuse"; readonly reason: string };

const refuse = (reason: string): IssueFixDecision => ({ _tag: "Refuse", reason });

/** The latest `labeled` event of `label`: GitHub's event ids grow with time. */
const latestLabeled = (events: readonly LabeledEvent[], label: string): LabeledEvent | undefined =>
  events
    .filter((e) => e.label === label)
    .reduce<LabeledEvent | undefined>(
      (a, e) => (a === undefined || e.id > a.id ? e : a),
      undefined,
    );

/** The execution that started last, whatever its status. */
const startedLast = (records: readonly RecordWithStatus[]): number | null =>
  records.length === 0 ? null : Math.max(...records.map((r) => r.createdAt));

/**
 * Whether the issue's fix is admitted now. The checks run in this order, and the first that fails refuses:
 *
 * 1. no execution of the recipe in the repository has concluded, held ones included (the cap, FD-AGT-137);
 * 2. none for this issue has not concluded (FD-AGT-136);
 * 3. the author is OWNER, MEMBER or COLLABORATOR, or the entry's `maintainerLabel` is on the issue (FD-AGT-135);
 * 4. the issue has changed since the latest execution started, which a label applied again does (FD-AGT-136); this
 *    check reads no event;
 * 5. no open pull request has the issue's branch as its head (FD-AGT-137);
 * 6. the latest `labeled` event of `triage:fix-pending` is later than that start (FD-AGT-136), and, for a
 *    maintainer-label admission, the actor of that label's latest `labeled` event holds write, maintain or admin
 *    permission, which `triage` does not (FD-AGT-135).
 *
 * A store or GitHub read that fails refuses the issue with `read-failed` and the read's tag (FD-AGT-138). The reads
 * cost at most `ISSUE_FIX_READS` GitHub requests.
 */
export const decideIssueFix = (input: {
  readonly repo: string;
  readonly issue: IssueSummary;
  readonly maintainerLabel: string | undefined;
}): Effect.Effect<IssueFixDecision, never, GithubRead | IntakeStore> =>
  Effect.gen(function* () {
    const { repo, issue } = input;
    const store = yield* IntakeStore;
    const github = yield* GithubRead;
    const live = yield* store.liveExecutions(repo, ISSUE_FIX_RUN);
    if (live.length >= ISSUE_FIX_REPO_CAP) return refuse("repository-busy");
    const earlier = yield* store.issueExecutions(repo, ISSUE_FIX_RUN, issue.number);
    const trusted = TRUSTED_ASSOCIATIONS.has(issue.authorAssociation);
    if (!trusted && input.maintainerLabel === undefined) return refuse("author-untrusted");
    if (
      !trusted &&
      input.maintainerLabel !== undefined &&
      !issue.labels.includes(input.maintainerLabel)
    )
      return refuse("maintainer-label-absent");
    const started = startedLast(earlier);
    // Nothing changed on the issue since the latest execution started, so the label was not applied again.
    if (started !== null && !(Date.parse(issue.updatedAt) > started)) return refuse("already-run");
    const pulls = yield* github.pullsFromBranch(
      repo,
      issueBranch(issue.number, CLOUD_ISSUE_BRANCH_PREFIX),
    );
    if (pulls.length > 0) return refuse("open-pull-request");
    const events = yield* github.labeledEvents(repo, issue.number);
    const fix = latestLabeled(events, FIX_PENDING_LABEL);
    if (fix === undefined) return refuse("fix-label-event-missing");
    if (started !== null && !(Date.parse(fix.createdAt) > started)) return refuse("already-run");
    if (!trusted) {
      const applied = latestLabeled(events, input.maintainerLabel!);
      if (applied === undefined || applied.actor === null)
        return refuse("maintainer-label-actor-unknown");
      const permission = yield* github.permission(repo, applied.actor);
      if (!canWrite(permission)) return refuse("maintainer-label-actor-without-write");
    }
    return {
      _tag: "Admit",
      labelEventId: fix.id,
      maintainerAdmitted: !trusted,
      authorAssociation: issue.authorAssociation,
      issueDigest: yield* issueDigest(issue.title, issue.body),
    } satisfies IssueFixDecision;
  }).pipe(
    Effect.catch((e: GithubReadError | StoreUnavailable) =>
      Effect.as(
        Effect.logWarning("issue fix refused: a read failed", {
          repo: input.repo,
          issue: input.issue.number,
          read: e._tag,
        }),
        refuse(`read-failed: ${e._tag}`),
      ),
    ),
  );
