import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { autoVerdict } from "../auto-approve.ts";
import { appendDecision, flushDecisionLog, readDecisions } from "../decision-log.ts";
import { loadTeamFile } from "../headless/team-file.ts";
import { CLAUDE_SUBAGENT_TOOLS, claudeRefusedSubagents, codexRefusedSubagentArgs, isSubagentTool, SUBAGENT_TOOL_NAMES, subagentRefusalRow } from "../subagent-tools.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createNightShift, type LoopStore } from "./host.ts";
import { RESEARCH_ALLOW_KEYS, allowancesIn, researchGrant } from "./research-allow.ts";

const TEAM = fileURLToPath(new URL("../../nightshift/team.yaml", import.meta.url));
const ALL_KEYS = Object.values(RESEARCH_ALLOW_KEYS);
const SUBAGENTS = [...SUBAGENT_TOOL_NAMES];

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "nightshift-subagent-")); });
afterEach(() => removeTempDir(root));

describe("no bot starts a subagent without a card", () => {
  it("fails if any bot of the starter team allow-lists a subagent tool, or runs where subagents are not refused", () => {
    const team = loadTeamFile(TEAM);
    expect(team.bots.length).toBeGreaterThan(0);
    for (const bot of team.bots) {
      expect((bot.allowWithoutCard ?? []).filter((name) => isSubagentTool(name)), bot.name).toEqual([]);
      expect([...(bot.tools?.allow ?? [])].filter((entry) => SUBAGENTS.some((name) => entry.endsWith(`:${name}`))), bot.name).toEqual([]);
      expect(bot.approval, bot.name).toBe("ask");
      expect(claudeRefusedSubagents(bot.approval, undefined), bot.name).toEqual([...CLAUDE_SUBAGENT_TOOLS]);
      expect(codexRefusedSubagentArgs(bot.approval), bot.name).toEqual(["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false"]);
    }
  });

  it("answers no subagent tool from the Researcher's allowances, on any bot, and so it is carded like any other call", () => {
    const bots = ["Researcher", "Builder", "Reviewer", "Keeper", "NightShift"].map((name) => ({ id: `id-${name}`, name, color: "blue" as never, threadId: `t-${name}`, alwaysAllow: ALL_KEYS }));
    const store: LoopStore = { bots, bot: (id) => bots.find((one) => one.id === id), group: () => undefined, appendMessage: (_t, m) => ({ ...m, id: "m", at: 0 }) as never };
    const ns = createNightShift({ dataDir: join(root, "data"), store, cwdOf: () => root, audit: () => undefined, decide: () => undefined, send: async () => undefined });
    for (const tool of SUBAGENTS) {
      expect(researchGrant({ tool }, ALL_KEYS, root), tool).toBeNull();
      for (const bot of bots) expect(ns.researchGrant(bot.id, bot.threadId, { tool }), `${bot.name} ${tool}`).toBeNull();
      expect(autoVerdict("ask", tool, { researchAllowed: null }).approve, tool).toBeNull();
    }
    expect(allowancesIn(ALL_KEYS)).not.toContain("Agent");
  });

  it("refuses a subagent tool under allowWithoutCard in the team file, on the Researcher too", () => {
    const file = join(root, "team.yaml");
    for (const tool of SUBAGENTS) {
      writeFileSync(file, `version: 1\nbots:\n  - name: Researcher\n    allowWithoutCard: [web_search, ${tool}]\n`);
      expect(() => loadTeamFile(file), tool).toThrow(/a subagent tool is never allowed without a card/);
    }
  });

  it("logs the Researcher's subagent attempt as refused, and leaves other levels and other tools to their own rows", async () => {
    const data = join(root, "data");
    const attempt = { threadId: "t-research", requestId: "toolu_1", botId: "id-Researcher", botName: "Researcher", tool: "Agent" };
    const row = subagentRefusalRow({ ...attempt, mode: "ask" });
    expect(row).toMatchObject({ ...attempt, decision: "auto-denied", source: "subagent-refused", rule: "Agent" });
    appendDecision(data, row!);
    await flushDecisionLog(data);
    expect(readDecisions(data, 10)).toEqual([expect.objectContaining({ botName: "Researcher", tool: "Agent", decision: "auto-denied", source: "subagent-refused" })]);
    expect(subagentRefusalRow({ ...attempt, tool: "Task", mode: "ask" })).toMatchObject({ decision: "auto-denied" });
    expect(subagentRefusalRow({ ...attempt, mode: "full" })).toBeNull();
    expect(subagentRefusalRow({ ...attempt, tool: "WebFetch", mode: "ask" })).toBeNull();
    expect(claudeRefusedSubagents("ask", ["Read", "WebSearch"])).toEqual([]);
    expect(claudeRefusedSubagents("full", undefined)).toEqual([]);
  });

  it("tells the Researcher to open every page itself, never through a subagent", () => {
    expect(readFileSync(fileURLToPath(new URL("../../nightshift/souls/researcher.md", import.meta.url)), "utf8")).toMatch(/Never use a subagent \(the Agent or Task tool/);
    expect(readFileSync(fileURLToPath(new URL("./loop.ts", import.meta.url)), "utf8")).toMatch(/Never use a subagent \(the Agent or Task tool\)/);
  });
});
