# Model gateway

FlareDispatch routes every model call through mameko's model gateway. This file specifies the two route kinds FlareDispatch registers in the gateway's provider registry, `workers-ai` and `bedrock`, and how a `workers-ai` model entry is priced. A provider's own spend limit is mameko's configuration check ([MAMEKO-MDL-075](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/model-gateway.md)); the gateway's allowance enforcement does not depend on it.

## Scope

mameko's [model-gateway.md](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/model-gateway.md) specifies the model request, routing by confidentiality mode, model-call tier and data location, the provider registry and its built-in route kinds, allowance enforcement, rate control, the fallback policy, the local model route on a device and the model-call records. FlareDispatch inherits them unchanged. The allowance is money: the gateway rejects a call whose cost the execution's allowance does not cover ([MAMEKO-MDL-026](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/model-gateway.md)), and FlareDispatch sets no separate input-token allowance. A `bulk` call on a device that advertises a local route goes to the local model first ([MAMEKO-MDL-012](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/model-gateway.md)).

This file depends on:

- [profile.md](profile.md) for the classes and the rate card, including the fallback price of a hosted model entry without one;
- [runs/agentic.md](runs/agentic.md) for the recipes that call models;
- [interfaces.md](interfaces.md) for `fd doctor`.

The decision behind the routing is mameko's [ADR-0014](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/adr/0014-model-routing.md).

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

## Requirements

### Provider registry

- **FD-MDL-020** · phase 0 · `V-DEPLOY` — FlareDispatch must register the route kinds `workers-ai` and `bedrock` and no other, so that configuration validation under [MAMEKO-MDL-021](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/model-gateway.md) accepts a model entry of route kind `workers-ai`, `bedrock`, `openai-compatible`, `anthropic-messages`, `cloudflare-ai-gateway` or `local`.
- **FD-MDL-021** · phase 0 · `V-UNIT` — The model gateway must not price a `workers-ai` model entry at the fallback rate of [MAMEKO-MDL-022](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/model-gateway.md).
- **FD-MDL-022** · phase 0 · `V-DEPLOY` — If a `workers-ai` model entry states no per-token rate derived from its Neurons price, then the deploy check must fail.
- **FD-MDL-024** · phase 0 · `V-UNIT` — The `bedrock` route must sign its requests in the control plane, and the control plane must be the only component that reaches `bedrock`.
- **FD-MDL-070** · phase 0 · `V-UNIT` — The `bedrock` route must sign each `InvokeModel` request with SigV4 under the temporary credentials of an STS `AssumeRole` of `models.bedrock.roleArn` on `sts.<region>.amazonaws.com`, itself signed under `BEDROCK_ACCESS_KEY_ID` and `BEDROCK_SECRET_ACCESS_KEY`, and must reuse those credentials until 5 min before they expire; if the `AssumeRole` call fails, then the model route must answer 503 `unavailable` and send no `InvokeModel` request.

### Local mode's model client

- **FD-MDL-071** · phase 2 · `V-UNIT` — `fd local` must route a `transform` call to `claude-sonnet-5-5` and a `judgment` call to `claude-opus-5-5`, unless `FD_MODEL_TRANSFORM` or `FD_MODEL_JUDGMENT` names another model for that tier.
- **FD-MDL-072** · phase 2 · `V-UNIT` — While `ANTHROPIC_API_KEY` is unset, `fd local` must make each model call as one `claude -p` process in safe mode with no tools and no MCP server, from a new empty working directory that it removes after the call, with the request's system message as the system prompt and its other messages on stdin.
- **FD-MDL-073** · phase 2 · `V-UNIT` — `fd local` must map a model call's failure to the failure kinds of [runs/agentic.md](runs/agentic.md): a 429 or rate-limit answer to `rate-limited`, a prompt-length answer to `context-overflow`, a 401, 403 or refusal to `refused`, and any other failure, a process that does not start included, to `unavailable`.

## Open items

- TODO(operator): set each class's share of the per-(provider, class) buckets of [MAMEKO-MDL-044](https://github.com/fractalboxdev/mameko/blob/92634b64cee2ffbd0e0e4b5ecb698783ba132d67/specs/model-gateway.md) in the operator overlay: a reserved share for `interactive`, a share for `required` once a `required` run makes hosted calls, and the remainder for `batch`.
