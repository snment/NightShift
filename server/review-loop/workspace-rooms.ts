import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { OwnedFile } from "../atomic.ts";
import {
  JOIN_MODES,
  type JoinMode,
  type WorkTask,
  type WorkspaceOwnership,
  type WorkspacePrincipal,
} from "./model.ts";

export const WORKSPACE_ROOMS_FILE = "workspace-rooms.json";

export class RoomError extends Error {
  readonly status: 400 | 403 | 404 | 409;

  constructor(status: 400 | 403 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

/** A task workspace member. The default join mode is `watch`; grants are explicit and revocable. */
export interface WorkspaceMember {
  principal: WorkspacePrincipal;
  join_mode: JoinMode;
  joined_at: number;
}

/** One room bound to one task's worktree. The room id is independent of `task.room_id`, which is a chat channel. */
export interface WorkspaceRoom {
  id: string;
  task_id: string;
  room_id: string | null;
  worktree_path: string;
  ownership: WorkspaceOwnership;
  members: WorkspaceMember[];
  created_at: number;
  updated_at: number;
}

export interface WorkspaceRoomReconciliation {
  bound: string[];
  pending: string[];
  cleared: string[];
}

export interface WorkspaceRoomStoreOptions {
  /** Injected so recovery can be tested without a real worktree. */
  exists?: (path: string) => boolean;
}

function freshOwnership(): WorkspaceOwnership {
  return {
    session_id: null,
    execution_owner: null,
    ownership_epoch: 0,
    last_owner_activity_at: 0,
    recovery_state: { status: "clean" },
  };
}

function samePrincipal(a: WorkspacePrincipal, b: WorkspacePrincipal): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function describe(principal: WorkspacePrincipal): string {
  return `${principal.kind}:${principal.id}`;
}

function requireEpoch(room: WorkspaceRoom, expected: number | undefined): void {
  if (expected !== undefined && expected !== room.ownership.ownership_epoch) {
    throw new RoomError(409, `ownership epoch changed: expected ${expected}, current ${room.ownership.ownership_epoch}`);
  }
}

function requireExecutable(room: WorkspaceRoom): void {
  if (room.ownership.recovery_state.status === "recovery-pending") {
    throw new RoomError(409, `workspace is recovery-pending: ${room.ownership.recovery_state.reason}`);
  }
}

/** Saved like work-tasks.json: the whole list, temp file, fsync, rename, owner-only, on every change. */
export class WorkspaceRoomStore {
  private readonly file: OwnedFile;
  private readonly exists: (path: string) => boolean;
  private readonly now: () => number;
  private rooms: WorkspaceRoom[] = [];

  constructor(path: string, options: WorkspaceRoomStoreOptions = {}, now: () => number = Date.now) {
    this.exists = options.exists ?? existsSync;
    this.now = now;
    this.file = new OwnedFile(path, { mode: 0o600 });
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) return;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed)) throw new Error(`${path} is not a workspace room list`);
    this.rooms = parsed as WorkspaceRoom[];
    this.file.loaded(JSON.stringify(this.rooms, null, 2));
  }

  list(): WorkspaceRoom[] {
    return this.rooms.map((room) => structuredClone(room));
  }

  get(roomId: string): WorkspaceRoom | undefined {
    const room = this.rooms.find((one) => one.id === roomId);
    return room ? structuredClone(room) : undefined;
  }

  byTask(taskId: string): WorkspaceRoom | undefined {
    const room = this.rooms.find((one) => one.task_id === taskId);
    return room ? structuredClone(room) : undefined;
  }

  /** Idempotent: a task with a worktree gets exactly one room, and binding never resets its ownership or members. */
  bind(task: WorkTask): WorkspaceRoom {
    if (!task.worktree_path) throw new RoomError(409, `task ${task.id} has no worktree yet`);
    const found = this.rooms.find((room) => room.task_id === task.id);
    if (found) {
      if (found.worktree_path === task.worktree_path && found.room_id === (task.room_id ?? null)) return structuredClone(found);
      return this.mutate(found.id, (room) => {
        room.worktree_path = task.worktree_path!;
        room.room_id = task.room_id ?? null;
      });
    }
    const at = this.now();
    const room: WorkspaceRoom = {
      id: `wr-${randomUUID()}`,
      task_id: task.id,
      room_id: task.room_id ?? null,
      worktree_path: task.worktree_path,
      ownership: freshOwnership(),
      members: [],
      created_at: at,
      updated_at: at,
    };
    this.save([...this.rooms, room]);
    return structuredClone(room);
  }

  join(roomId: string, principal: WorkspacePrincipal, mode: JoinMode = "watch"): WorkspaceRoom {
    if (!JOIN_MODES.includes(mode)) throw new RoomError(400, `unknown join mode: ${mode}`);
    if (!this.get(roomId)) throw new RoomError(404, `no workspace room ${roomId}`);
    if (this.rooms.find((room) => room.id === roomId)!.members.some((member) => samePrincipal(member.principal, principal))) return this.get(roomId)!;
    return this.mutate(roomId, (room) => {
      room.members.push({ principal: { ...principal }, join_mode: mode, joined_at: this.now() });
    });
  }

  isMember(roomId: string, principal: WorkspacePrincipal): boolean {
    const room = this.rooms.find((one) => one.id === roomId);
    return Boolean(room?.members.some((member) => samePrincipal(member.principal, principal)));
  }

  leave(roomId: string, principal: WorkspacePrincipal): WorkspaceRoom {
    if (!this.get(roomId)) throw new RoomError(404, `no workspace room ${roomId}`);
    return this.mutate(roomId, (room) => {
      room.members = room.members.filter((member) => !samePrincipal(member.principal, principal));
    });
  }

  setJoinMode(roomId: string, principal: WorkspacePrincipal, mode: JoinMode): WorkspaceRoom {
    if (!JOIN_MODES.includes(mode)) throw new RoomError(400, `unknown join mode: ${mode}`);
    if (!this.get(roomId)) throw new RoomError(404, `no workspace room ${roomId}`);
    return this.mutate(roomId, (room) => {
      const member = room.members.find((one) => samePrincipal(one.principal, principal));
      if (!member) throw new RoomError(404, `${describe(principal)} is not a member of ${roomId}`);
      member.join_mode = mode;
    });
  }

  /** Exactly one execution owner. A stale epoch is refused, so a fenced caller cannot claim after a transfer. */
  claimExecution(
    roomId: string,
    principal: WorkspacePrincipal,
    options: { session_id?: string | null; expected_epoch?: number } = {},
  ): WorkspaceRoom {
    const room = this.get(roomId);
    if (!room) throw new RoomError(404, `no workspace room ${roomId}`);
    requireExecutable(room);
    requireEpoch(room, options.expected_epoch);
    const owner = room.ownership.execution_owner;
    if (owner && !samePrincipal(owner, principal)) {
      throw new RoomError(409, `execution owner is ${describe(owner)}; hand off first`);
    }
    return this.mutate(roomId, (next) => {
      if (!owner || !samePrincipal(owner, principal)) next.ownership.ownership_epoch += 1;
      next.ownership.execution_owner = { ...principal };
      next.ownership.session_id = options.session_id ?? null;
      next.ownership.last_owner_activity_at = this.now();
    });
  }

  /** Explicit handoff bumps the epoch: command, terminal and commit calls from the old epoch are now fenced. */
  handoff(roomId: string, from: WorkspacePrincipal, to: WorkspacePrincipal, expectedEpoch?: number): WorkspaceRoom {
    const room = this.get(roomId);
    if (!room) throw new RoomError(404, `no workspace room ${roomId}`);
    requireExecutable(room);
    requireEpoch(room, expectedEpoch);
    const owner = room.ownership.execution_owner;
    if (!owner || !samePrincipal(owner, from)) throw new RoomError(409, `only the execution owner can hand off`);
    return this.mutate(roomId, (next) => {
      next.ownership.ownership_epoch += 1;
      next.ownership.execution_owner = { ...to };
      next.ownership.session_id = null;
      next.ownership.last_owner_activity_at = this.now();
    });
  }

  releaseExecution(roomId: string, principal: WorkspacePrincipal, expectedEpoch?: number): WorkspaceRoom {
    const room = this.get(roomId);
    if (!room) throw new RoomError(404, `no workspace room ${roomId}`);
    requireEpoch(room, expectedEpoch);
    const owner = room.ownership.execution_owner;
    if (!owner || !samePrincipal(owner, principal)) throw new RoomError(409, `only the execution owner can release execution`);
    return this.mutate(roomId, (next) => {
      next.ownership.ownership_epoch += 1;
      next.ownership.execution_owner = null;
      next.ownership.session_id = null;
      next.ownership.last_owner_activity_at = this.now();
    });
  }

  /** Step 1 of ordered takeover: bumps epoch and clears execution_owner before any process teardown starts. */
  fenceForTakeover(
    roomId: string,
    expectedEpoch?: number,
  ): { previousOwner: WorkspacePrincipal; previousEpoch: number; room: WorkspaceRoom } {
    const room = this.get(roomId);
    if (!room) throw new RoomError(404, `no workspace room ${roomId}`);
    requireExecutable(room);
    requireEpoch(room, expectedEpoch);
    const previousOwner = room.ownership.execution_owner;
    if (!previousOwner) {
      throw new RoomError(409, "workspace has no execution owner to take over; claim execution instead");
    }
    const previousEpoch = room.ownership.ownership_epoch;
    const fenced = this.mutate(roomId, (next) => {
      next.ownership.ownership_epoch += 1;
      next.ownership.execution_owner = null;
      next.ownership.session_id = null;
      next.ownership.last_owner_activity_at = this.now();
    });
    return { previousOwner, previousEpoch, room: fenced };
  }

  /** Step 4 of ordered takeover: assigns the new execution owner at the already-fenced epoch. */
  completeTakeover(
    roomId: string,
    to: WorkspacePrincipal,
    options: { expected_epoch: number; session_id?: string | null },
  ): WorkspaceRoom {
    const room = this.get(roomId);
    if (!room) throw new RoomError(404, `no workspace room ${roomId}`);
    requireExecutable(room);
    requireEpoch(room, options.expected_epoch);
    if (room.ownership.execution_owner !== null) {
      throw new RoomError(409, `execution owner already assigned to ${describe(room.ownership.execution_owner)}`);
    }
    return this.mutate(roomId, (next) => {
      next.ownership.execution_owner = { ...to };
      next.ownership.session_id = options.session_id ?? null;
      next.ownership.last_owner_activity_at = this.now();
    });
  }

  /** Only the owner's activity extends the inactivity clock; watchers and editors must not keep it alive. */
  touch(roomId: string, principal: WorkspacePrincipal): WorkspaceRoom {
    const room = this.get(roomId);
    if (!room) throw new RoomError(404, `no workspace room ${roomId}`);
    const owner = room.ownership.execution_owner;
    if (!owner || !samePrincipal(owner, principal)) return room;
    return this.mutate(roomId, (next) => {
      next.ownership.last_owner_activity_at = this.now();
    });
  }

  markRecoveryPending(roomId: string, reason: string, snapshotRef: string | null = null): WorkspaceRoom {
    if (!this.get(roomId)) throw new RoomError(404, `no workspace room ${roomId}`);
    return this.mutate(roomId, (room) => {
      room.ownership.recovery_state = { status: "recovery-pending", reason, snapshotRef, detectedAt: this.now() };
    });
  }

  clearRecovery(roomId: string): WorkspaceRoom {
    if (!this.get(roomId)) throw new RoomError(404, `no workspace room ${roomId}`);
    return this.mutate(roomId, (room) => {
      room.ownership.recovery_state = { status: "clean" };
    });
  }

  /** Binds worktrees that have no room yet and fences rooms whose task or worktree disappeared. Never auto-executes. */
  reconcile(tasks: readonly WorkTask[]): WorkspaceRoomReconciliation {
    const result: WorkspaceRoomReconciliation = { bound: [], pending: [], cleared: [] };
    const byTask = new Map(tasks.map((task) => [task.id, task]));
    for (const roomId of this.rooms.map((room) => room.id)) {
      const snapshot = this.get(roomId)!;
      const task = byTask.get(snapshot.task_id);
      const state = snapshot.ownership.recovery_state;
      if (!task) {
        if (state.status !== "recovery-pending") {
          this.markRecoveryPending(snapshot.id, "task-missing", null);
          result.pending.push(snapshot.id);
        }
        continue;
      }
      if (!task.worktree_path || !this.exists(task.worktree_path)) {
        if (state.status !== "recovery-pending") {
          this.markRecoveryPending(snapshot.id, task.worktree_path ? "worktree-missing" : "worktree-unassigned", null);
          result.pending.push(snapshot.id);
        }
        continue;
      }
      if (state.status === "recovery-pending" && (state.reason === "worktree-missing" || state.reason === "worktree-unassigned")) {
        this.clearRecovery(snapshot.id);
        result.cleared.push(snapshot.id);
      }
    }
    for (const task of tasks) {
      if (!task.worktree_path || !this.exists(task.worktree_path)) continue;
      if (this.rooms.some((room) => room.task_id === task.id)) continue;
      this.bind(task);
      result.bound.push(task.id);
    }
    return result;
  }

  remove(roomId: string): boolean {
    const rooms = this.rooms.filter((room) => room.id !== roomId);
    if (rooms.length === this.rooms.length) return false;
    this.save(rooms);
    return true;
  }

  private mutate(roomId: string, change: (room: WorkspaceRoom) => void): WorkspaceRoom {
    const index = this.rooms.findIndex((room) => room.id === roomId);
    if (index < 0) throw new RoomError(404, `no workspace room ${roomId}`);
    const next = structuredClone(this.rooms[index]!);
    change(next);
    next.updated_at = this.now();
    const rooms = [...this.rooms];
    rooms[index] = next;
    this.save(rooms);
    return structuredClone(next);
  }

  private save(rooms: WorkspaceRoom[]): void {
    this.file.write(JSON.stringify(rooms, null, 2));
    this.rooms = rooms;
  }
}
