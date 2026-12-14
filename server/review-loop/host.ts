import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

import type { AdminActionRow } from "../admin-activity.ts";
import { OwnedFile } from "../atomic.ts";
import type { DecisionRow } from "../decision-log.ts";
import type { MausColor, Message, OptionCardData } from "../store.ts";
import { WorkspaceDocRegistry } from "../harness/collab-doc.ts";
import { defaultContainerRunner, defaultContainerRuntime, WorkspaceContainerManager } from "../harness/workspace-container.ts";
import { memoryAuditRow, personActor, taskAuditRow, wikiAuditRow } from "./audit.ts";
import { detectInterruptedWrite, WorkspaceTakeoverCoordinator } from "./takeover.ts";
import { localGit, type TaskGit } from "./git.ts";
import { LoopError, ReviewLoop, type RoutineResearch } from "./loop.ts";
import { RESEARCH_DIR, researchGrant, type ResearchGrant } from "./research-allow.ts";
import { parseRoutineResearch, parseRoutineWiki } from "./routine-research.ts";
import { MEMORY_APPROVAL_TOOL, MEMORY_PROPOSALS_FILE, TeamMemory, type MemoryProposal } from "./memory.ts";
import { memoryBlockIn } from "./memory-file.ts";
import { TeamWiki, WIKI_APPROVAL_TOOL, WIKI_PROPOSALS_FILE, wikiBlocksIn, type WikiProposal } from "./wiki.ts";
import { wikiPassPrompt } from "./wiki-pass.ts";
import { ROUTINE_TAG, routingTag, TEAM_MEMORY_FILE, type DiffApproval, type ReviewRole, type TurnUsage, type WorkTask } from "./model.ts";
import { WorkTaskStore } from "./store.ts";
import { WORKSPACE_ROOMS_FILE, WorkspaceRoomStore } from "./workspace-rooms.ts";

export const WORK_TASKS_FILE = "work-tasks.json";
export const WIKI_PASSES_FILE = "wiki-passes.json";
/** A first wiki pass looks back this far. */
const FIRST_PASS_LOOKBACK_MS = 7 * 86_400_000;
/** The wiki-pass conversations whose Keeper replies may propose pages; older ones are forgotten. */
const KEPT_PASS_THREADS = 20;
export const DIFF_APPROVAL_TOOL = "nightshift_diff_approval";

/** The starter team's bot names (nightshift/team.yaml), by role. */
export const ROLE_BOT_NAMES: Record<ReviewRole, string> = { researcher: "Researcher", builder: "Builder", reviewer: "Reviewer", keeper: "Keeper" };

/** A card shows at most this much of the diff; its sha256 always covers the whole diff. */
const CARD_DIFF_CHARS = 12_000;

/** What the loop needs of the bot and room store. */
export interface LoopStore {
  bots: ReadonlyArray<{ id: string; name: string; color: MausColor; threadId: string }>;
  bot(id: string): { id: string; name: string; threadId: string; alwaysAllow?: string[] } | null | undefined;
  group(id: string): { threadId: string } | null | undefined;
  appendMessage(threadId: string, message: Omit<Message, "id" | "at">): Message;
  /** The newest messages of a thread, for Keeper's own reports in the wiki pass. */
  messagesTail?(threadId: string, limit: number): { messages: ReadonlyArray<Pick<Message, "role" | "text" | "at" | "kind">> };
}

export interface NightShiftLoopDeps {
  dataDir: string;
  store: LoopStore;
  audit(row: Omit<AdminActionRow, "at">): void;
  decide(row: Omit<DecisionRow, "at">): void;
  /** Gives the bot a turn in that conversation. */
  send(botId: string, threadId: string, text: string): Promise<unknown>;
  /** A new conversation of the bot's, not shown first; its thread id, or null. */
  openThread?(botId: string, title: string): string | null;
  /** Whether this conversation of the bot's still exists. */
  hasThread?(botId: string, threadId: string): boolean;
  git?: TaskGit;
  /** Supplied by createNightShift so the same registry backs the loop and the room routes. */
  rooms?: WorkspaceRoomStore;
  containers?: WorkspaceContainerManager;
  isAway?: (personId: string) => boolean;
  packetProvenance?(taskId: string, sources: readonly import("./research-packet.ts").PacketSource[]): string[];
  /** Why the Researcher cannot search under the current permission policy, or null when it can. */
  researchUnavailable?(botId: string): string | null;
}

export function diffApprovalCard(task: WorkTask, approval: DiffApproval, diff: string): { text: string; card: OptionCardData } {
  const shown = diff.length > CARD_DIFF_CHARS ? `${diff.slice(0, CARD_DIFF_CHARS)}\n… (${diff.length - CARD_DIFF_CHARS} more characters; git diff ${task.base_branch}...${task.branch})` : diff;
  return {
    text: `Exact diff for ${approval.action} of ${task.branch} (sha256 ${approval.diff_sha256}):\n\n\`\`\`diff\n${shown}\n\`\`\``,
    card: {
      title: `Approve ${approval.action} of ${task.branch}?`,
      subtitle: `${task.title}: ${approval.diff_stat.files} files, ${approval.diff_stat.lines} lines against ${task.base_branch}. sha256 ${approval.diff_sha256.slice(0, 16)}. Approving lets you ${approval.action} it; no bot does.`,
      options: ["Approve", "Deny"],
      requestId: approval.request_id,
      requestType: "permission",
      tool: DIFF_APPROVAL_TOOL,
      fixedOptions: true,
    },
  };
}

export function memoryApprovalCard(proposal: MemoryProposal): { text: string; card: OptionCardData } {
  const shown = proposal.diff.length > CARD_DIFF_CHARS ? `${proposal.diff.slice(0, CARD_DIFF_CHARS)}\n… (${proposal.diff.length - CARD_DIFF_CHARS} more characters; openmausbot team-memory show ${proposal.id})` : proposal.diff;
  return {
    text: `Keeper proposes this change to MEMORY.md in ${proposal.project} (sha256 ${proposal.proposed_sha256}):${proposal.summary ? `\n${proposal.summary}` : ""}\n\n\`\`\`diff\n${shown}\n\`\`\``,
    card: {
      title: "Save this change to MEMORY.md?",
      subtitle: `Nothing is written until you approve. sha256 ${proposal.proposed_sha256.slice(0, 16)}.`,
      options: ["Approve", "Deny"],
      requestId: proposal.id,
      requestType: "permission",
      tool: MEMORY_APPROVAL_TOOL,
      fixedOptions: true,
    },
  };
}

export function wikiApprovalCard(proposal: WikiProposal): { text: string; card: OptionCardData } {
  const shown = proposal.diff.length > CARD_DIFF_CHARS ? `${proposal.diff.slice(0, CARD_DIFF_CHARS)}\n… (${proposal.diff.length - CARD_DIFF_CHARS} more characters; GET /api/team-wiki/proposals/${proposal.id})` : proposal.diff;
  return {
    text: `Keeper proposes this change to ${proposal.path} and the wiki index in ${proposal.project} (sha256 ${proposal.proposed_sha256}):${proposal.summary ? `\n${proposal.summary}` : ""}\n\n\`\`\`diff\n${shown}\n\`\`\``,
    card: {
      title: `Save this change to ${proposal.path}?`,
      subtitle: `Nothing is written until you approve. sha256 ${proposal.proposed_sha256.slice(0, 16)}.`,
      options: ["Approve", "Deny"],
      requestId: proposal.id,
      requestType: "permission",
      tool: WIKI_APPROVAL_TOOL,
      fixedOptions: true,
    },
  };
}

interface WikiPasses { last_pass_at: number | null; threads: string[] }

function wikiPasses(file: string) {
  const store = new OwnedFile(file, { mode: 0o600 });
  let state: WikiPasses = { last_pass_at: null, threads: [] };
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    try {
      const parsed = JSON.parse(text) as Partial<WikiPasses>;
      state = { last_pass_at: typeof parsed.last_pass_at === "number" ? parsed.last_pass_at : null, threads: Array.isArray(parsed.threads) ? parsed.threads.filter((one): one is string => typeof one === "string") : [] };
      store.loaded(text);
    } catch { /* an unreadable file starts over: the next pass looks back a week */ }
  }
  return {
    state: () => ({ ...state, threads: [...state.threads] }),
    started(at: number, threadId: string | null) {
      state = { last_pass_at: at, threads: threadId ? [...state.threads.filter((one) => one !== threadId), threadId].slice(-KEPT_PASS_THREADS) : state.threads };
      store.write(JSON.stringify(state, null, 2));
    },
  };
}

export interface NightShift {
  loop: ReviewLoop;
  /** One workspace room per task worktree; used for membership and ownership by the task routes. */
  rooms: WorkspaceRoomStore;
  containers: WorkspaceContainerManager;
  takeover: WorkspaceTakeoverCoordinator;
  docs: WorkspaceDocRegistry;
  revokeSession(sessionId: string): Promise<{ roomsFenced: number; containersStopped: number; tokensRevoked: number; failed: string[] }>;
  reconcileContainersOnRestart(): Promise<{ removed: string[]; fenced: string[]; recoveryPending: string[]; failed: string[] }>;
  memory: TeamMemory;
  /** Keeper's proposed docs/wiki/ pages, each saved only on a person's approval of its exact diff. */
  wiki: TeamWiki;
  /** An answer to one of the loop's or memory's cards, or null for any other card. */
  resolveCard(threadId: string, requestId: string, behavior: string, person: string, refusal?: string | null): { status: number; body: unknown } | null;
  /** A routine run's turn: a research routine of Keeper's starts a review-loop task and gets a one-line prompt back;
   * any other routine gets null and runs as it is. */
  routineTurn(run: { id: string; routineId: string; routineName: string; botId: string }, prompt: string): string | null;
  /** The Researcher's allow-list answer to one permission ask in its own chat, or null when a person must answer. */
  researchGrant(botId: string, threadId: string, ask: { tool: string; writes?: readonly string[] }): ResearchGrant | null;
  /** A turn in a bot's own chat ended well: the Researcher's packet, if it wrote one, finishes its task, a MEMORY.md
   * block at the end of Keeper's reply in its own chat becomes a proposal on an approval card, and so does each wiki
   * page block in Keeper's own chat or in a wiki-pass conversation. */
  turnEnded(botId: string, threadId: string, reply: string): void;
  /** A turn in a bot's own chat failed or could not start: the task it worked on is Blocked and Keeper is told. */
  turnFailed(botId: string, threadId: string, cause: string): void;
}

export function createNightShift(deps: NightShiftLoopDeps & { cwdOf(botId: string): string | undefined }): NightShift {
  const rooms = deps.rooms ?? new WorkspaceRoomStore(join(deps.dataDir, WORKSPACE_ROOMS_FILE));
  const loop = createNightShiftLoop({ ...deps, rooms });
  const containers = deps.containers ?? new WorkspaceContainerManager({ runtime: defaultContainerRuntime(), runner: defaultContainerRunner() });
  const docs = new WorkspaceDocRegistry();
  const takeover = new WorkspaceTakeoverCoordinator({
    rooms,
    runtime: containers,
    isAway: deps.isAway,
    syncOwnership: (taskId, ownership) => loop.syncWorkspaceOwnership(taskId, ownership),
    onFenced: (room) => { docs.flushRoom(room.id); },
    onTakeover: (checkpoint) => {
      deps.audit({
        category: "task",
        action: "task.takeover",
        target: { kind: "task", id: checkpoint.task_id, name: checkpoint.room_id },
        after: {
          trigger: checkpoint.trigger,
          previousOwner: checkpoint.previous_owner,
          newOwner: checkpoint.new_owner,
          previousEpoch: checkpoint.previous_epoch,
          newEpoch: checkpoint.new_epoch,
        },
        actor: personActor(checkpoint.new_owner.kind === "human" ? checkpoint.new_owner.id : null),
      });
    },
  });
  /** The task the loop hands this bot its turns on in this conversation. */
  const workTask = (botId: string, threadId: string) => loop.taskInThread(botId, threadId, deps.store.bot(botId)?.threadId);
  /** Where the loop hands this bot its turns: a conversation one of its tasks lives in, else its own chat while it holds none. */
  const workChat = (botId: string, threadId: string) => {
    const bot = deps.store.bot(botId);
    return Boolean(bot) && (Boolean(workTask(botId, threadId)) || (threadId === bot!.threadId && !loop.holdsTask(botId)));
  };
  const keeper = () => deps.store.bots.find((bot) => bot.name === ROLE_BOT_NAMES.keeper);
  const from = () => { const k = keeper(); return k ? { from: { botId: k.id, name: k.name, color: k.color } } : {}; };
  const memory = new TeamMemory({
    file: join(deps.dataDir, MEMORY_PROPOSALS_FILE),
    keeper: () => keeper()?.id,
    audit: (event) => deps.audit(memoryAuditRow(event)),
    card: (proposal) => {
      const threadId = keeper()?.threadId;
      if (!threadId) return null;
      const shown = memoryApprovalCard(proposal);
      deps.store.appendMessage(threadId, { role: "bot", kind: "options", text: shown.text, card: shown.card, ...from() });
      const k = keeper();
      deps.decide({ threadId, requestId: proposal.id, ...(k ? { botId: k.id, botName: k.name } : {}), tool: MEMORY_APPROVAL_TOOL,
        summary: shown.card.title, decision: "card-shown", source: "question" });
      return threadId;
    },
    post: (proposal, text) => { if (proposal.thread_id) deps.store.appendMessage(proposal.thread_id, { role: "bot", kind: "text", text, ...from() }); },
  });
  const wiki = new TeamWiki({
    file: join(deps.dataDir, WIKI_PROPOSALS_FILE),
    keeper: () => keeper()?.id,
    audit: (event) => deps.audit(wikiAuditRow(event)),
    card: (proposal) => {
      const k = keeper();
      if (!k?.threadId) return null;
      const shown = wikiApprovalCard(proposal);
      deps.store.appendMessage(k.threadId, { role: "bot", kind: "options", text: shown.text, card: shown.card, ...from() });
      deps.decide({ threadId: k.threadId, requestId: proposal.id, botId: k.id, botName: k.name, tool: WIKI_APPROVAL_TOOL, summary: shown.card.title, decision: "card-shown", source: "question" });
      return k.threadId;
    },
    post: (proposal, text) => { if (proposal.thread_id) deps.store.appendMessage(proposal.thread_id, { role: "bot", kind: "text", text, ...from() }); },
  });
  const passes = wikiPasses(join(deps.dataDir, WIKI_PASSES_FILE));
  /** Keeper's own report texts in its own chat since `since`, newest first. */
  const keeperReports = (since: number): string[] => {
    const k = keeper();
    const tail = k && deps.store.messagesTail ? deps.store.messagesTail(k.threadId, 60).messages : [];
    return tail.filter((one) => one.role === "bot" && one.kind !== "options" && typeof one.text === "string" && one.at >= since).map((one) => one.text!).reverse();
  };
  const proposeWikiPages = (botId: string, threadId: string, reply: string) => {
    const project = deps.cwdOf(botId);
    if (!project) return;
    for (const block of wikiBlocksIn(reply)) {
      try {
        wiki.propose({ project, page: block.page, text: block.text, ...(block.title ? { title: block.title } : {}), ...(block.summary ? { summary: block.summary } : {}) }, { kind: "bot", id: botId });
      } catch (error) {
        const reason = error instanceof LoopError ? error.message : String(error);
        deps.store.appendMessage(threadId, { role: "bot", kind: "text", text: `NightShift did not propose that change to docs/wiki/${block.page}.md: ${reason}`, ...from() });
      }
    }
  };
  return {
    loop,
    rooms,
    containers,
    takeover,
    docs,
    async revokeSession(sessionId) {
      let roomsFenced = 0;
      let containersStopped = 0;
      let tokensRevoked = 0;
      const failed: string[] = [];
      const revokedOwners = new Set<string>();
      for (const room of rooms.list()) {
        if (room.ownership.session_id !== sessionId) continue;
        docs.flushRoom(room.id);
        if (room.ownership.recovery_state.status === "recovery-pending" || !room.ownership.execution_owner) continue;
        let fenced;
        try {
          fenced = rooms.fenceForTakeover(room.id);
        } catch {
          continue;
        }
        loop.syncWorkspaceOwnership(room.task_id, fenced.room.ownership);
        roomsFenced += 1;
        const stopRes = await containers.stopAndConfirm(room.task_id, fenced.previousEpoch);
        if (stopRes.stopped) {
          containersStopped += 1;
          if (stopRes.tokenRevoked) tokensRevoked += 1;
        } else {
          const pending = rooms.markRecoveryPending(room.id, stopRes.reason, null);
          loop.syncWorkspaceOwnership(room.task_id, pending.ownership);
          failed.push(room.task_id);
        }
        if (fenced.previousOwner.kind === "human" && !revokedOwners.has(fenced.previousOwner.id)) {
          revokedOwners.add(fenced.previousOwner.id);
          const rev = await containers.revokeOwner(fenced.previousOwner.id);
          containersStopped += rev.containers.length;
          tokensRevoked += rev.tokensRevoked;
          failed.push(...rev.failed);
        }
        deps.audit({
          category: "task",
          action: "task.session-revoked",
          target: { kind: "task", id: room.task_id, name: room.id },
          after: {
            sessionId,
            previousOwner: fenced.previousOwner,
            previousEpoch: fenced.previousEpoch,
            newEpoch: fenced.room.ownership.ownership_epoch,
          },
          actor: personActor(fenced.previousOwner.kind === "human" ? fenced.previousOwner.id : null),
        });
      }
      return { roomsFenced, containersStopped, tokensRevoked, failed };
    },
    async reconcileContainersOnRestart() {
      const activeEpochs = new Map(rooms.list().map((room) => [room.task_id, room.ownership.ownership_epoch]));
      const res = await containers.reconcileOnRestart(activeEpochs);
      const recoveryPending: string[] = [];
      for (const taskId of res.fenced) {
        const room = rooms.byTask(taskId);
        if (!room) continue;
        if (room.ownership.execution_owner && room.ownership.recovery_state.status !== "recovery-pending") {
          try {
            const fenced = rooms.fenceForTakeover(room.id);
            loop.syncWorkspaceOwnership(taskId, fenced.room.ownership);
          } catch {
            // Leave room as-is if concurrently updated.
          }
        }
        const writeCheck = detectInterruptedWrite(room.worktree_path);
        if (!writeCheck.clean) {
          const pending = rooms.markRecoveryPending(room.id, `interrupted-write: ${writeCheck.reason}`, null);
          loop.syncWorkspaceOwnership(taskId, pending.ownership);
          recoveryPending.push(taskId);
        }
      }
      return { removed: res.removed, fenced: res.fenced, recoveryPending, failed: res.failed };
    },
    memory,
    wiki,
    resolveCard: (threadId, requestId, behavior, person, refusal = null) =>
      memory.resolveCard(threadId, requestId, behavior, person, refusal) ?? wiki.resolveCard(threadId, requestId, behavior, person, refusal) ?? loop.resolveCard(threadId, requestId, behavior, person, refusal),
    turnEnded: (botId, threadId, reply) => {
      if (workChat(botId, threadId)) guarded("finish the Researcher's task", () => loop.researchTurnEnded(botId, workTask(botId, threadId)?.id));
      const isKeeper = botId === keeper()?.id;
      if (isKeeper && (deps.store.bot(botId)?.threadId === threadId || passes.state().threads.includes(threadId))) proposeWikiPages(botId, threadId, reply);
      if (deps.store.bot(botId)?.threadId !== threadId) return;
      const block = isKeeper ? memoryBlockIn(reply) : null;
      const project = block ? deps.cwdOf(botId) : undefined;
      if (!block || !project) return;
      try {
        memory.propose({ project, text: block.text, ...(block.summary ? { summary: block.summary } : {}) }, { kind: "bot", id: botId });
      } catch (error) {
        const reason = error instanceof LoopError ? error.message : String(error);
        deps.store.appendMessage(threadId, { role: "bot", kind: "text", text: `NightShift did not propose that ${TEAM_MEMORY_FILE} change: ${reason}`, ...from() });
      }
    },
    turnFailed: (botId, threadId, cause) => {
      if (workChat(botId, threadId)) guarded("block the task of a failed turn", () => loop.turnFailed(botId, cause, workTask(botId, threadId)?.id));
    },
    researchGrant: (botId, threadId, ask) => {
      const researcher = deps.store.bots.find((bot) => bot.name === ROLE_BOT_NAMES.researcher);
      if (!researcher || researcher.id !== botId || !workChat(botId, threadId)) return null;
      const held = workTask(botId, threadId);
      const task = held?.status === "Working" && routingTag(held) === "research" ? held : undefined;
      if (!task) return null;
      return researchGrant(ask, deps.store.bot(botId)?.alwaysAllow ?? [], task.worktree_path);
    },
    routineTurn: (run, prompt) => {
      const wikiSpec = parseRoutineWiki(prompt);
      const k = keeper();
      if (wikiSpec && k && run.botId === k.id) {
        const now = Date.now();
        const since = passes.state().last_pass_at ?? now - FIRST_PASS_LOOKBACK_MS;
        const project = deps.cwdOf(run.botId) ?? "";
        try {
          const pass = wikiPassPrompt({ project, since, tasks: loop.list(), reports: keeperReports(since), description: wikiSpec.description });
          const threadId = deps.openThread?.(k.id, `${wikiSpec.title} ${new Date(now).toISOString().slice(0, 10)}`) ?? null;
          passes.started(now, threadId);
          deps.send(k.id, threadId ?? k.threadId, pass.prompt).catch((error: unknown) => {
            console.warn(`[review-loop] could not start the wiki pass: ${error instanceof Error ? error.message : String(error)}`);
          });
          const { packets, tasks, reports, pages } = pass.counts;
          return `The routine "${run.routineName}" started the wiki pass in its own conversation with ${packets} research packet(s), ${tasks} finished task(s), ${reports} of your reports and ${pages} current page(s). Say so in one line in this chat and do nothing else.`;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(`[review-loop] routine ${run.routineId} could not start its wiki pass: ${reason}`);
          return `The routine "${run.routineName}" could not start its wiki pass: ${reason}. Tell the person in one line and do nothing else.`;
        }
      }
      const spec = parseRoutineResearch(prompt);
      if (!spec || run.botId !== keeper()?.id) return null;
      const input: RoutineResearch = {
        routineId: run.routineId, routineName: run.routineName, runId: run.id, title: `${spec.title} ${new Date().toISOString().slice(0, 10)}`,
        description: spec.description, project: deps.cwdOf(run.botId) ?? "", ...(spec.base ? { base_branch: spec.base } : {}),
      };
      try {
        const task = loop.createForRoutine(input);
        if (task.routine_run_id !== run.id) {
          return `The routine "${run.routineName}" ran, but its earlier research task "${task.title}" (${task.slug}) is still ${task.status}${task.blocked_reason ? `: ${task.blocked_reason}` : ""}, so no new task was started. Say so in one line in this chat and do nothing else.`;
        }
        return `The routine "${run.routineName}" started research task "${task.title}" (${task.slug}) for the Researcher; it is ${task.status}${task.blocked_reason ? `: ${task.blocked_reason}` : ""}. Say so in one line in this chat and do nothing else. You will be handed the packet when it is done.`;
      } catch (error) {
        const reason = error instanceof LoopError ? error.message : String(error);
        console.warn(`[review-loop] routine ${run.routineId} could not start its research task: ${reason}`);
        return `The routine "${run.routineName}" could not start its research task: ${reason}. Tell the person in one line and do nothing else.`;
      }
    },
  };
}

/** The loop's bookkeeping never fails a turn. */
function guarded(what: string, run: () => unknown): void {
  try {
    run();
  } catch (error) {
    console.warn(`[review-loop] could not ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function createNightShiftLoop(deps: NightShiftLoopDeps): ReviewLoop {
  const file = join(deps.dataDir, WORK_TASKS_FILE);
  let store: WorkTaskStore;
  try {
    store = new WorkTaskStore(file);
  } catch (error) {
    const aside = `${file}.unreadable-${Date.now()}`;
    renameSync(file, aside);
    console.warn(`[review-loop] ${file} could not be read (${(error as Error).message}); kept it as ${aside} and started an empty list`);
    store = new WorkTaskStore(file);
  }
  const { store: bots } = deps;
  const rooms = deps.rooms ?? new WorkspaceRoomStore(join(deps.dataDir, WORKSPACE_ROOMS_FILE));
  const keeper = () => bots.bots.find((bot) => bot.name === ROLE_BOT_NAMES.keeper);
  /** A routine task gets its own Researcher conversation, so one run's context never carries into the next. */
  const researchThread = (botId: string, task: WorkTask): string | null => {
    if (!task.tags.includes(ROUTINE_TAG) || !deps.openThread) return null;
    if (task.research_thread_id && deps.hasThread?.(botId, task.research_thread_id) !== false) return task.research_thread_id;
    const opened = deps.openThread(botId, task.title);
    if (opened) loop.setResearchThread(task.id, opened);
    return opened;
  };
  const as = () => {
    const k = keeper();
    return k ? { from: { botId: k.id, name: k.name, color: k.color } } : {};
  };
  const loop: ReviewLoop = new ReviewLoop({
    store,
    git: deps.git ?? localGit,
    packetProvenance: deps.packetProvenance,
    worktreeRoot: join(deps.dataDir, "worktrees"),
    rooms,
    roles: () => {
      const roles: Partial<Record<ReviewRole, string>> = {};
      for (const [role, name] of Object.entries(ROLE_BOT_NAMES) as Array<[ReviewRole, string]>) {
        const bot = bots.bots.find((one) => one.name === name);
        if (bot) roles[role] = bot.id;
      }
      return roles;
    },
    audit: (event) => deps.audit(taskAuditRow(event)),
    handoverRefusal: (role, botId) => role === "researcher" ? deps.researchUnavailable?.(botId) ?? null : null,
    post: (task, text) => {
      const room = task.room_id ? bots.group(task.room_id) : undefined;
      if (room) bots.appendMessage(room.threadId, { role: "bot", kind: "text", text, ...as() });
    },
    dispatch: (role, botId, task, prompt) => {
      const bot = bots.bot(botId);
      if (!bot?.threadId) return;
      if (role === "researcher" && task.worktree_path) {
        try { mkdirSync(join(task.worktree_path, ...RESEARCH_DIR), { recursive: true }); } catch { /* the write then asks the person */ }
      }
      const threadId = (role === "researcher" ? researchThread(botId, task) : null) ?? bot.threadId;
      deps.send(botId, threadId, prompt).catch((error: unknown) => {
        console.warn(`[review-loop] could not give ${bot.name} its turn: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
    card: (task, approval, diff) => {
      const threadId = (task.room_id ? bots.group(task.room_id)?.threadId : undefined) ?? keeper()?.threadId;
      if (!threadId) return null;
      const shown = diffApprovalCard(task, approval, diff);
      bots.appendMessage(threadId, { role: "bot", kind: "options", text: shown.text, card: shown.card, ...as() });
      const k = keeper();
      deps.decide({ threadId, requestId: approval.request_id, ...(k ? { botId: k.id, botName: k.name } : {}), tool: DIFF_APPROVAL_TOOL,
        summary: shown.card.title, decision: "card-shown", source: "question" });
      return threadId;
    },
  });
  return loop;
}

/** Books a turn from the usage ledger on the task its bot works on. Only turns where the loop hands it its turns
 * count: the bot's own chat, or a task's own conversation. Never throws, so the ledger's bookkeeping never fails a turn. */
export function bookTaskTurnUsage(loop: ReviewLoop, store: Pick<LoopStore, "bot">, turn: TurnUsage): WorkTask | null {
  try {
    const bot = store.bot(turn.botId);
    if (!bot || (turn.threadId !== undefined && turn.threadId !== bot.threadId && !loop.taskOfThread(turn.threadId))) return null;
    return loop.noteTurnUsage(turn);
  } catch (error) {
    console.warn(`[review-loop] could not book a turn's tokens on its task: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
