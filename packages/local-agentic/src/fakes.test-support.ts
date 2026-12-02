// Test doubles: a process table answered by a function, and a GitHub API recorded call by call.
import { Effect, Layer } from "effect";
import { GithubApi, GithubFailed, type GithubResponse } from "./github.ts";
import { LocalProcess, type ProcessOptions, type ProcessResult } from "./process.ts";

export interface ProcessCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: ProcessOptions;
}

export const ok = (stdout = ""): ProcessResult => ({
  started: true,
  exitCode: 0,
  stdout,
  stderr: "",
});

export const fakeProcesses = (answer: (call: ProcessCall) => ProcessResult) => {
  const calls: ProcessCall[] = [];
  const layer = Layer.succeed(LocalProcess, {
    run: (command, args, options) =>
      Effect.sync(() => {
        const call = { command, args, options };
        calls.push(call);
        return answer(call);
      }),
  });
  return { calls, layer };
};

export interface GithubCall {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

export const fakeGithub = (
  answer: (call: GithubCall) => GithubResponse | number,
  token = "ghp_faketoken000000000000000000000000",
) => {
  const calls: GithubCall[] = [];
  const layer = Layer.succeed(GithubApi, {
    token,
    request: (method, path, body) =>
      Effect.suspend(() => {
        const call = { method, path, body };
        calls.push(call);
        const r = answer(call);
        return typeof r === "number"
          ? Effect.fail(new GithubFailed({ method, path, status: r, detail: "injected" }))
          : Effect.succeed(r);
      }),
  });
  return { calls, layer };
};
