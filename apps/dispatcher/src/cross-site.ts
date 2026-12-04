// FlareDispatch Dispatcher — refuse cross-site writes that carry cookies.
//
// A browser attaches the dispatcher's cookies, the Cloudflare Access cookie
// among them, to a request whatever page sends it. A write authenticated by
// that cookie (the deploy console's POST) therefore needs evidence that the
// dispatcher's own page sent it. Every request with an unsafe method and a
// `Cookie` header is refused when the browser marks it `Sec-Fetch-Site:
// cross-site` or `same-site`, or when it carries an `Origin` other than the
// dispatcher's own; an opaque origin (`Origin: null`, a sandboxed artifact's
// scripts) is not the dispatcher's own. A caller that authenticates with a
// bearer, HMAC or service token sends no cookie and is unaffected.

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** `403` for a cookie-bearing cross-site write, else `null`. */
export const refuseCrossSiteWrite = (request: Request): Response | null => {
  if (SAFE_METHODS.has(request.method)) return null;
  if (request.headers.get("cookie") === null) return null;
  const site = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");
  const crossSite = site === "cross-site" || site === "same-site";
  const foreignOrigin = origin !== null && origin !== new URL(request.url).origin;
  if (!crossSite && !foreignOrigin) return null;
  return new Response(
    JSON.stringify({
      error: "cross_site_request",
      message: "a cookie-authenticated write must come from the dispatcher's own pages",
    }),
    { status: 403, headers: { "content-type": "application/json" } },
  );
};
