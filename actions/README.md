# FlareDispatch GitHub Actions

Reusable GitHub Actions for consuming [FlareDispatch](../README.md) from your own
repositories. Both are self-contained composite actions — no bundled runtime, no
`npm install`, nothing to keep in sync.

The dispatching job requires `permissions: id-token: write`. The action sends a
GitHub Actions OIDC token with fixed audience `flare-dispatch` alongside its HMAC;
the dispatcher binds the token's repository and owner to the dispatch body.

```yaml
permissions:
  contents: read
  id-token: write
```

Migration: pin the action commit containing OIDC support and grant `id-token: write`
in every consumer **before** deploying the dispatcher. Older action commits and
unsigned requests receive `401`. The current action reports a missing
`id-token: write` permission locally before sending a dispatch. There is no HMAC-only mode.

| Action                                                    | What it does                                                                                                                                                                                      |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`flare-dispatch-action`](./flare-dispatch-action/)       | **Dispatch a run.** HMAC-signs a dispatch body and POSTs it to your Dispatcher Worker from a CI workflow. The run executes on Cloudflare and reports back via a `flare-dispatch/<run>` check-run. |
| [`deploy-dispatcher-action`](./deploy-dispatcher-action/) | **Ship the Worker.** Deploys the dispatcher into your Cloudflare account via an operator-overlay `wrangler.jsonc` + a pinned upstream SHA.                                                        |

The two are complementary: `deploy-dispatcher-action` stands up the Dispatcher in
your account once; `flare-dispatch-action` runs in each consumer repo's CI to
offload heavy jobs onto it.

```mermaid
flowchart LR
    accTitle: Where each action sits
    ops["**Operator repo**<br/>deploy-dispatcher-action"] -->|"wrangler deploy"| worker["**Dispatcher Worker**<br/>your Cloudflare account"]
    ci["**Consumer repo CI**<br/>flare-dispatch-action"] -->|"signed POST, 202"| worker
    worker -->|"check-run verdict"| pr["**Pull request**<br/>flare-dispatch/‹run›"]
    class worker accent
```

```yaml
# consumer repo — offload the test suite onto your Dispatcher
- uses: fractalboxdev/flare-dispatch/actions/flare-dispatch-action@<sha>
  with:
    run: offload-test
    endpoint: ${{ vars.FLAREDISPATCH_ENDPOINT }}
    hmac-secret: ${{ secrets.FLAREDISPATCH_HMAC }}
    inputs: |
      { "repo": "${{ github.repository }}", "sha": "${{ github.sha }}", "command": "pnpm test" }
```

Pin every `uses:` by commit SHA (`@<sha>`), not `@main` — a moving ref is not
reproducible. See each action's README for the full input/output contract.
