import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import type { JoinMode, WorkTask } from "./model.ts";
import { RoomError, WorkspaceRoomStore } from "./workspace-rooms.ts";

let root: string;
let clock: number;
let present: Set<string>;
let store: WorkspaceRoomStore;
let file: string;

function task(id: string, worktree: string | null, roomId: string | null = null): WorkTask {
  return {
    id, slug: id, title: id, description: "", project: "/repo", room_id: roomId,
    owner_bot_id: null, status: "To Do", tags: [], research_path: null, handoff_path: null,
    branch: `feat/${id}`, base_branch: "main", worktree_path: worktree,
    review_round: 0, review_notes: null, reviewed_head: null, diff_override: false,
    blocked_reason: null, token_usage: {}, approvals: [], created_by: "t", created_at: 1, updated_at: 1,
  };
}

function failure(fn: () => unknown): RoomError {
  try {
    fn();
  } catch (error) {
    if (error instanceof RoomError) return error;
    throw error;
  }
  throw new Error("expected a RoomError");
}

const human = (id: string) => ({ kind: "human" as const, id });
const bot = (id: string) => ({ kind: "bot" as const, id });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nightshift-rooms-"));
  clock = 1_000;
  present = new Set<string>();
  file = join(root, "workspace-rooms.json");
  store = new WorkspaceRoomStore(file, { exists: (path) => present.has(path) }, () => clock);
});

afterEach(() => removeTempDir(root));

describe("WorkspaceRoomStore", () => {
  it("binds one idempotent room per task and survives a reload", () => {
    present.add("/wt/a");
    const first = store.bind(task("a", "/wt/a", "chat-1"));
    expect(first).toMatchObject({ task_id: "a", room_id: "chat-1", worktree_path: "/wt/a" });
    expect(first.ownership).toEqual({
      session_id: null, execution_owner: null, ownership_epoch: 0,
      last_owner_activity_at: 0, recovery_state: { status: "clean" },
    });
    clock = 2_000;
    expect(store.bind(task("a", "/wt/a", "chat-1"))).toEqual(first);
    const reloaded = new WorkspaceRoomStore(file, { exists: (path) => present.has(path) }, () => clock);
    expect(reloaded.byTask("a")).toEqual(first);
    expect(() => store.bind(task("b", null))).toThrow(RoomError);
  });

  it("keeps membership explicit and revocable", () => {
    present.add("/wt/a");
    const room = store.bind(task("a", "/wt/a"));
    expect(store.join(room.id, human("ada"))).toMatchObject({ members: [{ principal: human("ada"), join_mode: "watch" }] });
    store.join(room.id, human("ada"), "edit");
    expect(store.get(room.id)!.members).toHaveLength(1);
    expect(store.setJoinMode(room.id, human("ada"), "edit").members[0]!.join_mode).toBe("edit");
    expect(store.leave(room.id, human("ada")).members).toHaveLength(0);
    expect(failure(() => store.setJoinMode(room.id, human("ada"), "watch")).status).toBe(404);
    expect(failure(() => store.join("missing", human("ada"))).status).toBe(404);
    expect(failure(() => store.join(room.id, human("ada"), "admin" as JoinMode)).status).toBe(400);
  });

  it("allows one execution owner, fences stale epochs and hands off explicitly", () => {
    present.add("/wt/a");
    const room = store.bind(task("a", "/wt/a"));
    clock = 5_000;
    const claimed = store.claimExecution(room.id, human("ada"), { session_id: "sess-1" });
    expect(claimed.ownership).toMatchObject({
      execution_owner: human("ada"), ownership_epoch: 1, session_id: "sess-1", last_owner_activity_at: 5_000,
    });
    expect(failure(() => store.claimExecution(room.id, bot("builder"))).status).toBe(409);
    expect(failure(() => store.claimExecution(room.id, human("ada"), { expected_epoch: 0 })).status).toBe(409);
    expect(store.claimExecution(room.id, human("ada"), { expected_epoch: 1 }).ownership.ownership_epoch).toBe(1);
    clock = 6_000;
    expect(store.touch(room.id, human("ada")).ownership.last_owner_activity_at).toBe(6_000);
    expect(store.touch(room.id, human("grace")).ownership.last_owner_activity_at).toBe(6_000);
    const handed = store.handoff(room.id, human("ada"), bot("builder"), 1);
    expect(handed.ownership).toMatchObject({ execution_owner: bot("builder"), ownership_epoch: 2, session_id: null });
    expect(failure(() => store.releaseExecution(room.id, human("ada"), 1)).status).toBe(409);
    expect(failure(() => store.handoff(room.id, human("grace"), human("ada"))).status).toBe(409);
    const released = store.releaseExecution(room.id, bot("builder"), 2);
    expect(released.ownership).toMatchObject({ execution_owner: null, ownership_epoch: 3 });
  });

  it("holds a recovery-pending workspace out of execution and lets a person clear it", () => {
    present.add("/wt/a");
    const room = store.bind(task("a", "/wt/a"));
    const pending = store.markRecoveryPending(room.id, "interrupted-write", "refs/nightshift/snapshots/a");
    expect(pending.ownership.recovery_state).toMatchObject({ status: "recovery-pending", reason: "interrupted-write" });
    expect(failure(() => store.claimExecution(room.id, human("ada"))).status).toBe(409);
    expect(failure(() => store.handoff(room.id, human("ada"), bot("builder"))).status).toBe(409);
    expect(store.clearRecovery(room.id).ownership.recovery_state).toEqual({ status: "clean" });
    expect(store.claimExecution(room.id, human("ada")).ownership.execution_owner).toEqual(human("ada"));
  });

  it("reconciles worktrees on restart without silently executing a stale one", () => {
    present.add("/wt/a");
    present.add("/wt/b");
    const missing = store.bind(task("gone", "/wt/gone"));
    store.bind(task("a", "/wt/a"));
    const result = store.reconcile([task("a", "/wt/a"), task("b", "/wt/b")]);
    expect(result.bound).toEqual(["b"]);
    expect(result.pending).toContain(missing.id);
    expect(store.byTask("gone")!.ownership.recovery_state).toMatchObject({ status: "recovery-pending", reason: "task-missing" });
    expect(store.byTask("a")!.ownership.recovery_state.status).toBe("clean");

    present.add("/wt/b");
    const recovered = store.reconcile([task("a", "/wt/a"), task("b", "/wt/b"), task("gone", "/wt/gone")]);
    expect(recovered.cleared).toHaveLength(0);
    expect(store.byTask("gone")!.ownership.recovery_state.status).toBe("recovery-pending");

    present.delete("/wt/a");
    expect(store.reconcile([task("a", "/wt/a")]).pending).toContain(store.byTask("a")!.id);
    present.add("/wt/a");
    expect(store.reconcile([task("a", "/wt/a")]).cleared).toContain(store.byTask("a")!.id);
  });
});
