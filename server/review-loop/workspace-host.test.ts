import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  workspaceContainerName,
  WorkspaceContainerManager,
  type WorkspaceInspectRecord,
} from "../harness/workspace-container.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { TaskGit } from "./git.ts";
import { createNightShift, type LoopStore } from "./host.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nightshift-ws-host-"));
});

afterEach(() => {
  removeTempDir(root);
});

const stubGit: TaskGit = {
  ensureBranch: (_repo, _branch, _base, worktree) => worktree,
  head: () => "abc123",
  diffStat: () => ({ files: 0, lines: 0, paths: [] }),
  diff: () => "",
  readFile: () => null,
};

function fakeStore(): LoopStore {
  const bots = ["Researcher", "Builder", "Reviewer", "Keeper"].map((name) => ({
    id: `id-${name}`,
    name,
    color: "blue" as never,
    threadId: `t-${name}`,
  }));
  return {
    bots,
    bot: (id) => bots.find((b) => b.id === id),
    group: () => undefined,
    appendMessage: (_threadId, message) => ({ ...message, id: "m", at: 0 } as never),
  };
}

const cleanInspect = (worktreePath: string): WorkspaceInspectRecord => ({
  HostConfig: {
    Privileged: false,
    ReadonlyRootfs: true,
    NetworkMode: "none",
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges:true"],
    PidsLimit: 4096,
    PidMode: "",
    IpcMode: "private",
  },
  Mounts: [{ Source: worktreePath, Destination: "/workspace", RW: true }],
  State: { Running: true },
});

describe("NightShift host workspace revocation, takeover flush, and restart reconciliation", () => {
  it("revokes session execution, stops containers, invalidates gate tokens, and audits revocation", async () => {
    const audits: Array<{ action: string; category: string }> = [];
    let currentTaskWorktree = "";
    const stoppedNames: string[] = [];

    const containers = new WorkspaceContainerManager({
      runtime: "docker",
      runner: async (_cmd, args) => {
        if (args[0] === "run") return { stdout: "cid" };
        if (args[0] === "inspect" && args[1] !== "--format") {
          return { stdout: JSON.stringify([cleanInspect(currentTaskWorktree)]) };
        }
        if (args[0] === "inspect" && args[1] === "--format") return { stdout: "false\n" };
        if (args[0] === "stop") {
          stoppedNames.push(args[3]!);
          return { stdout: "" };
        }
        if (args[0] === "ps") return { stdout: "" };
        return { stdout: "" };
      },
    });

    const ns = createNightShift({
      dataDir: root,
      store: fakeStore(),
      git: stubGit,
      containers,
      cwdOf: () => root,
      audit: (row) => audits.push({ category: row.category, action: row.action }),
      decide: () => undefined,
      send: async () => undefined,
    });

    const task = ns.loop.create(
      { title: "Host revoke", project: root, tags: ["dev"], created_by: "ada@example.test" },
      { kind: "person", id: "ada@example.test" },
    );
    const room = ns.rooms.byTask(task.id)!;
    currentTaskWorktree = room.worktree_path;
    mkdirSync(currentTaskWorktree, { recursive: true });

    const claimed = ns.rooms.claimExecution(room.id, { kind: "human", id: "ada@example.test" }, { session_id: "sess-ada" });
    const handle = await ns.containers.start({
      taskId: task.id,
      epoch: claimed.ownership.ownership_epoch,
      ownerId: "ada@example.test",
      image: "nightshift/workspace:latest",
      worktreePath: currentTaskWorktree,
      dataDir: root,
      hostHome: join(root, "fake-home"),
    });
    expect(ns.containers.validateGateToken(handle.gateToken, task.id, 1)).toEqual({ ok: true, ownerId: "ada@example.test" });

    const res = await ns.revokeSession("sess-ada");
    expect(res).toEqual({ roomsFenced: 1, containersStopped: 1, tokensRevoked: 1, failed: [] });
    expect(stoppedNames).toEqual([workspaceContainerName(task.id, 1)]);
    expect(ns.rooms.get(room.id)?.ownership.execution_owner).toBeNull();
    expect(ns.rooms.get(room.id)?.ownership.ownership_epoch).toBe(2);
    expect(ns.containers.validateGateToken(handle.gateToken, task.id, 1)).toMatchObject({ ok: false, status: 401 });
    expect(audits).toContainEqual({ category: "task", action: "task.session-revoked" });
  });

  it("flushes open collab docs on takeover and marks pre-restart dirty worktrees recovery-pending", async () => {
    const audits: Array<{ action: string; category: string }> = [];
    const removed: string[] = [];
    let psLine = "";

    const containers = new WorkspaceContainerManager({
      runtime: "docker",
      runner: async (_cmd, args) => {
        if (args[0] === "inspect" && args[1] === "--format") return { stdout: "false\n" };
        if (args[0] === "rm") {
          removed.push(args[2]!);
          return { stdout: "" };
        }
        if (args[0] === "ps") {
          // Return one orphan and one container tied to task's current epoch.
          return { stdout: `nightshift-ws-orphan\twt-missing\t1\trunning\n${psLine}\n` };
        }
        return { stdout: "" };
      },
    });

    const ns = createNightShift({
      dataDir: root,
      store: fakeStore(),
      git: stubGit,
      containers,
      cwdOf: () => root,
      audit: (row) => audits.push({ category: row.category, action: row.action }),
      decide: () => undefined,
      send: async () => undefined,
    });

    const task = ns.loop.create(
      { title: "Collab takeover", project: root, tags: ["dev"], created_by: "ada@example.test" },
      { kind: "person", id: "ada@example.test" },
    );
    const room = ns.rooms.byTask(task.id)!;
    mkdirSync(room.worktree_path, { recursive: true });
    writeFileSync(join(room.worktree_path, "notes.txt"), "start\n");

    ns.rooms.claimExecution(room.id, { kind: "bot", id: "id-Builder" });
    const doc = ns.docs.open(room.id, room.worktree_path, "notes.txt");
    doc.pushHumanUpdate({
      clientId: "c1",
      author: { kind: "human", id: "ada@example.test" },
      baseVersion: 0,
      changes: { from: 0, to: 5, insert: "updated" },
    });

    const takeoverRes = await ns.takeover.executeTakeover({
      taskId: task.id,
      trigger: "human-reclaim",
      requester: { kind: "human", id: "ada@example.test" },
      to: { kind: "human", id: "ada@example.test" },
      sessionId: "sess-ada",
    });
    expect(takeoverRes.ok).toBe(true);
    expect(readFileSync(join(room.worktree_path, "notes.txt"), "utf8")).toBe("updated\n");
    expect(audits).toContainEqual({ category: "task", action: "task.takeover" });

    const currentEpoch = ns.rooms.get(room.id)!.ownership.ownership_epoch;
    psLine = `${workspaceContainerName(task.id, currentEpoch)}\t${task.id}\t${currentEpoch}\trunning`;
    // Simulate leftover .git/index.lock after server crash.
    mkdirSync(join(room.worktree_path, ".git"), { recursive: true });
    writeFileSync(join(room.worktree_path, ".git", "index.lock"), "");

    const reconciled = await ns.reconcileContainersOnRestart();
    expect(reconciled.removed).toEqual(["nightshift-ws-orphan"]);
    expect(reconciled.fenced).toEqual([task.id]);
    expect(reconciled.recoveryPending).toEqual([task.id]);
    expect(ns.rooms.get(room.id)?.ownership.recovery_state.status).toBe("recovery-pending");
    expect(removed).toContain("nightshift-ws-orphan");
  });
});
