// FlareDispatch Dispatcher — headers for content the dispatcher serves but did
// not author.
//
// An artifact, or a session recording replayed in the browser, holds bytes a
// run produced from the repository under test. The dispatcher origin never
// runs such a page as one of its own: `sandbox allow-scripts` gives it an
// opaque origin with forms and same-origin access disabled, so its scripts
// reach neither the Access cookie nor the same-origin API, while an
// interactive page (Playwright's report, the rrweb player) still runs.

/** Default for a sealed response that names no cache policy of its own. */
const UNCACHED = "private, no-store";

/**
 * Seal `response`: CSP `sandbox allow-scripts`, `nosniff` so a stored type is
 * never reinterpreted as script or markup, and a `private` cache policy so no
 * shared cache keeps a private repository's content. A `cache-control` that is
 * already `private` is kept; any other is replaced with `private, no-store`.
 */
export const sealed = (response: Response): Response => {
  response.headers.set("content-security-policy", "sandbox allow-scripts");
  response.headers.set("x-content-type-options", "nosniff");
  if (!response.headers.get("cache-control")?.startsWith("private")) {
    response.headers.set("cache-control", UNCACHED);
  }
  return response;
};
