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

## Open items

- TODO(maintainer): agentic recipes run on the cloud executor alone. A device run of `triage-issues` reaches the model route only once the device's runner child sends its requests through the device's egress proxy, which attaches the lease's model-lease token.

- TODO(operator): set each class's share of the per-(provider, class) buckets of [MAMEKO-MDL-044](https://github.com/fractalboxdev/mameko/blob/4084f59e5c704b44c9b8d7a123c7ecad688c7e60/specs/model-gateway.md) in the operator overlay: a reserved share for `interactive`, a share for `required` once a `required` run makes hosted calls, and the remainder for `batch`.
