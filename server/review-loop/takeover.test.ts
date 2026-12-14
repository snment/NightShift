import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import type { SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { TaskGit } from "./git.ts";
import { ReviewLoop } from "./loop.ts";
import { createWorkTaskRoutes } from "./routes.ts";
import { WorkTaskStore } from "./store.ts";
import { INACTIVITY_TAKEOVER_MS, WorkspaceTakeoverCoordinator, type TakeoverCheckpoint } from "./takeover.ts";
import { WorkspaceRoomStore } from "./workspace-rooms.ts";

let root: string;
let rooms: WorkspaceRoomStore;
let loop: ReviewLoop;
let taskId: string;
let roomId: string;
let worktree: string;
let clock: number;

const stubGit: TaskGit = {
  ensureBranch: (_repo, _branch, _base, wt) => wt,
  head: () => "head",
  diffStat: () => ({ files: 0, lines: 0, paths: [] }),
  diff: () => "",
  readFile: () => null,
};

const session = (email: string, id = "sess-1", scopes: Array<"admin" | "client"> = ["client"]): RequestAuth => ({
  kind: "session",
  via: "bearer",
  scopes,
  session: { id, email, label: email, expiresAt: Date.now() + 60_000 } as unknown as SessionRecord,
});

beforeEach(() => {
  clock = 1_000_000;
  root = mkdtempSync(join(tmpdir(), "nightshift-takeover-"));
  rooms = new WorkspaceRoomStore(join(root, "workspace-rooms.json"), {}, () => clock);
  loop = new ReviewLoop({
    store: new WorkTaskStore(join(root, "work-tasks.json"), () => clock),
    git: stubGit,
    worktreeRoot: join(root, "worktrees"),
    rooms,
    roles: () => ({ researcher: "r", builder: "b", reviewer: "v", keeper: "k" }),
    audit: () => undefined,
  });
  const task = loop.create({ title: "Takeover task", project: "/repo", tags: ["dev"], created_by: "ada" }, { kind: "person", id: "ada" });
  taskId = task.id;
  const room = rooms.byTask(task.id)!;
  roomId = room.id;
  worktree = room.worktree_path;
  mkdirSync(worktree, { recursive: true });
});

afterEach(() => {
  removeTempDir(root);
});

describe("ordered takeover and interrupted-write recovery (REL-19)", () => {
  it("fences the old epoch BEFORE stopping processes and validates all five triggers", async () => {
    rooms.claimExecution(roomId, { kind: "human", id: "ada@example.test" }, { session_id: "sess-ada" });
    let away = false;
    const order: string[] = [];
    const rotated: Array<[string, number, number]> = [];
    const checkpoints: TakeoverCheckpoint[] = [];

    const coordinator = new WorkspaceTakeoverCoordinator({
      rooms,
      now: () => clock,
      isAway: (id) => id === "ada@example.test" && away,
      syncOwnership: (id, ownership) => loop.syncWorkspaceOwnership(id, ownership),
      onFenced: () => order.push("fenced"),
      onTakeover: (cp) => {
        order.push("checkpoint");
        checkpoints.push(cp);
      },
      runtime: {
        stopAndConfirm: async (_tId, prevEpoch) => {
          order.push(`stop:${prevEpoch}`);
          // Step 1 must already have bumped epoch and cleared owner while stop is still running.
          const duringStop = rooms.get(roomId)!;
          expect(duringStop.ownership.ownership_epoch).toBe(prevEpoch + 1);
          expect(duringStop.ownership.execution_owner).toBeNull();
          expect(() => rooms.claimExecution(roomId, { kind: "human", id: "grace@example.test" }, { expected_epoch: prevEpoch })).toThrow(/ownership epoch changed/);
          return { stopped: true };
        },
        rotateGateToken: (tId, prev, next) => {
          order.push(`rotate:${prev}->${next}`);
          rotated.push([tId, prev, next]);
        },
      },
    });

    // Reject away when not marked away; reject inactivity before 1h; reject non-lead team-lead.
    await expect(coordinator.executeTakeover({
      taskId, trigger: "away", requester: { kind: "human", id: "grace@example.test" }, to: { kind: "bot", id: "b" },
    })).rejects.toThrow(/not marked away/);

    clock += INACTIVITY_TAKEOVER_MS - 1;
    await expect(coordinator.executeTakeover({
      taskId, trigger: "inactivity", requester: { kind: "human", id: "grace@example.test" }, to: { kind: "bot", id: "b" },
    })).rejects.toThrow(/not been inactive for 1 hour/);

    await expect(coordinator.executeTakeover({
      taskId, trigger: "team-lead", requester: { kind: "human", id: "grace@example.test" }, to: { kind: "bot", id: "b" }, isTeamLead: false,
    })).rejects.toThrow(/team lead authority required/);

    // Away trigger succeeds and executes fence -> stop -> rotate -> checkpoint in strict order.
    away = true;
    const res1 = await coordinator.executeTakeover({
      taskId,
      trigger: "away",
      requester: { kind: "human", id: "grace@example.test" },
      to: { kind: "bot", id: "b" },
      expectedEpoch: 1,
    });
    expect(res1.ok).toBe(true);
    expect(order).toEqual(["fenced", "stop:1", "rotate:1->2", "checkpoint"]);
    expect(rotated).toEqual([[taskId, 1, 2]]);
    expect(checkpoints).toHaveLength(1);
    expect(loop.get(taskId)?.ownership?.execution_owner).toEqual({ kind: "bot", id: "b" });

    // Human reclaim while bot owns succeeds; inactivity & handoff also validate.
    const res2 = await coordinator.executeTakeover({
      taskId,
      trigger: "human-reclaim",
      requester: { kind: "human", id: "ada@example.test" },
      to: { kind: "human", id: "ada@example.test" },
      sessionId: "sess-ada-2",
    });
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.room.ownership.execution_owner).toEqual({ kind: "human", id: "ada@example.test" });
      expect(res2.room.ownership.ownership_epoch).toBe(3);
    }

    clock += INACTIVITY_TAKEOVER_MS;
    const res3 = await coordinator.executeTakeover({
      taskId,
      trigger: "inactivity",
      requester: { kind: "bot", id: "b" },
      to: { kind: "bot", id: "b" },
    });
    expect(res3.ok).toBe(true);

    const res4 = await coordinator.executeTakeover({
      taskId,
      trigger: "handoff",
      requester: { kind: "bot", id: "b" },
      to: { kind: "human", id: "grace@example.test" },
    });
    expect(res4.ok).toBe(true);

    const res5 = await coordinator.executeTakeover({
      taskId,
      trigger: "team-lead",
      requester: { kind: "human", id: "ada@example.test" },
      to: { kind: "bot", id: "b" },
      isTeamLead: true,
    });
    expect(res5.ok).toBe(true);
  });

  it("stops a real child process writing to the worktree so zero writes land after takeover", async () => {
    rooms.claimExecution(roomId, { kind: "bot", id: "b" });
    const targetFile = join(worktree, "active.txt");
    const script = [
      'const fs = require("node:fs");',
      `const file = ${JSON.stringify(targetFile)};`,
      "let n = 0;",
      "const write = () => { n += 1; fs.writeFileSync(file, String(n)); };",
      "write();",
      "setInterval(write, 20);",
    ].join(" ");
    const child = spawn(process.execPath, ["-e", script], { stdio: "ignore", windowsHide: true });
    let exited = false;
    const exitPromise = new Promise<void>((resolve) => {
      child.once("exit", () => {
        exited = true;
        resolve();
      });
    });

    try {
      while (!existsSync(targetFile)) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const coordinator = new WorkspaceTakeoverCoordinator({
        rooms,
        runtime: {
          stopAndConfirm: async () => {
            if (!exited) {
              child.kill();
              await exitPromise;
            }
            return { stopped: true };
          },
        },
      });

      const res = await coordinator.executeTakeover({
        taskId,
        trigger: "human-reclaim",
        requester: { kind: "human", id: "ada@example.test" },
        to: { kind: "human", id: "ada@example.test" },
      });
      expect(res.ok).toBe(true);
      expect(exited).toBe(true);
      const snapshotAfterTakeover = readFileSync(targetFile, "utf8");
      await new Promise((r) => setTimeout(r, 150));
      expect(readFileSync(targetFile, "utf8")).toBe(snapshotAfterTakeover);
    } finally {
      if (!exited) child.kill();
    }
  });

  it("marks recovery-pending on stop timeout, git index.lock (dir and worktree pointer), and leftover temp files", async () => {
    rooms.claimExecution(roomId, { kind: "bot", id: "b" });
    const timeoutCoord = new WorkspaceTakeoverCoordinator({
      rooms,
      runtime: { stopAndConfirm: async () => ({ stopped: false, reason: "outgoing-container-stop-timeout" }) },
    });
    const timedOut = await timeoutCoord.executeTakeover({
      taskId,
      trigger: "human-reclaim",
      requester: { kind: "human", id: "ada@example.test" },
      to: { kind: "human", id: "ada@example.test" },
      snapshotRef: "refs/nightshift/snapshots/t1/1",
    });
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.recovery_pending).toBe(true);
      expect(timedOut.reason).toBe("outgoing-container-stop-timeout");
      expect(timedOut.room.ownership.recovery_state.status).toBe("recovery-pending");
    }
    expect(() => rooms.claimExecution(roomId, { kind: "human", id: "ada@example.test" })).toThrow(/recovery-pending/);

    // 1) Standard .git/index.lock directory
    rooms.clearRecovery(roomId);
    rooms.claimExecution(roomId, { kind: "bot", id: "b" });
    mkdirSync(join(worktree, ".git"), { recursive: true });
    writeFileSync(join(worktree, ".git", "index.lock"), "");
    const cleanRuntime = { stopAndConfirm: async () => ({ stopped: true }) };
    const lockCoord = new WorkspaceTakeoverCoordinator({ rooms, runtime: cleanRuntime });
    const lockRes = await lockCoord.executeTakeover({
      taskId, trigger: "human-reclaim", requester: { kind: "human", id: "ada@example.test" }, to: { kind: "human", id: "ada@example.test" },
    });
    expect(lockRes.ok).toBe(false);
    if (!lockRes.ok) expect(lockRes.reason).toBe("interrupted-write: git-index-lock");

    // 2) Real Git worktree .git pointer file -> gitdir: ... containing index.lock
    rooms.clearRecovery(roomId);
    rooms.claimExecution(roomId, { kind: "bot", id: "b" });
    const worktree2 = join(root, "worktrees", "wt-pointer");
    const realGitDir = join(root, "main-repo", ".git", "worktrees", "wt-pointer");
    mkdirSync(worktree2, { recursive: true });
    mkdirSync(realGitDir, { recursive: true });
    writeFileSync(join(worktree2, ".git"), `gitdir: ${realGitDir}\n`);
    writeFileSync(join(realGitDir, "index.lock"), "");
    const task2 = loop.create({ title: "Pointer task", project: "/repo", tags: ["dev"], created_by: "ada" }, { kind: "person", id: "ada" });
    // Bind room with worktree2 directly via stubGit or update worktree_path
    const r2 = rooms.bind({ ...task2, worktree_path: worktree2 });
    rooms.claimExecution(r2.id, { kind: "bot", id: "b" });
    const pointerRes = await lockCoord.executeTakeover({
      taskId: task2.id, trigger: "human-reclaim", requester: { kind: "human", id: "ada@example.test" }, to: { kind: "human", id: "ada@example.test" },
    });
    expect(pointerRes.ok).toBe(false);
    if (!pointerRes.ok) expect(pointerRes.reason).toBe("interrupted-write: git-index-lock");

    // 3) Leftover .omb-tmp- file
    const wtClean = join(root, "worktrees", "wt-tmp");
    mkdirSync(join(wtClean, "src"), { recursive: true });
    writeFileSync(join(wtClean, "src", "app.ts.omb-tmp-123"), "partial");
    const task3 = loop.create({ title: "Temp task", project: "/repo", tags: ["dev"], created_by: "ada" }, { kind: "person", id: "ada" });
    const r3 = rooms.bind({ ...task3, worktree_path: wtClean });
    rooms.claimExecution(r3.id, { kind: "bot", id: "b" });
    const tmpRes = await lockCoord.executeTakeover({
      taskId: task3.id, trigger: "human-reclaim", requester: { kind: "human", id: "ada@example.test" }, to: { kind: "human", id: "ada@example.test" },
    });
    expect(tmpRes.ok).toBe(false);
    if (!tmpRes.ok) {
      expect(tmpRes.reason).toBe("interrupted-write: partial-temp-files");
      expect(tmpRes.dirty_files).toEqual(["src/app.ts.omb-tmp-123"]);
    }
  });

  it("rejects concurrent takeover on the same room and exposes HTTP takeover route fail-closed", async () => {
    rooms.claimExecution(roomId, { kind: "bot", id: "b" });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const slowCoord = new WorkspaceTakeoverCoordinator({
      rooms,
      runtime: {
        stopAndConfirm: async () => {
          await stopGate;
          return { stopped: true };
        },
      },
    });
    const first = slowCoord.executeTakeover({
      taskId, trigger: "human-reclaim", requester: { kind: "human", id: "ada@example.test" }, to: { kind: "human", id: "ada@example.test" },
    });
    await expect(slowCoord.executeTakeover({
      taskId, trigger: "human-reclaim", requester: { kind: "human", id: "ada@example.test" }, to: { kind: "human", id: "ada@example.test" },
    })).rejects.toThrow(/takeover already in progress/);
    releaseStop();
    expect((await first).ok).toBe(true);

    // HTTP route tests: fail-closed 503 when takeover omitted, plus 200/403/409 when wired.
    let currentAuth = session("ada@example.test");
    const unconfiguredRoute = createWorkTaskRoutes({
      loop, rooms, botExists: (id) => ["r", "b", "v", "k"].includes(id),
      person: (a) => (a.kind === "session" ? a.session.email ?? a.session.label : "loopback"),
    });
    const server1: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      void unconfiguredRoute({ req, res, url, path: url.pathname, method: req.method!, auth: currentAuth, json, readBody })
        .then((out) => { if (out === PASS) json(res, 404, { error: "pass" }); });
    });
    await new Promise<void>((resolve) => server1.listen(0, "127.0.0.1", resolve));
    try {
      const port1 = (server1.address() as { port: number }).port;
      const failClosed = await fetch(`http://127.0.0.1:${port1}/api/tasks/${taskId}/room/execution/takeover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trigger: "handoff", to: { kind: "bot", id: "b" } }),
      });
      expect(failClosed.status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => server1.close(() => resolve()));
    }

    const wiredCoord = new WorkspaceTakeoverCoordinator({
      rooms,
      syncOwnership: (id, ownership) => loop.syncWorkspaceOwnership(id, ownership),
      runtime: { stopAndConfirm: async () => ({ stopped: true }) },
    });
    const configuredRoute = createWorkTaskRoutes({
      loop, rooms, takeover: wiredCoord, botExists: (id) => ["r", "b", "v", "k"].includes(id),
      person: (a) => (a.kind === "session" ? a.session.email ?? a.session.label : "loopback"),
    });
    const server2: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      void configuredRoute({ req, res, url, path: url.pathname, method: req.method!, auth: currentAuth, json, readBody })
        .then((out) => { if (out === PASS) json(res, 404, { error: "pass" }); });
    });
    await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", resolve));
    try {
      const port2 = (server2.address() as { port: number }).port;
      const base2 = `http://127.0.0.1:${port2}`;
      const nonLead = await fetch(`${base2}/api/tasks/${taskId}/room/execution/takeover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trigger: "team-lead", to: { kind: "bot", id: "b" } }),
      });
      expect(nonLead.status).toBe(403);

      const stale = await fetch(`${base2}/api/tasks/${taskId}/room/execution/takeover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trigger: "handoff", to: { kind: "bot", id: "b" }, expected_epoch: 0 }),
      });
      expect(stale.status).toBe(409);

      currentAuth = session("ada@example.test", "sess-ada-admin", ["admin", "client"]);
      const ok = await fetch(`${base2}/api/tasks/${taskId}/room/execution/takeover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trigger: "team-lead", to: { kind: "bot", id: "b" }, expected_epoch: 2 }),
      });
      expect(ok.status).toBe(200);
      const body = await ok.json() as { room: { ownership: { ownership_epoch: number; execution_owner: unknown } }; checkpoint: TakeoverCheckpoint };
      expect(body.room.ownership.execution_owner).toEqual({ kind: "bot", id: "b" });
      expect(body.room.ownership.ownership_epoch).toBe(3);
      expect(body.checkpoint.trigger).toBe("team-lead");
    } finally {
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    }
  });
});
