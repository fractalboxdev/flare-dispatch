// The FlareDispatch hooks mameko's channel runs on a pool controller's sockets and leases: the presign answer for a
// launch-bound socket, and the lease frame a pool's lease receives.
import { logObjectName, memoryLedgers } from "@fractalboxdev/flare-dispatch-cache";
import { migratedD1 } from "@fractalboxdev/flare-dispatch-intake/testing";
import { describe, expect, it, vi } from "vitest";
import { inLaunchScope } from "../src/cache.ts";
import type { ControlPlaneEnv } from "../src/config.ts";
import { channelHooks } from "../src/durable-objects.ts";
import { MODEL_LEASE_CREDENTIAL } from "../src/model-gateway.ts";

const DAY = 24 * 3600 * 1000;
const REPO = "acme/app";

/** A control plane whose D1 holds `executions`, each leased at epoch 1 to `executor` of `kind`. */
const plane = async (
  executions: readonly { readonly id: string; readonly run: string; readonly className: string }[],
  executor: { readonly id: string; readonly kind: string },
) => {
  const db = await migratedD1();
  const now = Date.now();
  await db
    .prepare(
      "insert into mameko_executors (executor_id, kind, posture_tier, labels_json, slots_json, last_heartbeat_at, drain, quarantine) values (?, ?, 'attested-dedicated', '[]', '{}', ?, 0, 0)",
    )
    .bind(executor.id, executor.kind, now)
    .run();
  for (const e of executions) {
    await db
      .prepare(
        `insert into mameko_executions (id, scope_id, run, class, status, enqueued_at, deadline_at)
         values (?, ?, ?, ?, 'running', ?, ?)`,
      )
      .bind(e.id, REPO, e.run, e.className, now - 60_000, now + DAY)
      .run();
    await db
      .prepare(
        "insert into mameko_placements (execution_id, state, epoch, executor_id) values (?, 'leased', 1, ?)",
      )
      .bind(e.id, executor.id)
      .run();
    await db
      .prepare(
        `insert into intake_records (execution_id, trigger, run, repo, sha, ref, inputs_json, class, labels_json,
           attempt, family_root, created_at)
         values (?, 'dispatch', ?, 'Acme/App', ?, 'refs/heads/main', '{}', ?, '[]', 1, ?, ?)`,
      )
      .bind(e.id, e.run, "a".repeat(40), e.className, e.id, now - 60_000)
      .run();
  }
  const ledgers = memoryLedgers();
  return {
    DB: db,
    DEPLOYMENT: "development",
    CACHE: { get: async () => null, head: async () => null },
    CACHE_LEDGER: { idFromName: (name: string) => name, get: (id: string) => ledgers(id) },
    R2_ACCOUNT_ID: "0123abcd",
    CACHE_BUCKET_NAME: "cache",
    R2_PRESIGN_ACCESS_KEY_ID: "AK",
    R2_PRESIGN_SECRET_ACCESS_KEY: "SK",
    MODEL_LEASE_SECRET: "model-lease-secret",
    GATE_IMAGE_DIGEST: `sha256:${"0".repeat(64)}`,
  } as unknown as ControlPlaneEnv;
};

/** A socket as mameko's channel attaches it: the executor, and the lease a launch credential binds. */
const socket = (executorId: string, launch?: { executionId: string; epoch: number }) => {
  const sent: Record<string, unknown>[] = [];
  return {
    sent,
    ws: {
      deserializeAttachment: () => (launch === undefined ? { executorId } : { executorId, launch }),
      send: (text: string) => void sent.push(JSON.parse(text) as Record<string, unknown>),
    },
  };
};

describe("an exec.presign on a launch-bound socket", () => {
  it("[FD-CACHE-092] MAMEKO-PROTO-016 gets no presigned URL for another execution leased to the same pool, and one for its own lease", async () => {
    const env = await plane(
      [
        { id: "e-own", run: "check", className: "required" },
        { id: "e-other", run: "check", className: "required" },
      ],
      { id: "lean", kind: "cloudflare" },
    );
    const key = await logObjectName({
      executionId: "e-other",
      epoch: 1,
      journalName: "step:build",
      stream: "stdout",
      start: 0,
      end: 1,
    });
    const frame = JSON.stringify({
      type: "exec.presign",
      id: "p1",
      execution_id: "e-other",
      epoch: 1,
      objects: [{ key, method: "PUT", length: 10 }],
    });
    const hooks = channelHooks(env);

    // The pool's executor id is every lease's in it, so only the launch credential tells the leases apart: the frame
    // goes to mameko's channel, which closes the socket, and nothing is signed.
    const intruder = socket("lean", { executionId: "e-own", epoch: 1 });
    expect(await hooks.beforeFrame(intruder.ws, frame)).toBe(false);
    expect(intruder.sent).toEqual([]);

    const owner = socket("lean", { executionId: "e-other", epoch: 1 });
    expect(await hooks.beforeFrame(owner.ws, frame)).toBe(true);
    const answer = owner.sent[0] as { ref: string; urls: { key: string; url: string }[] };
    expect(answer.ref).toBe("p1");
    expect(answer.urls.map((u) => u.key)).toEqual([key]);
    expect(new URL(answer.urls[0]!.url).searchParams.has("X-Amz-Signature")).toBe(true);
  });
});

describe("a frame after mameko's channel on a launch-bound socket", () => {
  const result = (executionId: string) =>
    JSON.stringify({
      type: "exec.result",
      id: "r1",
      execution_id: executionId,
      epoch: 1,
      result_id: `${executionId}:1`,
      outcome: { status: "success" },
      usage: {},
      artifacts: [],
    });

  it("[FD-CACHE-092] MAMEKO-PROTO-016 names only the socket's own lease to stay in scope", () => {
    const bound = { executorId: "lean", launch: { executionId: "e-own", epoch: 1 } };
    expect(inLaunchScope(bound, result("e-own"))).toBe(true);
    expect(inLaunchScope(bound, result("e-other"))).toBe(false);
    expect(inLaunchScope(bound, "not json")).toBe(false);
    expect(inLaunchScope(bound, JSON.stringify({ type: "capacity.renew", id: "c" }))).toBe(false);
    // A socket with no launch credential is scoped by mameko's channel alone.
    expect(inLaunchScope({ executorId: "mac-1" }, result("e-other"))).toBe(true);
  });

  it("[FD-CACHE-092] gets no cloud-builder statement for a result that names another lease", async () => {
    const env = await plane(
      [
        { id: "e-own", run: "check", className: "required" },
        { id: "e-other", run: "check", className: "required" },
      ],
      { id: "lean", kind: "cloudflare" },
    );
    // The bindings the statement hook reads: none for a frame it does not act on.
    const read: string[] = [];
    const watched = new Proxy(env, {
      get: (target, key, receiver) => {
        read.push(String(key));
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const hooks = channelHooks(watched);
    const intruder = socket("lean", { executionId: "e-own", epoch: 1 });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      read.length = 0;
      await hooks.afterFrame(intruder.ws, result("e-other"));
      expect(read).toEqual([]);
      // The socket's own result reaches the statement hook, which reads the bindings to find the placement row.
      await hooks.afterFrame(intruder.ws, result("e-own"));
      expect(read).not.toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("the lease frame of a model-calling lease", () => {
  const lease = async (kind: string) => {
    const env = await plane([{ id: "e-review", run: "pr-review", className: "interactive" }], {
      id: kind === "device" ? "mac-1" : "agent",
      kind,
    });
    const fields = await channelHooks(env).leaseFields("e-review");
    return fields.credentials as Readonly<Record<string, string>>;
  };

  it("[FD-AGT-112] carries no per-lease token to a pool, whose outbound handler attaches its own, and the model-lease token to a device", async () => {
    expect(await lease("cloudflare")).toEqual({});
    expect(Object.keys(await lease("device"))).toEqual([MODEL_LEASE_CREDENTIAL]);
  });
});
