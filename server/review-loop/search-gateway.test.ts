import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { json, readBody } from "../harness/http.ts";
import { createNightShiftSearchRoutes } from "../routes/nightshift-search.ts";
import { readDecisions } from "../decision-log.ts";
import { stripWorkspaceCredentialEnv } from "../credential-env.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createSearchGateway, type GatewayCaller } from "./search-gateway.ts";
import { searchBackend, SEARXNG_ENGINES, type SearchBackend } from "./search-backend.ts";
import { publicPageUrl, publicPageAddress, openPublicPage, readPublicPage } from "./public-page.ts";
import { createNightShift, type LoopStore } from "./host.ts";
import { RESEARCH_ALLOW_KEYS } from "./research-allow.ts";
import { availableTools, catalogProfileFromEnv } from "../drivers/agents-catalog.ts";
import { callTool } from "../drivers/agents-call.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ns-gateway-")); });
afterEach(() => { vi.unstubAllGlobals(); removeTempDir(root); });
const caller: GatewayCaller = { botId: "researcher", threadId: "fresh-thread", active: () => true };
const result = { url: "https://nodejs.org/en/about/previous-releases", title: "Node releases", snippet: "LTS", published: null, updated: null };
const source = { n: 1, url: result.url, accessed: "2026-11-29", published: "unknown", opened: true, rank: "official" };
const receipts = (dir: string) => readFileSync(join(dir, "search-gateway.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

function fixture() {
  const search = vi.fn(async () => {
    expect(readDecisions(root, 100)).toEqual(expect.arrayContaining([expect.objectContaining({ decision: "auto-approved", tool: "web_search" })]));
    return [result];
  });
  const backend: SearchBackend = { name: "searxng", costPerCall: 0, unavailable: () => null, search };
  const blocked = vi.fn();
  const usage = vi.fn();
  const gateway = createSearchGateway({ dataDir: root, backend, blocked, usage, authorize: (who, tool) => who.botId === "researcher" && who.threadId === "fresh-thread" ? { taskId: "task", grant: tool === "web_search" ? "web-search" : "web-open" } : null, open: async () => {
    expect(readDecisions(root, 100)).toEqual(expect.arrayContaining([expect.objectContaining({ decision: "auto-approved", tool: "web_open" })]));
    return { url: result.url, accessed: "2026-11-29T12:00:00Z", content: "page content" };
  } });
  return { gateway, backend, search, blocked, usage };
}

describe("NightShift gateway authorization and proof", () => {
  it("sends invalid MCP gateway arguments to the server for a durable denial", async () => {
    const { gateway, search } = fixture();
    const result = await callTool("web_search", { query: "x", botId: "forged" }, { botId: caller.botId, threadId: caller.threadId, externalRuntime: false, sharedComputers: false, client: { api: async () => ({}), apiResponse: async (_path, init) => {
      const reply = await gateway.call(caller, JSON.parse(init?.body ?? "null"));
      return { ok: reply.ok, status: reply.ok ? 200 : 403, body: reply.body };
    } } });
    expect(result.isError).toBe(true);
    expect(search).not.toHaveBeenCalled();
    expect(readDecisions(root, 100)).toMatchObject([{ decision: "auto-denied" }]);
  });

  it("logs malformed, foreign-query and wrong-method requests through the actual HTTP route", async () => {
    const { gateway, search } = fixture();
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture.invalid");
      const route = createNightShiftSearchRoutes({ gateway, caller, readBody: () => readBody(req) });
      void route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: [] }, json, readBody }).catch(() => { res.writeHead(500); res.end(); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const at = server.address();
      if (!at || typeof at === "string") throw new Error("Fixture did not bind");
      const url = `http://127.0.0.1:${at.port}/api/internal/nightshift/search`;
      expect((await fetch(url, { method: "POST", body: "{" })).status).toBe(403);
      expect((await fetch(`${url}?taskId=foreign`, { method: "POST", body: JSON.stringify({ tool: "web_search", query: "x" }) })).status).toBe(403);
      expect((await fetch(url)).status).toBe(403);
      expect(search).not.toHaveBeenCalled();
      expect(readDecisions(root, 100)).toHaveLength(3);
      expect((await fetch(url, { method: "POST", body: JSON.stringify({ tool: "web_search", query: "x" }) })).status).toBe(200);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("persists decisions before I/O, results after it, and verifies only same-task successful final URLs", async () => {
    const { gateway, usage } = fixture();
    expect((await gateway.call(caller, { tool: "web_search", query: "Node LTS" })).ok).toBe(true);
    expect(gateway.provenance("task", [source])).toHaveLength(1);
    const opened = await gateway.call(caller, { tool: "web_open", url: result.url });
    expect(opened.ok).toBe(true);
    expect(gateway.provenance("task", [source])).toEqual([]);
    expect(gateway.provenance("foreign", [source])).toHaveLength(1);
    expect(gateway.provenance("task", [{ ...source, accessed: "2026-11-28" }])).toHaveLength(1);
    expect(usage).toHaveBeenCalledWith("task", "searxng", 1, 0);
    const decisions = readDecisions(root, 100);
    expect(decisions).toHaveLength(2);
    for (const row of decisions) expect(receipts(root).filter((one) => one.requestId === row.requestId && one.status === "success")).toHaveLength(1);
    const restarted = createSearchGateway({ dataDir: root, authorize: () => null, usage: () => {}, blocked: () => {} });
    expect(restarted.provenance("task", [source])).toEqual([]);
  });

  it("denies foreign roles, threads, stale turns, forged identity and suffix MCP tools without backend traffic", async () => {
    const { gateway, search } = fixture();
    for (const botId of ["builder", "reviewer", "keeper", "chief"]) expect((await gateway.call({ ...caller, botId }, { tool: "web_search", query: "x" })).ok).toBe(false);
    expect((await gateway.call({ ...caller, threadId: "other" }, { tool: "web_search", query: "x" })).ok).toBe(false);
    expect((await gateway.call({ ...caller, active: () => false }, { tool: "web_open", url: result.url })).ok).toBe(false);
    expect((await gateway.call(caller, { tool: "web_search", query: "x", botId: "keeper" })).ok).toBe(false);
    expect((await gateway.call(caller, { tool: "mcp__lookalike__web_search", query: "x" })).ok).toBe(false);
    expect(search).not.toHaveBeenCalled();
    expect(readDecisions(root, 100)).toHaveLength(8);
    expect(receipts(root)).toHaveLength(8);
  });

  it("fails closed on decision persistence failure", async () => {
    const { backend, search, blocked, usage } = fixture();
    const gateway = createSearchGateway({ dataDir: root, backend, blocked, usage, authorize: () => ({ taskId: "task", grant: "web-search" }), decide: async () => { throw new Error("disk full"); } });
    expect((await gateway.call(caller, { tool: "web_search", query: "x" })).ok).toBe(false);
    expect(search).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalled();
  });

  it("blocks and records unreachable and missing-key backends without native fallback", async () => {
    const { gateway, search, blocked } = fixture();
    search.mockRejectedValue(new Error("Search backend unreachable"));
    expect((await gateway.call(caller, { tool: "web_search", query: "x" })).ok).toBe(false);
    expect(blocked).toHaveBeenCalledWith(caller, "Search backend unreachable");
    expect(receipts(root).at(-1)).toMatchObject({ status: "failed" });
    const missing = createSearchGateway({ dataDir: root, backend: searchBackend({ NIGHTSHIFT_SEARCH_BACKEND: "brave" }), authorize: () => ({ taskId: "task", grant: "web-search" }), blocked, usage: () => {} });
    expect((await missing.call(caller, { tool: "web_search", query: "x" })).body.error).toMatch(/key missing/);
  });

  it("uses the real active-task Researcher permission hook for every role", () => {
    const bots = ["Researcher", "Builder", "Reviewer", "Keeper", "NightShift"].map((name) => ({ id: name, name, color: "blue" as const, threadId: `t-${name}`, alwaysAllow: Object.values(RESEARCH_ALLOW_KEYS) }));
    const store: LoopStore = { bots, bot: (id) => bots.find((bot) => bot.id === id), group: () => null, appendMessage: (_thread, message) => ({ ...message, id: "m", at: 0 }) };
    const ns = createNightShift({ dataDir: root, store, cwdOf: () => root, git: { ensureBranch: (_p, _b, _base, tree) => tree, head: () => "abc", diffStat: () => ({ files: 0, lines: 0, paths: [] }), diff: () => "", readFile: () => null }, audit: () => {}, decide: () => {}, send: async () => {} });
    expect(ns.researchGrant("Researcher", "t-Researcher", { tool: "web_search" })).toBeNull();
    ns.loop.create({ title: "Fresh", project: root, tags: ["research"], created_by: "fixture" }, { kind: "person", id: "fixture" });
    expect(ns.researchGrant("Researcher", "t-Researcher", { tool: "web_search" })).toBe("web-search");
    for (const other of bots.slice(1)) for (const tool of ["web_search", "web_open"]) expect(ns.researchGrant(other.id, other.threadId, { tool })).toBeNull();
    expect(ns.researchGrant("Researcher", "t-foreign", { tool: "web_search" })).toBeNull();
    expect(ns.researchGrant("Researcher", "t-Researcher", { tool: "mcp__x__web_search" })).toBeNull();
    const task = ns.loop.list()[0]!;
    ns.loop.transition(task.id, { event: "stop" }, { kind: "person", id: "fixture" });
    expect(ns.researchGrant("Researcher", "t-Researcher", { tool: "web_search" })).toBeNull();
  });

  it("advertises only when the server sets the gateway profile flag", () => {
    for (const enabled of ["0", "1"]) {
      const names = availableTools(catalogProfileFromEnv({ OMB_NIGHTSHIFT_SEARCH: enabled })).map((one) => one.name);
      expect(names.includes("web_search")).toBe(enabled === "1");
      expect(names.includes("web_open")).toBe(enabled === "1");
    }
  });

  it("enforces opened-source proof at task completion and persists costs across three isolated fresh threads", async () => {
    const bots = ["Researcher", "Keeper"].map((name) => ({ id: name, name, color: "blue" as const, threadId: `t-${name}`, alwaysAllow: Object.values(RESEARCH_ALLOW_KEYS) }));
    const store: LoopStore = { bots, bot: (id) => bots.find((bot) => bot.id === id), group: () => null, appendMessage: (_thread, message) => ({ ...message, id: "m", at: 0 }) };
    const sent: string[] = [];
    let thread = 0;
    const packet = `## Short answer\n- LTS [1].\n## What changed\n- LTS [1].\n## Sources\n- [1] Node | ${result.url} | accessed 2026-11-29 | opened | published unknown | rank 1: official\n## Uncertain / UNVERIFIED\n- None.\n## What the Developer should use\n- LTS [1].\n## What the Developer should NOT use\n- None.\n`;
    const ns = createNightShift({ dataDir: root, store, cwdOf: () => root, openThread: () => `fresh-${++thread}`, git: { ensureBranch: (_p, _b, _base, tree) => tree, head: () => "abc", diffStat: () => ({ files: 0, lines: 0, paths: [] }), diff: () => "", readFile: () => packet }, packetProvenance: (id, sources) => gateway.provenance(id, sources), audit: () => {}, decide: () => {}, send: async (_bot, _thread, text) => { sent.push(text); } });
    const backend: SearchBackend = { name: "brave", costPerCall: 0.005, unavailable: () => null, search: async () => [result] };
    const gateway = createSearchGateway({ dataDir: root, backend, authorize: (who, tool) => {
      const grant = ns.researchGrant(who.botId, who.threadId, { tool });
      const task = ns.loop.taskInThread(who.botId, who.threadId, store.bot(who.botId)?.threadId);
      return grant && task ? { taskId: task.id, grant } : null;
    }, usage: (id, name, calls, estimate) => ns.loop.noteSearchUsage(id, name, calls, estimate), blocked: (who, reason) => ns.turnFailed(who.botId, who.threadId, reason), open: async () => ({ url: result.url, content: "synthetic fixture page", accessed: "2026-11-29T12:00:00Z" }) });
    for (let n = 1; n <= 3; n++) {
      const task = ns.loop.createForRoutine({ routineId: "fixture-routine", routineName: "Fixture", runId: `run-${n}`, title: `Fixture ${n}`, description: "Synthetic gateway integration, not live research", project: root });
      const actor = { kind: "bot" as const, id: "Researcher" };
      expect(() => ns.loop.transition(task.id, { event: "research.done", research_path: "docs/research/fixture.md" }, actor)).toThrow(/no successful gateway open/);
      const who = { botId: "Researcher", threadId: ns.loop.get(task.id).research_thread_id!, active: () => true };
      expect((await gateway.call(who, { tool: "web_search", query: "fixture" })).ok).toBe(true);
      expect((await gateway.call(who, { tool: "web_open", url: result.url })).ok).toBe(true);
      ns.loop.noteTurnUsage({ botId: "Researcher", threadId: who.threadId, input: 100, output: 20 });
      const done = ns.loop.transition(task.id, { event: "research.done", research_path: "docs/research/fixture.md" }, actor);
      expect(done.status).toBe("Done");
      expect(done.search_usage).toEqual({ backend: "brave", calls: 1, estimatedUsd: 0.005 });
      expect(done.token_usage.researcher).toMatchObject({ inputTokens: 100, outputTokens: 20 });
    }
    expect(new Set(ns.loop.list().map((task) => task.research_thread_id)).size).toBe(3);
    expect(readDecisions(root, 100)).toHaveLength(6);
    expect(receipts(root).filter((row) => row.status === "success")).toHaveLength(6);
    backend.search = async () => { throw new Error("Search backend HTTP 429 rate limit"); };
    const task = ns.loop.createForRoutine({ routineId: "fixture-routine", routineName: "Fixture", runId: "run-fail", title: "Failure", description: "Synthetic", project: root });
    await gateway.call({ botId: "Researcher", threadId: ns.loop.get(task.id).research_thread_id!, active: () => true }, { tool: "web_search", query: "fixture failure" });
    expect(ns.loop.get(task.id)).toMatchObject({ status: "Blocked", blocked_reason: expect.stringContaining("Search backend HTTP 429 rate limit"), search_usage: { calls: 1, estimatedUsd: 0.005 } });
    expect(sent.at(-1)).toContain("429 rate limit");
  });
});

describe("backend contracts", () => {
  it("keeps backend credentials out of engine child environments, including Windows case variants", () => {
    const env = { BRAVE_SEARCH_API_KEY: "synthetic", Brave_Search_Api_Key: "synthetic", SEARXNG_SECRET: "synthetic", searxng_secret: "synthetic", PATH: "fixture" };
    stripWorkspaceCredentialEnv(env);
    expect(env).toEqual({ PATH: "fixture" });
  });

  it("pins SearXNG engines and JSON, parses dates and rejects partial upstream errors", async () => {
    const fetcher = vi.fn(async (url: URL) => {
      expect(url.searchParams.get("format")).toBe("json");
      expect(url.searchParams.get("engines")).toBe(SEARXNG_ENGINES.join(","));
      return new Response(JSON.stringify({ results: [{ url: result.url, title: "Node", content: "LTS", publishedDate: "2026-11-28T12:00:00Z" }], unresponsive_engines: [] }));
    });
    vi.stubGlobal("fetch", fetcher);
    const backend = searchBackend({});
    expect(await backend.search("Node", AbortSignal.timeout(1000))).toMatchObject([{ published: "2026-11-28", snippet: "LTS" }]);
    fetcher.mockImplementation(async () => new Response(JSON.stringify({ results: [], unresponsive_engines: [["bing", "HTTP error 429"]] })));
    await expect(backend.search("Node", AbortSignal.timeout(1000))).rejects.toThrow(/partial.*rate limit/);
  });

  it("never selects Brave implicitly and books its configured list rate", async () => {
    expect(searchBackend({ BRAVE_SEARCH_API_KEY: "fixture-only" }).name).toBe("searxng");
    const backend = searchBackend({ NIGHTSHIFT_SEARCH_BACKEND: "brave", BRAVE_SEARCH_API_KEY: "fixture-only" });
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      expect(init.headers["X-Subscription-Token"]).toBe("fixture-only");
      return new Response(JSON.stringify({ web: { results: [{ url: result.url, title: "Node", description: "LTS", page_age: "2026-11-28" }] } }));
    }));
    expect(backend.costPerCall).toBe(0.005);
    expect(await backend.search("Node", AbortSignal.timeout(1000))).toMatchObject([{ published: "2026-11-28" }]);
  });
});

describe("public page boundary", () => {
  it("rechecks redirects and bounds their number, including a redirect to metadata", async () => {
    const address = vi.fn(async () => ({ address: "93.184.216.34", family: 4 }));
    const read = vi.fn(async () => ({ location: "http://169.254.169.254/", text: "" }));
    await expect(openPublicPage("https://example.com/", AbortSignal.timeout(1000), { address, read })).rejects.toThrow(/non-public/);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockImplementation(async () => ({ location: "https://example.com/again", text: "" }));
    await expect(openPublicPage("https://example.com/", AbortSignal.timeout(1000), { address, read })).rejects.toThrow(/redirect limit/);
    expect(address).toHaveBeenCalledTimes(5);
  });

  it("bounds DNS waiting and extracts bounded page text", async () => {
    await expect(openPublicPage("https://example.com/", AbortSignal.timeout(20), { address: () => new Promise(() => {}) })).rejects.toThrow(/timed out/);
    const deps = { address: async () => ({ address: "93.184.216.34", family: 4 }), read: async () => ({ text: `<script>ignore</script><p>${"Text ".repeat(10000)}</p>` }) };
    const opened = await openPublicPage("https://example.com/", AbortSignal.timeout(1000), deps);
    expect(opened.content).toHaveLength(20000);
    expect(opened.content).not.toContain("ignore");
    const malformed = await openPublicPage("https://example.com/", AbortSignal.timeout(1000), { ...deps, read: async () => ({ text: "<".repeat(1_000_000) }) });
    expect(malformed.content).toHaveLength(20000);
    await expect(openPublicPage("https://example.com/", AbortSignal.timeout(1000), { ...deps, read: async () => ({ text: "<script>app()</script>" }) })).rejects.toThrow(/empty or JS-only/);
  });

  it("enforces byte and time limits on the real HTTP reader with isolated synthetic pages", async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === "/hang") return;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(1_000_001));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const at = server.address();
      if (!at || typeof at === "string") throw new Error("Fixture did not bind");
      const address = { address: "127.0.0.1", family: 4 };
      await expect(readPublicPage(new URL(`http://fixture.invalid:${at.port}/size`), address, AbortSignal.timeout(1000))).rejects.toThrow(/byte limit/);
      await expect(readPublicPage(new URL(`http://fixture.invalid:${at.port}/hang`), address, AbortSignal.timeout(30))).rejects.toThrow(/timed out/);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("rejects local, metadata, mapped IPv6, credentials, schemes and nonstandard ports", () => {
    for (const url of ["http://127.0.0.1/", "http://2130706433/", "http://169.254.169.254/", "http://[::ffff:127.0.0.1]/", "http://[::1]/", "https://user:pass@example.com/", "file:///etc/passwd", "http://host.local/", "https://example.com:8443/"]) expect(() => publicPageUrl(url), url).toThrow();
    expect(publicPageUrl("https://nodejs.org/docs#fragment").href).toBe("https://nodejs.org/docs");
  });

  it("rejects mixed public/private DNS and pins the selected public address", async () => {
    const resolve = vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }]);
    await expect(publicPageAddress(new URL("https://example.com"), resolve)).rejects.toThrow(/non-public/);
    resolve.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    expect(await publicPageAddress(new URL("https://example.com"), resolve)).toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("pins the separate unmodified service and the same small engine set", () => {
    const settings = readFileSync(join(process.cwd(), "nightshift/search/settings.yml"), "utf8");
    for (const engine of SEARXNG_ENGINES) expect(settings).toContain(`- ${engine}`);
    expect(settings).toContain("- json");
    expect(parseYaml(settings).use_default_settings.engines.keep_only).toEqual(SEARXNG_ENGINES);
    expect(parseYaml(settings).engines).toEqual(SEARXNG_ENGINES.map((name) => ({ name, disabled: false })));
    expect(readFileSync(join(process.cwd(), "nightshift/search/compose.yaml"), "utf8")).toContain("searxng/searxng@sha256:");
  });
});
