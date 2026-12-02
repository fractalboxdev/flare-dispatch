import { IssuesRead, PlanningContext, Retrieval } from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  contextfulIssuesReadLayer,
  contextfulLayer,
  contextfulPlanningLayer,
  contextfulRetrievalLayer,
  labelNames,
  retrieveAnswer,
  tablesOf,
  todoLines,
} from "./contextful.ts";
import { fakeProcesses, ok, type ProcessCall } from "./fakes.test-support.ts";
import type { ProcessResult } from "./process.ts";

const table = (columns: string[], rows: unknown[][]) =>
  JSON.stringify({ columns, rows, truncated: false });

const store = (answer: (call: ProcessCall) => ProcessResult, env: NodeJS.ProcessEnv = {}) => {
  const processes = fakeProcesses(answer);
  return {
    processes,
    layer: contextfulLayer({ dir: "/ctx", env }).pipe(Layer.provide(processes.layer)),
  };
};

const sqlOf = (c: ProcessCall) => c.args[2] ?? "";

describe("the context store", () => {
  it("[FD-AGT-102] reads open issues from the issues table through contextful query in the project directory", async () => {
    const s = store(() =>
      ok(
        table(
          [
            "number",
            "title",
            "body",
            "author_login",
            "author_association",
            "labels",
            "state_reason",
          ],
          [["214", "executor: windows", "b", "m", "MEMBER", [{ name: "x" }, "y"], null]],
        ),
      ),
    );
    const issues = await Effect.runPromise(
      IssuesRead.use((r) => r.openIssues("fractalboxdev/mameko")).pipe(
        Effect.provide(contextfulIssuesReadLayer.pipe(Layer.provide(s.layer))),
      ),
    );
    expect(issues).toEqual([
      {
        number: 214,
        title: "executor: windows",
        body: "b",
        author: "m",
        authorAssociation: "MEMBER",
        labels: ["x", "y"],
        stateReason: null,
      },
    ]);
    const c = s.processes.calls[0];
    expect(c?.command).toBe("contextful");
    expect(c?.args.slice(0, 2)).toEqual(["query", "--json"]);
    expect(c?.options.cwd).toBe("/ctx");
    expect(sqlOf(c as ProcessCall)).toContain(
      "from issues_fractalboxdev_mameko where state = 'open'",
    );
  });

  it("[FD-AGT-102] fails the read when the query exits non-zero, never answering an empty list", async () => {
    const s = store(() => ({ started: true, exitCode: 1, stdout: "", stderr: "no such table" }));
    const exit = await Effect.runPromiseExit(
      IssuesRead.use((r) => r.openIssues("o/r")).pipe(
        Effect.provide(contextfulIssuesReadLayer.pipe(Layer.provide(s.layer))),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("[FD-AGT-102] reads the roadmap, the TODO lines, the commits and the requirement IDs the specs name", async () => {
    const s = store((c) => {
      const sql = sqlOf(c);
      if (sql.includes("specs/roadmap.md"))
        return ok(table(["path", "heading", "text"], [["specs/roadmap.md", "Phase 1", "gate"]]));
      if (sql.includes("TODO("))
        return ok(
          table(
            ["path", "text"],
            [["specs/a.md", "## Open items\n\n- TODO(maintainer): pick a path.\nprose"]],
          ),
        );
      if (sql.includes("github_commits"))
        return ok(
          table(["sha", "committed_at", "message"], [["abc", "2026-11-01", "feat: x\n\nbody"]]),
        );
      if (sql.includes("distinct path")) return ok(table(["path"], [["specs/a.md"]]));
      return ok(table(["c0", "c1"], [[1, 0]]));
    });
    const planning = contextfulPlanningLayer("o/r").pipe(Layer.provide(s.layer));
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        const p = yield* PlanningContext;
        return {
          roadmap: yield* p.roadmap(),
          items: yield* p.openItems(),
          commits: yield* p.recentCommits(5),
          paths: yield* p.specPaths(),
          present: [...(yield* p.requirementsPresent(["MAMEKO-HOST-048", "MAMEKO-HOST-049"]))],
        };
      }).pipe(Effect.provide(planning)),
    );
    expect(got.roadmap).toEqual([{ path: "specs/roadmap.md", heading: "Phase 1", text: "gate" }]);
    expect(got.items).toEqual([{ path: "specs/a.md", line: "TODO(maintainer): pick a path." }]);
    expect(got.commits).toEqual([{ sha: "abc", committedAt: "2026-11-01", subject: "feat: x" }]);
    expect(got.paths).toEqual(["specs/a.md"]);
    expect(got.present).toEqual(["MAMEKO-HOST-048"]);
  });

  it("[FD-AGT-103] retrieves through corpus.retrieve on contextful mcp with the project's read token", async () => {
    const answer = JSON.stringify({
      id: 2,
      jsonrpc: "2.0",
      result: {
        content: [
          {
            text: table(
              ["_table", "_row", "_snippet"],
              [
                ["specs_documents", { path: "specs/a.md", heading: "A", text: "spec text" }, "s"],
                ["github_commits_o_r", { sha: "abcdef12", message: "feat: x\n\nb" }, "s"],
              ],
            ),
          },
        ],
      },
    });
    const s = store(() => ok(`{"id":1,"result":{}}\n${answer}\n`), {
      CONTEXTFUL_TOKEN: "t",
      CONTEXTFUL_ISSUER_PUBKEY: "k",
    });
    const passages = await Effect.runPromise(
      Retrieval.use((r) => r.retrieve("windows sandbox", 4)).pipe(
        Effect.provide(contextfulRetrievalLayer("o/r").pipe(Layer.provide(s.layer))),
      ),
    );
    expect(passages.map((p) => p.title)).toEqual(["specs/a.md § A", "commit abcdef1: feat: x"]);
    const c = s.processes.calls[0];
    expect(c?.args).toEqual(["mcp"]);
    expect(c?.options.env?.["CONTEXTFUL_TOKEN"]).toBe("t");
    const call = JSON.parse(c?.options.stdin?.split("\n")[2] ?? "{}");
    expect(call.params).toEqual({
      name: "corpus.retrieve",
      arguments: {
        query: "windows sandbox",
        tables: ["specs_documents", "github_commits_o_r"],
        limit: 4,
      },
    });
  });

  it("reads tool errors and table names", () => {
    expect(retrieveAnswer('{"id":2,"error":{"code":-32000}}')).toEqual({
      error: '{"code":-32000}',
    });
    expect(retrieveAnswer("")).toEqual({ error: "no answer to corpus.retrieve" });
    expect(tablesOf("fractalboxdev/mameko").commits).toBe("github_commits_fractalboxdev_mameko");
    expect(labelNames('["a",{"name":"b"}]')).toEqual(["a", "b"]);
    expect(todoLines("- TODO(operator): x\n  * TODO(maintainer): y\nTODO later")).toEqual([
      "TODO(operator): x",
      "TODO(maintainer): y",
    ]);
  });
});
