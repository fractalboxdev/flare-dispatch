// Each Container pool class carries mameko's outbound handlers under its own name: the Containers library keys its
// handler registry by the running class's name, so a launch's `setOutboundHandler("egress", …)` fails for a subclass
// that registered none (MAMEKO-ISO-021).
import { PoolContainer } from "@fractalboxdev/mameko-host-cloudflare/containers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentPool,
  BrowserPool,
  LeanPool,
  QUIET_PORT,
  ReleasePool,
} from "../src/pool-containers.ts";

afterEach(() => vi.restoreAllMocks());

/** A pool object's methods called on a stand-in `this`, as the Durable Object runtime would call them. */
const pool = LeanPool.prototype as unknown as {
  startAndWaitForPorts(this: unknown, args: unknown): Promise<void>;
  containerFetch(this: unknown, request: Request, port: number): Promise<Response>;
};

/** The library's static getter for `key`, read with `cls` as `this`, as the library itself reads it. */
const libraryRead = (cls: object, key: string): unknown => {
  for (let c: object | null = cls; c !== null; c = Object.getPrototypeOf(c)) {
    const d = Object.getOwnPropertyDescriptor(c, key);
    if (d?.get !== undefined) return d.get.call(cls);
  }
  return undefined;
};

describe("Container pool classes", () => {
  it("MAMEKO-ISO-021 register the egress handler and the deny-all catch-all under each pool class's name", () => {
    for (const cls of [LeanPool, AgentPool, BrowserPool, ReleasePool]) {
      const handlers = libraryRead(cls, "outboundHandlers") as Record<string, unknown> | undefined;
      expect(typeof handlers?.["egress"], cls.name).toBe("function");
      expect(typeof libraryRead(cls, "outbound"), cls.name).toBe("function");
    }
  });

  it("MAMEKO-HOST-057 starts the Container with the launch's environment and sends no request to the executor's port", async () => {
    const start = vi.fn(async () => {});
    const startOptions = { envVars: { MAMEKO_EXECUTOR_ID: "lean", DEADLINE_AT: "1" } };
    await pool.startAndWaitForPorts.call(
      { start, ctx: { id: "x" } },
      { ports: 8080, cancellationOptions: { portReadyTimeoutMS: 60_000 }, startOptions },
    );
    expect(start).toHaveBeenCalledWith(startOptions, { portToCheck: QUIET_PORT });
    expect(QUIET_PORT).not.toBe(8080);
  });

  it("MAMEKO-HOST-057 retries the lease socket's upgrade while the executor's port is closed, and nothing else", async () => {
    const opened = { status: 101, webSocket: {} } as unknown as Response;
    const answers = [new Response("closed", { status: 500 }), opened];
    const fetchSpy = vi
      .spyOn(PoolContainer.prototype, "containerFetch")
      .mockImplementation(async () => answers.shift()!);
    const upgrade = new Request("http://container/", { headers: { upgrade: "websocket" } });
    expect(await pool.containerFetch.call({}, upgrade, 8080)).toBe(opened);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    fetchSpy.mockClear();
    fetchSpy.mockImplementation(async () => new Response("closed", { status: 500 }));
    const plain = await pool.containerFetch.call({}, new Request("http://container/"), 8080);
    expect(plain.status).toBe(500);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
