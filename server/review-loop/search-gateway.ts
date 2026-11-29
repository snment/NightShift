import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendDecisionDurable } from "../decision-log.ts";
import { rankSources, type PacketSource } from "./research-packet.ts";
import { openPublicPage } from "./public-page.ts";
import { searchBackend, type SearchBackend } from "./search-backend.ts";
import type { ResearchGrant } from "./research-allow.ts";

const inputSchema = z.discriminatedUnion("tool", [
  z.object({ tool: z.literal("web_search"), query: z.string().trim().min(1).max(512) }).strict(),
  z.object({ tool: z.literal("web_open"), url: z.string().url().max(2048) }).strict(),
]);
const receiptSchema = z.object({ requestId: z.string(), taskId: z.string().nullable(), botId: z.string(), threadId: z.string(), tool: z.string(), status: z.enum(["denied", "started", "backend-started", "success", "failed"]), backend: z.string(), backendCalls: z.number(), estimatedUsd: z.number(), url: z.string().optional(), accessed: z.string().optional(), reason: z.string().optional(), ranking: z.array(z.object({ url: z.string().nullable(), place: z.number(), reason: z.string(), published: z.string().nullable(), updated: z.string().nullable().optional() })).optional() });
type Receipt = z.infer<typeof receiptSchema>;
export interface GatewayCaller { botId: string; threadId: string; active(): boolean }
export interface SearchGatewayDeps {
  dataDir: string;
  authorize(caller: GatewayCaller, tool: "web_search" | "web_open"): { taskId: string; grant: ResearchGrant } | null;
  blocked(caller: GatewayCaller, reason: string): void;
  usage(taskId: string, backend: string, calls: number, estimatedUsd: number): void;
  backend?: SearchBackend;
  open?: typeof openPublicPage;
  decide?: typeof appendDecisionDurable;
}

export function createSearchGateway(deps: SearchGatewayDeps) {
  const backend = deps.backend ?? searchBackend();
  const file = join(deps.dataDir, "search-gateway.ndjson");
  const append = (row: Receipt) => {
    mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
    const fd = openSync(file, "a", 0o600);
    try { appendFileSync(fd, JSON.stringify(row) + "\n"); fsyncSync(fd); }
    finally { closeSync(fd); }
  };
  const rows = (): Receipt[] => {
    let content: string;
    try { content = readFileSync(file, "utf8"); } catch (error) { if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return []; throw error; }
    return content.split("\n").filter(Boolean).map((line) => receiptSchema.parse(JSON.parse(line)));
  };
  return {
    async unauthenticated(path: string): Promise<void> {
      if (path === "/api/internal/nightshift/search") await this.call({ botId: "unauthenticated", threadId: "unauthenticated", active: () => false }, null);
    },
    unavailable: () => backend.unavailable(),
    provenance(taskId: string, sources: readonly PacketSource[]): string[] {
      const opened = rows().filter((row) => row.taskId === taskId && row.tool === "web_open" && row.status === "success");
      return sources.filter((source) => source.opened && !opened.some((row) => row.url === source.url && row.accessed?.slice(0, 10) === source.accessed)).map((source) => `source [${source.n}] has no successful gateway open for this task and access date`);
    },
    async call(caller: GatewayCaller, raw: unknown): Promise<{ ok: boolean; body: Record<string, unknown> }> {
      const requestId = randomUUID();
      const parsed = inputSchema.safeParse(raw);
      const tool = parsed.success ? parsed.data.tool : "invalid";
      const authorized = parsed.success && caller.active() ? deps.authorize(caller, parsed.data.tool) : null;
      const base = { requestId, taskId: authorized?.taskId ?? null, botId: caller.botId, threadId: caller.threadId, tool, backend: backend.name, backendCalls: 0, estimatedUsd: 0 };
      const allowed = Boolean(authorized);
      try {
        await (deps.decide ?? appendDecisionDurable)(deps.dataDir, { threadId: caller.threadId, botId: caller.botId, requestId, tool, decision: allowed ? "auto-approved" : "auto-denied", source: "research-allowlist", rule: authorized?.grant ?? "active-researcher-required", summary: `NightShift search gateway ${allowed ? "allowed" : "denied"}`, unattended: true });
        append({ ...base, status: allowed ? "started" : "denied" });
        if (!parsed.success || !authorized) return { ok: false, body: { requestId, error: "NightShift gateway requires an active Researcher task and its exact tool allowance" } };
        if (!caller.active() || deps.authorize(caller, parsed.data.tool)?.taskId !== authorized.taskId) throw new Error("Gateway turn or research task ended before network access");
        const unavailable = backend.unavailable();
        if (unavailable) throw new Error(unavailable);
        const signal = AbortSignal.timeout(15_000);
        let output: Record<string, unknown>;
        if (parsed.data.tool === "web_search") {
          deps.usage(authorized.taskId, backend.name, 1, backend.costPerCall);
          append({ ...base, status: "backend-started", backendCalls: 1, estimatedUsd: backend.costPerCall });
          const results = await backend.search(parsed.data.query, signal);
          const accessed = new Date().toISOString();
          const ranked = rankSources(results.map((one, i) => ({ n: i + 1, url: one.url, accessed: accessed.slice(0, 10), opened: false, published: one.published ?? "unknown", updated: one.updated, rank: null })));
          output = { requestId, backend: backend.name, accessed, results: ranked.map((rank) => ({ ...results[rank.source.n - 1], opened: false, rank: rank.place, reason: rank.reason })) };
          append({ ...base, status: "success", accessed, ranking: ranked.map((one) => ({ url: one.source.url, place: one.place, reason: one.reason, published: one.source.published, updated: one.source.updated })) });
        } else {
          const page = await (deps.open ?? openPublicPage)(parsed.data.url, signal);
          if (!caller.active() || deps.authorize(caller, parsed.data.tool)?.taskId !== authorized.taskId) throw new Error("Gateway turn or research task ended while reading");
          append({ ...base, status: "success", url: page.url, accessed: page.accessed });
          output = { requestId, ...page, opened: true };
        }
        if (!caller.active() || deps.authorize(caller, parsed.data.tool)?.taskId !== authorized.taskId) throw new Error("Gateway turn or research task ended before returning results");
        return { ok: true, body: output };
      } catch (error) {
        const reason = error instanceof Error && /^(?:Search backend |SearXNG |Brave |Unknown NightShift|Gateway |Page reader )/.test(error.message) ? error.message : "Search gateway failed: decision/result persistence, backend connection, or page validation failed";
        try { append({ ...base, status: "failed", reason }); } finally { if (authorized) deps.blocked(caller, reason); }
        return { ok: false, body: { requestId, error: reason } };
      }
    },
  };
}
