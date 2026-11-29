import type { createSearchGateway, GatewayCaller } from "../review-loop/search-gateway.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** Dispatch only behind the agents capability gate. Caller identity never comes from the body. */
export function createNightShiftSearchRoutes(deps: { gateway: ReturnType<typeof createSearchGateway>; caller: GatewayCaller; readBody(): Promise<unknown> }): RouteHandler {
  return async ({ path, method, url, res, json }) => {
    if (path !== "/api/internal/nightshift/search") return PASS;
    let body: unknown;
    try { body = method === "POST" && !url.search ? await deps.readBody() : null; } catch { body = null; }
    const result = await deps.gateway.call(deps.caller, body);
    return json(res, result.ok ? 200 : 403, result.body);
  };
}
