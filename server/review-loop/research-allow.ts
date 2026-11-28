// Security invariant: the Researcher's one allow-list. Its live search (web_search), its page opens (web_open) and its
// writes of files under docs/research/ in the worktree of the research task it is working on are answered without a
// card; every other call, and every call of every other bot, still asks the person. A write passes only when each path,
// with every link followed, stays inside that folder and names a plain file there.
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { WRITE_TOOL_NAMES } from "../own-file-reads.ts";

/** What the team file may list under `allowWithoutCard`, and only for the Researcher. The two live-search allowances
 * name no engine: each engine's own tool names map onto them (LIVE_SEARCH_TOOL_NAMES). */
export const RESEARCH_ALLOWANCES = ["web_search", "web_open", "docs/research/"] as const;
export type ResearchAllowance = typeof RESEARCH_ALLOWANCES[number];

/** Names a team file may still use for the two live-search allowances. */
export const RESEARCH_ALLOWANCE_ALIASES: Readonly<Record<string, ResearchAllowance>> = { WebSearch: "web_search", WebFetch: "web_open" };

export type LiveSearchTool = "web_search" | "web_open";

/** The engines' own tool names for live search and for opening a page. Claude Code names them WebSearch and WebFetch;
 * Codex CLI names its search web_search. Open risk: the Grok CLI's names are not verified here (no Grok engine is
 * signed in); if they differ, add them to these lists when the Researcher is swapped to Grok. An MCP tool is always
 * named mcp__server__tool, so none of these names can be a server's tool. */
export const LIVE_SEARCH_TOOL_NAMES: Readonly<Record<LiveSearchTool, readonly string[]>> = {
  web_search: ["WebSearch", "web_search"],
  web_open: ["WebFetch", "web_fetch", "web_open"],
};

export function liveSearchTool(tool: string): LiveSearchTool | null {
  for (const live of ["web_search", "web_open"] as const) if (LIVE_SEARCH_TOOL_NAMES[live].includes(tool)) return live;
  return null;
}

/** The bot's "Always allow" entry for each allowance. No other code reads these keys, so on any other bot they allow
 * nothing. The stored keys keep their first names, so a workspace applied before the live-search names still matches. */
export const RESEARCH_ALLOW_KEYS: Record<ResearchAllowance, string> = {
  web_search: "nightshift-research:WebSearch",
  web_open: "nightshift-research:WebFetch",
  "docs/research/": "nightshift-research:write:docs/research/",
};

export const RESEARCH_DIR = ["docs", "research"] as const;

const WRITE_TOOLS: ReadonlySet<string> = new Set([...WRITE_TOOL_NAMES, "edit"]);

/** One plain name: no `..`, no Windows stream (`file.md:x`), no device or hidden trick. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isResearchAllowKey(key: string): boolean {
  return Object.values(RESEARCH_ALLOW_KEYS).includes(key);
}

export function allowancesIn(keys: readonly string[] | undefined): ResearchAllowance[] {
  return RESEARCH_ALLOWANCES.filter((allowance) => keys?.includes(RESEARCH_ALLOW_KEYS[allowance]));
}

const inside = (path: string, root: string) => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

function real(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

/** Whether a write to `path` lands on a plain file under `<worktree>/docs/research/`, links followed. */
export function writesUnderResearch(path: string, worktree: string): boolean {
  if (!isAbsolute(path) || !isAbsolute(worktree)) return false;
  const tree = real(worktree);
  const dir = tree ? real(join(tree, ...RESEARCH_DIR)) : null;
  if (!tree || !dir || !inside(dir, tree) || relative(join(tree, ...RESEARCH_DIR), dir) !== "") return false;
  const target = resolve(path);
  const lexicalRoot = [resolve(worktree, ...RESEARCH_DIR), dir].find((root) => inside(target, root));
  if (!lexicalRoot) return false;
  const names = relative(lexicalRoot, target).split(sep);
  if (!names.every((name) => PLAIN_NAME.test(name))) return false;
  let existing = lexicalRoot;
  for (const name of names) {
    const next = join(existing, name);
    let stat;
    try { stat = lstatSync(next); } catch { break; }
    if (stat.isSymbolicLink()) return false;
    existing = next;
  }
  const settled = real(existing);
  if (!settled || (settled !== dir && !inside(settled, dir))) return false;
  if (existing === join(lexicalRoot, ...names)) {
    const stat = lstatSync(existing);
    if (!stat.isFile() || stat.nlink > 1) return false;
  }
  return true;
}

export type ResearchGrant = "web-search" | "web-open" | "research-write";

/** The allowance that answers this ask, or null when a person must. `granted` is the bot's own "Always allow" list;
 * `worktree` the worktree of the research task the bot is working on now, or null when it is on none. */
export function researchGrant(ask: { tool: string; writes?: readonly string[] }, granted: readonly string[], worktree: string | null): ResearchGrant | null {
  const allowed = allowancesIn(granted);
  const live = liveSearchTool(ask.tool);
  if (live) return allowed.includes(live) ? (live === "web_search" ? "web-search" : "web-open") : null;
  if (!WRITE_TOOLS.has(ask.tool) || !allowed.includes("docs/research/") || !worktree || !ask.writes?.length) return null;
  return ask.writes.every((path) => writesUnderResearch(path, worktree)) ? "research-write" : null;
}
