import { z } from "zod";

export const SEARXNG_ENGINES = ["brave", "duckduckgo", "bing"] as const;
const resultSchema = z.object({ url: z.string().url(), title: z.string(), content: z.string().optional(), description: z.string().optional(), publishedDate: z.string().nullish(), page_age: z.string().optional(), updatedDate: z.string().nullish(), last_updated: z.string().nullish() });
export type SearchResult = { url: string; title: string; snippet: string; published: string | null; updated: string | null };
export interface SearchBackend {
  name: "searxng" | "brave";
  costPerCall: number;
  unavailable(): string | null;
  search(query: string, signal: AbortSignal): Promise<SearchResult[]>;
}

async function boundedJson(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { headers, signal, redirect: "error" });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Search backend HTTP ${response.status}${response.status === 429 ? " rate limit" : ""}`); }
  if (!response.body) throw new Error("Search backend returned no body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.length;
      if (bytes > 1_000_000) throw new Error("Search backend response exceeds byte limit");
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel(); }
}

export function searchBackend(env: NodeJS.ProcessEnv = process.env): SearchBackend {
  const selected = env.NIGHTSHIFT_SEARCH_BACKEND ?? "searxng";
  const key = env.BRAVE_SEARCH_API_KEY?.trim();
  const endpoint = env.NIGHTSHIFT_SEARXNG_URL ?? "http://127.0.0.1:8888";
  let configurationError: string | null = null;
  try {
    const url = new URL(selected === "brave" ? "http://127.0.0.1" : endpoint);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error();
  } catch { configurationError = "SearXNG URL must be a loopback http://127.0.0.1:PORT origin"; }
  if (selected !== "searxng" && selected !== "brave") configurationError = "Unknown NightShift search backend";
  return {
    name: selected === "brave" ? "brave" : "searxng",
    costPerCall: selected === "brave" ? 0.005 : 0,
    unavailable: () => configurationError ?? (selected === "brave" && !key ? "Brave search key missing: set BRAVE_SEARCH_API_KEY in the server environment" : null),
    async search(query, signal) {
      const unavailable = this.unavailable();
      if (unavailable) throw new Error(unavailable);
      const url = new URL(selected === "brave" ? "https://api.search.brave.com/res/v1/web/search" : `${endpoint.replace(/\/$/, "")}/search`);
      url.searchParams.set("q", query);
      const headers: Record<string, string> = { Accept: "application/json" };
      if (selected === "brave") { headers["X-Subscription-Token"] = key!; url.searchParams.set("count", "10"); }
      else { url.searchParams.set("format", "json"); url.searchParams.set("engines", SEARXNG_ENGINES.join(",")); }
      let raw: unknown;
      try { raw = await boundedJson(url, headers, signal); }
      catch (error) { if (error instanceof Error && error.message.startsWith("Search backend ")) throw error; throw new Error("Search backend unreachable, timed out, or returned invalid JSON"); }
      let results;
      if (selected === "brave") {
        const parsed = z.object({ web: z.object({ results: z.array(resultSchema) }) }).safeParse(raw);
        if (!parsed.success) throw new Error("Brave search response schema invalid");
        results = parsed.data.web.results;
      } else {
        const parsed = z.object({ results: z.array(resultSchema), unresponsive_engines: z.array(z.tuple([z.string(), z.string()])) }).safeParse(raw);
        if (!parsed.success) throw new Error("SearXNG response schema invalid: enable JSON output");
        if (parsed.data.unresponsive_engines.length) {
          const failures = parsed.data.unresponsive_engines.map(([engine, reason]) => `${SEARXNG_ENGINES.find((one) => one === engine) ?? "upstream"}: ${/429|rate|too many/i.test(reason) ? "rate limit" : /timeout/i.test(reason) ? "timeout" : "engine error"}`);
          throw new Error(`SearXNG partial search: ${failures.join("; ")}`);
        }
        results = parsed.data.results;
      }
      if (!results.length) throw new Error("Search backend returned no results");
      return results.slice(0, 10).map((one) => ({ url: one.url, title: one.title.slice(0, 500), snippet: (one.content ?? one.description ?? "").slice(0, 4000), published: (one.publishedDate ?? one.page_age)?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null, updated: (one.updatedDate ?? one.last_updated)?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null }));
    },
  };
}
