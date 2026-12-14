import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import type { WorkspaceOwnership, WorkspacePrincipal } from "./model.ts";
import { RoomError, type WorkspaceRoom, type WorkspaceRoomStore } from "./workspace-rooms.ts";

export const INACTIVITY_TAKEOVER_MS = 3_600_000;
export const TAKEOVER_TRIGGERS = ["handoff", "away", "team-lead", "inactivity", "human-reclaim"] as const;
export type TakeoverTrigger = typeof TAKEOVER_TRIGGERS[number];

const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const MAX_SCAN_DEPTH = 8;

export interface WorkspaceRuntimeControl {
  stopAndConfirm(
    taskId: string,
    epoch: number,
    options?: { timeoutMs?: number },
  ): Promise<{ stopped: boolean; reason?: string }>;
  rotateGateToken?(taskId: string, previousEpoch: number, newEpoch: number, nextOwnerId?: string): void;
}

export type InterruptedWriteCheck =
  | { clean: true }
  | { clean: false; reason: string; files: string[] };

export interface TakeoverCheckpoint {
  room_id: string;
  task_id: string;
  previous_owner: WorkspacePrincipal;
  new_owner: WorkspacePrincipal;
  trigger: TakeoverTrigger;
  previous_epoch: number;
  new_epoch: number;
  dirty_files: string[];
  captured_at: number;
}

export interface TakeoverRequest {
  taskId: string;
  trigger: TakeoverTrigger;
  requester: WorkspacePrincipal;
  to: WorkspacePrincipal;
  expectedEpoch?: number;
  sessionId?: string | null;
  isTeamLead?: boolean;
  snapshotRef?: string | null;
}

export type TakeoverResult =
  | { ok: true; room: WorkspaceRoom; checkpoint: TakeoverCheckpoint }
  | { ok: false; status: 409; recovery_pending: true; room: WorkspaceRoom; reason: string; dirty_files?: string[] };

export interface WorkspaceTakeoverDeps {
  rooms: WorkspaceRoomStore;
  runtime: WorkspaceRuntimeControl;
  now?: () => number;
  isAway?: (personId: string) => boolean;
  syncOwnership?: (taskId: string, ownership: WorkspaceOwnership) => void;
  onFenced?: (room: WorkspaceRoom, previousOwner: WorkspacePrincipal) => void;
  onTakeover?: (checkpoint: TakeoverCheckpoint) => void;
  checkDirtyWrite?: (worktreePath: string) => string | null;
  listDirtyFiles?: (worktreePath: string) => string[];
  stopTimeoutMs?: number;
}

function samePrincipal(a: WorkspacePrincipal, b: WorkspacePrincipal): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function gitIndexLockPresent(worktreePath: string): boolean {
  const gitEntry = join(worktreePath, ".git");
  if (!existsSync(gitEntry)) return false;
  try {
    const stat = statSync(gitEntry);
    if (stat.isDirectory()) return existsSync(join(gitEntry, "index.lock"));
    if (stat.isFile()) {
      const content = readFileSync(gitEntry, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) {
        const gitDir = resolve(worktreePath, match[1].trim());
        return existsSync(join(gitDir, "index.lock"));
      }
    }
  } catch {
    return true;
  }
  return false;
}

function findLeftoverTempFiles(root: string, dir: string, depth: number, found: string[]): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      findLeftoverTempFiles(root, full, depth + 1, found);
    } else if (entry.name.includes(".omb-tmp-") || entry.name.includes(".ns-tmp-")) {
      found.push(relative(root, full).replace(/\\/g, "/"));
    }
  }
}

/** Detects interrupted git or atomic-flush state before handing a worktree to the incoming execution owner. */
export function detectInterruptedWrite(
  worktreePath: string,
  options?: { checkDirtyWrite?: (worktreePath: string) => string | null },
): InterruptedWriteCheck {
  if (!existsSync(worktreePath)) {
    return { clean: false, reason: "worktree-missing", files: [] };
  }
  if (gitIndexLockPresent(worktreePath)) {
    return { clean: false, reason: "git-index-lock", files: [".git/index.lock"] };
  }
  const tempFiles: string[] = [];
  findLeftoverTempFiles(worktreePath, worktreePath, 0, tempFiles);
  if (tempFiles.length > 0) {
    return { clean: false, reason: "partial-temp-files", files: tempFiles };
  }
  const externalReason = options?.checkDirtyWrite?.(worktreePath);
  if (externalReason) {
    return { clean: false, reason: externalReason, files: [] };
  }
  return { clean: true };
}

/** Enforces REL-19 ordered 4-step takeover: fence -> stop & confirm -> rotate token -> inspect & checkpoint. */
export class WorkspaceTakeoverCoordinator {
  private readonly deps: WorkspaceTakeoverDeps;
  private readonly now: () => number;
  private readonly inFlight = new Set<string>();

  constructor(deps: WorkspaceTakeoverDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  async executeTakeover(req: TakeoverRequest): Promise<TakeoverResult> {
    if (!TAKEOVER_TRIGGERS.includes(req.trigger)) {
      throw new RoomError(400, `unknown takeover trigger: ${String(req.trigger)}`);
    }
    const room = this.deps.rooms.byTask(req.taskId);
    if (!room) throw new RoomError(404, `no workspace room for task ${req.taskId}`);
    if (this.inFlight.has(room.id)) {
      throw new RoomError(409, "takeover already in progress");
    }
    if (room.ownership.recovery_state.status === "recovery-pending") {
      throw new RoomError(409, `workspace is recovery-pending: ${room.ownership.recovery_state.reason}`);
    }
    if (req.expectedEpoch !== undefined && req.expectedEpoch !== room.ownership.ownership_epoch) {
      throw new RoomError(409, `ownership epoch changed: expected ${req.expectedEpoch}, current ${room.ownership.ownership_epoch}`);
    }
    const owner = room.ownership.execution_owner;
    if (!owner) {
      throw new RoomError(409, "workspace has no execution owner to take over; claim execution instead");
    }
    this.assertTriggerAllowed(req, room, owner);

    this.inFlight.add(room.id);
    try {
      // Step 1: Fence immediately so server-mediated calls from the old epoch are rejected before teardown completes.
      const { previousOwner, previousEpoch, room: fenced } = this.deps.rooms.fenceForTakeover(room.id, req.expectedEpoch);
      this.deps.syncOwnership?.(req.taskId, fenced.ownership);
      this.deps.onFenced?.(fenced, previousOwner);

      // Step 2: Stop outgoing owner's container/process tree and confirm exit before allowing incoming work.
      let stopResult: { stopped: boolean; reason?: string };
      try {
        stopResult = await this.deps.runtime.stopAndConfirm(req.taskId, previousEpoch, {
          timeoutMs: this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
        });
      } catch (error) {
        stopResult = { stopped: false, reason: error instanceof Error ? error.message : String(error) };
      }
      if (!stopResult.stopped) {
        const reason = stopResult.reason || "outgoing-container-stop-timeout";
        const pending = this.deps.rooms.markRecoveryPending(room.id, reason, req.snapshotRef ?? null);
        this.deps.syncOwnership?.(req.taskId, pending.ownership);
        return { ok: false, status: 409, recovery_pending: true, room: pending, reason };
      }

      // Step 3: Rotate harness gate credentials for the fenced epoch.
      this.deps.runtime.rotateGateToken?.(req.taskId, previousEpoch, fenced.ownership.ownership_epoch, req.to.id);

      // Step 4: Inspect worktree for interrupted writes before handing execution ownership to the incoming owner.
      const writeCheck = detectInterruptedWrite(fenced.worktree_path, { checkDirtyWrite: this.deps.checkDirtyWrite });
      if (!writeCheck.clean) {
        const reason = `interrupted-write: ${writeCheck.reason}`;
        const pending = this.deps.rooms.markRecoveryPending(room.id, reason, req.snapshotRef ?? null);
        this.deps.syncOwnership?.(req.taskId, pending.ownership);
        return {
          ok: false,
          status: 409,
          recovery_pending: true,
          room: pending,
          reason,
          ...(writeCheck.files.length > 0 ? { dirty_files: writeCheck.files } : {}),
        };
      }

      const completed = this.deps.rooms.completeTakeover(room.id, req.to, {
        expected_epoch: fenced.ownership.ownership_epoch,
        session_id: req.sessionId ?? null,
      });
      this.deps.syncOwnership?.(req.taskId, completed.ownership);

      const checkpoint: TakeoverCheckpoint = {
        room_id: completed.id,
        task_id: req.taskId,
        previous_owner: previousOwner,
        new_owner: { ...req.to },
        trigger: req.trigger,
        previous_epoch: previousEpoch,
        new_epoch: completed.ownership.ownership_epoch,
        dirty_files: this.deps.listDirtyFiles?.(completed.worktree_path) ?? [],
        captured_at: this.now(),
      };
      this.deps.onTakeover?.(checkpoint);
      return { ok: true, room: completed, checkpoint };
    } finally {
      this.inFlight.delete(room.id);
    }
  }

  private assertTriggerAllowed(req: TakeoverRequest, room: WorkspaceRoom, owner: WorkspacePrincipal): void {
    switch (req.trigger) {
      case "handoff":
        if (!samePrincipal(owner, req.requester)) {
          throw new RoomError(403, "only the execution owner can hand off");
        }
        return;
      case "away":
        if (owner.kind !== "human" || this.deps.isAway?.(owner.id) !== true) {
          throw new RoomError(409, "current execution owner is not marked away");
        }
        return;
      case "team-lead":
        if (req.isTeamLead !== true) {
          throw new RoomError(403, "team lead authority required for override takeover");
        }
        return;
      case "inactivity":
        if (this.now() - room.ownership.last_owner_activity_at < INACTIVITY_TAKEOVER_MS) {
          throw new RoomError(409, "execution owner has not been inactive for 1 hour");
        }
        return;
      case "human-reclaim":
        if (owner.kind !== "bot" || req.requester.kind !== "human" || req.to.kind !== "human" || req.requester.id !== req.to.id) {
          throw new RoomError(409, "human-reclaim requires a human reclaiming a bot-owned workspace");
        }
        return;
    }
  }
}
