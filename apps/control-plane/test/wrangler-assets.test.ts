import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, Module } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { runInThisContext } from "node:vm";
import { expect, it } from "vitest";
import { cfApiEgressOutbound, scriptDeployGrants } from "../src/cf-api-grants.ts";

type ApiFetch = (config: unknown, path: string, init: RequestInit) => Promise<unknown>;
type AssetsClient = {
  configure: (fetch: ApiFetch) => void;
  sync: (config: unknown, account: string, directory: string, script: string) => Promise<unknown>;
  fetch: typeof fetch;
  apiError: (path: string, answer: unknown, status: number) => never;
};

/** Load the installed client's actual asset builder, mode selection and upload code. */
const assetsClient = (): AssetsClient => {
  const filename = createRequire(import.meta.url).resolve("wrangler");
  const source = readFileSync(filename, "utf8");
  const loaded = { exports: {} as AssetsClient };
  const execute = runInThisContext(
    Module.wrap(`${source}
init_assets5();
init_cfetch();
MAX_UPLOAD_ATTEMPTS = 0;
exports.apiError = throwFetchError;
exports.sync = syncAssets;
exports.fetch = import_undici7.fetch;
exports.configure = (fetchResult) => initDeployHelpersContext({
  fetchResult,
  logger: { info() {}, debug() {}, log() {}, error() {} }
});
`),
    { filename },
  );
  execute(loaded.exports, createRequire(filename), loaded, filename, dirname(filename));
  return loaded.exports;
};

it("[FD-GATE-148] Wrangler renders the operator-assignment reason in its API error notes", async () => {
  const client = assetsClient();
  const account = "0".repeat(32);
  const path = `/client/v4/accounts/${account}/workers/scripts/widgets/routes`;
  const response = await cfApiEgressOutbound(
    new Request(`https://api.cloudflare.com${path}`, { method: "PUT" }),
    { grants: scriptDeployGrants(account, ["widgets"], "fixture-token"), objectStoreHost: null },
    async () => {
      throw new Error("hostname write reaches upstream");
    },
  );
  expect(response.status).toBe(403);
  const answer = await response.json();
  expect(() => client.apiError(path, answer, response.status)).toThrow(
    expect.objectContaining({
      notes: [expect.objectContaining({ text: expect.stringContaining("operator-assigned") })],
    }),
  );
});

it.each([true, false])(
  "[FD-GATE-148] streams real Wrangler assets through egress (single=%s)",
  async (single) => {
    const client = assetsClient();
    const directory = await mkdtemp(join(tmpdir(), "fd-wrangler-assets-"));
    const content = "nonempty asset: café\n";
    await writeFile(join(directory, "index.txt"), content);
    const account = "0".repeat(32);
    const grants = scriptDeployGrants(account, ["widgets"], "fixture-deploy-token");
    const jwt = `e30.${Buffer.from(JSON.stringify({ wrangler_single_asset_uploads: single })).toString("base64url")}.fixture`;
    const uploads: {
      length: number;
      declared: string | null;
      authorization: string | null;
      body: string;
    }[] = [];
    const server = createServer((incoming, outgoing) => {
      void (async () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers))
          if (typeof value === "string" && name !== "transfer-encoding") headers.set(name, value);
        const request = new Request(`https://api.cloudflare.com${incoming.url}`, {
          method: incoming.method,
          headers,
          body: Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>,
          duplex: "half",
        });
        const answer = await cfApiEgressOutbound(
          request,
          { grants, objectStoreHost: null },
          async (upstream) => {
            if (new URL(upstream.url).pathname.endsWith("/assets-upload-session")) {
              expect(upstream.headers.get("authorization")).toBe("Bearer fixture-deploy-token");
              const manifest = (await upstream.json()) as {
                manifest: Record<string, { hash: string }>;
              };
              return Response.json({
                success: true,
                result: {
                  jwt,
                  buckets: [Object.values(manifest.manifest).map((entry) => entry.hash)],
                },
              });
            }
            const bytes = await upstream.arrayBuffer();
            uploads.push({
              length: bytes.byteLength,
              declared: upstream.headers.get("content-length"),
              authorization: upstream.headers.get("authorization"),
              body: new TextDecoder().decode(bytes),
            });
            return Response.json({ success: true, result: { jwt: "complete" } });
          },
        );
        outgoing.writeHead(answer.status, { "content-type": "application/json" });
        outgoing.end(Buffer.from(await answer.arrayBuffer()));
      })().catch((error: unknown) => {
        outgoing.writeHead(500).end(String(error));
      });
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no fixture API port");
      client.configure(async (_config, path, init) => {
        if (single && path.includes("/workers/assets/upload/"))
          expect(init.body).toBeInstanceOf(Readable);
        const headers = new Headers(init.headers);
        if (!headers.has("authorization")) headers.set("authorization", "Bearer placeholder");
        const response = await client.fetch(`http://127.0.0.1:${address.port}/client/v4${path}`, {
          ...init,
          headers,
        });
        const answer = (await response.json()) as { result: unknown };
        if (!response.ok) throw new Error(`asset API refused ${response.status}`);
        return answer.result;
      });
      await expect(client.sync({}, account, directory, "widgets")).resolves.toMatchObject({
        jwt: "complete",
      });
      expect(uploads).toHaveLength(1);
      expect(uploads[0]!.authorization).toBe(`Bearer ${jwt}`);
      expect(Number(uploads[0]!.declared)).toBe(uploads[0]!.length);
      expect(uploads[0]!.length).toBeGreaterThan(0);
      expect(uploads[0]!.body).toContain(
        single ? content : Buffer.from(content).toString("base64"),
      );
      const before = uploads.length;
      await expect(client.sync({}, account, directory, "widgets-neighbour")).rejects.toThrow("403");
      expect(uploads).toHaveLength(before);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
