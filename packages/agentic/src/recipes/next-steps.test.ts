import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { LOCAL_AGENTIC_CATALOG } from "./catalog.ts";
import { fakeServices, payload, recorder } from "./fakes.test-support.ts";
import {
  coveredBy,
  groundItem,
  NEXT_STEP_LABEL,
  nextStepBody,
  nextStepMarker,
  parseItems,
  PlanningContext,
  type ProposedItem,
} from "./next-steps.ts";
import { nextStepsRun } from "./runs.ts";
import { ModelCallError, Retrieval } from "./services.ts";
import { ReadFailed } from "./spec-drift-pr.ts";
import { IssuesRead, type OpenIssue } from "./triage-issues.ts";

const repo = { owner: "o", name: "r" };

const item = (over: Partial<ProposedItem> = {}): ProposedItem => ({
  title: "Add the file epoch anchor to host-node",
  problem: "The phase 1 gate needs a file anchor.",
  specPaths: ["specs/hosts.md"],
  requirementIds: ["MAMEKO-HOST-048"],
  acceptance: ["pnpm test passes the anchor suite"],
  ...over,
});

const openIssue = (number: number, over: Partial<OpenIssue> = {}): OpenIssue => ({
  number,
  title: `issue ${number}`,
  body: "",
  author: "m",
  authorAssociation: "MEMBER",
  labels: [],
  stateReason: null,
  ...over,
});

const planning = (fail = false) =>
  Layer.succeed(PlanningContext, {
    roadmap: () =>
      fail
        ? Effect.fail(new ReadFailed({ source: "contextful", detail: "query exited 1" }))
        : Effect.succeed([{ path: "specs/roadmap.md", heading: "Phase 1", text: "Gate 1 ..." }]),
    openItems: () =>
      Effect.succeed([{ path: "specs/hosts.md", line: "TODO(maintainer): name the anchor path." }]),
    recentCommits: () =>
      Effect.succeed([
        { sha: "a".repeat(40), committedAt: "2026-11-01T00:00:00Z", subject: "feat: x" },
      ]),
    specPaths: () => Effect.succeed(["specs/hosts.md", "specs/roadmap.md"]),
    requirementsPresent: (ids) =>
      Effect.succeed(new Set(ids.filter((id) => id === "MAMEKO-HOST-048"))),
  });

const run = (answer: string | ModelCallError, open: readonly OpenIssue[] = [], fail = false) => {
  const rec = recorder();
  const issues = Layer.succeed(IssuesRead, { openIssues: () => Effect.succeed(open) });
  return Effect.runPromise(
    nextStepsRun.workflow
      .execute(payload("next-steps", { repo }))
      .pipe(
        Effect.provide(
          Layer.provideMerge(
            nextStepsRun.layer,
            Layer.mergeAll(fakeServices(rec, { model: () => answer }), issues, planning(fail)),
          ),
        ),
      ),
  ).then((result) => ({ result, rec }));
};

describe("next-steps", () => {
  it("[FD-AGT-095] opens one issue labelled triage:next-step per grounded item, at most two, from one judgment call", async () => {
    const answer = JSON.stringify({
      items: [
        item(),
        item({ title: "Write the anchor restore scenario" }),
        item({ title: "A third item here" }),
      ],
    });
    const { result, rec } = await run(answer);
    expect(result).toEqual({ _tag: "success" });
    expect(rec.modelCalls).toHaveLength(1);
    expect(rec.modelCalls[0]?.tier).toBe("judgment");
    expect(rec.modelCalls[0]?.callSite).toBe("propose");
    expect(rec.intents).toHaveLength(2);
    for (const i of rec.intents) {
      expect(i.kind).toBe("issue");
      expect((i.payload as { labels: string[] }).labels).toEqual([NEXT_STEP_LABEL]);
    }
    const prompt = rec.modelCalls[0]?.messages[1]?.content ?? "";
    expect(prompt).toContain("Gate 1");
    expect(prompt).toContain("TODO(maintainer): name the anchor path.");
    expect(prompt).toContain("feat: x");
  });

  it("[FD-AGT-096] cites only spec paths the repository holds and requirement IDs its specs name, and drops an item that cites none", async () => {
    const grounded = groundItem(
      item({
        specPaths: ["./specs/hosts.md", "specs/nope.md"],
        requirementIds: ["MAMEKO-HOST-048", "MAMEKO-HOST-999", "nonsense"],
      }),
      new Set(["specs/hosts.md"]),
      new Set(["MAMEKO-HOST-048"]),
    );
    expect(grounded?.specPaths).toEqual(["specs/hosts.md"]);
    expect(grounded?.requirementIds).toEqual(["MAMEKO-HOST-048"]);
    expect(
      groundItem(item({ specPaths: ["specs/nope.md"] }), new Set(["specs/hosts.md"]), new Set()),
    ).toBeNull();

    const { rec } = await run(JSON.stringify({ items: [item({ specPaths: ["specs/nope.md"] })] }));
    expect(rec.intents).toHaveLength(0);
  });

  it("[FD-AGT-096] writes the body from the item: grounding links, requirement IDs, a task list and the marker", () => {
    const body = nextStepBody(
      item({ problem: "Ping @someone <b>now</b>" }),
      "https://github.com/o/r",
    );
    expect(body).toContain("[`specs/hosts.md`](https://github.com/o/r/blob/HEAD/specs/hosts.md)");
    expect(body).toContain("`MAMEKO-HOST-048`");
    expect(body).toContain("- [ ] pnpm test passes the anchor suite");
    expect(body).toContain("`@someone`");
    expect(body).not.toContain("<b>");
    expect(body.endsWith(nextStepMarker(item().title))).toBe(true);
  });

  it("[FD-AGT-097] skips an item an open issue covers by marker, title or requirement ID", async () => {
    expect(coveredBy(item(), [openIssue(1, { body: nextStepMarker(item().title) })])?.number).toBe(
      1,
    );
    expect(
      coveredBy(item(), [openIssue(2, { title: "add the FILE epoch anchor to host-node!" })])
        ?.number,
    ).toBe(2);
    expect(coveredBy(item(), [openIssue(3, { body: "closes MAMEKO-HOST-048" })])?.number).toBe(3);
    expect(coveredBy(item(), [openIssue(4)])).toBeUndefined();
    const { rec } = await run(JSON.stringify({ items: [item()] }), [
      openIssue(9, { body: "MAMEKO-HOST-048" }),
    ]);
    expect(rec.intents).toHaveLength(0);
  });

  it("[FD-AGT-095] proposes nothing on an answer that does not decode", async () => {
    expect(parseItems("no json", 2)).toEqual([]);
    const { result, rec } = await run("not an answer");
    expect(result).toEqual({ _tag: "success" });
    expect(rec.intents).toHaveLength(0);
  });

  it("[FD-AGT-097] checks coverage beyond the sixty issues listed in the prompt", async () => {
    const open = Array.from({ length: 60 }, (_, i) => openIssue(i + 1));
    open.push(openIssue(61, { body: "Implements MAMEKO-HOST-048" }));
    const { result, rec } = await run(JSON.stringify({ items: [item()] }), open);
    expect(result).toEqual({ _tag: "success" });
    expect(rec.intents).toHaveLength(0);
    const prompt = rec.modelCalls[0]?.messages[1]?.content ?? "";
    expect(prompt).toContain("Open issue #60:");
    expect(prompt).not.toContain("Open issue #61:");
  });

  it("fails the run on a failed planning read and on a model failure", async () => {
    expect((await run("{}", [], true)).result).toEqual({
      _tag: "failure",
      reason: "infra: read contextful: query exited 1",
    });
    expect((await run(new ModelCallError({ kind: "rate-limited", detail: "429" }))).result).toEqual(
      {
        _tag: "failure",
        reason: "capacity: model unavailable",
      },
    );
  });

  it("adds retrieved passages to the prompt where a Retrieval is provided", async () => {
    const rec = recorder();
    const issues = Layer.succeed(IssuesRead, { openIssues: () => Effect.succeed([]) });
    const retrieval = Layer.succeed(Retrieval, {
      retrieve: () =>
        Effect.succeed([
          { source: "specs_documents", title: "specs/roadmap.md § Gates", text: "GATE TEXT" },
        ]),
    });
    await Effect.runPromise(
      nextStepsRun.workflow
        .execute(payload("next-steps", { repo }))
        .pipe(
          Effect.provide(
            Layer.provideMerge(
              nextStepsRun.layer,
              Layer.mergeAll(
                fakeServices(rec, { model: () => '{"items":[]}' }),
                issues,
                planning(),
                retrieval,
              ),
            ),
          ),
        ),
    );
    expect(rec.modelCalls[0]?.messages[1]?.content).toContain("GATE TEXT");
  });

  it("is a local recipe whose declaration names one judgment call and the issue intent", () => {
    const entry = LOCAL_AGENTIC_CATALOG["next-steps"];
    expect(entry?.declaration.callSites).toEqual([{ name: "propose", tier: "judgment" }]);
    expect(entry?.declaration.intentKinds).toEqual(["issue"]);
  });
});
