import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { Artifact } from "@fractalboxdev/flare-dispatch-core";
import { makeR2ArtifactLive } from "@fractalboxdev/flare-dispatch-runtime-cf/native";
import { makeTestBindings } from "@fractalboxdev/flare-dispatch-runtime-cf/testing";
import {
  buildArtifactUrl,
  REVIEW_LINK_TTL_SEC,
  signArtifactToken,
  verifyArtifactToken,
} from "./artifact-token";
import { signLogToken, verifyLogToken } from "./log-token";
import { handleRequest } from "./router";
import { makeFakeEnv, makeFakeR2, makeFakeWorkflow } from "./test-helpers";

afterEach(() => vi.useRealTimers());
const EXEC = "fixture-execution",
  FILE = "report",
  SECRET = "fixture-worker-only",
  HMAC = "fixture-consumer-shared";
const fixture = () => {
  const storage = makeFakeR2();
  const env = {
    ...makeFakeEnv({ hmacSecret: HMAC, storage, workflow: makeFakeWorkflow() }),
    GITHUB_APP_PRIVATE_KEY: SECRET,
    LOG_LINK_SECRET: undefined,
  };
  storage.put(`artifacts/${EXEC}/${FILE}`, "archive", "application/gzip");
  storage.put(`artifacts/${EXEC}/${FILE}/index.html`, "<html>report</html>", "text/html");
  storage.put(`artifacts/${EXEC}/${FILE}/data/shot.png`, "PNG", "image/png");
  return { env, storage };
};
const read = (url: string) => handleRequest(new Request(url), fixture().env);

describe("signed artifact access", () => {
  it("serves runtime upload and listing URLs while keeping expanded files inside their bundle", async () => {
    const bindings = await makeTestBindings();
    try {
      // Miniflare's metadata RPC cannot serialize a Node Headers instance.
      const reads = {
        get: async (key: string) => {
          const object = await bindings.bucket.get(key);
          return object === null
            ? null
            : {
                body: object.body,
                httpMetadata: object.httpMetadata,
                httpEtag: object.httpEtag,
                writeHttpMetadata: (headers: Headers) => {
                  if (object.httpMetadata?.contentType !== undefined)
                    headers.set("content-type", object.httpMetadata.contentType);
                },
              };
        },
      } as unknown as typeof bindings.bucket;
      const env = { ...fixture().env, RUNS_STORAGE: reads };
      await Promise.all([
        bindings.bucket.put(`artifacts/${EXEC}/${FILE}`, "archive"),
        bindings.bucket.put(`artifacts/${EXEC}/${FILE}/index.html`, "<html>report</html>"),
        bindings.bucket.put(`artifacts/${EXEC}/${FILE}/data/shot.png`, "PNG"),
        bindings.bucket.put(`logs/${EXEC}/exec.ndjson`, "command log"),
      ]);
      const layer = makeR2ArtifactLive(
        bindings.bucket,
        EXEC,
        undefined,
        "https://dispatcher.example",
        (execution, name, origin, ttl) => buildArtifactUrl(SECRET, execution, name, origin, ttl),
      );
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const artifact = yield* Artifact;
          const uploaded = yield* artifact.upload({
            name: "step.log",
            path: `logs/${EXEC}/exec.ndjson`,
          });
          const listed = yield* artifact.list({ executionId: EXEC });
          return { uploaded, listed };
        }).pipe(Effect.provide(layer)),
      );
      expect(result.listed.map((entry) => entry.name)).toEqual([FILE, "step.log"]);
      expect((await handleRequest(new Request(result.uploaded), env)).status).toBe(200);
      for (const entry of result.listed) {
        const response = await handleRequest(new Request(entry.url), env);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(entry.name === FILE ? "archive" : "command log");
      }
    } finally {
      await bindings.dispose();
    }
  });
  it("publishes exp and sig and serves the correct artifact", async () => {
    const link = await buildArtifactUrl(SECRET, EXEC, FILE, "https://dispatcher.example");
    const url = new URL(link);
    expect(Number(url.searchParams.get("exp"))).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000) + REVIEW_LINK_TTL_SEC,
    );
    expect(url.searchParams.get("sig")).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const response = await read(link);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("archive");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
  });
  it("rejects expired, tampered, missing and consumer-forged signatures before reading R2", async () => {
    const f = fixture();
    const get = vi.spyOn(f.env.RUNS_STORAGE, "get");
    const now = Math.floor(Date.now() / 1000);
    const good = await buildArtifactUrl(SECRET, EXEC, FILE, "https://dispatcher.example");
    const expired = `https://dispatcher.example/v1/artifacts/${EXEC}/${FILE}?exp=${now}&sig=${await signArtifactToken(SECRET, EXEC, FILE, now)}`;
    const forged = await buildArtifactUrl(HMAC, EXEC, FILE, "https://dispatcher.example");
    for (const link of [
      expired,
      good.replace("sig=", "sig=x"),
      good.replace("exp=", "exp=9"),
      good.split("?")[0]!,
      good.replace(`/${FILE}?`, "/other?"),
      good.replace(EXEC, "other-execution"),
      forged,
    ]) {
      expect((await handleRequest(new Request(link), f.env)).status).toBe(401);
    }
    expect(get).not.toHaveBeenCalled();
  });
  it("retains authorization on relative report files and refuses another artifact or expiry", async () => {
    vi.useFakeTimers();
    const link = new URL(
      await buildArtifactUrl(SECRET, EXEC, FILE, "https://dispatcher.example", 60),
    );
    link.pathname += "/";
    const entry = await read(link.toString());
    expect(entry.status).toBe(302);
    const prefix = entry.headers.get("location")!;
    expect((await read(prefix)).status).toBe(200);
    const asset = new URL("data/shot.png", prefix).toString();
    const response = await read(asset);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("PNG");
    expect((await read(asset.replace(`/${FILE}/`, "/other/"))).status).toBe(401);
    expect(
      (await read(`https://dispatcher.example/v1/artifacts/${EXEC}/${FILE}/data/shot.png`)).status,
    ).toBe(401);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await read(asset)).status).toBe(401);
  });
  it("honors a shorter TTL and bounds a longer requested TTL", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const exp = (link: string) =>
      Number(new URL(link, "https://dispatcher.example").searchParams.get("exp"));
    expect(exp(await buildArtifactUrl(SECRET, EXEC, FILE, "", 60))).toBe(now + 60);
    expect(exp(await buildArtifactUrl(SECRET, EXEC, FILE, "", REVIEW_LINK_TTL_SEC * 2))).toBe(
      now + REVIEW_LINK_TTL_SEC,
    );
    expect(await verifyArtifactToken(SECRET, EXEC, FILE, NaN, "x")).toBe(false);
  });
});

describe("log expiry", () => {
  it("binds the deadline and refuses expired or legacy tokens", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signLogToken(SECRET, EXEC, now + 60);
    expect(await verifyLogToken(SECRET, EXEC, token, now)).toBe(true);
    expect(await verifyLogToken(SECRET, EXEC, token, now + 60)).toBe(false);
    expect(
      await verifyLogToken(SECRET, EXEC, token.replace(String(now + 60), String(now + 600)), now),
    ).toBe(false);
    expect(await verifyLogToken(SECRET, EXEC, token.split(".")[1], now)).toBe(false);
  });
});
