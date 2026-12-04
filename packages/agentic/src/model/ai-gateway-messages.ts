// Anthropic Messages through the provider-native AI Gateway endpoint (FD-MDL-084 to FD-MDL-088).
import { ModelCallFailed } from "@fractalboxdev/mameko-gateway";
import { Effect, Schema } from "effect";
import type { MessagesCallFailure, MessagesCheck } from "./messages.ts";

export const AiGatewayAccountId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/i));
export const AiGatewayId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
export const ANTHROPIC_MESSAGES_PATH = "anthropic/v1/messages";

/** Betas that change generation or delivery alone; all other betas are dropped (FD-MDL-085). */
const ALLOWED_BETAS: ReadonlySet<string> = new Set([
  "prompt-caching-2024-07-31",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
]);

export interface AiGatewayMessagesConfig {
  readonly accountId: string;
  readonly gatewayId: string;
  readonly token: string;
  readonly fetch: typeof globalThis.fetch;
}

/** The checked Anthropic request retains its Messages shape and carries no caller metadata (FD-MDL-084). */
export const aiGatewayMessagesBody = (
  check: Extract<MessagesCheck, { ok: true }>,
  upstreamModel: string,
): string => {
  const { metadata: _metadata, ...body } = check.request;
  return JSON.stringify({ ...body, model: upstreamModel, max_tokens: check.maxTokens });
};

/**
 * One provider-native request with gateway authentication alone. Headers are constructed from a closed allowlist;
 * provider credentials, client authentication and gateway overrides never reach the upstream (FD-MDL-085 to 087).
 */
export const aiGatewayMessages = (
  config: AiGatewayMessagesConfig,
  upstreamModel: string,
  check: Extract<MessagesCheck, { ok: true }>,
  clientHeaders: Headers,
  signal: AbortSignal,
): Effect.Effect<Response, MessagesCallFailure> =>
  Effect.gen(function* () {
    const beta = [
      ...new Set((clientHeaders.get("anthropic-beta") ?? "").split(",").map((b) => b.trim())),
    ]
      .filter((b) => ALLOWED_BETAS.has(b))
      .join(",");
    const prepared = yield* Effect.try({
      try: () => ({
        headers: new Headers({
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "cf-aig-authorization": `Bearer ${config.token}`,
          "cf-aig-collect-log": "false",
          "cf-aig-skip-cache": "true",
          "cf-aig-request-timeout": "120000",
          ...(beta === "" ? {} : { "anthropic-beta": beta }),
        }),
        body: aiGatewayMessagesBody(check, upstreamModel),
      }),
      catch: (): MessagesCallFailure => ({
        failure: new ModelCallFailed({ reason: "bad-response" }),
        released: true,
      }),
    });
    const response = yield* Effect.tryPromise({
      try: () =>
        config.fetch(
          `https://gateway.ai.cloudflare.com/v1/${config.accountId}/${config.gatewayId}/${ANTHROPIC_MESSAGES_PATH}`,
          { method: "POST", ...prepared, redirect: "manual", signal },
        ),
      // Transport failures may leave the provider generating; no exception text enters a log or a client error.
      catch: (): MessagesCallFailure => ({
        failure: new ModelCallFailed({ reason: "timeout" }),
        released: false,
      }),
    });
    if (!response.ok) {
      // The provider's body may hold credential or account detail. Only its status crosses this boundary.
      yield* Effect.promise(
        () => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
      return yield* Effect.fail<MessagesCallFailure>({
        failure: new ModelCallFailed({
          reason: response.status === 429 ? "rate-limited" : "bad-response",
        }),
        status: response.status,
        released: true,
      });
    }
    return response;
  });
