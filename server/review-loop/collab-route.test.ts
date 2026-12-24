import { ChangeSet } from "@codemirror/state";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { WorkspaceDocRegistry } from "../harness/collab-doc.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { PASS } from "../routes/table.ts";
import { createUpgrades } from "../routes/upgrades.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { TaskGit } from "./git.ts";
import { ReviewLoop } from "./loop.ts";
import { createWorkTaskRoutes } from "./routes.ts";
import { WorkTaskStore } from "./store.ts";
import { WorkspaceRoomStore } from "./workspace-rooms.ts";

let root: string;
let server: Server;
let auth: RequestAuth;
let rooms: WorkspaceRoomStore;
let docs: WorkspaceDocRegistry;
let sockets: WebSocket[];
let taskId: string;
let worktree: string;

interface Client {
  ws: WebSocket;
  wait(type: string): Promise<Record<string, any>>;
  send(message: unknown): void;
}

const session = (email: string, id = "sess-1"): RequestAuth => ({
  kind: "session", via: "bearer", scopes: ["client"],
  session: { id, email, label: email, expiresAt: Date.now() + 60_000 } as unknown as SessionRecord,
});

const stubGit: TaskGit = {
  ensureBranch: (_repo, _branch, _base, worktreePath) => worktreePath,
  head: () => "head",
  diffStat: () => ({ files: 0, lines: 0, paths: [] }),
  diff: () => "",
  readFile: () => null,
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nightshift-collab-route-"));
  sockets = [];
  rooms = new WorkspaceRoomStore(join(root, "workspace-rooms.json"));
  docs = new WorkspaceDocRegistry();
  const loop = new ReviewLoop({
    store: new WorkTaskStore(join(root, "work-tasks.json")), git: stubGit,
    worktreeRoot: join(root, "worktrees"), rooms,
    roles: () => ({ researcher: "r", builder: "b", reviewer: "v", keeper: "k" }), audit: () => undefined,
  });
  const upgrades = createUpgrades();
  const route = createWorkTaskRoutes({
    loop, rooms, docs, upgrades,
    botExists: (id) => ["r", "b", "v", "k"].includes(id),
    person: (a) => (a.kind === "session" ? a.session.email ?? a.session.label : "loopback"),
  });
  auth = session("ada@example.test");
  const handle = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    return route({ req, res, url, path: url.pathname, method: req.method!, auth, json, readBody })
      .then((out) => { if (out === PASS) json(res, 404, { error: "pass" }); });
  };
  server = createServer((req, res) => { void handle(req, res); });
  upgrades.attach(server, handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const task = loop.create({ title: "Collab task", project: "/repo", tags: ["research"], created_by: "t" }, { kind: "person", id: "t" });
  taskId = task.id;
  worktree = rooms.byTask(task.id)!.worktree_path;
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, "notes.txt"), "start\n");
  rooms.join(rooms.byTask(task.id)!.id, { kind: "human", id: "ada@example.test" }, "edit");
  rooms.join(rooms.byTask(task.id)!.id, { kind: "human", id: "grace@example.test" }, "watch");
});

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeTempDir(root);
});

const port = () => (server.address() as { port: number }).port;

function connect(origin?: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port()}/api/tasks/${taskId}/room/collab`, undefined, origin ? { origin } : undefined);
  sockets.push(ws);
  const queue: Array<Record<string, any>> = [];
  const waiters: Array<{ type: string; resolve: (message: Record<string, any>) => void }> = [];
  ws.on("message", (data: Buffer) => {
    const message = JSON.parse(data.toString("utf8")) as Record<string, any>;
    const index = waiters.findIndex((one) => one.type === message.type);
    if (index >= 0) waiters.splice(index, 1)[0]!.resolve(message);
    else queue.push(message);
  });
  const wait = (type: string): Promise<Record<string, any>> => {
    const index = queue.findIndex((one) => one.type === type);
    if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]!);
    return new Promise((resolve) => waiters.push({ type, resolve }));
  };
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve({ ws, wait, send: (message) => ws.send(JSON.stringify(message)) }));
    ws.once("error", reject);
  });
}

describe("room collab WebSocket route (REL-02 / REL-19)", () => {
  it("greets, snapshots, and broadcasts edits between two live-joined members", async () => {
    const ada = await connect();
    const hello = await ada.wait("hello");
    expect(hello).toMatchObject({ roomId: rooms.byTask(taskId)!.id, joinMode: "edit", canEdit: true });

    ada.send({ type: "open", relPath: "notes.txt" });
    expect(await ada.wait("snapshot")).toMatchObject({ relPath: "notes.txt", version: 0, text: "start\n" });

    auth = session("grace@example.test", "sess-2");
    const grace = await connect();
    expect(await grace.wait("hello")).toMatchObject({ canEdit: false });
    grace.send({ type: "open", relPath: "notes.txt" });
    await grace.wait("snapshot");

    const len = "start\n".length;
    const changes = ChangeSet.of({ from: 0, to: 5, insert: "go" }, len).toJSON();
    ada.send({ type: "update", relPath: "notes.txt", baseVersion: 0, changes });

    expect(await ada.wait("ack")).toMatchObject({ relPath: "notes.txt", version: 1 });
    expect(await grace.wait("update")).toMatchObject({ relPath: "notes.txt", version: 1, author: { kind: "human", id: "ada@example.test" } });

    ada.send({ type: "flush" });
    await ada.wait("flushed");
    expect(readFileSync(join(worktree, "notes.txt"), "utf8")).toBe("go\n");
  });

  it("refuses non-members and cross-origin upgrades", async () => {
    auth = session("stranger@example.test", "sess-3");
    await expect(connect()).rejects.toThrow();

    auth = session("ada@example.test");
    await expect(connect("https://elsewhere.test")).rejects.toThrow();
  });

  it("mediates a bot's file write through the patch bridge", async () => {
    auth = { kind: "loopback", scopes: ["admin", "client"] };
    const res = await fetch(`http://127.0.0.1:${port()}/api/tasks/${taskId}/room/doc/patch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ as_bot: "b", relPath: "notes.txt", baseVersion: 0, replacements: [{ from: 0, to: 5, insert: "bot-wrote" }] }),
    });
    expect(res.status).toBe(200);
    expect(readFileSync(join(worktree, "notes.txt"), "utf8")).toBe("bot-wrote\n");
    expect(((await res.json()) as Record<string, unknown>)).toMatchObject({ ok: true, version: 1 });

    // A signed-in person cannot write through the bot bridge.
    auth = session("ada@example.test");
    const denied = await fetch(`http://127.0.0.1:${port()}/api/tasks/${taskId}/room/doc/patch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ relPath: "notes.txt", baseVersion: 1, replacements: [{ from: 0, to: 0, insert: "x" }] }),
    });
    expect(denied.status).toBe(403);
  });
});
