// One Container class per Container pool (FD-ARCH-001), each mameko's `PoolContainer` with the gate image that
// `wrangler.jsonc` names: `enableInternet` false, no allowed-host list and HTTPS interception, so every request a Container
// makes reaches the outbound handler under its lease's grants (MAMEKO-ISO-022, MAMEKO-ISO-025). The Worker exports the
// Containers runtime's `ContainerProxy`, through which the runtime calls the outbound handler (MAMEKO-HOST-062).
import { PoolContainer } from "@fractalboxdev/mameko-host-cloudflare/containers";
import type { ControlPlaneEnv } from "./config.ts";
import { cfApiEgressOutbound } from "./cf-api-grants.ts";

export { ContainerProxy } from "@fractalboxdev/mameko-host-cloudflare/containers";

/**
 * A port nothing in the gate image listens on. The Containers library's start probes a port with a plain HTTP request,
 * and treats a closed port as a started Container; pointed here, that request never reaches the device executor.
 */
export const QUIET_PORT = 8079;
/** How long a launch's WebSocket upgrade is retried while the device executor's port is not yet open (MAMEKO-HOST-057). */
export const UPGRADE_WAIT_MS = 60_000;
const UPGRADE_RETRY_MS = 250;

/**
 * mameko's `PoolContainer`, started without an HTTP probe of the device executor's port, and logging why a launch
 * failed: the controller releases a failed launch's lease with `container-lost` and keeps no reason, so these log lines
 * are the only record of a start, port or socket failure.
 */
class LoggedPoolContainer extends PoolContainer<ControlPlaneEnv> {
  /**
   * Starts the Container without probing the device executor's port. In one-lease mode the executor serves exactly one
   * WebSocket and exits on any other request, so the library's HTTP readiness probes (`http://ping`,
   * `http://containerstarthealthcheck`) ended every launch with "Container exited with unexpected exit code: 1".
   */
  override async startAndWaitForPorts(
    ...args: Parameters<PoolContainer<ControlPlaneEnv>["startAndWaitForPorts"]>
  ): Promise<void> {
    const [first, , third] = args as unknown[];
    const startOptions =
      typeof first === "object" && first !== null && !Array.isArray(first)
        ? (first as { readonly startOptions?: unknown }).startOptions
        : third;
    const began = Date.now();
    try {
      await this.start(startOptions as never, { portToCheck: QUIET_PORT });
    } catch (error) {
      console.error("container start failed", {
        id: String(this.ctx.id),
        ms: Date.now() - began,
        error: String(error).slice(0, 300),
      });
      throw error;
    }
  }

  /**
   * A WebSocket upgrade, retried every 250 ms for up to 60 s while the device executor's port is not open: a refused
   * connection never reaches the executor's one accept, so a retry cannot spend the lease's socket. Any other request
   * goes through once.
   */
  override async containerFetch(
    ...args: Parameters<PoolContainer<ControlPlaneEnv>["containerFetch"]>
  ): Promise<Response> {
    const [first] = args as unknown[];
    const upgrade = first instanceof Request && first.headers.get("upgrade") === "websocket";
    const until = Date.now() + UPGRADE_WAIT_MS;
    for (;;) {
      const response = await super.containerFetch(...args);
      const opened = (response as Response & { webSocket?: unknown }).webSocket != null;
      if (!upgrade || opened || response.status < 500 || Date.now() >= until) return response;
      await new Promise((resolve) => setTimeout(resolve, UPGRADE_RETRY_MS));
    }
  }

  override async launch(input: Parameters<PoolContainer<ControlPlaneEnv>["launch"]>[0]) {
    const answer = await super.launch(input);
    if (!answer.ok)
      console.error("container launch failed", {
        pool: input.executorId,
        executionId: input.executionId,
        epoch: input.epoch,
        reason: answer.reason.slice(0, 500),
      });
    return answer;
  }
}

export class LeanPool extends LoggedPoolContainer {}
export class AgentPool extends LoggedPoolContainer {}
export class BrowserPool extends LoggedPoolContainer {}
export class ReleasePool extends LoggedPoolContainer {}

/** The static accessor `key` of the first class up `from`'s chain that defines one: the Containers library's. */
const accessorOf = (from: object, key: string): PropertyDescriptor | undefined => {
  for (let c: object | null = from; c !== null; c = Object.getPrototypeOf(c)) {
    const d = Object.getOwnPropertyDescriptor(c, key);
    if (d?.set !== undefined) return d;
  }
  return undefined;
};

/** `key` as `PoolContainer` declares it: its own static value, or what the library's getter answers for it. */
const declared = (key: string): unknown =>
  Object.getOwnPropertyDescriptor(PoolContainer, key)?.value ??
  accessorOf(PoolContainer, key)?.get?.call(PoolContainer);

/**
 * Registers `PoolContainer`'s outbound handlers under each pool class's own name. The Containers library keys its
 * handler registry by the running class's name, so a subclass inherits no handler, and every launch failed with
 * "Outbound handler method 'egress' not found in outboundHandlers for LeanPool" (MAMEKO-ISO-025).
 */
export const registerOutboundHandlers = (classes: readonly object[]): void => {
  for (const key of ["outboundHandlers", "outbound"] as const) {
    const value =
      key === "outboundHandlers"
        ? {
            ...(declared(key) as typeof PoolContainer.outboundHandlers),
            egress: (
              request: Request,
              _env: unknown,
              ctx: Parameters<typeof PoolContainer.outboundHandlers.egress>[2],
            ) => cfApiEgressOutbound(request, ctx.params),
          }
        : declared(key);
    if (value === undefined) continue;
    for (const cls of classes) accessorOf(cls, key)?.set?.call(cls, value);
  }
};

registerOutboundHandlers([LeanPool, AgentPool, BrowserPool, ReleasePool]);
