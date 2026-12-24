import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

import { CollabRoomTransport } from "../harness/collab-rooms.ts";
import type { CollabReplacement, WorkspaceDocRegistry } from "../harness/collab-doc.ts";
import { isSameOrigin, type RequestAuth } from "../request-auth.ts";
import type { Upgrades } from "../routes/upgrades.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { LoopError, type LoopActor, type ReviewLoop, type TransitionEvent } from "./loop.ts";
import type { TeamMemory } from "./memory.ts";
import type { TeamWiki } from "./wiki.ts";
import { JOIN_MODES, type DiffAction, type JoinMode, type WorkspacePrincipal } from "./model.ts";
import { SERVICE_PERSON_REFUSAL, serviceCaller } from "./human-approval.ts";
import { RoomError, type WorkspaceRoom, type WorkspaceRoomStore } from "./workspace-rooms.ts";
import { WorkspacePreview } from "./workspace-preview.ts";
import { TAKEOVER_TRIGGERS, type TakeoverTrigger, type WorkspaceTakeoverCoordinator } from "./takeover.ts";

export interface WorkTaskRouteDeps {
  loop: ReviewLoop;
  memory?: TeamMemory;
  wiki?: TeamWiki;
  botExists(id: string): boolean;
  /** Workspace rooms bound to task worktrees; omitted where rooms are not enabled. */
  rooms?: WorkspaceRoomStore;
  /** Upgrade gate shared with the product server; required for authorized preview sockets. */
  upgrades?: Upgrades;
  /** Overrides the preview service built from `rooms` in tests. */
  preview?: WorkspacePreview;
  /** The collaborative document registry (from the host); backs the room collab socket. */
  docs?: WorkspaceDocRegistry;
  /** Overrides the collab transport built from `docs` in tests. */
  collabRooms?: CollabRoomTransport;
  /** Ordered 4-step takeover coordinator; routes fail closed (503) when absent. */
  takeover?: WorkspaceTakeoverCoordinator;
  /** Fences execution and tears down workspace containers when a member session ends. */
  revokeSession?(sessionId: string): Promise<unknown>;
  isLive?(sessionId: string): boolean;
  visible?(auth: RequestAuth, room: WorkspaceRoom): boolean;
  onRevoked?(listener: (sessionId: string) => void): void;
  /** Registers shutdown cleanup for the per-room preview listeners. */
  onClose?(listener: () => void): void;
  /** The person behind a request, for the audit log. */
  person(auth: RequestAuth): string;
  /** Why this request may not approve a MEMORY.md or wiki change or a diff (human-approval.ts), or null. */
  approvalRefusal?(auth: RequestAuth): string | null;
}

const TASK = /^\/api\/tasks\/([\w-]+)$/;
const TRANSITION = /^\/api\/tasks\/([\w-]+)\/transition$/;
const REQUEST_APPROVAL = /^\/api\/tasks\/([\w-]+)\/request-approval$/;
const APPROVE_DIFF = /^\/api\/tasks\/([\w-]+)\/approve-diff$/;
const ROOM = /^\/api\/tasks\/([\w-]+)\/room$/;
const ROOM_JOIN = /^\/api\/tasks\/([\w-]+)\/room\/join$/;
const ROOM_LEAVE = /^\/api\/tasks\/([\w-]+)\/room\/leave$/;
const ROOM_MODE = /^\/api\/tasks\/([\w-]+)\/room\/mode$/;
const ROOM_CLAIM = /^\/api\/tasks\/([\w-]+)\/room\/execution\/claim$/;
const ROOM_HANDOFF = /^\/api\/tasks\/([\w-]+)\/room\/execution\/handoff$/;
const ROOM_RELEASE = /^\/api\/tasks\/([\w-]+)\/room\/execution\/release$/;
const ROOM_TAKEOVER = /^\/api\/tasks\/([\w-]+)\/room\/execution\/takeover$/;
const ROOM_RECOVERY_CLEAR = /^\/api\/tasks\/([\w-]+)\/room\/recovery\/clear$/;
const ROOM_COLLAB = /^\/api\/tasks\/([\w-]+)\/room\/collab$/;
const ROOM_DOC_PATCH = /^\/api\/tasks\/([\w-]+)\/room\/doc\/patch$/;
const PREVIEW_OPEN = /^\/api\/tasks\/([\w-]+)\/preview\/session$/;
const PREVIEW_SOCKET = /^\/api\/tasks\/([\w-]+)\/preview\/socket$/;
const PREVIEW_FILE = /^\/api\/tasks\/([\w-]+)\/preview\/(.*)$/;
const PROPOSAL = /^\/api\/team-memory\/proposals\/([\w-]+)$/;
const DECIDE = /^\/api\/team-memory\/proposals\/([\w-]+)\/decide$/;
const WIKI_PROPOSAL = /^\/api\/team-wiki\/proposals\/([\w-]+)$/;
const WIKI_DECIDE = /^\/api\/team-wiki\/proposals\/([\w-]+)\/decide$/;

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * Open risk: a bot's shell reaches the server as loopback, like the person's own CLI, so `as_bot` is how a bot names
 * itself and a loopback call without it reads as the person. An approval is held to human-approval.ts: from a local
 * command without a session, only while every bot is idle.
 */
export function createWorkTaskRoutes(deps: WorkTaskRouteDeps): RouteHandler {
  const { loop } = deps;
  const preview = deps.preview ?? (deps.rooms ? new WorkspacePreview({ rooms: deps.rooms, isLive: deps.isLive, visible: deps.visible }) : undefined);
  const previewServer = deps.upgrades && preview ? new WebSocketServer({ noServer: true }) : undefined;
  const collabRooms = deps.collabRooms ?? (deps.docs && deps.rooms ? new CollabRoomTransport({ rooms: deps.rooms, docs: deps.docs }) : undefined);
  const collabServer = deps.upgrades && collabRooms ? new WebSocketServer({ noServer: true }) : undefined;
  deps.upgrades?.route((path) => PREVIEW_SOCKET.test(path));
  deps.upgrades?.route((path) => ROOM_COLLAB.test(path));
  deps.onRevoked?.((sessionId) => { preview?.closeForSession(sessionId); collabRooms?.closeForSession(sessionId); void deps.revokeSession?.(sessionId)?.catch(() => undefined); });
  deps.onClose?.(() => { preview?.closeAll(); collabRooms?.closeAll(); });
  const actorOf = (auth: RequestAuth, body: Record<string, unknown>, declining = false): LoopActor => {
    const bot = text(body.as_bot)?.trim();
    if (bot) {
      if (!deps.botExists(bot)) throw new LoopError(400, `unknown bot: ${bot}`);
      return { kind: "bot", id: bot };
    }
    if (serviceCaller(auth) && !declining) throw new LoopError(403, SERVICE_PERSON_REFUSAL);
    return { kind: "person", id: deps.person(auth) };
  };
  const roomPrincipal = (auth: RequestAuth, body: Record<string, unknown>): WorkspacePrincipal => {
    const bot = text(body.as_bot)?.trim();
    if (bot) {
      if (auth.kind === "session") throw new RoomError(403, "a signed-in person cannot act as a bot");
      if (!deps.botExists(bot)) throw new RoomError(400, `unknown bot: ${bot}`);
      return { kind: "bot", id: bot };
    }
    // Joining as a person requires that person's own session; a CLI or bot shell cannot claim another identity.
    if (auth.kind !== "session") throw new RoomError(403, "join a workspace room with your own sign-in");
    const id = auth.session.email ?? auth.session.label;
    if (!id) throw new RoomError(403, "the session has no person identity");
    return { kind: "human", id };
  };
  const roomFor = (taskId: string) => {
    if (!deps.rooms) throw new RoomError(404, "workspace rooms are not enabled");
    const task = loop.get(taskId);
    if (!task) throw new RoomError(404, `no task ${taskId}`);
    return deps.rooms.byTask(task.id) ?? deps.rooms.bind(task);
  };
  const synced = (taskId: string, room: WorkspaceRoom): WorkspaceRoom => {
    loop.syncWorkspaceOwnership(taskId, room.ownership);
    return room;
  };
  const epochOf = (body: Record<string, unknown>): number | undefined => {
    if (!("expected_epoch" in body)) return undefined;
    if (typeof body.expected_epoch !== "number" || !Number.isInteger(body.expected_epoch)) {
      throw new RoomError(400, "expected_epoch must be an integer");
    }
    return body.expected_epoch;
  };
  const targetOf = (body: Record<string, unknown>): WorkspacePrincipal => {
    const to = body.to as { kind?: unknown; id?: unknown } | undefined;
    if (!to || (to.kind !== "human" && to.kind !== "bot") || typeof to.id !== "string" || !to.id.trim()) {
      throw new RoomError(400, "to must be { kind: 'human' | 'bot', id }");
    }
    return { kind: to.kind, id: to.id.trim() };
  };
  const joinModeOf = (room: WorkspaceRoom, principal: WorkspacePrincipal): JoinMode => {
    return room.members.find((one) => one.principal.kind === principal.kind && one.principal.id === principal.id)?.join_mode ?? "watch";
  };
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const memoryPath = path === "/api/team-memory/proposals" || path.startsWith("/api/team-memory/proposals/");
    const wikiPath = path === "/api/team-wiki/proposals" || path.startsWith("/api/team-wiki/proposals/");
    if (path !== "/api/tasks" && !path.startsWith("/api/tasks/") && !(memoryPath && deps.memory) && !(wikiPath && deps.wiki)) return PASS;
    try {
      if (wikiPath && deps.wiki) {
        const wiki = deps.wiki;
        if (path === "/api/team-wiki/proposals" && method === "GET") return json(res, 200, { proposals: wiki.list() });
        if (path === "/api/team-wiki/proposals" && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const proposal = wiki.propose({
            project: text(body.project) ?? "", page: text(body.page) ?? "", text: text(body.text) ?? "",
            ...(text(body.title) ? { title: text(body.title)! } : {}), ...(text(body.summary) ? { summary: text(body.summary)! } : {}),
          }, actorOf(auth, body));
          return json(res, 201, { proposal });
        }
        let found = WIKI_PROPOSAL.exec(path);
        if (found && method === "GET") return json(res, 200, { proposal: wiki.get(found[1]!) });
        found = WIKI_DECIDE.exec(path);
        if (found && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const decision = body.decision === "approved" || body.decision === "denied" ? body.decision : null;
          if (!decision) return json(res, 400, { error: "decision must be approved or denied" });
          const sha = text(body.proposed_sha256);
          if (!sha) return json(res, 400, { error: "proposed_sha256 is required: approve the exact change you read" });
          const refused = decision === "approved" ? deps.approvalRefusal?.(auth) : null;
          if (refused) return json(res, 403, { error: refused });
          return json(res, 200, { proposal: wiki.decide(found[1]!, decision, sha, actorOf(auth, body, decision === "denied")) });
        }
        return json(res, 405, { error: `${method} ${path} is not a team wiki route` });
      }
      if (memoryPath && deps.memory) {
        const memory = deps.memory;
        if (path === "/api/team-memory/proposals" && method === "GET") return json(res, 200, { proposals: memory.list() });
        if (path === "/api/team-memory/proposals" && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const proposal = memory.propose({ project: text(body.project) ?? "", text: text(body.text) ?? "", ...(text(body.summary) ? { summary: text(body.summary)! } : {}) }, actorOf(auth, body));
          return json(res, 201, { proposal });
        }
        let found = PROPOSAL.exec(path);
        if (found && method === "GET") return json(res, 200, { proposal: memory.get(found[1]!) });
        found = DECIDE.exec(path);
        if (found && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const decision = body.decision === "approved" || body.decision === "denied" ? body.decision : null;
          if (!decision) return json(res, 400, { error: "decision must be approved or denied" });
          const sha = text(body.proposed_sha256);
          if (!sha) return json(res, 400, { error: "proposed_sha256 is required: approve the exact change you read" });
          const refused = decision === "approved" ? deps.approvalRefusal?.(auth) : null;
          if (refused) return json(res, 403, { error: refused });
          return json(res, 200, { proposal: memory.decide(found[1]!, decision, sha, actorOf(auth, body, decision === "denied")) });
        }
        return json(res, 405, { error: `${method} ${path} is not a team memory route` });
      }
      if (path === "/api/tasks" && method === "GET") return json(res, 200, { tasks: loop.list() });
      if (path === "/api/tasks" && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown>;
        const actor = actorOf(auth, body);
        const tags = Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : undefined;
        const task = loop.create({
          title: text(body.title) ?? "", project: text(body.project) ?? "",
          ...(text(body.description) !== undefined ? { description: text(body.description)! } : {}),
          ...(text(body.slug) ? { slug: text(body.slug)! } : {}),
          ...(text(body.room_id) ? { room_id: text(body.room_id)! } : {}),
          ...(text(body.base_branch) ? { base_branch: text(body.base_branch)! } : {}),
          ...(tags ? { tags } : {}),
          created_by: actor.kind === "bot" ? `bot:${actor.id}` : actor.id,
        }, actor);
        return json(res, 201, { task });
      }
      if (deps.rooms) {
        let roomPath = ROOM.exec(path);
        if (roomPath && method === "GET") return json(res, 200, { room: roomFor(roomPath[1]!) });
        roomPath = ROOM_JOIN.exec(path);
        if (roomPath && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const mode = text(body.join_mode) ?? "watch";
          return json(res, 200, { room: deps.rooms.join(roomFor(roomPath[1]!).id, roomPrincipal(auth, body), mode as JoinMode) });
        }
        roomPath = ROOM_LEAVE.exec(path);
        if (roomPath && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const room = roomFor(roomPath[1]!);
          const principal = roomPrincipal(auth, body);
          const left = deps.rooms.leave(room.id, principal);
          preview?.closeForRoom(room.id, principal.id);
          collabRooms?.closeForRoom(room.id, principal);
          return json(res, 200, { room: left });
        }
        roomPath = ROOM_MODE.exec(path);
        if (roomPath && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const mode = text(body.join_mode);
          if (!mode || !JOIN_MODES.includes(mode as JoinMode)) return json(res, 400, { error: `join_mode must be one of ${JOIN_MODES.join(", ")}` });
          return json(res, 200, { room: deps.rooms.setJoinMode(roomFor(roomPath[1]!).id, roomPrincipal(auth, body), mode as JoinMode) });
        }
        roomPath = ROOM_CLAIM.exec(path);
        if (roomPath && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const room = roomFor(roomPath[1]!);
          const principal = roomPrincipal(auth, body);
          const sessionId = auth.kind === "session" ? auth.session.id : null;
          return json(res, 200, { room: synced(roomPath[1]!, deps.rooms.claimExecution(room.id, principal, { session_id: sessionId, expected_epoch: epochOf(body) })) });
        }
        roomPath = ROOM_HANDOFF.exec(path);
        if (roomPath && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const room = roomFor(roomPath[1]!);
          return json(res, 200, { room: synced(roomPath[1]!, deps.rooms.handoff(room.id, roomPrincipal(auth, body), targetOf(body), epochOf(body))) });
        }
        roomPath = ROOM_RELEASE.exec(path);
        if (roomPath && method === "POST") {
          const body = (await readBody(req)) as Record<string, unknown>;
          const room = roomFor(roomPath[1]!);
          return json(res, 200, { room: synced(roomPath[1]!, deps.rooms.releaseExecution(room.id, roomPrincipal(auth, body), epochOf(body))) });
        }
        roomPath = ROOM_TAKEOVER.exec(path);
        if (roomPath && method === "POST") {
          if (!deps.takeover) return json(res, 503, { error: "workspace takeover runtime is not configured" });
          const body = (await readBody(req)) as Record<string, unknown>;
          const trigger = text(body.trigger);
          if (!trigger || !TAKEOVER_TRIGGERS.includes(trigger as TakeoverTrigger)) {
            return json(res, 400, { error: `trigger must be one of ${TAKEOVER_TRIGGERS.join(", ")}` });
          }
          const requester = roomPrincipal(auth, body);
          const to = targetOf(body);
          const expectedEpoch = epochOf(body);
          const isTeamLead = auth.scopes.includes("admin");
          const sessionId = auth.kind === "session" ? auth.session.id : null;
          const snapshotRef = text(body.snapshot_ref) ?? null;
          const result = await deps.takeover.executeTakeover({
            taskId: roomPath[1]!,
            trigger: trigger as TakeoverTrigger,
            requester,
            to,
            expectedEpoch,
            sessionId,
            isTeamLead,
            snapshotRef,
          });
          if (result.ok) return json(res, 200, { room: result.room, checkpoint: result.checkpoint });
          return json(res, result.status, {
            error: result.reason,
            recovery_pending: true,
            room: result.room,
            ...(result.dirty_files ? { dirty_files: result.dirty_files } : {}),
          });
        }
        roomPath = ROOM_RECOVERY_CLEAR.exec(path);
        if (roomPath && method === "POST") {
          if (auth.kind !== "session") throw new RoomError(403, "only a signed-in person can clear recovery-pending");
          const room = roomFor(roomPath[1]!);
          return json(res, 200, { room: synced(roomPath[1]!, deps.rooms.clearRecovery(room.id)) });
        }
        roomPath = ROOM_COLLAB.exec(path);
        if (roomPath && method === "GET") {
          if (!collabRooms || !collabServer) return json(res, 404, { error: "collaborative editing is not enabled" });
          const pending = deps.upgrades?.pending(req);
          if (!pending) return json(res, 426, { error: "WebSocket upgrade required" });
          if (!isSameOrigin(req)) return json(res, 403, { error: "forbidden: cross-origin request" });
          if (auth.kind !== "session") return json(res, 403, { error: "a signed-in person is required" });
          const id = auth.session.email ?? auth.session.label;
          if (!id) return json(res, 403, { error: "the session has no person identity" });
          const room = roomFor(roomPath[1]!);
          const principal: WorkspacePrincipal = { kind: "human", id };
          if (!deps.rooms.isMember(room.id, principal)) return json(res, 404, { error: "no such workspace room" });
          if (room.ownership.recovery_state.status === "recovery-pending") return json(res, 409, { error: "workspace is recovery-pending" });
          if (pending.socket.destroyed) return;
          pending.release();
          collabServer.handleUpgrade(req, pending.socket, pending.head, (ws) => {
            collabRooms.attach(room, ws, {
              clientId: `c-${randomUUID()}`,
              principal,
              sessionId: auth.session.id,
              joinMode: joinModeOf(room, principal),
            });
          });
          res.detachSocket(pending.socket);
          return;
        }
        roomPath = ROOM_DOC_PATCH.exec(path);
        if (roomPath && method === "POST") {
          if (!collabRooms) return json(res, 404, { error: "collaborative editing is not enabled" });
          const body = (await readBody(req)) as Record<string, unknown>;
          const principal = roomPrincipal(auth, body);
          if (principal.kind !== "bot") return json(res, 403, { error: "only a bot writes through the patch bridge" });
          const room = roomFor(roomPath[1]!);
          const relPath = text(body.relPath) ?? "";
          const baseVersion = Number.isInteger(body.baseVersion) ? (body.baseVersion as number) : -1;
          const replacements = Array.isArray(body.replacements) ? (body.replacements as CollabReplacement[]) : [];
          const result = collabRooms.applyBotPatch(room.id, principal.id, relPath, baseVersion, replacements);
          if (result.ok) return json(res, 200, { ok: true, version: result.version });
          return json(res, result.status, {
            error: result.error,
            currentVersion: result.currentVersion,
            ...(result.conflict ? { conflict: result.conflict } : {}),
          });
        }
      }
      let previewPath = PREVIEW_OPEN.exec(path);
      if (previewPath && method === "POST") {
        if (!preview) return json(res, 404, { error: "no such workspace preview" });
        const authorized = preview.authorize(auth, previewPath[1]!);
        if (!authorized.ok) return json(res, authorized.status, { error: authorized.error });
        return json(res, 200, await preview.open(authorized.decision));
      }
      previewPath = PREVIEW_SOCKET.exec(path);
      if (previewPath && method === "GET") {
        if (!preview || !previewServer) return json(res, 404, { error: "no such workspace preview" });
        const pending = deps.upgrades?.pending(req);
        if (!pending) return json(res, 426, { error: "WebSocket upgrade required" });
        if (!isSameOrigin(req)) return json(res, 403, { error: "forbidden: cross-origin request" });
        preview.recheck();
        const authorized = preview.authorize(auth, previewPath[1]!);
        if (!authorized.ok) return json(res, authorized.status, { error: authorized.error });
        if (pending.socket.destroyed) return;
        pending.release();
        previewServer.handleUpgrade(req, pending.socket, pending.head, (ws) => {
          preview.attach(ws, authorized.decision, auth);
        });
        res.detachSocket(pending.socket);
        return;
      }
      previewPath = PREVIEW_FILE.exec(path);
      if (previewPath && (method === "GET" || method === "HEAD")) {
        if (!preview) return json(res, 404, { error: "no such workspace preview" });
        preview.recheck();
        const authorized = preview.authorize(auth, previewPath[1]!);
        if (!authorized.ok) return json(res, authorized.status, { error: authorized.error });
        if (!preview.serve(res, authorized.decision.room, previewPath[2]!, method)) return json(res, 404, { error: "no such file" });
        return;
      }
      let m = TASK.exec(path);
      if (m && method === "GET") return json(res, 200, { task: loop.get(m[1]!) });
      if (m && method === "PATCH") {
        const body = (await readBody(req)) as Record<string, unknown>;
        const task = loop.patch(m[1]!, {
          ...(text(body.title) !== undefined ? { title: text(body.title)! } : {}),
          ...(text(body.description) !== undefined ? { description: text(body.description)! } : {}),
          ...("room_id" in body ? { room_id: text(body.room_id) ?? null } : {}),
          ...(Array.isArray(body.tags) ? { tags: body.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
          ...(text(body.status) !== undefined ? { status: text(body.status)! } : {}),
          ...(typeof body.diff_override === "boolean" ? { diff_override: body.diff_override } : {}),
        }, actorOf(auth, body));
        return json(res, 200, { task });
      }
      if (m && method === "DELETE") return json(res, 200, { deleted: loop.delete(m[1]!, { kind: "person", id: deps.person(auth) }) });
      m = TRANSITION.exec(path);
      if (m && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown>;
        return json(res, 200, { task: loop.transition(m[1]!, body as unknown as TransitionEvent, actorOf(auth, body)) });
      }
      m = REQUEST_APPROVAL.exec(path);
      if (m && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown>;
        return json(res, 200, { task: loop.requestDiffApproval(m[1]!, (text(body.action) ?? "push") as DiffAction, actorOf(auth, body)) });
      }
      m = APPROVE_DIFF.exec(path);
      if (m && method === "POST") {
        const body = (await readBody(req)) as Record<string, unknown>;
        const decision = body.decision === "approved" || body.decision === "denied" ? body.decision : null;
        if (!decision) return json(res, 400, { error: "decision must be approved or denied" });
        const sha = text(body.diff_sha256);
        if (!sha) return json(res, 400, { error: "diff_sha256 is required: approve the exact diff you read" });
        const refused = decision === "approved" ? deps.approvalRefusal?.(auth) : null;
        if (refused) return json(res, 403, { error: refused });
        return json(res, 200, { task: loop.decideDiffApproval(m[1]!, text(body.request_id) ?? "", decision, sha, actorOf(auth, body, decision === "denied")) });
      }
      return json(res, 405, { error: `${method} ${path} is not a task route` });
    } catch (error) {
      if (error instanceof LoopError || error instanceof RoomError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
