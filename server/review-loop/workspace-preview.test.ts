import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OwnListeners } from "../browser/egress/registry.ts";
import { json, readBody } from "../harness/http.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { SessionRegistry, type SessionRecord } from "../sessions.ts";
import { PASS } from "../routes/table.ts";
import { createUpgrades } from "../routes/upgrades.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { TaskGit } from "./git.ts";
import { ReviewLoop } from "./loop.ts";
import { createWorkTaskRoutes } from "./routes.ts";
import { WorkTaskStore } from "./store.ts";
import { WorkspaceRoomStore } from "./workspace-rooms.ts";
import { WorkspacePreview } from "./workspace-preview.ts";

let root: string;
let server: Server;
let base: string;
let auth: RequestAuth;
let rooms: WorkspaceRoomStore;
let preview: WorkspacePreview;
let live: Set<string>;
let visibleResult: boolean;
let revoked: Array<(sessionId: string) => void>;
let sockets: WebSocket[];
let taskId: string;
let worktree: string;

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
  root = mkdtempSync(join(tmpdir(), "nightshift-preview-"));
  live = new Set(["sess-1", "sess-2"]);
  visibleResult = true;
  revoked = [];
  sockets = [];
  rooms = new WorkspaceRoomStore(join(root, "workspace-rooms.json"));
  const loop = new ReviewLoop({
    store: new WorkTaskStore(join(root, "work-tasks.json")), git: stubGit,
    worktreeRoot: join(root, "worktrees"), rooms,
    roles: () => ({ researcher: "r", builder: "b", reviewer: "v", keeper: "k" }), audit: () => undefined,
  });
  const task = loop.create({ title: "Preview task", project: "/repo", tags: ["research"], created_by: "t" }, { kind: "person", id: "t" });
  taskId = task.id;
  const room = rooms.byTask(task.id)!;
  worktree = room.worktree_path;
  mkdirSync(join(worktree, "assets"), { recursive: true });
  writeFileSync(join(worktree, "index.html"), "<h1>ok</h1>");
  writeFileSync(join(worktree, "assets", "app.js"), "console.log(1)");
  mkdirSync(join(root, "worktrees", "outside"));
  writeFileSync(join(root, "worktrees", "outside", "secret.txt"), "secret");
  symlinkSync(join(root, "worktrees", "outside"), join(worktree, "leakdir"), "junction");
  rooms.join(room.id, { kind: "human", id: "ada@example.test" });

  preview = new WorkspacePreview({
    rooms,
    isLive: (id) => live.has(id),
    visible: () => visibleResult,
  });
  const upgrades = createUpgrades();
  const route = createWorkTaskRoutes({
    loop, rooms, upgrades, preview,
    botExists: (id) => ["r", "b", "v", "k"].includes(id),
    isLive: (id) => live.has(id),
    visible: () => visibleResult,
    onRevoked: (fn) => { revoked.push(fn); },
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
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  preview.closeAll();
  for (const socket of sockets) socket.terminate();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  removeTempDir(root);
});

const call = async (path: string, method = "GET", as?: RequestAuth) => {
  if (as) auth = as;
  const res = await fetch(`${base}${path}`, { method });
  return { status: res.status, text: await res.text() };
};

const openSocket = async (path: string, options?: { origin?: string }) => {
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}${path}`, undefined, options);
  sockets.push(ws);
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  return ws;
};

const closed = (ws: WebSocket): Promise<void> => new Promise((resolve) => ws.once("close", () => resolve()));

describe("workspace preview", () => {
  it("serves only its own worktree files to a member", async () => {
    expect(await call(`/api/tasks/${taskId}/preview/`)).toMatchObject({ status: 200, text: "<h1>ok</h1>" });
    expect(await call(`/api/tasks/${taskId}/preview/assets/app.js`)).toMatchObject({ status: 200, text: "console.log(1)" });
    expect((await call(`/api/tasks/${taskId}/preview/index.html`, "HEAD")).text).toBe("");
    expect((await call(`/api/tasks/${taskId}/preview/%2e%2e%2fsecret.txt`)).status).toBe(404);
    expect((await call(`/api/tasks/${taskId}/preview/leakdir/secret.txt`)).status).toBe(404);
    expect((await call(`/api/tasks/${taskId}/preview/nope.txt`)).status).toBe(404);
  });

  it("refuses non-members, other identities, hidden rooms and dirty workspaces", async () => {
    expect((await call(`/api/tasks/${taskId}/preview/`, "GET", { kind: "loopback", scopes: ["admin", "client"] })).status).toBe(403);
    expect((await call(`/api/tasks/${taskId}/preview/`, "GET", session("grace@example.test", "sess-2"))).status).toBe(404);
    visibleResult = false;
    expect((await call(`/api/tasks/${taskId}/preview/`)).status).toBe(404);
    visibleResult = true;
    const room = rooms.byTask(taskId)!;
    rooms.markRecoveryPending(room.id, "interrupted-write", null);
    expect((await call(`/api/tasks/${taskId}/preview/`)).status).toBe(409);
  });

  it("authorizes a WebSocket upgrade on the same membership rules", async () => {
    expect(await call(`/api/tasks/${taskId}/preview/socket`)).toMatchObject({ status: 426 });
    auth = session("grace@example.test", "sess-2");
    await expect(openSocket(`/api/tasks/${taskId}/preview/socket`)).rejects.toThrow();
    auth = session("ada@example.test");
    await expect(openSocket(`/api/tasks/${taskId}/preview/socket`, { origin: "https://elsewhere.test" })).rejects.toThrow();
    const ws = await openSocket(`/api/tasks/${taskId}/preview/socket`);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(preview.size).toBe(1);
  });

  it("drops an open preview when its member leaves, session is revoked, or visibility ends", async () => {
    const ws = await openSocket(`/api/tasks/${taskId}/preview/socket`);
    auth = session("ada@example.test");
    const gone = closed(ws);
    const left = await call(`/api/tasks/${taskId}/room/leave`, "POST", session("ada@example.test"));
    expect(left.status).toBe(200);
    await gone;
    expect(preview.size).toBe(0);

    rooms.join(rooms.byTask(taskId)!.id, { kind: "human", id: "ada@example.test" });
    const ws2 = await openSocket(`/api/tasks/${taskId}/preview/socket`);
    const revokedGone = closed(ws2);
    expect(revoked).toHaveLength(1);
    revoked[0]!("sess-1");
    await revokedGone;
    expect(preview.size).toBe(0);

    const ws3 = await openSocket(`/api/tasks/${taskId}/preview/socket`);
    const visibilityGone = closed(ws3);
    live.delete("sess-1");
    expect(preview.recheck()).toBe(1);
    await visibilityGone;
    expect(preview.size).toBe(0);
  });

  it("gives each workspace its own origin, checked on every request", async () => {
    const opened = await call(`/api/tasks/${taskId}/preview/session`, "POST");
    expect(opened.status).toBe(200);
    const grantA = JSON.parse(opened.text) as { origin: string; token: string };
    const url = new URL(grantA.origin);
    expect(url.hostname).toBe("127.0.0.1");
    expect(new OwnListeners("server").has(Number(url.port))).toBe(true);
    expect(await (await fetch(`${grantA.origin}/index.html?token=${grantA.token}`)).text()).toBe("<h1>ok</h1>");
    expect((await fetch(`${grantA.origin}/index.html?token=wrong`)).status).toBe(404);

    const roomB = rooms.bind({
      id: "wt-other", slug: "other", title: "other", description: "", project: "/repo", room_id: null,
      owner_bot_id: null, status: "To Do", tags: [], research_path: null, handoff_path: null,
      branch: "feat/other", base_branch: "main", worktree_path: join(root, "worktrees", "other"),
      review_round: 0, review_notes: null, reviewed_head: null, diff_override: false,
      blocked_reason: null, token_usage: {}, approvals: [], created_by: "t", created_at: 1, updated_at: 1,
    });
    rooms.join(roomB.id, { kind: "human", id: "ada@example.test" });
    const grantB = await preview.open({
      room: roomB, principal: { kind: "human", id: "ada@example.test" }, sessionId: "sess-1",
    });
    expect(grantB.origin).not.toBe(grantA.origin);
    expect((await fetch(`${grantB.origin}/index.html?token=${grantA.token}`)).status).toBe(404);
    expect((await fetch(`${grantA.origin}/index.html?token=${grantB.token}`)).status).toBe(404);

    revoked[0]!("sess-1");
    expect((await fetch(`${grantA.origin}/index.html?token=${grantA.token}`)).status).toBe(404);
  });
});

describe("workspace preview real SessionRegistry revocation", () => {
  let revokeRoot: string;
  let revokeServer: Server;
  let revokeBase: string;
  let revokePort: number;
  let revokeUpgrades: ReturnType<typeof createUpgrades>;
  let closers: Array<() => void>;
  let revokeSockets: WebSocket[];
  let sessions: SessionRegistry;
  let revokeTaskId: string;

  beforeEach(async () => {
    revokeRoot = mkdtempSync(join(tmpdir(), "nightshift-preview-revoke-"));
    closers = [];
    revokeSockets = [];
    sessions = new SessionRegistry({ file: join(revokeRoot, "sessions.json") });
    const roomStore = new WorkspaceRoomStore(join(revokeRoot, "workspace-rooms.json"));
    const loop = new ReviewLoop({
      store: new WorkTaskStore(join(revokeRoot, "work-tasks.json")),
      git: stubGit,
      worktreeRoot: join(revokeRoot, "worktrees"),
      rooms: roomStore,
      roles: () => ({ researcher: "r", builder: "b", reviewer: "v", keeper: "k" }),
      audit: () => undefined,
    });
    const task = loop.create({ title: "Revoke preview task", project: "/repo", tags: ["research"], created_by: "t" }, { kind: "person", id: "t" });
    revokeTaskId = task.id;
    const room = roomStore.byTask(task.id)!;
    mkdirSync(room.worktree_path, { recursive: true });
    writeFileSync(join(room.worktree_path, "index.html"), "<h1>ok</h1>");

    revokeUpgrades = createUpgrades();
    const route = createWorkTaskRoutes({
      loop,
      rooms: roomStore,
      upgrades: revokeUpgrades,
      botExists: (id) => ["r", "b", "v", "k"].includes(id),
      isLive: (id) => sessions.isLive(id),
      onRevoked: (fn) => { sessions.onSessionRevoked(fn); },
      onClose: (fn) => { closers.push(fn); },
      person: (a) => (a.kind === "session" ? a.session.email ?? a.session.label : "loopback"),
    });
    const handle = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const authResult = resolveRequestAuth(req, {
        sessions,
        cookieName: "omb_session",
        streamPath: "/api/stream",
        url,
        loopbackTrust: "service",
      });
      if (!authResult.auth) {
        json(res, authResult.status, { error: authResult.error });
        return Promise.resolve();
      }
      return route({ req, res, url, path: url.pathname, method: req.method!, auth: authResult.auth, json, readBody })
        .then((out) => { if (out === PASS) json(res, 404, { error: "pass" }); });
    };
    revokeServer = createServer((req, res) => { void handle(req, res); });
    revokeUpgrades.attach(revokeServer, handle);
    await new Promise<void>((resolve) => revokeServer.listen(0, "127.0.0.1", resolve));
    revokePort = (revokeServer.address() as { port: number }).port;
    revokeBase = `http://127.0.0.1:${revokePort}`;
  });

  afterEach(async () => {
    for (const close of closers) close();
    for (const socket of revokeSockets) socket.terminate();
    revokeUpgrades?.close();
    if (revokeServer) await new Promise<void>((resolve) => revokeServer.close(() => resolve()));
    removeTempDir(revokeRoot);
  });

  const openWs = async (url: string, options?: { origin?: string; headers?: Record<string, string> }) => {
    const ws = new WebSocket(url, undefined, options);
    revokeSockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return ws;
  };

  it("revoking a real paired team member through SessionRegistry closes main and room-origin preview sockets immediately", async () => {
    const adaPairing = sessions.openPairing({ scopes: ["client"], member: { email: "ada@example.test", role: "member" } });
    const adaExchanged = sessions.exchange({ code: adaPairing.code, label: "ada-device", source: "127.0.0.1" });
    expect(adaExchanged.ok).toBe(true);
    if (!adaExchanged.ok) throw new Error("expected Ada pairing to succeed");
    const adaToken = adaExchanged.token;

    const gracePairing = sessions.openPairing({ scopes: ["client"], member: { email: "grace@example.test", role: "member" } });
    const graceExchanged = sessions.exchange({ code: gracePairing.code, label: "grace-device", source: "127.0.0.1" });
    expect(graceExchanged.ok).toBe(true);
    if (!graceExchanged.ok) throw new Error("expected Grace pairing to succeed");
    const graceToken = graceExchanged.token;

    const joined = await fetch(`${revokeBase}/api/tasks/${revokeTaskId}/room/join`, {
      method: "POST",
      headers: { authorization: `Bearer ${adaToken}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(joined.status).toBe(200);

    expect((await fetch(`${revokeBase}/api/tasks/${revokeTaskId}/preview/`, {
      headers: { authorization: `Bearer ${graceToken}` },
    })).status).toBe(404);
    expect((await fetch(`${revokeBase}/api/tasks/${revokeTaskId}/preview/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${graceToken}` },
    })).status).toBe(404);
    await expect(openWs(`ws://127.0.0.1:${revokePort}/api/tasks/${revokeTaskId}/preview/socket`, {
      headers: { authorization: `Bearer ${graceToken}` },
    })).rejects.toThrow();

    const mainWs = await openWs(`ws://127.0.0.1:${revokePort}/api/tasks/${revokeTaskId}/preview/socket`, {
      headers: { authorization: `Bearer ${adaToken}` },
    });
    expect(mainWs.readyState).toBe(WebSocket.OPEN);

    const opened = await fetch(`${revokeBase}/api/tasks/${revokeTaskId}/preview/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${adaToken}` },
    });
    expect(opened.status).toBe(200);
    const grant = await opened.json() as { origin: string; token: string };
    expect(await (await fetch(`${grant.origin}/index.html?token=${grant.token}`)).text()).toBe("<h1>ok</h1>");

    const roomWsOrigin = grant.origin.replace(/^http:/, "ws:");
    await expect(openWs(`${roomWsOrigin}/?token=${grant.token}`, {
      origin: "https://elsewhere.test",
    })).rejects.toThrow();
    const roomWs = await openWs(`${roomWsOrigin}/?token=${grant.token}`, {
      origin: grant.origin,
    });
    expect(roomWs.readyState).toBe(WebSocket.OPEN);

    const mainGone = closed(mainWs);
    const roomGone = closed(roomWs);
    expect(sessions.revokeMember("ada@example.test")).toBe(1);
    await Promise.all([mainGone, roomGone]);

    expect((await fetch(`${grant.origin}/index.html?token=${grant.token}`)).status).toBe(404);
    expect((await fetch(`${revokeBase}/api/tasks/${revokeTaskId}/preview/`, {
      headers: { authorization: `Bearer ${adaToken}` },
    })).status).toBe(401);
    expect((await fetch(`${revokeBase}/api/tasks/${revokeTaskId}/preview/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${adaToken}` },
    })).status).toBe(401);
    await expect(openWs(`${roomWsOrigin}/?token=${grant.token}`, {
      origin: grant.origin,
    })).rejects.toThrow();
  });
});
