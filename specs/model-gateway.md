# Model gateway

FlareDispatch routes every model call through mameko's model gateway. This file specifies the two route kinds FlareDispatch registers in the gateway's provider registry, `workers-ai` and `bedrock`, and how a `workers-ai` model entry is priced. A provider's own spend limit is mameko's configuration check ([MAMEKO-MDL-075](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md)); the gateway's allowance enforcement does not depend on it.

## Scope

mameko's [model-gateway.md](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md) specifies the model request, routing by confidentiality mode, model-call tier and data location, the provider registry and its built-in route kinds, allowance enforcement, rate control, the fallback policy, the local model route on a device and the model-call records. FlareDispatch inherits them unchanged. The allowance is money: the gateway rejects a call whose cost the execution's allowance does not cover ([MAMEKO-MDL-026](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md)), and FlareDispatch sets no separate input-token allowance. A `bulk` call on a device that advertises a local route goes to the local model first ([MAMEKO-MDL-012](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md)).

This file depends on:

- [profile.md](profile.md) for the classes and the rate card, including the fallback price of a hosted model entry without one;
- [runs/agentic.md](runs/agentic.md) for the recipes that call models;
- [interfaces.md](interfaces.md) for `fd doctor`.

The decision behind the routing is mameko's [ADR-0014](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/adr/0014-model-routing.md).

## Model

### Registered route kinds

mameko lets an application register a route kind through the provider registry's extension point. A registered route receives a request after per-lease credential verification, routing, allowance reservation and rate control, and holds its credential only in the control plane. FlareDispatch registers two:

| Route kind | Reached from | Credential | Price |
| --- | --- | --- | --- |
| `workers-ai` | The control plane, through the Workers AI binding, a runtime-specific feature of `host-cloudflare` | The binding | A per-token rate derived from the model's Neurons price |
| `bedrock` | The control plane, SigV4-signed by the gateway | The role in the overlay's `models.bedrock.roleArn`, which the control plane assumes with STS `AssumeRole` in `models.bedrock.region` | The model entry's price, or the fallback rate |

FlareDispatch composes only `host-cloudflare`, so the `workers-ai` route always has its binding. The `bedrock` route exists on a deploy whose overlay sets `models.bedrock.region` and `models.bedrock.roleArn` and whose Worker holds the secrets `BEDROCK_ACCESS_KEY_ID` and `BEDROCK_SECRET_ACCESS_KEY`, the IAM credentials the `AssumeRole` call is signed with. The route calls `InvokeModel` on `bedrock-runtime.<region>.amazonaws.com` with the model entry's `upstreamModel` as the model id, signed under the role's temporary credentials; on any other deploy, the gateway skips `bedrock` entries.

### Local mode's model client

`fd local` ([interfaces.md](interfaces.md) § `fd local`) runs a recipe on the operator's machine with no control plane, so its model calls reach no model gateway, no allowance and no registered route. Its `ModelClient` is one of two clients on that machine, both holding the operator's own credential:

| Client | Selected when | One call | Model per tier |
| --- | --- | --- | --- |
| Headless Claude Code | `ANTHROPIC_API_KEY` is unset | One `claude -p --safe-mode --tools "" --strict-mcp-config --no-session-persistence --output-format json` process from a fresh empty working directory, the system message as `--system-prompt`, the rest on stdin | `transform` → `claude-sonnet-5-5`, `judgment` → `claude-opus-5-5` |
| Messages API | `ANTHROPIC_API_KEY` is set | One Messages API request | The same |

`FD_MODEL_TRANSFORM` and `FD_MODEL_JUDGMENT` name another model for a tier. Safe mode and the empty working directory keep every project and user instruction file out of the call, and no tool or MCP server is offered, so a call is a completion only.

### Messages calls

A job's coding agent speaks the Anthropic Messages API. The control plane serves it at `POST /v1/model/v1/messages`, the path the Anthropic SDK appends to the base URL `<origin>/v1/model`; the lease's model route, `<origin>/v1/model/completions`, names that origin. The route takes the lease's model-lease token as a bearer credential, which the egress proxy attaches to a request to the control plane host ([runs/agentic.md](runs/agentic.md) FD-AGT-010), and answers in the Messages API's shapes: a JSON message, server-sent events for a streamed call, and an error body of `type`, `error.type` and `error.message`, the message beginning with the error model's code.

A request names `claude-sonnet-5-5`, a `transform` call, or `claude-opus-5-5`, a `judgment` call (FD-MDL-071); the provider registry chooses the upstream model, so a job never picks one. A Messages request carries tool definitions and tool results, which the `workers-ai` chat route does not take, so only a `bedrock` entry serves it: the control plane sends the checked request to `InvokeModel`, or to `InvokeModelWithResponseStream` for a streamed call, and relays Bedrock's event stream as server-sent events.

The route accepts a closed request. Every field and content block a job could use to reach a host or run code at the provider is refused, so the egress proxy stays the only path out of the job sandbox:

| Request part | Accepted | Refused |
| --- | --- | --- |
| Top-level fields | `model`, `messages`, `system`, `max_tokens`, `stream`, `temperature`, `top_p`, `top_k`, `stop_sequences`, `tools`, `tool_choice`, `thinking`, `metadata`, `context_management`, `output_config` | `mcp_servers`, `container`, and any other field |
| Tools | Custom tools: a name, a description and an input schema | A tool with a `type` other than `custom`, which runs at the provider; a tool named `web_search`, `web_fetch`, `code_execution`, `bash_code_execution` or `text_editor_code_execution` |
| Content blocks | `text`, `thinking`, `redacted_thinking`, `tool_use`, `tool_result`, and `image` and `document` blocks | Every other block type, server tool and connector blocks among them |
| Image and document sources | Inline `base64`, and inline `text` for a document | A URL, a stored file, and any `file_id` |

The upstream request leaves out what Bedrock does not take or what only trims or budgets a call: `model` and `stream`, which the endpoint carries; `metadata`, `context_management` and `output_config`; a `thinking` of type `adaptive`; and a tool's `defer_loading`.

### Decide calls

A decide call asks single-choice questions about one text instead of a free completion. The request carries the text as `state` and up to 64 `questions`, each with `instructions` and its options as `criteria`, an option-to-description map. It also carries chat `messages` that pose the same questions, from which a chat entry answers it and with which the gateway reserves the call maximum. A registry entry whose `api` is `decide` takes the state and questions natively. Workers AI's Clef (`@cf/cloudflare/clef`) is one: it answers each question with a `choice`, a `confidence` and per-option `probabilities`, and charges input tokens alone. Every answer reaches the job in one shape: `text` is one JSON object from question id to the chosen option, and `answers` carries each choice with whatever confidence the entry gave.

```json
{
  "providerId": "workers-ai",
  "routeKind": "workers-ai",
  "serves": ["transform"],
  "upstreamModel": "@cf/cloudflare/clef",
  "api": "decide",
  "neuronsPerMTok": { "input": 21819, "output": 0 },
  "inputPriceMicroUsdPerMTok": 240009,
  "outputPriceMicroUsdPerMTok": 0
}
```

The call goes through the control plane's model route, which a Container reaches through its egress proxy under the lease's model-lease token, so the model is the same whether the control plane serves it from a deploy or from `wrangler dev`, whose `AI` binding runs remotely.

## Requirements

### Provider registry

- **FD-MDL-020** · phase 0 · `V-DEPLOY` — FlareDispatch must register the route kinds `workers-ai` and `bedrock` and no other, so that configuration validation under [MAMEKO-MDL-021](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md) accepts a model entry of route kind `workers-ai`, `bedrock`, `openai-compatible`, `anthropic-messages`, `cloudflare-ai-gateway` or `local`.
- **FD-MDL-021** · phase 0 · `V-UNIT` — The model gateway must not price a `workers-ai` model entry at the fallback rate of [MAMEKO-MDL-022](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md).
- **FD-MDL-022** · phase 0 · `V-DEPLOY` — If a `workers-ai` model entry states no per-token rate derived from its Neurons price, then the deploy check must fail.
- **FD-MDL-024** · phase 0 · `V-UNIT` — The `bedrock` route must sign its requests in the control plane, and the control plane must be the only component that reaches `bedrock`.
- **FD-MDL-070** · phase 0 · `V-UNIT` — The `bedrock` route must sign each `InvokeModel` request with SigV4 under the temporary credentials of an STS `AssumeRole` of `models.bedrock.roleArn` on `sts.<region>.amazonaws.com`, itself signed under `BEDROCK_ACCESS_KEY_ID` and `BEDROCK_SECRET_ACCESS_KEY`, and must reuse those credentials until 5 min before they expire; if the `AssumeRole` call fails, then the model route must answer 503 `unavailable` and send no `InvokeModel` request.

### Local mode's model client

- **FD-MDL-071** · phase 2 · `V-UNIT` — `fd local` must route a `transform` call to `claude-sonnet-5-5` and a `judgment` call to `claude-opus-5-5`, unless `FD_MODEL_TRANSFORM` or `FD_MODEL_JUDGMENT` names another model for that tier.
- **FD-MDL-072** · phase 2 · `V-UNIT` — While `ANTHROPIC_API_KEY` is unset, `fd local` must make each model call as one `claude -p` process in safe mode with no tools and no MCP server, from a new empty working directory that it removes after the call, with the request's system message as the system prompt and its other messages on stdin.
- **FD-MDL-073** · phase 2 · `V-UNIT` — `fd local` must map a model call's failure to the failure kinds of [runs/agentic.md](runs/agentic.md): a 429 or rate-limit answer to `rate-limited`, a prompt-length answer to `context-overflow`, a 401, 403 or refusal to `refused`, and any other failure, a process that does not start included, to `unavailable`.

### Decide calls

- **FD-MDL-074** · phase 2 · `V-UNIT` — When a model call carries a decide request and the selected entry's `api` is `decide`, the `workers-ai` route must send the entry's model the request's `state` and `questions`, a `model` field naming the last segment of the entry's model id (`clef` for `@cf/cloudflare/clef`), and no messages; if the request holds no question, more than 64, or a question with fewer than two options, then the model route must answer 400 `model_request_invalid`.
- **FD-MDL-075** · phase 2 · `V-UNIT` — The model route must send a decide call to the first registry entry serving its tier whose `api` is `decide`, else to the first chat entry serving it, and must never send a call without a decide request to an entry whose `api` is `decide`.
- **FD-MDL-076** · phase 2 · `V-UNIT` — When a decide call ends, the model route must answer `text` as one JSON object from question id to the chosen option, keeping only answers that name one of their question's options, whether a decide entry answered natively or a chat entry answered in its text.

### Messages calls

- **FD-MDL-077** · phase 2 · `V-UNIT` — The model route must serve `POST /v1/model/v1/messages` under the model-lease token check of `POST /v1/model/completions`: it must answer 401 `unauthenticated` before it reads the body for a token that is missing, malformed, forged or expired, and 401 `lease_stale` for a token of another epoch, of an ended execution or of revoked credentials, and it must answer another method on that path with 405 and any other path under `/v1/model/` with 404.
- **FD-MDL-078** · phase 2 · `V-UNIT` — If a Messages request names a model other than `claude-sonnet-5-5` or `claude-opus-5-5`, a top-level field outside the accepted fields of § Messages calls, an `mcp_servers` or `container` parameter, a tool of a `type` other than `custom` or named `web_search`, `web_fetch`, `code_execution`, `bash_code_execution` or `text_editor_code_execution`, a content block outside the accepted block types, an image or document source that is not inline, or a `file_id`, then the model route must answer 400 `model_request_invalid` before it reserves allowance or sends an upstream request.
- **FD-MDL-079** · phase 2 · `V-UNIT` — The model route must route a Messages call by the repository's confidentiality mode as it routes a completion, answering 403 `model_route_refused` for a repository that is not `non-confidential` ([MAMEKO-MDL-008](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md)); it must take the call's tier from the request's model, send the call to the first `bedrock` registry entry that serves the tier, signed in the control plane (FD-MDL-024), and answer 503 `unavailable` where the deploy holds no `bedrock` route or no such entry.
- **FD-MDL-080** · phase 2 · `V-UNIT` — The model route must reserve a Messages call's maximum against the execution's model allowance before the upstream request, pricing each byte of the request as an input token and the clamped `max_tokens` as output tokens ([MAMEKO-MDL-025](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md)); it must answer 402 `allowance_exhausted` and send no upstream request where the reservation does not fit; it must settle at the usage the answer reports, cache reads and writes counted as input, at the call maximum where the answer reports none or a stream ends before it completes, and at 0 where Bedrock answers a non-2xx status or the control plane fails before it sends the request, a transport error, an abort or a client disconnect settling at the call maximum; and it must log the model-call record with no prompt, completion or credential, so that the reservation counts as the gateway's record of a call for the execution and a staged write of that execution is model-authored ([runs/agentic.md](runs/agentic.md) § Staged write).
- **FD-MDL-081** · phase 2 · `V-UNIT` — When a Messages request sets `stream`, the model route must relay each event of the upstream event stream as one server-sent event as soon as its frame arrives, and must settle the call when the stream ends; when the upstream cuts the stream, fails it or answers an exception, the route must end the relayed stream with exactly one `error` event naming a Messages API error type and settle at the call maximum, and when the client cancels the stream the route must cancel the upstream request and settle at the call maximum; the settlement must run to completion after the client disconnects, and a settlement that fails must be logged and must not add an event to a complete answer.
- **FD-MDL-082** · phase 2 · `V-UNIT` — The model route must read at most 4 MiB of a Messages request and answer 413 `payload_too_large` for a larger one by its declared length or, for a body with none, as soon as the bytes read pass the cap, must clamp `max_tokens` to 8192 ([MAMEKO-MDL-029](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md)), and must send the upstream request without the fields § Messages calls lists as left out.
- **FD-MDL-083** · phase 2 · `V-UNIT` — The model route must answer each refusal of a Messages call with the status of its error-model code and the body `{ "type": "error", "error": { "type", "message" }, "request_id" }`, where `message` begins with the code and `error.type` is the Messages API's type for the status: `authentication_error` for 401, `permission_error` for 403, `not_found_error` for 404, `request_too_large` for 413, `rate_limit_error` for 429, `api_error` for 5xx and `invalid_request_error` otherwise.

## Open items

- TODO(maintainer): agentic recipes run on the cloud executor alone. A device run of `triage-issues` reaches the model route only once the device's runner child sends its requests through the device's egress proxy, which attaches the lease's model-lease token.

- TODO(operator): set each class's share of the per-(provider, class) buckets of [MAMEKO-MDL-044](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md) in the operator overlay: a reserved share for `interactive`, a share for `required` once a `required` run makes hosted calls, and the remainder for `batch`.
