// FlareDispatch Dispatcher — `routes/github.ts` acceptance tests.
//
// Drives the two new endpoints against a stubbed GitHub API (msw):
//
//   GET /v1/github/install/new   → renders auto-submitting form with
//                                  origin-substituted manifest.
//   GET /v1/github/installed     → accepts the flow's signed state from the
//                                  browser that started it, then POSTs to
//                                  /app-manifests/{code}/conversions and
//                                  renders success or error page.
//
// XSS-escape regression: a mocked GitHub response with `<script>` / `"` in
// fields is asserted to be HTML-escaped on the rendered page.

import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../env";
import { INSTALL_STATE_COOKIE, INSTALL_STATE_TTL_MS } from "../install-state";
import { handleRequest } from "../router";
import { makeFakeEnv, makeFakeR2, makeFakeWorkflow } from "../test-helpers";
import { handleInstalled, handleInstallLlms, handleInstallNew, htmlEscape } from "./github";

const HMAC_SECRET = "github-route-tests-secret-please-rotate";

/**
 * The install flow stores nothing, so its `RUNS_METADATA` throws on any use —
 * a test that reaches D1 fails loudly.
 */
const untouchableD1 = new Proxy({} as Env["RUNS_METADATA"], {
  get: (_target, key) => {
    throw new Error(`the install flow touched D1 (${String(key)})`);
  },
});

const makeEnv = (hmacSecret = HMAC_SECRET): Env => {
  const workflow = makeFakeWorkflow();
  const storage = makeFakeR2();
  return {
    ...makeFakeEnv({ hmacSecret, workflow, storage }),
    RUNS_METADATA: untouchableD1,
  };
};

const ORIGIN = "https://flare-dispatch-v0.example.test";
const INSTALL_NEW_URL = `${ORIGIN}/v1/github/install/new`;
const INSTALLED_URL = `${ORIGIN}/v1/github/installed`;

// ---------------------------------------------------------------------------
// `htmlEscape` — the helper everything else depends on.
// ---------------------------------------------------------------------------

describe("htmlEscape", () => {
  it("escapes & < > \" ' to their entities", () => {
    expect(htmlEscape(`<script>alert("x'y")</script>&`)).toBe(
      "&lt;script&gt;alert(&quot;x&#39;y&quot;)&lt;/script&gt;&amp;",
    );
  });

  it("escapes `&` first so existing entities don't get double-decoded", () => {
    // If we replaced `&` LAST, an input of `&lt;` would become `&amp;lt;`
    // (correct) but `<` would have already been turned into `&lt;` and would
    // then re-encode to `&amp;lt;` — wrong. Test the ordering directly.
    expect(htmlEscape("&lt;")).toBe("&amp;lt;");
  });
});

// ---------------------------------------------------------------------------
// `GET /v1/github/install/new`
// ---------------------------------------------------------------------------

// Helper: parse the hidden `manifest` input from a rendered form page back
// into its JSON object, reversing the HTML-entity escapes we know we produce.
const extractManifest = (body: string) => {
  const match = body.match(/<input type="hidden" name="manifest" value="([^"]+)"/);
  expect(match).not.toBeNull();
  const escaped = match![1]!;
  const json = escaped
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
  return JSON.parse(json) as {
    url: string;
    hook_attributes: { url: string };
    redirect_url: string;
  };
};

describe("GET /v1/github/install/new (owner chooser)", () => {
  it("renders the owner chooser when no `owner` query is supplied", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(INSTALL_NEW_URL), env);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const body = await res.text();
    // Two GET forms — one for personal (hidden empty `owner`), one for org
    // (text input for the org login). Both target /install/new itself.
    expect(body).toContain('action="/v1/github/install/new"');
    expect(body).toContain('name="owner" value=""');
    // Text input for the org login (attribute order isn't load-bearing — assert
    // both attrs appear on the same `<input>` tag without pinning their order).
    expect(body).toMatch(
      /<input\b[^>]*\btype="text"[^>]*\bname="owner"|<input\b[^>]*\bname="owner"[^>]*\btype="text"/,
    );
    // No auto-submit + no github.com action on the chooser — those are the
    // next step, after a choice is made.
    expect(body).not.toContain("document.getElementById('manifest-form')");
    expect(body).not.toContain("github.com/settings/apps/new");
    expect(body).not.toContain("github.com/organizations/");
    // The chooser surfaces the agent runbook so an operator can hand the
    // install to an LLM agent.
    expect(body).toContain('href="/v1/github/install/llms.txt"');
  });

  it("405s a non-GET method", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(INSTALL_NEW_URL, { method: "POST" }), env);
    expect(res.status).toBe(405);
  });
});

// ---------------------------------------------------------------------------
// `GET /v1/github/install/llms.txt` (agent runbook)
// ---------------------------------------------------------------------------

describe("GET /v1/github/install/llms.txt", () => {
  const LLMS_URL = `${ORIGIN}/v1/github/install/llms.txt`;

  it("serves a text/markdown runbook with the request origin substituted in", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(LLMS_URL), env);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const body = await res.text();
    // Origin-aware commands point back at THIS Dispatcher.
    expect(body).toContain(`${ORIGIN}/v1/github/install/new`);
    expect(body).toContain(`${ORIGIN}/health`);
    // The interactive-step caveat and the wrangler commands an agent runs.
    expect(body).toContain("wrangler secret put GITHUB_APP_ID");
    expect(body).toContain("wrangler secret put GITHUB_APP_PRIVATE_KEY");
    expect(body).toContain("wrangler deploy");
  });

  it("405s a non-GET method", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(LLMS_URL, { method: "POST" }), env);
    expect(res.status).toBe(405);
  });

  it("substitutes a localhost origin (wrangler dev)", () => {
    const res = handleInstallLlms(new Request("http://localhost:8787/v1/github/install/llms.txt"));
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    // Synchronous body read is fine — `handleInstallLlms` returns a Response
    // built from a string, no streaming.
    return res.text().then((body) => {
      expect(body).toContain("http://localhost:8787/v1/github/install/new");
    });
  });
});

describe("GET /v1/github/install/new?owner= (personal account)", () => {
  it("returns 200 text/html with auto-submitting form pointed at github.com/settings/apps/new", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=`), env);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const body = await res.text();
    expect(body).toMatch(
      /<form[^>]+method="post"[^>]+action="https:\/\/github\.com\/settings\/apps\/new\?state=[^"]+"/,
    );
    expect(body).toContain("document.getElementById('manifest-form').submit()");
    expect(body).toContain("<noscript>");
  });

  it("substitutes the request origin into manifest url, hook_attributes.url, and redirect_url", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=`), env);
    const manifest = extractManifest(await res.text());

    expect(manifest.url).toBe(ORIGIN);
    expect(manifest.hook_attributes.url).toBe(`${ORIGIN}/v1/webhooks/github`);
    expect(manifest.redirect_url).toBe(`${ORIGIN}/v1/github/installed`);
    expect(JSON.stringify(manifest)).not.toContain("runs.example.com");
  });

  it("works against a localhost origin (wrangler dev)", async () => {
    // `handleInstallNew` is exported directly so we can unit-test the origin
    // logic without the router's text-only assertions.
    const res = await handleInstallNew(
      new Request("http://localhost:8787/v1/github/install/new?owner="),
      makeEnv(),
    );
    const body = await res.text();
    expect(body).toContain("http://localhost:8787/v1/github/installed");
    expect(body).toContain("http://localhost:8787/v1/webhooks/github");
  });
});

describe("GET /v1/github/install/new?owner=<org> (org-owned)", () => {
  it("renders an auto-submitting form pointed at /organizations/<org>/settings/apps/new", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=acme-corp`), env);

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toMatch(
      /<form[^>]+action="https:\/\/github\.com\/organizations\/acme-corp\/settings\/apps\/new\?state=[^"]+"/,
    );
    // Owner label surfaced in the body so the operator sees it before the
    // browser auto-submits.
    expect(body).toContain("<code>acme-corp</code>");
    // Origin substitution still works (regression).
    const manifest = extractManifest(body);
    expect(manifest.url).toBe(ORIGIN);
  });

  it("URL-encodes the org login on the form action", async () => {
    // The validator excludes most URL-unsafe characters, but defense in depth:
    // a hyphen-prefixed login is rejected upstream (LOGIN_RE requires a
    // leading alphanumeric), so we test a digit-heavy login that's valid.
    const res = await handleInstallNew(new Request(`${INSTALL_NEW_URL}?owner=A1-B2-C3`), makeEnv());
    expect(res.status).toBe(200);
  });

  it("400 JSON when `owner` fails the login grammar", async () => {
    const env = makeEnv();
    // Leading dash — invalid GitHub login.
    const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=-bad`), env);
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toBe("application/json");
    const payload = (await res.json()) as { error: string };
    expect(payload.error).toBe("invalid_owner");
  });

  it("400 JSON when `owner` exceeds the 39-char cap", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=${"a".repeat(40)}`), env);
    expect(res.status).toBe(400);
  });

  it("400 JSON when `owner` contains an HTML metacharacter", async () => {
    const env = makeEnv();
    const res = await handleRequest(
      // Raw `<` would HTML-break the form action if it slipped past validation.
      new Request(`${INSTALL_NEW_URL}?owner=${encodeURIComponent("<script>")}`),
      env,
    );
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// `GET /v1/github/installed`
// ---------------------------------------------------------------------------

/** A canonical, well-formed conversion response — what GitHub returns on success. */
const validConversion = (overrides: Record<string, unknown> = {}) => ({
  id: 42,
  slug: "flaredispatch-test",
  name: "FlareDispatch (test)",
  html_url: "https://github.com/apps/flaredispatch-test",
  webhook_secret: "wh_secret_xyz",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIE...keyline2...keyline3...\n-----END RSA PRIVATE KEY-----",
  client_id: "Iv1.abc123def456",
  client_secret: "client_secret_value",
  owner: { login: "acme-corp" },
  ...overrides,
});

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

/** Answer every manifest conversion with `body`, counting the calls. */
const stubConversion = (body: () => Response) => {
  const calls = { count: 0 };
  server.use(
    http.post("https://api.github.com/app-manifests/:code/conversions", () => {
      calls.count += 1;
      return body();
    }),
  );
  return calls;
};

/**
 * Start a personal-account flow through the router, as the operator's browser
 * does: the form's state, and the `Cookie` header that browser sends back.
 */
const startFlow = async (env: Env): Promise<{ state: string; cookie: string }> => {
  const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=`), env);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const value = new RegExp(`^${INSTALL_STATE_COOKIE}=([^;]+)`).exec(setCookie)?.[1];
  expect(value).toBeDefined();
  return { state: value!, cookie: `${INSTALL_STATE_COOKIE}=${value!}` };
};

/** The GitHub redirect back to the callback, optionally carrying `cookie`. */
const callback = (code: string, state: string, cookie?: string): Request =>
  new Request(`${INSTALLED_URL}?code=${code}&state=${encodeURIComponent(state)}`, {
    headers: cookie === undefined ? {} : { cookie },
  });

describe("GET /v1/github/install/new — state issue", () => {
  it("binds a signed state to the browser with a __Host- cookie and stores nothing", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=`), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(
      new RegExp(`^${INSTALL_STATE_COOKIE}=\\d+\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{22};`),
    );
    for (const attribute of ["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=600"]) {
      expect(setCookie).toContain(attribute);
    }
    expect(setCookie).not.toContain("Domain=");

    // The form hands GitHub the same state the cookie carries.
    const state = /=([^;]+)/.exec(setCookie)![1]!;
    expect(await res.text()).toContain(`apps/new?state=${state}"`);
  });

  it("issues a different state per flow", async () => {
    const env = makeEnv();
    const a = await startFlow(env);
    const b = await startFlow(env);
    expect(a.state).not.toBe(b.state);
  });

  it("503s when there is no HMAC_SECRET to sign the state with", async () => {
    const res = await handleRequest(new Request(`${INSTALL_NEW_URL}?owner=`), makeEnv(""));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("install_state_unavailable");
  });
});

describe("GET /v1/github/installed", () => {
  it("exchanges code, renders success page with slug + wrangler commands + install URL", async () => {
    stubConversion(() => HttpResponse.json(validConversion()));

    const env = makeEnv();
    const { state, cookie } = await startFlow(env);
    const res = await handleRequest(callback("somecode", state, cookie), env);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    // The credentials page is never cached, and the state cookie is spent.
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toMatch(
      new RegExp(`^${INSTALL_STATE_COOKIE}=; Max-Age=0;`),
    );
    const body = await res.text();
    expect(body).toContain("flaredispatch-test"); // slug
    expect(body).toContain("FlareDispatch (test)"); // name
    expect(body).toContain("acme-corp"); // owner.login surfaced
    expect(body).toContain("wrangler secret put GITHUB_APP_ID");
    expect(body).toContain("wrangler secret put GITHUB_WEBHOOK_SECRET");
    expect(body).toContain("wrangler secret put GITHUB_APP_PRIVATE_KEY");
    expect(body).toContain("wrangler secret put GITHUB_APP_CLIENT_ID");
    expect(body).toContain("wrangler secret put GITHUB_APP_CLIENT_SECRET");
    // The displayed secret values
    expect(body).toContain("wh_secret_xyz");
    expect(body).toContain("Iv1.abc123def456");
    expect(body).toContain("client_secret_value");
    // PEM rendered inside the page so the operator can copy it.
    expect(body).toContain("-----BEGIN RSA PRIVATE KEY-----");
    // Install URL is `<html_url>/installations/new`.
    expect(body).toContain("https://github.com/apps/flaredispatch-test/installations/new");
    // The "shown once" warning is present.
    expect(body.toLowerCase()).toContain("once");
  });

  it("refuses a callback from a browser that did not start the flow, without exchanging the code", async () => {
    // Login CSRF: a stranger starts a flow of their own, creates an App, and
    // sends the operator the callback URL with the stranger's code and state.
    // The operator's browser holds no cookie for that state.
    const calls = stubConversion(() => HttpResponse.json(validConversion()));
    const env = makeEnv();
    const stranger = await startFlow(env);

    const noCookie = await handleRequest(callback("strangers-code", stranger.state), env);
    expect(noCookie.status).toBe(403);
    expect(await noCookie.text()).toContain("did not start");

    const operator = await startFlow(env);
    const otherCookie = await handleRequest(
      callback("strangers-code", stranger.state, operator.cookie),
      env,
    );
    expect(otherCookie.status).toBe(403);
    expect(calls.count).toBe(0);
  });

  it("refuses a state without this dispatcher's signature", async () => {
    const calls = stubConversion(() => HttpResponse.json(validConversion()));
    const env = makeEnv();
    const { state } = await startFlow(env);
    const [issued, nonce, mac] = state.split(".") as [string, string, string];
    const flipped = `${mac.slice(0, -1)}${mac.endsWith("A") ? "B" : "A"}`;
    const otherKey = (await startFlow(makeEnv("a-different-hmac-secret"))).state;
    const forgeries = [
      `${issued}.${nonce}.${flipped}`, // MAC altered
      `${Number(issued) + 60_000}.${nonce}.${mac}`, // timestamp moved, MAC kept
      otherKey, // signed under another secret
      "f".repeat(43), // not a state at all
    ];
    for (const forged of forgeries) {
      const res = await handleRequest(
        callback("somecode", forged, `${INSTALL_STATE_COOKIE}=${forged}`),
        env,
      );
      expect(res.status, forged).toBe(403);
      expect(await res.text(), forged).toContain("signature");
    }
    expect(calls.count).toBe(0);
  });

  it("refuses a callback with no state", async () => {
    const calls = stubConversion(() => HttpResponse.json(validConversion()));
    const res = await handleRequest(new Request(`${INSTALLED_URL}?code=somecode`), makeEnv());
    expect(res.status).toBe(403);
    expect(calls.count).toBe(0);
  });

  it("accepts a state up to 600 s after it was issued, and refuses it after", async () => {
    const calls = stubConversion(() => HttpResponse.json(validConversion()));
    const env = makeEnv();
    const issuedAt = 1_800_000_000_000;
    const form = await handleInstallNew(new Request(`${INSTALL_NEW_URL}?owner=`), env, issuedAt);
    const state = /=([^;]+)/.exec(form.headers.get("set-cookie") ?? "")![1]!;
    const cookie = `${INSTALL_STATE_COOKIE}=${state}`;

    const late = await handleInstalled(
      callback("somecode", state, cookie),
      env,
      fetch,
      issuedAt + INSTALL_STATE_TTL_MS + 1,
    );
    expect(late.status).toBe(403);
    expect(await late.text()).toContain("older than 10 minutes");
    expect(calls.count).toBe(0);

    const inTime = await handleInstalled(
      callback("somecode", state, cookie),
      env,
      fetch,
      issuedAt + INSTALL_STATE_TTL_MS,
    );
    expect(inTime.status).toBe(200);
  });

  it("503s when there is no HMAC_SECRET to check the state with", async () => {
    const calls = stubConversion(() => HttpResponse.json(validConversion()));
    const { state, cookie } = await startFlow(makeEnv());
    const res = await handleRequest(callback("somecode", state, cookie), makeEnv(""));
    expect(res.status).toBe(503);
    expect(calls.count).toBe(0);
  });

  it("HTML-escapes XSS payloads carried in any conversion field", async () => {
    // A hostile or buggy upstream returning fields containing `<script>` or
    // `"` MUST render escaped — not as live markup.
    stubConversion(() =>
      HttpResponse.json(
        validConversion({
          name: '<script>alert("x")</script>',
          slug: 'bad"slug',
          webhook_secret: "<img src=x onerror=alert(1)>",
        }),
      ),
    );

    const env = makeEnv();
    const { state, cookie } = await startFlow(env);
    const res = await handleRequest(callback("somecode", state, cookie), env);
    expect(res.status).toBe(200);
    const body = await res.text();

    // No live `<script>alert` token — every `<` and `>` in the field MUST be
    // escaped to `&lt;` / `&gt;`. The page itself contains a legit `<script>`
    // for the install/new auto-submit, but that's on a different page; the
    // success page has no `<script>` tag of its own, so a literal
    // `<script>alert(` from the field would be the only place it could appear.
    expect(body).not.toContain('<script>alert("x")');
    expect(body).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    // Quote in `slug` escaped.
    expect(body).toContain("bad&quot;slug");
    expect(body).not.toContain('bad"slug');
    // `<img` payload escaped to `&lt;img`.
    expect(body).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(body).not.toContain("<img src=x onerror=alert(1)>");
  });

  it("502s with an error page when GitHub returns 422", async () => {
    // Hostile-looking body — must NOT survive verbatim into the page.
    const hostileBody = '{"message":"code expired","details":"<script>alert(1)</script>"}';
    stubConversion(
      () =>
        new HttpResponse(hostileBody, {
          status: 422,
          headers: { "content-type": "application/json" },
        }),
    );

    const env = makeEnv();
    const { state, cookie } = await startFlow(env);
    const res = await handleRequest(callback("expired", state, cookie), env);

    expect(res.status).toBe(502);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const body = await res.text();
    expect(body).toContain("App creation failed");
    // Status mentioned for the operator.
    expect(body).toContain("422");
    // Raw `<script>` from the upstream body MUST be escaped.
    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("400 JSON when code query param is missing", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(INSTALLED_URL), env);
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toBe("application/json");
    const payload = (await res.json()) as { error: string };
    expect(payload.error).toBe("missing_code");
  });

  it("400 JSON when code query param is empty", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(`${INSTALLED_URL}?code=`), env);
    expect(res.status).toBe(400);
  });

  it("502 when GitHub returns 200 with an unexpected body shape", async () => {
    stubConversion(() => HttpResponse.json({ unexpected: "shape" }));
    const env = makeEnv();
    const { state, cookie } = await startFlow(env);
    const res = await handleRequest(callback("somecode", state, cookie), env);
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).toContain("App creation failed");
  });

  it("405s a non-GET method", async () => {
    const env = makeEnv();
    const res = await handleRequest(new Request(INSTALLED_URL, { method: "POST" }), env);
    expect(res.status).toBe(405);
  });
});
