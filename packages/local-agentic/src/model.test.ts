import { ModelClient } from "@fractalboxdev/flare-dispatch-agentic";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { fakeProcesses } from "./fakes.test-support.ts";
import {
  claudeArgs,
  claudeCodeModelLayer,
  claudeOutcome,
  DEFAULT_TIER_MODELS,
  tierModels,
} from "./model.ts";

const result = (over: Record<string, unknown>) =>
  JSON.stringify({
    type: "result",
    is_error: false,
    result: "{}",
    api_error_status: null,
    ...over,
  });

const call = (
  stdout: string,
  exitCode = 0,
  messages = [
    { role: "system" as const, content: "SYS" },
    { role: "user" as const, content: "USER" },
  ],
) => {
  const processes = fakeProcesses(() => ({ started: true, exitCode, stdout, stderr: "" }));
  return Effect.runPromiseExit(
    ModelClient.use((m) => m.complete({ callSite: "c", tier: "judgment", messages })).pipe(
      Effect.provide(
        claudeCodeModelLayer({ models: DEFAULT_TIER_MODELS, forbidden: ["ghp_secret"], env: {} }),
      ),
      Effect.provide(processes.layer),
    ),
  ).then((exit) => ({ exit, processes }));
};

describe("the claude -p model route", () => {
  it("[FD-MDL-071] maps transform to claude-sonnet-5-5 and judgment to claude-opus-5-5, each overridable", () => {
    expect(DEFAULT_TIER_MODELS).toEqual({
      transform: "claude-sonnet-5-5",
      judgment: "claude-opus-5-5",
    });
    expect(tierModels({ FD_MODEL_JUDGMENT: "m" }).judgment).toBe("m");
  });

  it("[FD-MDL-072] runs one claude -p with no tools, no MCP server and safe mode from an empty directory, prompt on stdin", async () => {
    const { exit, processes } = await call(result({ result: '{"verdict":"feature"}' }));
    expect(exit).toEqual(Exit.succeed('{"verdict":"feature"}'));
    const c = processes.calls[0];
    expect(c?.command).toBe("claude");
    expect(c?.args).toEqual(claudeArgs("claude-opus-5-5", "SYS"));
    expect(c?.args).toContain("--safe-mode");
    expect(c?.args.slice(c.args.indexOf("--tools"), c.args.indexOf("--tools") + 2)).toEqual([
      "--tools",
      "",
    ]);
    expect(c?.options.stdin).toBe("USER");
    expect(c?.options.cwd).toMatch(/fd-model-/);
  });

  it("[FD-MDL-073] maps a reported failure to the model failure kinds", () => {
    const kind = (stdout: string, exitCode = 1) => {
      const o = claudeOutcome({ started: true, exitCode, stdout, stderr: "" });
      return typeof o === "string" ? o : o.kind;
    };
    expect(kind(result({ is_error: true, api_error_status: 429, result: "rate limited" }))).toBe(
      "rate-limited",
    );
    expect(kind(result({ is_error: true, result: "Prompt is too long" }))).toBe("context-overflow");
    expect(kind(result({ is_error: true, api_error_status: 401, result: "auth" }))).toBe("refused");
    expect(kind("not json")).toBe("unavailable");
    const unstarted = claudeOutcome({
      started: false,
      exitCode: null,
      stdout: "",
      stderr: "ENOENT",
    });
    expect(typeof unstarted !== "string" && unstarted.kind).toBe("unavailable");
  });

  it("[FD-AGT-011] refuses a request carrying a held credential and starts no process", async () => {
    const { exit, processes } = await call(result({}), 0, [
      { role: "user", content: "token ghp_secret" },
    ]);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(processes.calls).toHaveLength(0);
  });
});

describe("the Messages API model route", () => {
  it("[FD-MDL-073] maps the Messages API's statuses and refusals to the model failure kinds", async () => {
    const { messagesOutcome } = await import("./model.ts");
    const kind = (status: number, text: string) => {
      const o = messagesOutcome(status, text);
      return typeof o === "string" ? o : o.kind;
    };
    expect(
      kind(
        200,
        JSON.stringify({
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
          ],
          stop_reason: "end_turn",
        }),
      ),
    ).toBe("ab");
    expect(kind(429, "")).toBe("rate-limited");
    expect(kind(529, "overloaded")).toBe("rate-limited");
    expect(kind(400, "prompt is too long: 1200000 tokens")).toBe("context-overflow");
    expect(kind(401, "invalid x-api-key")).toBe("refused");
    expect(kind(200, JSON.stringify({ content: [], stop_reason: "refusal" }))).toBe("refused");
    expect(kind(500, "")).toBe("unavailable");
  });
});
