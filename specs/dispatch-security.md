# Dispatch identity and review links

## Caller identity

- <FD-AUTH-001> When the dispatch action submits a run, the action must request a GitHub Actions OIDC token with audience `flare-dispatch` and send it in `Authorization: Bearer` alongside the raw-body HMAC signature.
- <FD-AUTH-002> When a dispatch reaches `/v1/dispatch/:run` or `/v1/native-runs`, the dispatcher must require both a valid HMAC and a valid GitHub Actions OIDC token before creating a Workflow or returning a prior execution.
- <FD-AUTH-003> When the dispatcher verifies OIDC, the dispatcher must require RS256 against `https://token.actions.githubusercontent.com/.well-known/jwks`, issuer exactly `https://token.actions.githubusercontent.com`, and audience exactly `DISPATCH_OIDC_AUDIENCE` (default `flare-dispatch`).
- <FD-AUTH-004> When the dispatcher verifies OIDC, the dispatcher must require integer `exp`, `nbf`, and `iat`, reject expiry at or before the current time minus 30 seconds, reject `nbf` or `iat` more than 30 seconds in the future, and require expiry after both issuance and activation.
- <FD-AUTH-005> When a dispatch names a repository, the dispatcher must match the token's `repository` and `repository_owner` to the envelope repository and its owner without case sensitivity.
- <FD-AUTH-006> If a dispatch's run inputs name a different `repo` from its envelope, the dispatcher must reject the dispatch with `401`.
- <FD-AUTH-007> If an OIDC token is missing, malformed, unverifiable, expired, or mismatched, the dispatcher must return `401` with a reason class and without token or claim values.
- <FD-AUTH-008> When the dispatcher caches GitHub JWKS, the dispatcher must expire the cache within five minutes and refresh it once when a cached set lacks the presented `kid`.
- <FD-AUTH-009> If a required JWKS fetch fails or returns malformed data, the dispatcher must reject the dispatch without using expired keys.
- <FD-AUTH-010> When a dispatch supplies an idempotency key, the dispatcher must namespace the key by the authenticated repository.
- <FD-AUTH-011> When the dispatcher mints artifact, log, mailbox, model-proxy, compile-cache, or native-result capabilities, the dispatcher must derive signatures from Worker-only key material rather than the consumer-shared dispatch HMAC secret.
- <FD-AUTH-012> When a workload requests secrets, the dispatcher must withhold dispatch, webhook, App, administrative, OIDC, Slack callback, and capability signing credentials from the workload secrets capability.
- <FD-AUTH-013> When a dispatch passes HMAC verification, the dispatcher must verify the OIDC signature, issuer, audience and time claims before decoding the request body.

## Artifact and log access

- <FD-LINK-001> When the dispatcher publishes an artifact link, the dispatcher must include `exp` and `sig` signed over the execution, artifact name, and expiry with a distinct HKDF-SHA256 namespace.
- <FD-LINK-002> When an artifact read lacks a valid signature or reaches its expiry, the dispatcher must reject the read with `401` before reading R2.
- <FD-LINK-003> When the dispatcher verifies artifact or log signatures, the dispatcher must compare signatures with a constant-time cryptographic primitive.
- <FD-LINK-004> When the dispatcher mints review links, the dispatcher must limit artifact and log links to 30 days; a run's shorter artifact TTL must remain effective.
- <FD-LINK-005> When a reviewer opens a signed artifact bundle, the dispatcher must preserve the signature and expiry in a directory prefix for relative report assets and restrict that grant to the same execution and artifact subtree.
- <FD-LINK-006> When a log or demo link is minted, the dispatcher must include its expiry in the signed token and reject an expired token without accepting legacy tokens without expiry.
- <FD-LINK-007> When artifact, log, or demo bytes are served, the dispatcher must disable response caching beyond authorization expiry.
- <FD-LINK-008> When an artifact upload names an empty string, `.` or `..`, or includes `/` or `\`, the artifact capability must fail with `ArtifactUploadFailed` before writing an object.
- <FD-LINK-009> When the artifact capability lists an execution, the capability must return top-level artifacts and exclude their expanded subtree entries.

Thirty days matches the review lifetime requested by the run definitions. Published links remain bearer capabilities: a public check summary discloses that execution's linked output until expiry. A valid link does not grant another execution or artifact.

## Other entry points

GitHub App webhooks, including check re-requests and release approvals, verify GitHub's separate webhook signature before parsing the repository. Re-requests also match the stored execution's repository and check-run ID. The consumer HMAC cannot authenticate these events.

Scheduled runs use server configuration. The deploy console uses its separate verified Access identity and environment authorization. Signal ingress uses its own credential and repository configuration. These surfaces do not accept repository authority from the consumer-shared HMAC.

Mailbox capabilities bind an allocated local part and deadline; compile-cache capabilities bind repository, execution, lane and deadline; model-proxy capabilities bind an execution and its server budget; native-result capabilities bind the complete immutable request and deadline, with durable controller ownership checked on reads. Their Worker-only signing material prevents a consumer from forging another scope.

Native release and gate sources come from trusted runtime construction. The source repository must match operator policy, source head and admitted request; release files also require the verified receipt, controller, run attempt and byte digests. Dispatch OIDC supplies the caller binding before that runtime exists.

## Migration

A consumer must pin the action commit containing OIDC support and grant the calling job `permissions: id-token: write` **before** the dispatcher deploys. Older or unsigned requests receive `401` after deployment. The current action reports missing permission locally before sending a dispatch. There is no HMAC-only compatibility mode, including Slack-origin and direct native dispatches; external callers must route through an authorized GitHub Actions job.

The action's fixed audience is `flare-dispatch`; an operator overlay may explicitly repeat that value as `DISPATCH_OIDC_AUDIENCE`. The fallback requires no added variable. Artifact and log signatures use the existing `LOG_LINK_SECRET`, falling back to `GITHUB_APP_PRIVATE_KEY`; other capabilities use their existing dedicated Worker secret or the App private key. No new secret is required. A deployment with neither applicable Worker-only key refuses access rather than deriving authority from `HMAC_SECRET`.

Unsigned artifact links and legacy log tokens are invalid after deployment. Existing capabilities derived from the shared HMAC are invalid after deployment. Fresh executions publish signed review links.
