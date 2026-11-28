// Security invariant: a bot at Ask never starts one of its engine's own subagents. Claude Code runs its Agent tool
// (named Task before 2.1) without calling the permission prompt tool (Claude Code 2.1.325), so its start would raise no
// card and write no decision row. Codex CLI's multi_agent tools are on by default (codex-cli 0.168.0) and are not known to ask
// either. At Ask the engine is launched without them; a call that names one anyway is refused by the engine and
// recorded here.
import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { DecisionRow } from "./decision-log.ts";

/** Claude Code's subagent tool, under its current and its earlier name. */
export const CLAUDE_SUBAGENT_TOOLS = ["Agent", "Task"] as const;

/** Codex CLI features that give the model its spawn_agent tools; an older Codex ignores unknown names. */
export const CODEX_SUBAGENT_FEATURES = ["multi_agent", "multi_agent_v2"] as const;

/** Every engine tool name that starts a subagent, as a team file or a stream event may spell it. Open risk: the Grok
 * CLI's spawn_subagent is listed, but whether a Grok turn is launched without it is not verified here. */
export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([...CLAUDE_SUBAGENT_TOOLS, "spawn_agent", "spawn_subagent"]);

export function isSubagentTool(name: string): boolean {
  return SUBAGENT_TOOL_NAMES.has(name.trim());
}

export function refusesSubagents(mode: ApprovalMode | undefined): boolean {
  return mode === "ask";
}

/** `--disallowedTools` entries for a Claude turn: the subagent tools at Ask, unless the turn's own tool list leaves them out already. */
export function claudeRefusedSubagents(mode: ApprovalMode | undefined, listed: readonly string[] | undefined): string[] {
  if (!refusesSubagents(mode)) return [];
  return listed === undefined ? [...CLAUDE_SUBAGENT_TOOLS] : CLAUDE_SUBAGENT_TOOLS.filter((name) => listed.includes(name));
}

export function codexRefusedSubagentArgs(mode: ApprovalMode | undefined): string[] {
  return refusesSubagents(mode) ? CODEX_SUBAGENT_FEATURES.flatMap((feature) => ["-c", `features.${feature}=false`]) : [];
}

/** The decision row for a subagent call a bot at Ask made anyway; null for any other call or level. */
export function subagentRefusalRow(input: { threadId: string; botId: string; botName: string; tool: string; mode: ApprovalMode; requestId?: string }): Omit<DecisionRow, "at"> | null {
  if (!isSubagentTool(input.tool) || !refusesSubagents(input.mode)) return null;
  return {
    threadId: input.threadId,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    botId: input.botId,
    botName: input.botName,
    tool: input.tool,
    summary: `${input.tool}: a subagent is never started at Ask; open pages and run steps in this conversation`,
    decision: "auto-denied",
    source: "subagent-refused",
    rule: input.tool,
  };
}

/** Security invariant: at Ask every native search and page open goes through the permission prompt tool. Claude Code (2.1.325) fetches
 * from its own list of preapproved documentation hosts (nodejs.org, docs.python.org, code.claude.com, …) without calling
 * it, so those opens raised no card and wrote no decision row; an `ask` rule overrides that list. */
export const CLAUDE_ASK_AT_ASK = ["WebFetch", "WebSearch"] as const;

export function claudeAskRules(mode: ApprovalMode | undefined): string[] {
  return mode === "ask" ? [...CLAUDE_ASK_AT_ASK] : [];
}
