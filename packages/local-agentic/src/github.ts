// GitHub token mode: local mode reaches GitHub with the operator's own token, `GH_TOKEN` or else `gh auth token`, in
// place of the GitHub App installation token the composed control plane mints (specs/interfaces.md § `fd local`).
import { Context, Effect, Layer, Schema } from "effect";
import { LocalProcess } from "./process.ts";

export class TokenMissing extends Schema.TaggedError<TokenMissing>()("TokenMissing", {
  detail: Schema.String,
}) {}

export class GithubFailed extends Schema.TaggedError<GithubFailed>()("GithubFailed", {
  method: Schema.String,
  path: Schema.String,
  status: Schema.Number,
  detail: Schema.String,
}) {}

/**
 * The token local mode uses: `GH_TOKEN` when set and not blank, else the output of `gh auth token`. Neither is ever
 * written to a file or printed.
 */
export const resolveToken = (env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const fromEnv = env["GH_TOKEN"]?.trim();
    if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
    const gh = yield* LocalProcess;
    const r = yield* gh.run("gh", ["auth", "token"], { cwd: process.cwd(), timeoutMs: 30_000 });
    const token = r.stdout.trim();
    if (r.exitCode !== 0 || token === "")
      return yield* new TokenMissing({
        detail: r.started
          ? "gh auth token answered no token: run `gh auth login` or set GH_TOKEN"
          : "GH_TOKEN is unset and gh is not on PATH",
      });
    return token;
  });

export interface GithubResponse {
  readonly status: number;
  readonly body: unknown;
}

/** GitHub's REST API with the operator's token. A status of 400 or more is `GithubFailed`. */
export class GithubApi extends Context.Service<
  GithubApi,
  {
    readonly request: (
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      path: string,
      body?: unknown,
    ) => Effect.Effect<GithubResponse, GithubFailed>;
    /** The token, for the `git` processes that push with it. */
    readonly token: string;
  }
>()("@fractalboxdev/flare-dispatch-local-agentic/GithubApi") {}

export interface GithubApiConfig {
  readonly token: string;
  readonly fetch: typeof globalThis.fetch;
  /** `https://api.github.com` unless an Enterprise host's `https://HOST/api/v3`. */
  readonly apiBase?: string;
}

export const githubApiLayer = (config: GithubApiConfig): Layer.Layer<GithubApi> =>
  Layer.succeed(GithubApi, {
    token: config.token,
    request: (method, path, body) =>
      Effect.tryPromise({
        try: async () => {
          const response = await config.fetch(
            `${(config.apiBase ?? "https://api.github.com").replace(/\/+$/, "")}${path}`,
            {
              method,
              headers: {
                accept: "application/vnd.github+json",
                authorization: `Bearer ${config.token}`,
                "x-github-api-version": "2022-11-28",
                ...(body === undefined ? {} : { "content-type": "application/json" }),
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            },
          );
          const text = await response.text();
          let parsed: unknown = text;
          try {
            parsed = text === "" ? null : JSON.parse(text);
          } catch {
            // A body that is not JSON stays text.
          }
          return { status: response.status, body: parsed };
        },
        catch: (cause) =>
          new GithubFailed({ method, path, status: 0, detail: String(cause).slice(0, 300) }),
      }).pipe(
        Effect.flatMap((r) =>
          r.status >= 400
            ? Effect.fail(
                new GithubFailed({
                  method,
                  path,
                  status: r.status,
                  detail: JSON.stringify(r.body).slice(0, 300),
                }),
              )
            : Effect.succeed(r),
        ),
      ),
  });

/**
 * The environment a `git` process pushes or fetches with: the token as an HTTP extra header for `https://github.com/`
 * through git's `GIT_CONFIG_*` variables, so it appears in no argument list and no remote URL.
 */
export const gitTokenEnv = (base: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv => ({
  ...base,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
});

/** The repository's HTTPS remote, which `git` reaches with `gitTokenEnv`. */
export const httpsRemote = (repository: string) => `https://github.com/${repository}.git`;
