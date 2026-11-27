import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { autoVerdict } from "../auto-approve.ts";
import { botPatch } from "../headless/team-apply.ts";
import { loadTeamFile } from "../headless/team-file.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createNightShift, type LoopStore } from "./host.ts";
import { RESEARCH_ALLOW_KEYS, liveSearchTool, researchGrant } from "./research-allow.ts";
import { SOURCE_LINE_EXAMPLE, packetSources, rankSources, rerankNote, validateResearchPacket } from "./research-packet.ts";

const ALL_KEYS = Object.values(RESEARCH_ALLOW_KEYS);

const packet = (sources: string, claims = "- Spec v2 shipped [1].") => [
  "# Agent tooling scan", "", "## Short answer", claims, "", "## What changed", claims, "", "## Sources", sources, "",
  "## Uncertain / UNVERIFIED", "- Pricing for v3: UNVERIFIED", "", "## What the Developer should use", claims, "",
  "## What the Developer should NOT use", "- None.", "",
].join("\n");

const OPENED = "- [1] Release notes — https://docs.anthropic.com/en/release-notes | accessed 2026-11-27 | opened | published 2026-11-25 | rank 1: official release notes, 2 days old";
const BLOG = "- [2] A blog — https://someblog.example/post | accessed 2026-11-27 | opened | published 2024-01-02 | rank 3: third-party, old";
const SNIPPET = "- [3] Forum — https://forum.example/t/1 | accessed 2026-11-27 | NOT OPENED (timed out) | published unknown | rank 4: snippet only";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "nightshift-search-")); });
afterEach(() => removeTempDir(root));

describe("one live-search entry point for any engine", () => {
  it("maps each engine's search and open tools onto web_search and web_open", () => {
    expect(liveSearchTool("WebSearch")).toBe("web_search");
    expect(liveSearchTool("web_search")).toBe("web_search");
    expect(liveSearchTool("WebFetch")).toBe("web_open");
    expect(liveSearchTool("web_fetch")).toBe("web_open");
    expect(liveSearchTool("web_open")).toBe("web_open");
    for (const tool of ["mcp__x__web_search", "Bash", "Read", "websearch", "WebSearchX"]) expect(liveSearchTool(tool)).toBeNull();
  });

  it("answers the Researcher's live search and page opens without a card, whatever the engine names them", () => {
    for (const tool of ["WebSearch", "web_search"]) expect(researchGrant({ tool }, ALL_KEYS, null)).toBe("web-search");
    for (const tool of ["WebFetch", "web_fetch", "web_open"]) expect(researchGrant({ tool }, ALL_KEYS, null)).toBe("web-open");
    expect(researchGrant({ tool: "web_open" }, [RESEARCH_ALLOW_KEYS.web_search], null)).toBeNull();
    expect(autoVerdict("ask", "web_fetch", { researchAllowed: "web-open" })).toMatchObject({ source: "research-allowlist" });
  });

  it("is rejected on every other bot and outside the Researcher's work chat", () => {
    const bots = ["Researcher", "Builder", "Reviewer", "Keeper", "NightShift"].map((name) => ({ id: `id-${name}`, name, color: "blue" as never, threadId: `t-${name}`, alwaysAllow: ALL_KEYS }));
    const store: LoopStore = { bots, bot: (id) => bots.find((one) => one.id === id), group: () => undefined, appendMessage: (_t, m) => ({ ...m, id: "m", at: 0 }) as never };
    const ns = createNightShift({ dataDir: join(root, "data"), store, cwdOf: () => root, audit: () => undefined, decide: () => undefined, send: async () => undefined });
    for (const tool of ["WebSearch", "web_search", "WebFetch", "web_fetch", "web_open"]) {
      expect(ns.researchGrant("id-Researcher", "t-Researcher", { tool }), tool).not.toBeNull();
      expect(ns.researchGrant("id-Researcher", "t-elsewhere", { tool }), tool).toBeNull();
      for (const other of ["Builder", "Reviewer", "Keeper", "NightShift"]) expect(ns.researchGrant(`id-${other}`, `t-${other}`, { tool }), `${other} ${tool}`).toBeNull();
    }
    const wiki = join(root, "docs", "wiki", "x.md");
    mkdirSync(join(root, "docs", "wiki"), { recursive: true });
    expect(ns.researchGrant("id-Researcher", "t-Researcher", { tool: "Write", writes: [wiki] })).toBeNull();
  });

  it("reads web_search and web_open in the team file, the old names too, only on the Researcher", () => {
    const file = (bots: string) => { const path = join(root, "team.yaml"); writeFileSync(path, `version: 1\nbots:\n${bots}`); return path; };
    expect(loadTeamFile(file("  - name: Researcher\n    allowWithoutCard: [web_search, web_open, docs/research/]\n")).bots[0]!.allowWithoutCard).toEqual(["web_search", "web_open", "docs/research/"]);
    expect(loadTeamFile(file("  - name: Researcher\n    allowWithoutCard: [WebSearch, WebFetch]\n")).bots[0]!.allowWithoutCard).toEqual(["web_search", "web_open"]);
    for (const bot of ["Builder", "Reviewer", "Keeper", "NightShift"]) {
      expect(() => loadTeamFile(file(`  - name: ${bot}\n    allowWithoutCard: [web_search]\n`)), bot).toThrow(/only the Researcher/);
    }
    expect(() => loadTeamFile(file("  - name: Researcher\n    allowWithoutCard: [web_browse]\n"))).toThrow(/must be one of web_search, web_open, docs\/research\//);
  });

  it("keeps a workspace applied with the first names unchanged", () => {
    const desired = loadTeamFile(join(process.cwd(), "nightshift", "team.yaml")).bots.find((bot) => bot.name === "Researcher")!;
    expect(desired.allowWithoutCard).toEqual(["web_search", "web_open", "docs/research/"]);
    const applied = ["nightshift-research:WebSearch", "nightshift-research:WebFetch", "nightshift-research:write:docs/research/"];
    expect(botPatch({ ...desired, skills: [] }, { name: "Researcher", alwaysAllow: applied }, undefined).changes.filter((line) => line.includes("allowed without a card"))).toEqual([]);
  });
});

describe("the research packet", () => {
  it("passes when every claim cites an opened source and every source line is complete", () => {
    const check = validateResearchPacket(packet([OPENED, BLOG, SNIPPET].join("\n")));
    expect(check.problems).toEqual([]);
    expect(check.sources.map((one) => [one.n, one.url, one.accessed, one.opened, one.published])).toEqual([
      [1, "https://docs.anthropic.com/en/release-notes", "2026-11-27", true, "2026-11-25"],
      [2, "https://someblog.example/post", "2026-11-27", true, "2024-01-02"],
      [3, "https://forum.example/t/1", "2026-11-27", false, "unknown"],
    ]);
    expect(validateResearchPacket(packet(SOURCE_LINE_EXAMPLE)).ok).toBe(true);
  });

  it("refuses a source line without its URL, access date, opened mark, publish date or rank reason", () => {
    const problems = validateResearchPacket(packet("- [1] Release notes — docs.anthropic.com | opened")).problems.join("\n");
    expect(problems).toMatch(/source \[1\] lacks a URL, accessed YYYY-MM-DD, published YYYY-MM-DD \(or published unknown\), rank N: reason/);
    expect(validateResearchPacket(packet(OPENED.replace(" | opened", ""))).problems.join("\n")).toMatch(/lacks opened or NOT OPENED/);
    expect(validateResearchPacket(packet(OPENED.replace(/ \| rank 1: .*$/, ""))).problems.join("\n")).toMatch(/lacks rank N: reason/);
    expect(validateResearchPacket(packet(`${OPENED}\n${SNIPPET.replace(/ \| rank 4: .*$/, " | rank n/a")}`)).ok).toBe(true);
  });

  it("refuses a claim with no source, a claim citing an unlisted source, and a claim resting only on a page that was not opened", () => {
    expect(validateResearchPacket(packet(OPENED, "- Spec v2 shipped.")).problems.join("\n")).toMatch(/cites no source: add \[n\], or mark it UNVERIFIED/);
    expect(validateResearchPacket(packet(OPENED, "- Spec v2 shipped [9].")).problems.join("\n")).toMatch(/cites \[9\], which the Sources section does not list/);
    expect(validateResearchPacket(packet([OPENED, SNIPPET].join("\n"), "- v3 is out [3].")).problems.join("\n")).toMatch(/cites only pages that were not opened/);
    expect(validateResearchPacket(packet([OPENED, SNIPPET].join("\n"), "- v3 is out [3] (UNVERIFIED).")).ok).toBe(true);
    expect(validateResearchPacket(packet(SNIPPET, "- x (UNVERIFIED)")).problems).toContain("no source was opened: open at least one page (web_open) before writing the packet");
  });

  it("reads a claim across its continuation lines, and refuses a packet with a section missing", () => {
    expect(validateResearchPacket(packet(OPENED, "- Spec v2 shipped with\n  a new limit [1].")).ok).toBe(true);
    expect(validateResearchPacket(packet(OPENED).replace("## What changed", "## Other")).problems).toContain("missing section: What changed");
    expect(validateResearchPacket("no sources").ok).toBe(false);
  });

  it("reranks opened pages first, then by authority, then freshness, and says why", () => {
    const ranked = rankSources(packetSources(packet([SNIPPET, BLOG, OPENED, "- [4] Repo — https://github.com/openai/codex/releases | accessed 2026-11-27 | opened | published 2026-10-01 | rank 2: release notes"].join("\n"))));
    expect(ranked.map((one) => one.source.n)).toEqual([1, 4, 2, 3]);
    expect(ranked[0]!.reason).toBe("official (docs.anthropic.com); 2 days old; opened");
    expect(ranked[1]!.reason).toBe("release notes (github.com); 57 days old; opened");
    expect(ranked[2]!.reason).toBe("other site (someblog.example); over a year old; opened");
    expect(ranked[3]!.reason).toBe("other site (forum.example); publish date unknown; not opened (snippet only)");
    const note = rerankNote(packet([BLOG, OPENED].join("\n")));
    expect(note).toContain("1. [1] https://docs.anthropic.com/en/release-notes: official (docs.anthropic.com); 2 days old; opened. Researcher's reason: official release notes, 2 days old");
  });

  it("dates an undated page by the last-updated date in its line, and ranks an old official page below undated ones", () => {
    const line = (n: number, url: string, published: string) => `- [${n}] Page — ${url} | accessed 2026-11-27 | opened | published ${published} | rank ${n}: official`;
    const ranked = rankSources(packetSources(packet([
      line(1, "https://nodejs.org/blog/announcements/v20-release-announce", "unknown (Last Updated 2023-04-18)"),
      line(2, "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json", "unknown"),
      line(3, "https://nodejs.org/blog/announcements/evolving-the-nodejs-release-schedule", "unknown (Last Updated 2026-11-10)"),
    ].join("\n"))));
    expect(ranked.map((one) => one.source.n)).toEqual([3, 2, 1]);
    expect(ranked[0]!.reason).toBe("official (nodejs.org); 17 days old (no publish date; updated 2026-11-10); opened");
    expect(ranked[1]!.reason).toBe("release notes (raw.githubusercontent.com); publish date unknown; opened");
    expect(ranked[2]!.reason).toBe("official (nodejs.org); over a year old (no publish date; updated 2023-04-18); opened");
  });
});
