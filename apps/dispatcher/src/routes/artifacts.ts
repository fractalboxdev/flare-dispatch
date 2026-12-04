// Signed artifacts stream from R2; signatures cover execution, artifact scope and expiry.

import type { Env } from "../env";
import { resolveArtifactSecret, verifyArtifactToken } from "../artifact-token";
import { isValidExecutionId } from "../log-token";
import { artifactKey, jsonError, streamObject } from "../r2-object";
import { sealed } from "../sealed";

/** Artifacts are immutable per execution+name — safe to cache hard. */
const ARTIFACT_CACHE = "private, no-store";

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Render a minimal HTML listing of the expanded files under an artifact —
 * the fallback browse surface when the bundle has no `index.html` of its own
 * (e.g. a screenshots tree), mirroring an object-store directory index.
 */
const directoryIndex = async (
  env: Env,
  execution: string,
  name: string,
  downloadUrl: string,
): Promise<Response | null> => {
  const prefix = `${artifactKey(execution, name)}/`;
  const listed = await env.RUNS_STORAGE.list({ prefix, limit: 1000 });
  if (listed.objects.length === 0) return null;

  const rows = listed.objects
    .map((o) => {
      const rel = o.key.slice(prefix.length);
      const href = rel.split("/").map(encodeURIComponent).join("/");
      const kb = (o.size / 1024).toFixed(1);
      return `<li><a href="${href}">${escapeHtml(rel)}</a> <small>${kb} KB</small></li>`;
    })
    .join("\n");
  const html = `<!doctype html><meta charset="utf-8"><title>${escapeHtml(
    name,
  )} — ${escapeHtml(execution)}</title><h1>${escapeHtml(name)}</h1><p><a href="${escapeHtml(downloadUrl)}">download .tar.gz</a></p><ul>\n${rows}\n</ul>`;
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
};

/**
 * Handle `GET /v1/artifacts/:execution/:name[/...path]`.
 *
 * - Bare `:name` — stream the artifact object itself (a step log, or a
 *   container-tar bundle's `.tar.gz`): the stable download URL.
 * - `:name/<path>` — stream one file the upload-time browse expansion stored
 *   under the bundle (`tar-extract.ts` in runtime-cf), so an HTML report is
 *   served as a working static site.
 * - `:name/` (trailing slash) — the browse entrypoint: the bundle's own
 *   `index.html` when it has one, else a generated directory listing.
 *
 * @param env        binding env (`RUNS_STORAGE`).
 * @param execution  the execution ULID path segment.
 * @param name       the artifact name path segment.
 * @param subPath    path inside the expanded bundle; `""` with
 *                   `wantsIndex: true` for the trailing-slash entrypoint.
 * @returns `200` streaming the body, or `404` if no such object.
 */
const readArtifact = async (
  env: Env,
  execution: string,
  name: string,
  subPath = "",
  wantsIndex = false,
  downloadUrl = "",
): Promise<Response> => {
  if (wantsIndex && subPath === "") {
    const index = await streamObject(
      env.RUNS_STORAGE,
      `${artifactKey(execution, name)}/index.html`,
      { cacheControl: ARTIFACT_CACHE },
    );
    if (index !== null) return index;
    const listing = await directoryIndex(env, execution, name, downloadUrl);
    if (listing !== null) return listing;
    return jsonError(
      "artifact_not_browsable",
      `artifact "${name}" has no expanded contents to browse — fetch the bundle at its bare URL instead`,
      404,
    );
  }

  const key =
    subPath === "" ? artifactKey(execution, name) : `${artifactKey(execution, name)}/${subPath}`;
  const response = await streamObject(env.RUNS_STORAGE, key, {
    cacheControl: ARTIFACT_CACHE,
  });
  return response ?? jsonError("artifact_not_found", `no artifact at "${key}"`, 404);
};

/** A signed bundle grants its expanded files through a signed directory prefix. */
export const handleArtifact = async (
  request: Request,
  env: Env,
  execution: string,
  name: string,
  subPath = "",
  wantsIndex = false,
): Promise<Response> => {
  const deny = () =>
    sealed(jsonError("artifact_unauthorized", "missing, expired or invalid artifact signature", 401));
  if (
    !isValidExecutionId(execution) ||
    !name ||
    /[/\\]/.test(name) ||
    [name, ...subPath.split("/")].some(
      (part) => part === "." || part === ".." || part.includes("\\"),
    )
  )
    return deny();
  const secret = resolveArtifactSecret(env);
  if (secret === undefined) return deny();
  const url = new URL(request.url);
  let expText = url.searchParams.get("exp");
  let sig = url.searchParams.get("sig");
  const queryGrant = expText !== null || sig !== null;
  if (
    queryGrant &&
    (url.searchParams.getAll("exp").length !== 1 || url.searchParams.getAll("sig").length !== 1)
  )
    return deny();
  if (!queryGrant && subPath.startsWith("_signed/")) {
    const parts = subPath.split("/");
    expText = parts[1] ?? null;
    sig = parts[2] ?? null;
    subPath = parts.slice(3).join("/");
  }
  if (expText === null || !/^[1-9][0-9]{0,15}$/.test(expText)) return deny();
  const exp = Number(expText);
  if (!(await verifyArtifactToken(secret, execution, name, exp, sig))) return deny();
  // Relative CSS, scripts and screenshots retain the signed directory prefix.
  if (queryGrant && wantsIndex && subPath === "") {
    const location = `${url.origin}${url.pathname}_signed/${exp}/${sig}/`;
    return new Response(null, {
      status: 302,
      headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
    });
  }
  const downloadUrl = `/v1/artifacts/${encodeURIComponent(execution)}/${encodeURIComponent(name)}?exp=${exp}&sig=${sig}`;
  const response = await readArtifact(env, execution, name, subPath, wantsIndex, downloadUrl);
  response.headers.set("cache-control", ARTIFACT_CACHE);
  response.headers.set("referrer-policy", "no-referrer");
  response.headers.set("x-content-type-options", "nosniff");
  // Signed URLs also authorize credential-free fetches from sandboxed report pages.
  response.headers.set("access-control-allow-origin", "*");
  return sealed(response);
};
