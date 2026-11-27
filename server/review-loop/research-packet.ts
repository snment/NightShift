/** A research packet: claims in its answer sections, each citing numbered sources, and one line per source saying where
 * it is, when it was read, whether the page was opened, when it was published and why it ranks where it does. */

export const PACKET_SECTIONS = [
  { key: "short", label: "Short answer", heading: /^short\s+answer\b/i, claims: true },
  { key: "changed", label: "What changed", heading: /^what\s+changed\b/i, claims: true },
  { key: "sources", label: "Sources", heading: /^sources\b/i, claims: false },
  { key: "unverified", label: "Uncertain / UNVERIFIED", heading: /^(uncertain|unverified)\b/i, claims: false },
  { key: "avoid", label: "What the Developer should NOT use", heading: /^what\s+the\s+developer\s+should\s+not\s+use\b/i, claims: true },
  { key: "use", label: "What the Developer should use", heading: /^what\s+the\s+developer\s+should\s+use\b/i, claims: true },
] as const;

type SectionKey = typeof PACKET_SECTIONS[number]["key"];

/** The line format the Researcher writes for each source; the prompt and researcher.md show it as is. */
export const SOURCE_LINE_EXAMPLE = "- [1] Title — https://example.com/page | accessed 2026-11-27 | opened | published 2026-11-20 | rank 1: official release notes, 7 days old";

export interface PacketSource {
  n: number;
  url: string | null;
  accessed: string | null;
  /** false: the page could not be opened, so the source is a search snippet only. */
  opened: boolean | null;
  /** YYYY-MM-DD, "unknown", or null when the line does not say. */
  published: string | null;
  /** With no publish date: the page's own last-updated or newest-entry date, when the line gives one. */
  updated?: string | null;
  rank: string | null;
}

export interface PacketCheck {
  ok: boolean;
  problems: string[];
  sources: PacketSource[];
}

const DATE = /\d{4}-\d{2}-\d{2}/;
const SOURCE = /^\s*(?:[-*]\s*)?\[(\d{1,3})\]\s*(.*)$/;
const CITE = /\[(\d{1,3})\]/g;
const NOTHING = /^\s*(?:[-*]\s*)?(?:none|nothing|n\/a)\b/i;

function sections(text: string): Map<SectionKey, string[]> {
  const found = new Map<SectionKey, string[]>();
  let current: SectionKey | null = null;
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      current = PACKET_SECTIONS.find((section) => section.heading.test(heading[1]!.trim()))?.key ?? null;
      if (current && !found.has(current)) found.set(current, []);
      continue;
    }
    if (current) found.get(current)!.push(line);
  }
  return found;
}

/** A section's claims: each bullet with the lines that continue it, or each paragraph. */
function claims(lines: readonly string[]): string[] {
  const out: string[] = [];
  let open: string[] | null = null;
  for (const line of lines) {
    if (!line.trim() || /^\s*(```|~~~)/.test(line)) { open = null; continue; }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line) || !open) {
      open = [line.trim()];
      out.push("");
    } else open.push(line.trim());
    out[out.length - 1] = open.join(" ");
  }
  return out;
}

function sourceOf(n: number, rest: string): PacketSource {
  const url = /https?:\/\/[^\s|<>)\]]+/.exec(rest)?.[0]?.replace(/[.,;:]+$/, "") ?? null;
  const accessed = new RegExp(`accessed\\s+(${DATE.source})`, "i").exec(rest)?.[1] ?? null;
  const opened = /\bnot\s+opened\b|\bcould\s+not\s+(?:be\s+)?open/i.test(rest) ? false : /\bopened\b/i.test(rest) ? true : null;
  const published = new RegExp(`published\\s+(${DATE.source}|unknown)`, "i").exec(rest)?.[1]?.toLowerCase() ?? null;
  const rank = /\brank(?:ed)?(?:\s+\d+)?\s*:\s*([^|]*\S)/i.exec(rest)?.[1]?.trim() ?? null;
  const updated = published === "unknown" ? /published\s+unknown\s*\(([^)|]*)\)/i.exec(rest)?.[1]?.match(DATE)?.[0] ?? null : null;
  return { n, url, accessed, opened, published, updated, rank };
}

export function packetSources(text: string): PacketSource[] {
  const lines = sections(text.replace(/\r\n?/g, "\n")).get("sources") ?? [];
  return lines.flatMap((line) => {
    const found = SOURCE.exec(line);
    return found ? [sourceOf(Number(found[1]), found[2]!)] : [];
  });
}

/** Every claim cites an opened source by number, or says UNVERIFIED; every source gives its URL, access date, whether it
 * was opened, its publish date and its rank reason; at least one page was opened. */
export function validateResearchPacket(text: string): PacketCheck {
  const body = text.replace(/\r\n?/g, "\n");
  const found = sections(body);
  const problems: string[] = [];
  for (const section of PACKET_SECTIONS) {
    if (!found.has(section.key)) problems.push(`missing section: ${section.label}`);
  }
  const sources = packetSources(body);
  const byNumber = new Map<number, PacketSource>();
  for (const source of sources) {
    if (byNumber.has(source.n)) problems.push(`source [${source.n}] is listed twice`);
    byNumber.set(source.n, source);
    const missing = [
      !source.url && "a URL",
      !source.accessed && "accessed YYYY-MM-DD",
      source.opened === null && "opened or NOT OPENED",
      !source.published && "published YYYY-MM-DD (or published unknown)",
      !source.rank && source.opened !== false && "rank N: reason",
    ].filter(Boolean);
    if (missing.length) problems.push(`source [${source.n}] lacks ${missing.join(", ")}`);
  }
  if (found.has("sources") && !sources.length) problems.push(`the Sources section lists no source as ${SOURCE_LINE_EXAMPLE}`);
  if (sources.length && !sources.some((source) => source.opened)) problems.push("no source was opened: open at least one page (web_open) before writing the packet");
  for (const section of PACKET_SECTIONS.filter((one) => one.claims)) {
    for (const claim of claims(found.get(section.key) ?? [])) {
      if (NOTHING.test(claim)) continue;
      const unverified = /\bUNVERIFIED\b/.test(claim);
      const cited = [...claim.matchAll(CITE)].map((match) => Number(match[1]));
      const unknown = cited.filter((n) => !byNumber.has(n));
      const short = claim.length > 60 ? `${claim.slice(0, 60)}…` : claim;
      if (unknown.length) problems.push(`${section.label}: "${short}" cites [${unknown.join("], [")}], which the Sources section does not list`);
      else if (!cited.length && !unverified) problems.push(`${section.label}: "${short}" cites no source: add [n], or mark it UNVERIFIED`);
      else if (cited.length && !unverified && !cited.some((n) => byNumber.get(n)?.opened)) problems.push(`${section.label}: "${short}" cites only pages that were not opened: open one, or mark it UNVERIFIED`);
    }
  }
  return { ok: problems.length === 0, problems, sources };
}

/** Hosts whose pages are the vendor's own docs, release notes or pricing for the engines the team runs on. */
const OFFICIAL_HOSTS = ["anthropic.com", "claude.com", "claude.ai", "openai.com", "chatgpt.com", "x.ai", "google.dev", "nodejs.org", "pnpm.io", "electronjs.org"];
const CODE_HOSTS = ["github.com", "githubusercontent.com", "gitlab.com", "npmjs.com", "pypi.org", "crates.io"];
const OFFICIAL_PATH = /\/(?:releases?|changelog|release-notes|docs?)(?:\/|$|\?|#)/i;

const hostOf = (url: string): string | null => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return null; }
};
const under = (host: string, list: readonly string[]) => list.some((one) => host === one || host.endsWith(`.${one}`));

function authority(url: string | null): { score: number; label: string } {
  const host = url ? hostOf(url) : null;
  if (!host) return { score: 0, label: "no readable URL" };
  if (under(host, OFFICIAL_HOSTS) || /^(?:docs|developers?|platform|api)\./.test(host)) return { score: 3, label: `official (${host})` };
  if (under(host, CODE_HOSTS)) return OFFICIAL_PATH.test(new URL(url!).pathname) ? { score: 3, label: `release notes (${host})` } : { score: 2, label: `code host (${host})` };
  return { score: 1, label: `other site (${host})` };
}

const DAY = 86_400_000;

function freshness(source: PacketSource, today: string): { score: number; label: string; age: number | null } {
  const dated = source.published && source.published !== "unknown" ? source.published : source.updated ?? null;
  if (!dated) return { score: 0, label: "publish date unknown", age: null };
  const age = Math.round((Date.parse(source.accessed ?? today) - Date.parse(dated)) / DAY);
  const of = dated === source.published ? "" : ` (no publish date; updated ${dated})`;
  if (!Number.isFinite(age)) return { score: 0, label: "publish date unreadable", age: null };
  if (age < 0) return { score: 0, label: `dated ${dated}, after the access date`, age: null };
  if (age <= 30) return { score: 2, label: `${age} days old${of}`, age };
  if (age <= 365) return { score: 1, label: `${age} days old${of}`, age };
  return { score: -1, label: `over a year old${of}`, age };
}

export interface RankedSource { source: PacketSource; place: number; reason: string }

/** Opened pages first, then by authority, then freshness, then the newest publish date. */
export function rankSources(sources: readonly PacketSource[], today = new Date().toISOString().slice(0, 10)): RankedSource[] {
  const scored = sources.map((source) => {
    const auth = authority(source.url);
    const fresh = freshness(source, today);
    const score = (source.opened ? 100 : 0) + auth.score * 10 + fresh.score * 3;
    const reason = `${auth.label}; ${fresh.label}; ${source.opened ? "opened" : "not opened (snippet only)"}`;
    return { source, score, age: fresh.age, reason };
  });
  scored.sort((a, b) => b.score - a.score || (a.age ?? Infinity) - (b.age ?? Infinity) || a.source.n - b.source.n);
  return scored.map((one, index) => ({ source: one.source, place: index + 1, reason: one.reason }));
}

/** NightShift's own rerank of a packet's sources, for Keeper beside the packet. */
export function rerankNote(packet: string): string {
  const ranked = rankSources(packetSources(packet.replace(/\r\n?/g, "\n")));
  if (!ranked.length) return "";
  const lines = ranked.map((one) => `${one.place}. [${one.source.n}] ${one.source.url ?? "(no URL)"}: ${one.reason}${one.source.rank ? `. Researcher's reason: ${one.source.rank}` : ""}`);
  return `NightShift's rerank of the packet's sources (opened first, then authority, then freshness):\n${lines.join("\n")}`;
}
