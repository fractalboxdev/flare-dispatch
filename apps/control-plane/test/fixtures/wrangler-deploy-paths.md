# Wrangler deploy requests

`wrangler-deploy-paths.json` records method and path shapes from Wrangler **4.140.0**, the version in `pnpm-lock.yaml`. The source is the installed `wrangler/wrangler-dist/cli.js`, whose source-file markers identify the modules below. The paths include `/client/v4`, which the API client adds. Query parameters remain outside the egress decision's pathname.

| Source module in `packages/deploy-helpers/src/` | Requests |
| --- | --- |
| `deploy/deploy.ts`, `deploy/helpers/deploy-confirm.ts` | Service metadata read, script `PUT`, version `POST` |
| `deploy/helpers/versions-api.ts`, `deploy/deploy.ts` | Deployment and version reads, deployment `POST`, script-settings `PATCH` |
| `triggers/deploy.ts`, `triggers/publish-routes.ts`, `triggers/subdomain.ts` | Subdomain read and update, schedule and route `PUT`, domain changeset `POST` and records `PUT` |
| `deploy/helpers/assets.ts` | Script-specific asset upload session `POST`; bulk asset `POST` with `base64=true`; single asset `POST` with a content hash |

The asset session response supplies the JWT used as `Authorization` for both upload modes. The upload grant carries no credential, so the outbound handler preserves that JWT. Every other recorded request uses the deploy credential.

Wrangler sends `metricsEnabled: true` on script and version uploads when metrics are enabled. The grant admits that header. The method/path fixture checks matching; `wrangler-assets.test.ts` runs the installed client's asset builder and upload code through a local API and the outbound handler, with real multipart and file-stream bodies, their wire lengths and the upload session JWT.

The repository pins Wrangler 4.140.0 and applies `patches/wrangler@4.140.0.patch`. Single-asset uploads open the file once, read its size from that handle and stream the same handle with `Content-Length`; the handle closes after the request. This preserves streaming and the outbound handler's byte limit. Consumer repositories supply their own deploy tool: their Wrangler must also send an accurate `Content-Length` for streamed uploads. This repository's dependency patch does not modify another repository's installed Wrangler. The gate image's production dependency filter installs no Wrangler.

The strict normalizer refuses encoded separators in scoped registry metadata paths such as `/@scope%2Fpackage` and single-file log paths such as `/v1/logs/<execution>/1%2F<step>%2Fstdout-0-1.ndjson`. GitHub query parameters stay outside the pathname, registry tarball paths with literal segment separators pass, and model paths pass. R2 cache presigns carry SigV4 query authorization and use the outbound handler's dedicated object-store path; the deploy credential never reaches them. Aggregate log reads at `/v1/logs/<execution>?format=text` remain available.

The fixture groups the deploy's common requests, hostname reads and routing writes. Common requests pass without routing declarations. Every hostname `GET` and `HEAD` passes, including script domains, routes and changesets, account domain records, zone discovery and zone Workers routes. Deploys with routes or custom domains pass every preceding request and receive `403` at the first hostname write; every subsequent hostname write is also refused. The error response carries the operator-assignment reason Wrangler prints in the job log. The operator applies routing outside the repository deploy, and repository Wrangler configurations omit `route` and `routes`.

The grant policy covers account script deployments with named write endpoints and script reads at segment boundaries. The Container outbound handler restricts the bare script `PUT` to its exact normalized path before the prefix matcher runs; a prefix grant alone includes descendants and would authorize route and domain `PUT` requests. Account and zone routing grants admit reads alone. Zone discovery admits only `/client/v4/zones` and zone Workers route records. Legacy service environments, dispatch namespaces, resource provisioning, Containers and legacy Workers Sites remain refused. `GET` on the bare script and every `DELETE` remain refused. The asset upload prefix also covers Wrangler's single-asset upload mode.
