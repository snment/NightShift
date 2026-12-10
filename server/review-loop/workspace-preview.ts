import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ServerResponse } from "node:http";

import type { RequestAuth } from "../request-auth.ts";
import type { WorkspacePrincipal } from "./model.ts";
import type { WorkspaceRoom, WorkspaceRoomStore } from "./workspace-rooms.ts";

/** A preview only ever serves files under its own room's worktree, never DATA_DIR, STATIC_DIR or a sibling worktree. */
export interface PreviewDecision {
  room: WorkspaceRoom;
  principal: WorkspacePrincipal;
  sessionId: string;
}

export type PreviewAuthorization =
  | { ok: true; decision: PreviewDecision }
  | { ok: false; status: 401 | 403 | 404 | 409; error: string };

export interface WorkspacePreviewDeps {
  rooms: WorkspaceRoomStore;
  isLive?(sessionId: string): boolean;
  /** Chat-room visibility, checked when the workspace room is bound to a chat channel. */
  visible?(auth: RequestAuth, room: WorkspaceRoom): boolean;
}

export interface PreviewSocket {
  close(): void;
  on?(event: string, listener: () => void): void;
}

interface PreviewSocketEntry {
  socket: PreviewSocket;
  roomId: string;
  sessionId: string;
  person: string;
  stillAllowed(): boolean;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8", ".map": "application/json; charset=utf-8",
};

function contained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Reads the worktree root from the room, not from the URL, so a guessed path cannot name another workspace. */
function resolvePreviewFile(root: string, relPath: string): string | null {
  if (relPath.includes("\0") || relPath.includes("\\")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return null;
  }
  const parts = decoded.split("/");
  if (parts.includes("..") || parts.some((part) => part.includes("\0"))) return null;
  const names = parts.filter((part) => part && part !== ".");
  if (names.length === 0) names.push("index.html");
  try {
    const realRoot = realpathSync(root);
    const candidate = resolve(realRoot, ...names);
    if (!contained(realRoot, candidate) || !existsSync(candidate)) return null;
    const real = realpathSync(candidate);
    if (!contained(realRoot, real) || !statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

export class WorkspacePreview {
  private readonly deps: WorkspacePreviewDeps;
  private readonly sockets = new Set<PreviewSocketEntry>();

  constructor(deps: WorkspacePreviewDeps) {
    this.deps = deps;
  }

  authorize(auth: RequestAuth, taskId: string): PreviewAuthorization {
    if (auth.kind !== "session") return { ok: false, status: 403, error: "a signed-in person is required" };
    const id = auth.session.email ?? auth.session.label;
    if (!id) return { ok: false, status: 403, error: "the session has no person identity" };
    if (this.deps.isLive && !this.deps.isLive(auth.session.id)) return { ok: false, status: 401, error: "session ended" };
    const room = this.deps.rooms.byTask(taskId);
    if (!room) return { ok: false, status: 404, error: "no such workspace preview" };
    if (room.ownership.recovery_state.status === "recovery-pending") {
      return { ok: false, status: 409, error: "workspace is recovery-pending" };
    }
    if (room.room_id && this.deps.visible && !this.deps.visible(auth, room)) {
      return { ok: false, status: 404, error: "no such workspace preview" };
    }
    const principal: WorkspacePrincipal = { kind: "human", id };
    if (!this.deps.rooms.isMember(room.id, principal)) return { ok: false, status: 404, error: "no such workspace preview" };
    return { ok: true, decision: { room, principal, sessionId: auth.session.id } };
  }

  /** Returns false only when the path is not a file this room is allowed to serve. */
  serve(res: ServerResponse, room: WorkspaceRoom, relPath: string, method: string): boolean {
    const file = resolvePreviewFile(room.worktree_path, relPath);
    if (!file) return false;
    const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
    res.setHeader("content-type", MIME[ext] ?? "application/octet-stream");
    res.setHeader("content-security-policy", "default-src 'none'; sandbox");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cache-control", "no-store");
    res.writeHead(200);
    res.end(method === "HEAD" ? undefined : readFileSync(file));
    return true;
  }

  stillAllowed(decision: PreviewDecision, auth: RequestAuth): () => boolean {
    const { room, principal, sessionId } = decision;
    return () => Boolean(
      (!this.deps.isLive || this.deps.isLive(sessionId))
      && this.deps.rooms.isMember(room.id, principal)
      && (!room.room_id || !this.deps.visible || this.deps.visible(auth, room)),
    );
  }

  attach(socket: PreviewSocket, decision: PreviewDecision, auth: RequestAuth): void {
    const entry: PreviewSocketEntry = {
      socket,
      roomId: decision.room.id,
      sessionId: decision.sessionId,
      person: decision.principal.id,
      stillAllowed: this.stillAllowed(decision, auth),
    };
    this.sockets.add(entry);
    socket.on?.("close", () => this.sockets.delete(entry));
  }

  get size(): number {
    return this.sockets.size;
  }

  /** Called on every preview request and on revocation: a member removed while a socket is open loses it at once. */
  recheck(): number {
    let closed = 0;
    for (const entry of this.sockets) {
      if (entry.stillAllowed()) continue;
      entry.socket.close();
      this.sockets.delete(entry);
      closed += 1;
    }
    return closed;
  }

  closeForSession(sessionId: string): number {
    return this.closeWhere((entry) => entry.sessionId === sessionId);
  }

  closeForPerson(person: string): number {
    return this.closeWhere((entry) => entry.person === person);
  }

  closeForRoom(roomId: string, person?: string): number {
    return this.closeWhere((entry) => entry.roomId === roomId && (!person || entry.person === person));
  }

  closeAll(): number {
    return this.closeWhere(() => true);
  }

  private closeWhere(match: (entry: PreviewSocketEntry) => boolean): number {
    let closed = 0;
    for (const entry of this.sockets) {
      if (!match(entry)) continue;
      entry.socket.close();
      this.sockets.delete(entry);
      closed += 1;
    }
    return closed;
  }
}
