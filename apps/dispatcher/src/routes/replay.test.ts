// FlareDispatch Dispatcher — `GET /replay/:sessionId` tests.
//
// A recording holds whatever the recorded app rendered, so its text is
// attacker-controlled: it must not close the inline `<script>`, and the page
// is served sealed.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../env";
import { handleReplay, scriptSafeJson } from "./replay";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "account",
  CLOUDFLARE_API_TOKEN: "token",
} as unknown as Env;

const SESSION = "sess-aaaaaaaa";

/** Two rrweb events whose recorded text tries to leave the script element. */
const hostileEvents = [
  { type: 2, timestamp: 1, data: { text: "</script><script>alert(document.cookie)</script>" } },
  { type: 3, timestamp: 2, data: { text: "<!-- a\u2028b\u2029c </SCRIPT >" } },
];

const stubRecording = (body: unknown) =>
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
  );

afterEach(() => {
  vi.restoreAllMocks();
});

/** The JSON text the page assigns to `events`. */
const inlinedEvents = (html: string): string => {
  const match = /var events = (.*);\n {2}if \(/.exec(html);
  expect(match).not.toBeNull();
  return match![1]!;
};

describe("scriptSafeJson", () => {
  it("escapes <, U+2028 and U+2029 and parses back to the same value", () => {
    const json = scriptSafeJson(hostileEvents);
    expect(json).not.toMatch(/[<\u2028\u2029]/);
    expect(JSON.parse(json)).toEqual(hostileEvents);
  });
});

describe("GET /replay/:sessionId", () => {
  it("recorded text cannot break out of the inline script", async () => {
    stubRecording({ result: { events: hostileEvents } });
    const res = await handleReplay(env, SESSION);
    expect(res.status).toBe(200);
    const html = await res.text();

    // The only closing script tags are the page's own two.
    expect(html.match(/<\/script/gi)).toHaveLength(2);
    expect(html).not.toContain("alert(document.cookie)</script>");
    expect(html).not.toMatch(/[\u2028\u2029]/);
    // The player still receives exactly the recorded events.
    expect(JSON.parse(inlinedEvents(html))).toEqual(hostileEvents);
  });

  it("serves the page sealed, cached only in the viewer's browser", async () => {
    stubRecording({ events: hostileEvents });
    const res = await handleReplay(env, SESSION);
    expect(res.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, max-age=300");
  });

  it("seals the error responses too", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("gone", { status: 404 }));
    const res = await handleReplay(env, SESSION);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });
});
