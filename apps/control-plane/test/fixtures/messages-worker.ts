import { modelGatewayFetch, type ModelGatewayEnv } from "../../src/model-gateway.ts";

export default {
  async fetch(request: Request, env: ModelGatewayEnv, ctx: ExecutionContext): Promise<Response> {
    return (
      (await modelGatewayFetch(request, env, Date.now(), globalThis.fetch, (work) =>
        ctx.waitUntil(work),
      )) ?? new Response("not found", { status: 404 })
    );
  },
};
