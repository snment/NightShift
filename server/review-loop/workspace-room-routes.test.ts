import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { PASS } from "../routes/table.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { TaskGit } from "./git.ts";
import { ReviewLoop } from "./loop.ts";
import { createWorkTaskRoutes } from "./routes.ts";
import { WorkTaskStore } from "./store.ts";
import { WorkspaceRoomStore } from "./workspace-rooms.ts";

let root: string;
let server: Server;
let base: string;
let auth: RequestAuth;
let rooms: WorkspaceRoomStore;

const session = (email: string, id = "sess-1"): RequestAuth => ({
  kind: "session", via: "bearer", scopes: ["client"],
  session: { id, email, label: email, expiresAt: Date.now() + 60_000 } as unknown as SessionRecord,
});

const stubGit: TaskGit = {
  ensureBranch: (_repo, _branch, _base, worktree) => worktree,
  head: () => "head",
  diffStat: () => ({ files: 0, lines: 0, paths: [] }),
  diff: () => "",
  readFile: () => null,
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nightshift-room-routes-"));
  rooms = new WorkspaceRoomStore(join(root, "workspace-rooms.json"));
  const loop = new ReviewLoop({
    store: new WorkTaskStore(join(root, "work-tasks.json")), git: stubGit,
    worktreeRoot: join(root, "worktrees"), rooms,
    roles: () => ({ researcher: "r", builder: "b", reviewer: "v", keeper: "k" }), audit: () => undefined,
  });
  const route = createWorkTaskRoutes({
    loop, rooms, botExists: (id) => ["r", "b", "v", "k"].includes(id),
    person: (a) => (a.kind === "session" ? a.session.email ?? a.session.label : "loopback"),
  });
  auth = { kind: "loopback", scopes: ["admin", "client"] };
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    void route({ req, res, url, path: url.pathname, method: req.method!, auth, json, readBody })
      .then((out) => { if (out === PASS) json(res, 404, { error: "pass" }); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeTempDir(root);
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as Record<string, any> };
};

const createTask = async () => {
  const created = await call("POST", "/api/tasks", { title: "Room task", project: "/repo", tags: ["research"] });
  expect(created.status).toBe(201);
  return created.body.task.id as string;
};

describe("workspace room routes", () => {
  it("binds a room to the task worktree and requires a person's own sign-in to join", async () => {
    const id = await createTask();
    const found = await call("GET", `/api/tasks/${id}/room`);
    expect(found.status).toBe(200);
    expect(found.body.room).toMatchObject({ task_id: id, worktree_path: join(root, "worktrees", "room-task") });
    expect(found.body.room.ownership).toMatchObject({ execution_owner: null, ownership_epoch: 0 });

    auth = { kind: "loopback", scopes: ["admin", "client"] };
    expect(await call("POST", `/api/tasks/${id}/room/join`)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/own sign-in/) } });
    auth = session("ada@example.test");
    const joined = await call("POST", `/api/tasks/${id}/room/join`, { join_mode: "edit" });
    expect(joined.status).toBe(200);
    expect(joined.body.room.members).toEqual([
      expect.objectContaining({ principal: { kind: "human", id: "ada@example.test" }, join_mode: "edit" }),
    ]);
    expect(await call("POST", `/api/tasks/${id}/room/join`, { as_bot: "b" })).toMatchObject({ status: 403, body: { error: expect.stringMatching(/cannot act as a bot/) } });
    auth = { kind: "loopback", scopes: ["admin", "client"] };
    const asBot = await call("POST", `/api/tasks/${id}/room/join`, { as_bot: "b" });
    expect(asBot.body.room.members).toHaveLength(2);
    expect(asBot.body.room.members[1]).toMatchObject({ principal: { kind: "bot", id: "b" } });
  });

  it("enforces a single fenced execution owner through the HTTP surface", async () => {
    const id = await createTask();
    auth = session("ada@example.test");
    const claimed = await call("POST", `/api/tasks/${id}/room/execution/claim`, { expected_epoch: 0 });
    expect(claimed.status).toBe(200);
    expect(claimed.body.room.ownership).toMatchObject({
      execution_owner: { kind: "human", id: "ada@example.test" }, ownership_epoch: 1, session_id: "sess-1",
    });
    const taskView = await call("GET", `/api/tasks/${id}`);
    expect(taskView.body.task.ownership).toMatchObject({ execution_owner: { kind: "human", id: "ada@example.test" }, ownership_epoch: 1 });

    auth = session("grace@example.test", "sess-2");
    expect(await call("POST", `/api/tasks/${id}/room/execution/claim`)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/hand off first/) } });
    expect(await call("POST", `/api/tasks/${id}/room/execution/handoff`, { to: { kind: "bot", id: "b" }, expected_epoch: 0 })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/ownership epoch changed/) } });

    auth = session("ada@example.test");
    const handed = await call("POST", `/api/tasks/${id}/room/execution/handoff`, { to: { kind: "bot", id: "b" }, expected_epoch: 1 });
    expect(handed.status).toBe(200);
    expect(handed.body.room.ownership).toMatchObject({ execution_owner: { kind: "bot", id: "b" }, ownership_epoch: 2 });
    expect(await call("POST", `/api/tasks/${id}/room/execution/claim`, { expected_epoch: 1 })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/ownership epoch changed/) } });
  });

  it("lets only a signed-in person clear a recovery-pending workspace", async () => {
    const id = await createTask();
    const room = rooms.byTask(id)!;
    rooms.markRecoveryPending(room.id, "interrupted-write", null);
    auth = { kind: "loopback", scopes: ["admin", "client"] };
    expect(await call("POST", `/api/tasks/${id}/room/recovery/clear`)).toMatchObject({ status: 403, body: { error: expect.stringMatching(/signed-in person/) } });
    auth = session("ada@example.test");
    expect(await call("POST", `/api/tasks/${id}/room/execution/claim`)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/recovery-pending/) } });
    const cleared = await call("POST", `/api/tasks/${id}/room/recovery/clear`);
    expect(cleared.status).toBe(200);
    expect(cleared.body.room.ownership.recovery_state).toEqual({ status: "clean" });
  });
});
