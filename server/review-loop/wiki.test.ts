import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadTeamFile } from "../headless/team-file.ts";
import type { RequestAuth } from "../request-auth.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { localGit } from "./git.ts";
import { createNightShift, type LoopStore } from "./host.ts";
import { SERVICE_APPROVAL_REFUSAL, SERVICE_PERSON_REFUSAL, localApprovalRefusal } from "./human-approval.ts";
import { ReviewLoop, type LoopActor } from "./loop.ts";
import type { WorkTask } from "./model.ts";
import { parseRoutineWiki, routineWikiPrompt } from "./routine-research.ts";
import { createWorkTaskRoutes } from "./routes.ts";
import { WorkTaskStore } from "./store.ts";
import { WIKI_PASS_LIMITS, wikiPassPrompt } from "./wiki-pass.ts";
import { TeamWiki, indexWith, wikiBlocksIn, type WikiAuditEvent } from "./wiki.ts";

const KEEPER: LoopActor = { kind: "bot", id: "id-Keeper" };
const SEED_INDEX = "# NightShift wiki\n\nOne topic per page. Keeper proposes every change as a diff; nothing here is saved until a person approves it.\n\n## Pages\n";
const PAGE = "# Model ids\n\nThe Researcher runs claude-sonnet-5-5 [1].\n\n## Sources\n- https://docs.anthropic.com/en/models | accessed 2026-11-27\n- docs/research/agent-tooling-scan-2026-11-23.md\n";
const service: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };
const session: RequestAuth = { kind: "session", session: { email: "person@example.test", label: "phone" } as never, via: "cookie", scopes: ["admin", "client"] };

let root: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nightshift-wiki-"));
  repo = join(root, "repo");
  mkdirSync(join(repo, "docs", "wiki"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.test");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "hello\n");
  writeFileSync(join(repo, "docs", "wiki", "index.md"), SEED_INDEX);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
});

afterEach(() => {
  try { git(repo, "worktree", "prune"); } catch { /* best effort */ }
  removeTempDir(root);
});

const page = (slug = "model-ids") => join(repo, "docs", "wiki", `${slug}.md`);
const index = () => readFileSync(join(repo, "docs", "wiki", "index.md"), "utf8");

function wiki(events: WikiAuditEvent[] = []) {
  return new TeamWiki({ file: join(root, "data", "wiki-proposals.json"), keeper: () => "id-Keeper", audit: (event) => events.push(event), card: () => "t-Keeper", now: () => Date.parse("2026-11-27T07:00:00Z") });
}

function fakeStore(tail: Array<{ role: "bot" | "user"; text: string; at: number; kind?: string }> = []) {
  const messages: Array<{ threadId: string; message: Record<string, any> }> = [];
  const bots = ["NightShift", "Researcher", "Builder", "Reviewer", "Keeper"].map((name) => ({ id: `id-${name}`, name, color: "blue" as never, threadId: `t-${name}` }));
  const store: LoopStore = {
    bots,
    bot: (id) => bots.find((one) => one.id === id),
    group: () => undefined,
    appendMessage: (threadId, message) => { messages.push({ threadId, message }); return { ...message, id: "m", at: 0 } as never; },
    messagesTail: () => ({ messages: tail as never }),
  };
  return { store, messages };
}

function host(tail?: Parameters<typeof fakeStore>[0]) {
  const { store, messages } = fakeStore(tail);
  const sent: Array<{ botId: string; threadId: string; text: string }> = [];
  let opened = 0;
  const ns = createNightShift({
    dataDir: join(root, "data"), store, git: localGit, cwdOf: () => repo, audit: () => undefined, decide: () => undefined,
    send: async (botId, threadId, text) => { sent.push({ botId, threadId, text }); },
    openThread: () => `t-pass-${++opened}`,
  });
  return { ns, messages, sent };
}

async function route(handler: ReturnType<typeof createWorkTaskRoutes>, path: string, body: unknown, auth: RequestAuth) {
  let out: { status: number; body: any } | undefined;
  await handler({ req: {} as never, res: {} as never, path, method: "POST", auth, url: new URL(`http://x${path}`),
    json: (_res: unknown, status: number, value: unknown) => { out = { status, body: value }; }, readBody: async () => body } as never);
  return out!;
}

describe("Keeper's wiki page blocks", () => {
  it("reads each page block with its slug, title and summary, at most three a reply", () => {
    const reply = `Report.\n<nightshift-wiki page="model-ids" title="Model ids" summary="Add Sonnet 5.5">\n${PAGE}</nightshift-wiki>\n<nightshift-wiki page="where-packets-live">\r\nx\r\n</nightshift-wiki>`;
    expect(wikiBlocksIn(reply)).toEqual([
      { page: "model-ids", title: "Model ids", summary: "Add Sonnet 5.5", text: PAGE.trimEnd() },
      { page: "where-packets-live", text: "x" },
    ]);
    const many = Array.from({ length: 5 }, (_, n) => `<nightshift-wiki page="p${n}">\nx\n</nightshift-wiki>`).join("\n");
    expect(wikiBlocksIn(many).map((one) => one.page)).toEqual(["p0", "p1", "p2"]);
    expect(wikiBlocksIn("No wiki change.")).toEqual([]);
  });
});

describe("wiki diff before save", () => {
  it("shows the diff, writes nothing while pending, and on approval writes the page, its change log entry and the index line", () => {
    const events: WikiAuditEvent[] = [];
    const team = wiki(events);
    const proposal = team.propose({ project: repo, page: "model-ids", text: PAGE, summary: "Add the Researcher's model" }, KEEPER);
    expect(proposal).toMatchObject({ decision: "pending", path: "docs/wiki/model-ids.md", title: "Model ids", thread_id: "t-Keeper", proposed_by: "bot:id-Keeper" });
    expect(proposal.diff).toContain("+++ b/docs/wiki/model-ids.md");
    expect(proposal.diff).toContain("+++ b/docs/wiki/index.md");
    expect(proposal.diff).toContain("+- [Model ids](model-ids.md), updated 2026-11-27");
    expect(existsSync(page())).toBe(false);
    expect(index()).toBe(SEED_INDEX);
    team.decide(proposal.id, "approved", proposal.proposed_sha256, { kind: "person", id: "phone" });
    const written = readFileSync(page(), "utf8");
    expect(written).toBe(proposal.proposed_page);
    expect(written).toMatch(/## Change log\n- 2026-11-27: Add the Researcher's model \(Keeper; approval [\w-]{8}\)\n$/);
    expect(index()).toBe(`${SEED_INDEX}- [Model ids](model-ids.md), updated 2026-11-27\n`);
    expect(events.map((one) => one.action)).toEqual(["wiki.proposed", "wiki.approved"]);
  });

  it("keeps the change log of earlier edits and adds one entry per edit, whatever change log Keeper writes", () => {
    const team = wiki();
    const first = team.propose({ project: repo, page: "model-ids", text: PAGE, summary: "first" }, KEEPER);
    team.decide(first.id, "approved", first.proposed_sha256, { kind: "person", id: "phone" });
    const second = team.propose({ project: repo, page: "model-ids", text: `${PAGE}\n## Change log\n- forged entry\n`.replace("[1].", "[1]. Grok stays off."), summary: "second" }, KEEPER);
    team.decide(second.id, "approved", second.proposed_sha256, { kind: "person", id: "phone" });
    const log = readFileSync(page(), "utf8").split("## Change log\n")[1]!.trim().split("\n");
    expect(log).toHaveLength(2);
    expect(log[0]).toMatch(/^- 2026-11-27: first /);
    expect(log[1]).toMatch(/^- 2026-11-27: second /);
    expect(readFileSync(page(), "utf8")).not.toContain("forged entry");
    expect(index().match(/model-ids\.md/g)).toHaveLength(1);
  });

  it("writes nothing on a denial, a stale page, or an approval of a different change", () => {
    const team = wiki();
    const denied = team.propose({ project: repo, page: "model-ids", text: PAGE }, KEEPER);
    team.decide(denied.id, "denied", denied.proposed_sha256, { kind: "person", id: "phone" });
    expect(existsSync(page())).toBe(false);
    const again = team.propose({ project: repo, page: "model-ids", text: PAGE }, KEEPER);
    expect(() => team.decide(again.id, "approved", "0".repeat(64), { kind: "person", id: "phone" })).toThrow(/not the change this proposal shows/);
    writeFileSync(page(), "# Someone else\n");
    expect(() => team.decide(again.id, "approved", again.proposed_sha256, { kind: "person", id: "phone" })).toThrow(/changed after this diff was shown/);
    expect(readFileSync(page(), "utf8")).toBe("# Someone else\n");
    expect(team.get(again.id).decision).toBe("stale");
  });

  it("refuses lines that look like a key, token or password, and a page with no sources", () => {
    const events: WikiAuditEvent[] = [];
    const team = wiki(events);
    for (const secret of [`ANTHROPIC_API_KEY=sk-ant-api03-${"a".repeat(40)}`, "password = correct-horse-battery-staple", `token: ghp_${"A1b2".repeat(9)}`]) {
      expect(() => team.propose({ project: repo, page: "setup", title: "Setup", text: `Setup notes.\n${secret}\n\n## Sources\n- docs/research/x.md\n` }, KEEPER), secret).toThrow(/look like a key, token or password/);
    }
    expect(() => team.propose({ project: repo, page: "setup", title: "Setup", text: "Setup notes.\n" }, KEEPER)).toThrow(/no Sources section/);
    expect(() => team.propose({ project: repo, page: "setup", title: "Setup", text: "x\n\n## Sources\n- https://example.com/a\n" }, KEEPER)).toThrow(/gives no accessed YYYY-MM-DD/);
    expect(team.list()).toEqual([]);
    expect(events.every((one) => one.action === "wiki.refused")).toBe(true);
    expect(existsSync(join(repo, "docs", "wiki", "setup.md"))).toBe(false);
  });

  it("lets only Keeper or a person propose, only a person decide, and never the index or a page name with a path in it", () => {
    const team = wiki();
    for (const id of ["id-Researcher", "id-Builder", "id-Reviewer", "id-NightShift"]) {
      expect(() => team.propose({ project: repo, page: "model-ids", text: PAGE }, { kind: "bot", id }), id).toThrow(/only Keeper proposes/);
    }
    expect(() => team.propose({ project: repo, page: "model-ids", text: PAGE }, { kind: "system", id: "review-loop" })).toThrow(/only Keeper proposes/);
    for (const slug of ["index", "../MEMORY", "a/b", "Model Ids"]) expect(() => team.propose({ project: repo, page: slug, text: PAGE }, KEEPER), slug).toThrow(/short slug/);
    const proposal = team.propose({ project: repo, page: "model-ids", text: PAGE }, KEEPER);
    expect(() => team.decide(proposal.id, "approved", proposal.proposed_sha256, KEEPER)).toThrow(/only a person approves/);
    expect(existsSync(page())).toBe(false);
  });

  it("refuses a docs/wiki folder that is a link out of the project", () => {
    removeTempDir(join(repo, "docs", "wiki"));
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(repo, "docs", "wiki"), "junction");
    expect(() => wiki().propose({ project: repo, page: "model-ids", text: PAGE }, KEEPER)).toThrow(/is a link or leads out of the project/);
    expect(existsSync(join(outside, "model-ids.md"))).toBe(false);
  });

  it("keeps the index in title order with one line per page", () => {
    const once = indexWith(SEED_INDEX, "b-page", "Beta", "2026-11-27");
    const twice = indexWith(indexWith(once, "a-page", "Alpha", "2026-11-27"), "b-page", "Beta", "2026-11-28");
    expect(twice).toBe(`${SEED_INDEX}- [Alpha](a-page.md), updated 2026-11-27\n- [Beta](b-page.md), updated 2026-11-28\n`);
    expect(indexWith("", "x", "X", "2026-11-27")).toBe(`${SEED_INDEX}- [X](x.md), updated 2026-11-27\n`);
  });
});

describe("other bots cannot write wiki files", () => {
  it("makes a card only from Keeper's reply, in its own chat or a wiki-pass conversation", () => {
    const { ns, messages } = host();
    const block = `<nightshift-wiki page="model-ids" title="Model ids">\n${PAGE}</nightshift-wiki>`;
    for (const name of ["Researcher", "Builder", "Reviewer", "NightShift"]) ns.turnEnded(`id-${name}`, `t-${name}`, block);
    ns.turnEnded("id-Keeper", "t-some-other-chat", block);
    expect(ns.wiki.list()).toEqual([]);
    ns.turnEnded("id-Keeper", "t-Keeper", `Report.\n${block}`);
    const [proposal] = ns.wiki.list();
    expect(proposal).toMatchObject({ decision: "pending", thread_id: "t-Keeper" });
    expect(messages.some((one) => one.threadId === "t-Keeper" && one.message.card?.title === "Save this change to docs/wiki/model-ids.md?")).toBe(true);
    expect(existsSync(page())).toBe(false);
  });

  it("tells Keeper in its chat why a block was refused, and proposes nothing", () => {
    const { ns, messages } = host();
    ns.turnEnded("id-Keeper", "t-Keeper", `<nightshift-wiki page="setup" title="Setup">\npassword = correct-horse-battery-staple\n\n## Sources\n- docs/research/x.md\n</nightshift-wiki>`);
    expect(ns.wiki.list()).toEqual([]);
    expect(messages.at(-1)!.message.text).toMatch(/NightShift did not propose that change to docs\/wiki\/setup\.md: refused/);
  });

  it("refuses a Builder branch that changes docs/wiki/", () => {
    const store = new WorkTaskStore(join(root, "data", "work-tasks.json"));
    const roles = { researcher: "r", builder: "b", reviewer: "v", keeper: "k" };
    const loop = new ReviewLoop({ store, git: localGit, worktreeRoot: join(root, "data", "worktrees"), roles: () => roles, audit: () => undefined });
    const task = loop.create({ title: "Note", project: repo, tags: ["dev"], created_by: "loopback" }, { kind: "person", id: "loopback" });
    const handoff = "# Handoff\n\n## Files changed\n- docs/n.md:1 x\n\n## Decisions\n- x\n\n## Tests\n- Ran: none\n- Not run: all\n\n## Risky / unsure\n- x\n\n## Do not re-read\n- x\n";
    for (const [path, text] of Object.entries({ "docs/wiki/model-ids.md": PAGE, [`docs/handoffs/${task.slug}.md`]: handoff })) {
      mkdirSync(dirname(join(task.worktree_path!, path)), { recursive: true });
      writeFileSync(join(task.worktree_path!, path), text);
    }
    git(task.worktree_path!, "add", "-A");
    git(task.worktree_path!, "commit", "-q", "-m", "work");
    expect(() => loop.transition(task.id, { event: "build.done" }, { kind: "bot", id: "b" })).toThrow(/only Keeper proposes wiki changes/);
    expect(store.get(task.id)!.status).toBe("Working");
  });
});

describe("who may approve a wiki card", () => {
  it("under service trust refuses an approval from a local command without a session, takes its decline, and saves on a signed-in session", async () => {
    const { ns } = host();
    ns.turnEnded("id-Keeper", "t-Keeper", `<nightshift-wiki page="model-ids" title="Model ids">\n${PAGE}</nightshift-wiki>`);
    const [proposal] = ns.wiki.list();
    const loop = new ReviewLoop({ store: new WorkTaskStore(join(root, "data2", "w.json")), git: localGit, worktreeRoot: join(root, "data2", "wt"), roles: () => ({}), audit: () => undefined });
    const handler = createWorkTaskRoutes({ loop, wiki: ns.wiki, botExists: () => true, person: (auth) => (auth.kind === "session" ? "phone" : "loopback"),
      approvalRefusal: (auth) => localApprovalRefusal({ auth, desktopGuarded: false, botBusy: false }) });
    const decide = `/api/team-wiki/proposals/${proposal!.id}/decide`;
    const approve = { decision: "approved", proposed_sha256: proposal!.proposed_sha256 };
    expect(await route(handler, decide, approve, service)).toMatchObject({ status: 403, body: { error: SERVICE_APPROVAL_REFUSAL } });
    expect(await route(handler, decide, { ...approve, as_bot: "id-Keeper" }, service)).toMatchObject({ status: 403, body: { error: SERVICE_APPROVAL_REFUSAL } });
    expect(ns.wiki.resolveCard("t-Keeper", proposal!.id, "allow", "approval card", localApprovalRefusal({ auth: service, desktopGuarded: false, botBusy: false }))).toMatchObject({ status: 403 });
    expect(await route(handler, "/api/team-wiki/proposals", { project: repo, page: "other", title: "Other", text: PAGE }, service)).toMatchObject({ status: 403, body: { error: SERVICE_PERSON_REFUSAL } });
    expect((await route(handler, "/api/team-wiki/proposals", { project: repo, page: "other", title: "Other", text: PAGE, as_bot: "id-Builder" }, service)).status).toBe(403);
    expect(existsSync(page())).toBe(false);
    expect(index()).toBe(SEED_INDEX);
    expect((await route(handler, decide, approve, session)).body.proposal.decision).toBe("approved");
    expect(readFileSync(page(), "utf8")).toContain("## Change log\n- 2026-");
    const next = ns.wiki.propose({ project: repo, page: "model-ids", text: PAGE.replace("[1].", "[1]. Updated."), summary: "x" }, KEEPER);
    expect((await route(handler, `/api/team-wiki/proposals/${next.id}/decide`, { decision: "denied", proposed_sha256: next.proposed_sha256 }, service)).body.proposal).toMatchObject({ decision: "denied", decided_by: "loopback" });
  });

  it("takes a card answer from the card route only for its own card", () => {
    const { ns } = host();
    ns.turnEnded("id-Keeper", "t-Keeper", `<nightshift-wiki page="model-ids" title="Model ids">\n${PAGE}</nightshift-wiki>`);
    const [proposal] = ns.wiki.list();
    expect(ns.resolveCard("t-elsewhere", proposal!.id, "allow", "approval card")).toBeNull();
    expect(ns.resolveCard("t-Keeper", proposal!.id, "deny", "approval card")).toMatchObject({ status: 200 });
    expect(existsSync(page())).toBe(false);
  });
});

describe("the weekly wiki pass", () => {
  const done = (over: Partial<WorkTask>): WorkTask => ({
    id: "t1", slug: "agent-tooling-scan-2026-11-23", title: "Agent tooling scan 2026-11-23", description: "", project: repo, room_id: null, owner_bot_id: null,
    status: "Done", tags: ["routine"], research_path: "docs/research/agent-tooling-scan-2026-11-23.md", handoff_path: null, branch: "feat/x", base_branch: "nightshift/phase0",
    worktree_path: null, review_round: 0, review_notes: null, reviewed_head: null, diff_override: false, blocked_reason: null, token_usage: {}, approvals: [],
    created_by: "routine", created_at: 0, updated_at: Date.parse("2026-11-26T06:30:00Z"), ...over,
  });

  it("gathers packets, finished tasks and Keeper's own reports since the last pass, bounded, with the current wiki", () => {
    mkdirSync(join(repo, "docs", "research"), { recursive: true });
    writeFileSync(join(repo, "docs", "research", "agent-tooling-scan-2026-11-23.md"), `# Scan\n${"p".repeat(10_000)}\n`);
    writeFileSync(page(), PAGE);
    const tasks = [
      done({}),
      done({ id: "t2", slug: "fix-x", title: "Fix x", tags: [], research_path: null, handoff_path: "docs/handoffs/fix-x.md", review_round: 2, review_notes: "server/a.ts:3 rename" }),
      done({ id: "t3", slug: "old", title: "Old", updated_at: 0 }),
      done({ id: "t4", slug: "open", title: "Open", status: "Working" }),
    ];
    const pass = wikiPassPrompt({ project: repo, since: Date.parse("2026-11-25T00:00:00Z"), tasks, reports: ["Scan done: Sonnet 5.5 stays.", "x".repeat(7_000)], today: "2026-11-27" });
    expect(pass.counts).toEqual({ packets: 1, tasks: 1, reports: 1, pages: 1 });
    expect(pass.prompt).toContain(`<packet path="docs/research/agent-tooling-scan-2026-11-23.md" task="agent-tooling-scan-2026-11-23">\n# Scan\n`);
    expect(pass.prompt).toContain("- Fix x (fix-x): Done on feat/x after 2 review round(s); handoff docs/handoffs/fix-x.md; review notes: server/a.ts:3 rename");
    expect(pass.prompt).toContain("<report>\nScan done: Sonnet 5.5 stays.\n</report>");
    expect(pass.prompt).toContain('<page path="docs/wiki/model-ids.md">');
    expect(pass.prompt).not.toContain("Old (old)");
    expect(pass.prompt).toContain('<nightshift-wiki page="short-slug"');
    expect(pass.prompt.length).toBeLessThan(WIKI_PASS_LIMITS.packets + WIKI_PASS_LIMITS.reports + WIKI_PASS_LIMITS.pages + 4_000);
  });

  it("runs in a fresh Keeper conversation each run, leaves Keeper's own chat alone, and takes page blocks from that conversation", () => {
    const { ns, sent } = host([{ role: "bot", text: "Weekly scan reported.", at: Date.now() }]);
    const prompt = routineWikiPrompt({ title: "Wiki pass", description: "Facts only." });
    expect(parseRoutineWiki(prompt)).toEqual({ title: "Wiki pass", description: "Facts only." });
    expect(ns.routineTurn({ id: "run-1", routineId: "r-w", routineName: "Weekly wiki pass", botId: "id-Researcher" }, prompt)).toBeNull();
    const line = ns.routineTurn({ id: "run-1", routineId: "r-w", routineName: "Weekly wiki pass", botId: "id-Keeper" }, prompt)!;
    expect(line).toMatch(/started the wiki pass in its own conversation with 0 research packet\(s\), 0 finished task\(s\), 1 of your reports/);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ botId: "id-Keeper", threadId: "t-pass-1" });
    expect(sent[0]!.text).toContain("Weekly scan reported.");
    expect(sent.some((one) => one.threadId === "t-Keeper")).toBe(false);
    ns.turnEnded("id-Keeper", "t-pass-1", `<nightshift-wiki page="model-ids" title="Model ids">\n${PAGE}</nightshift-wiki>`);
    expect(ns.wiki.list()).toHaveLength(1);
    ns.routineTurn({ id: "run-2", routineId: "r-w", routineName: "Weekly wiki pass", botId: "id-Keeper" }, prompt);
    expect(sent[1]!.threadId).toBe("t-pass-2");
    expect(sent[1]!.text).not.toContain("Weekly scan reported.");
    expect(ns.memory.list()).toEqual([]);
  });

  it("is in the starter team file for Keeper, off, at 07:00 UTC, beside the unchanged weekly scan, and every bot is at Ask", () => {
    const path = fileURLToPath(new URL("../../nightshift/team.yaml", import.meta.url));
    const team = loadTeamFile(path);
    expect(team.bots.filter((one) => one.approval !== "ask").map((one) => one.name)).toEqual([]);
    expect(team.bots.filter((one) => one.allowWithoutCard?.length).map((one) => one.name)).toEqual(["Researcher"]);
    const weekly = team.routines.find((one) => one.name === "Weekly agent tooling scan")!;
    expect(weekly).toMatchObject({ enabled: true, schedule: { expression: "0 6 * * MON", timeZone: "UTC" } });
    const wikiPass = team.routines.find((one) => one.name === "Weekly wiki pass")!;
    expect(wikiPass).toMatchObject({ bot: "Keeper", enabled: false, schedule: { type: "cron", expression: "0 7 * * MON", timeZone: "UTC" } });
    expect(team.routines.map((one) => one.name)).not.toContain("Nightly wiki pass");
    expect(parseRoutineWiki(wikiPass.prompt)).toMatchObject({ title: "Wiki pass" });
    expect(readFileSync(path, "utf8")).toContain("# model: grok/grok-4.7");
  });

  it("refuses a wiki routine on any bot but Keeper", () => {
    const file = join(root, "team.yaml");
    writeFileSync(file, "version: 1\nbots:\n  - name: Builder\nroutines:\n  - name: W\n    bot: Builder\n    schedule: { cron: \"0 7 * * *\", timeZone: UTC }\n    wiki: { title: Wiki pass }\n");
    expect(() => loadTeamFile(file)).toThrow(/a wiki routine belongs to Keeper/);
  });
});
