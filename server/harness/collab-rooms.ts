import { ChangeSet } from "@codemirror/state";

import type { WorkspacePrincipal } from "../review-loop/model.ts";
import type { WorkspaceRoom, WorkspaceRoomStore } from "../review-loop/workspace-rooms.ts";
import { WorkspaceDocRegistry, type CollabConflict, type CollabReplacement } from "./collab-doc.ts";

/** A minimal socket surface so tests can use an in-memory stand-in instead of a real WebSocket. */
export interface CollabSocket {
  send(data: string): void;
  close(): void;
  on?(event: string, listener: (...args: any[]) => void): void;
}

export interface CollabMember {
  clientId: string;
  principal: WorkspacePrincipal;
  sessionId: string;
  joinMode: string;
}

export interface CollabRoomTransportDeps {
  rooms: WorkspaceRoomStore;
  docs: WorkspaceDocRegistry;
  now?: () => number;
}

interface ConnectedMember {
  socket: CollabSocket;
  member: CollabMember;
  openDocs: Set<string>;
}

const EDIT_MODES = new Set(["edit"]);

function samePrincipal(a: WorkspacePrincipal, b: WorkspacePrincipal): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/** True when `principal` may push edits to a room's documents (REL-19 join-mode matrix). */
function canEdit(room: WorkspaceRoom, principal: WorkspacePrincipal): boolean {
  const owner = room.ownership.execution_owner;
  if (owner && samePrincipal(owner, principal)) return true;
  return room.members.some((one) => samePrincipal(one.principal, principal) && EDIT_MODES.has(one.join_mode));
}

/** The room WebSocket transport: server-authoritative OT over `WorkspaceDocRegistry` for live-join editing (REL-02/REL-19). */
export class CollabRoomTransport {
  private readonly deps: CollabRoomTransportDeps;
  private readonly members = new Map<string, Set<ConnectedMember>>();
  private readonly now: () => number;

  constructor(deps: CollabRoomTransportDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  size(roomId?: string): number {
    if (roomId === undefined) {
      let total = 0;
      for (const set of this.members.values()) total += set.size;
      return total;
    }
    return this.members.get(roomId)?.size ?? 0;
  }

  attach(room: WorkspaceRoom, socket: CollabSocket, member: CollabMember): void {
    const connected: ConnectedMember = { socket, member, openDocs: new Set() };
    let set = this.members.get(room.id);
    if (!set) {
      set = new Set();
      this.members.set(room.id, set);
    }
    set.add(connected);
    socket.on?.("close", () => {
      set.delete(connected);
      if (set.size === 0) this.members.delete(room.id);
      this.broadcastPresence(room.id);
    });
    socket.on?.("message", (data) => this.handleMessage(room.id, member.clientId, data));
    this.send(socket, {
      type: "hello",
      roomId: room.id,
      principal: member.principal,
      joinMode: member.joinMode,
      epoch: room.ownership.ownership_epoch,
      canEdit: canEdit(room, member.principal),
    });
    this.broadcastPresence(room.id);
  }

  /** Dispatches one client message. Never throws: a bad message is answered with an error, not a crash. */
  handleMessage(roomId: string, clientId: string, raw: unknown): void {
    const connected = this.find(roomId, clientId);
    if (!connected) return;
    const room = this.deps.rooms.get(roomId);
    if (!room || room.ownership.recovery_state.status === "recovery-pending") {
      this.send(connected.socket, { type: "error", error: "workspace is unavailable" });
      return;
    }
    const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : "";
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.send(connected.socket, { type: "error", error: "invalid JSON message" });
      return;
    }
    const msg = (message ?? {}) as Record<string, unknown>;
    switch (msg.type) {
      case "open":
        this.open(room, connected, msg);
        return;
      case "update":
        this.update(room, connected, msg);
        return;
      case "flush":
        this.flush(room, connected);
        return;
      case "resolveConflict":
        this.resolveConflict(room, connected, msg);
        return;
      case "ping":
        this.send(connected.socket, { type: "pong", at: this.now() });
        return;
      default:
        this.send(connected.socket, { type: "error", error: `unknown message type: ${String(msg.type)}` });
        return;
    }
  }

  /** Broadcasts an authoritative update to every member except the sender (which gets its own ack). */
  broadcastUpdate(
    roomId: string,
    relPath: string,
    version: number,
    changes: ChangeSet,
    author: WorkspacePrincipal,
    fromClientId: string,
  ): void {
    const json = changes.toJSON();
    for (const connected of Array.from(this.members.get(roomId) ?? [])) {
      if (!connected.openDocs.has(relPath)) continue;
      this.send(connected.socket, {
        type: "update",
        relPath,
        version,
        changes: json,
        author,
        clientId: fromClientId,
      });
    }
  }

  /** Mediated bot write (REL-19 §4.2): applies a bot patch against the authoritative doc and broadcasts to editors. */
  applyBotPatch(
    roomId: string,
    botId: string,
    relPath: string,
    baseVersion: number,
    replacements: CollabReplacement[],
  ): { ok: true; version: number } | { ok: false; status: number; error: string; conflict?: CollabConflict; currentVersion: number } {
    const room = this.deps.rooms.get(roomId);
    if (!room) return { ok: false, status: 404, error: "no such workspace room", currentVersion: 0 };
    if (room.ownership.recovery_state.status === "recovery-pending") {
      return { ok: false, status: 409, error: "workspace is recovery-pending", currentVersion: 0 };
    }
    let doc;
    try {
      doc = this.deps.docs.open(room.id, room.worktree_path, relPath);
    } catch (error) {
      return { ok: false, status: 400, error: error instanceof Error ? error.message : String(error), currentVersion: 0 };
    }
    const result = doc.applyBotPatch({ botId, baseVersion, replacements });
    if (!result.ok) return result;
    this.broadcastUpdate(room.id, doc.relPath, result.version, result.appliedChanges, { kind: "bot", id: botId }, `bot:${botId}`);
    doc.flushToDisk();
    return { ok: true, version: result.version };
  }

  closeForSession(sessionId: string): number {
    return this.closeWhere((member) => member.member.sessionId === sessionId);
  }  closeForPrincipal(principal: WorkspacePrincipal): number {
    return this.closeWhere((member) => samePrincipal(member.member.principal, principal));
  }

  closeForRoom(roomId: string, principal?: WorkspacePrincipal): number {
    return this.closeWhere((member, room) => room === roomId && (!principal || samePrincipal(member.member.principal, principal)));
  }

  closeAll(): number {
    return this.closeWhere(() => true);
  }

  private open(room: WorkspaceRoom, connected: ConnectedMember, msg: Record<string, unknown>): void {
    const relPath = typeof msg.relPath === "string" ? msg.relPath : "";
    try {
      const doc = this.deps.docs.open(room.id, room.worktree_path, relPath, { allowCreate: msg.allowCreate === true });
      connected.openDocs.add(doc.relPath);
      this.send(connected.socket, { type: "snapshot", relPath: doc.relPath, version: doc.version, text: doc.text });
    } catch (error) {
      this.send(connected.socket, { type: "error", error: error instanceof Error ? error.message : String(error) });
    }
  }

  private update(room: WorkspaceRoom, connected: ConnectedMember, msg: Record<string, unknown>): void {
    if (!canEdit(room, connected.member.principal)) {
      this.send(connected.socket, { type: "error", error: "not allowed to edit this workspace" });
      return;
    }
    const relPath = typeof msg.relPath === "string" ? msg.relPath : "";
    const baseVersion = Number.isInteger(msg.baseVersion) ? (msg.baseVersion as number) : -1;
    const doc = this.deps.docs.get(room.id, relPath) ?? (() => {
      try {
        return this.deps.docs.open(room.id, room.worktree_path, relPath);
      } catch {
        return undefined;
      }
    })();
    if (!doc) {
      this.send(connected.socket, { type: "error", error: `cannot open file: ${relPath}` });
      return;
    }
    connected.openDocs.add(doc.relPath);
    let changes: ChangeSet;
    try {
      changes = ChangeSet.fromJSON(msg.changes);
    } catch (error) {
      this.send(connected.socket, { type: "error", error: `invalid changes: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    const result = doc.pushHumanUpdate({
      clientId: connected.member.clientId,
      author: connected.member.principal,
      baseVersion,
      changes,
    });
    if (!result.ok) {
      this.send(connected.socket, { type: "error", error: result.error, currentVersion: result.currentVersion });
      return;
    }
    this.send(connected.socket, {
      type: "ack",
      relPath: doc.relPath,
      version: result.version,
      changes: result.mappedChanges.toJSON(),
      missedUpdates: result.missedUpdates.length,
    });
    this.broadcastUpdate(room.id, doc.relPath, result.version, result.mappedChanges, connected.member.principal, connected.member.clientId);
  }

  private flush(room: WorkspaceRoom, connected: ConnectedMember): void {
    if (!canEdit(room, connected.member.principal) && !samePrincipal(room.ownership.execution_owner ?? { kind: "human", id: "" }, connected.member.principal)) {
      this.send(connected.socket, { type: "error", error: "not allowed to flush this workspace" });
      return;
    }
    const results = this.deps.docs.flushRoom(room.id);
    for (const connectedMember of Array.from(this.members.get(room.id) ?? [])) {
      this.send(connectedMember.socket, {
        type: "flushed",
        paths: results.map((result) => ({ relPath: result.path, sha256: result.sha256, bytes: result.bytes })),
      });
    }
  }

  private resolveConflict(room: WorkspaceRoom, connected: ConnectedMember, msg: Record<string, unknown>): void {
    const relPath = typeof msg.relPath === "string" ? msg.relPath : "";
    const conflictId = typeof msg.conflictId === "string" ? msg.conflictId : "";
    const doc = this.deps.docs.get(room.id, relPath);
    if (!doc || !doc.resolveConflict(conflictId)) {
      this.send(connected.socket, { type: "error", error: "no such conflict" });
      return;
    }
    this.send(connected.socket, { type: "conflictResolved", relPath: doc.relPath, conflictId });
  }

  private find(roomId: string, clientId: string): ConnectedMember | undefined {
    const set = this.members.get(roomId);
    if (!set) return undefined;
    for (const connected of set) if (connected.member.clientId === clientId) return connected;
    return undefined;
  }

  private broadcastPresence(roomId: string): void {
    const set = this.members.get(roomId);
    const members = Array.from(set ?? []).map((connected) => ({
      clientId: connected.member.clientId,
      principal: connected.member.principal,
      joinMode: connected.member.joinMode,
    }));
    for (const connected of Array.from(set ?? [])) {
      this.send(connected.socket, { type: "presence", members });
    }
  }

  private send(socket: CollabSocket, message: Record<string, unknown>): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // A socket that closed mid-send is dropped by its close handler.
    }
  }

  private closeWhere(match: (member: ConnectedMember, roomId: string) => boolean): number {
    let closed = 0;
    for (const [roomId, set] of this.members) {
      for (const connected of Array.from(set)) {
        if (!match(connected, roomId)) continue;
        connected.socket.close();
        set.delete(connected);
        closed += 1;
      }
      if (set.size === 0) this.members.delete(roomId);
    }
    return closed;
  }
}
