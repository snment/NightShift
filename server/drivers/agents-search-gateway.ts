import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const GATEWAY_TOOL_NAMES: ReadonlySet<string> = new Set(["web_search", "web_open"]);
export const GATEWAY_TOOL_DEFINITIONS = [
  { name: "web_search", description: "Search the public web through NightShift. Only the active Researcher task is allowed. Results are snippets, not opened sources. Use web_open for every page you cite. Errors block research; never substitute native search or shell fetching.", inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 512 } }, required: ["query"], additionalProperties: false } },
  { name: "web_open", description: "Open one public HTTP(S) page through NightShift. Returns bounded page text, final URL, server access time and request ID. Cite that final URL with its access date. No login or paywall bypass. Only successful opens for this task count as packet sources.", inputSchema: { type: "object", properties: { url: { type: "string", minLength: 1, maxLength: 2048 } }, required: ["url"], additionalProperties: false } },
];

export async function callSearchGateway(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const result = await context.client.apiResponse("/api/internal/nightshift/search", { method: "POST", body: JSON.stringify({ ...args, tool: name }) });
  return { text: JSON.stringify(result.body), ...(!result.ok ? { isError: true } : {}) };
}
