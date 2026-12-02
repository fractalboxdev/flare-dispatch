// The contract between `triage-issues` and the GitHub appliers (specs/runs/agentic.md FD-AGT-075): every intent the
// recipe builds decodes under the payload schema of the applier its kind routes to, and keeps the fields the write
// reads.
import {
  triageIntents,
  type Classification,
  type OpenIssue,
} from "@fractalboxdev/flare-dispatch-agentic";
import { SidePayloads, type SideKind } from "@fractalboxdev/flare-dispatch-github";
import { Result, Schema } from "effect";
import { describe, expect, it } from "vitest";

const repo = { owner: "acme", name: "app" };

const issue = (over: Partial<OpenIssue> = {}): OpenIssue => ({
  number: 12,
  title: "crash on start",
  body: "Run `pnpm start` and it exits 1.\n\n```sh\npnpm start\n```",
  author: "reporter",
  authorAssociation: "NONE",
  labels: [],
  stateReason: null,
  ...over,
});

const CLASSIFICATIONS: readonly Classification[] = [
  { verdict: "duplicate", original: 3 },
  { verdict: "needs-repro" },
  { verdict: "feature" },
  { verdict: "question" },
  { verdict: "bug-with-repro" },
  { verdict: "bug-without-repro" },
  { verdict: "unclassified" },
];

const decode = (kind: SideKind, payload: unknown) =>
  Schema.decodeUnknownResult(SidePayloads[kind] as Schema.Decoder<unknown>)(payload);

describe("triage-issues intents and the GitHub appliers", () => {
  it("[FD-AGT-075] every intent of every verdict decodes under its applier's payload schema", () => {
    for (const c of CLASSIFICATIONS)
      for (const intent of triageIntents(repo, issue(), c)) {
        const decoded = decode(intent.kind, intent.payload);
        expect(Result.isSuccess(decoded), `${c.verdict} ${intent.kind}`).toBe(true);
      }
  });

  it("[FD-AGT-075] [FD-AGT-077] a duplicate closes the issue in favour of its original, and a label names the issue it writes", () => {
    const [comment, close] = triageIntents(repo, issue(), { verdict: "duplicate", original: 3 });
    expect(comment!.kind).toBe("comment");
    const closed = decode("issue", close!.payload);
    expect(Result.isSuccess(closed) && closed.success).toMatchObject({
      number: 12,
      close_as_duplicate_of: 3,
    });
    const [label] = triageIntents(repo, issue(), { verdict: "needs-repro" });
    const labelled = decode("label", label!.payload);
    expect(Result.isSuccess(labelled) && labelled.success).toMatchObject({
      issue_number: 12,
      add: ["triage:needs-repro"],
    });
  });
});
