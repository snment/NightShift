import { ChangeSet } from "@codemirror/state";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { WorkTask, WorkspacePrincipal } from "../review-loop/model.ts";
import { WorkspaceRoomStore } from "../review-loop/workspace-rooms.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { WorkspaceDocRegistry } from "./collab-doc.ts";
import { CollabRoomTransport, type CollabSocket } from "./collab-rooms.ts";

let root: string;
let rooms: WorkspaceRoomStore;
let docs: WorkspaceDocRegistry;
let transport: CollabRoomTransport;
let roomId: string;
let worktree: string;

function task(id: string, worktreePath: string): WorkTask {
  return {
    id, slug: id, title: id, description: "", project: "/repo", room_id: null,
    owner_bot_id: null, status: "To Do", tags: [], research_path: null, handoff_path: null,
    branch: `feat/${id}`, base_branch: "main", worktree_path: worktreePath,
    review_round: 0, review_notes: null, reviewed_head: null, diff_override: false,
    blocked_reason: null, token_usage: {}, approvals: [], created_by: "t", created_at: 1, updated_at: 1,
  };
}

class FakeSocket implements CollabSocket {
  sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(...args: any[]) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  on(event: string, listener: (...args: any[]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  messages(): Array<Record<string, any>> {
    return this.sent.map((line) => JSON.parse(line) as Record<string, any>);
  }

  byType(type: string): Array<Record<string, any>> {
    return this.messages().filter((message) => message.type === type);
  }
}

const human = (id: string): WorkspacePrincipal => ({ kind: "human", id });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nightshift-collab-rooms-"));
  worktree = join(root, "wt");
  mkdirSync(join(worktree, "src"), { recursive: true });
  writeFileSync(join(worktree, "src", "app.ts"), "hello\nworld\n");
  rooms = new WorkspaceRoomStore(join(root, "workspace-rooms.json"));
  docs = new WorkspaceDocRegistry();
  const bound = rooms.bind(task("a", worktree));
  roomId = bound.id;
  transport = new CollabRoomTransport({ rooms, docs });
});

afterEach(() => {
  transport.closeAll();
  removeTempDir(root);
});

describe("CollabRoomTransport (REL-02 / REL-19 room WebSocket)", () => {
  it("greets a member with their join mode and edit permission", () => {
    rooms.join(roomId, human("ada@example.test"), "edit");
    rooms.join(roomId, human("grace@example.test"), "watch");
    const ada = new FakeSocket();
    transport.attach(rooms.get(roomId)!, ada, { clientId: "c-ada", principal: human("ada@example.test"), sessionId: "s-ada", joinMode: "edit" });
    expect(ada.byType("hello")[0]).toMatchObject({ roomId, joinMode: "edit", canEdit: true });

    const grace = new FakeSocket();
    transport.attach(rooms.get(roomId)!, grace, { clientId: "c-grace", principal: human("grace@example.test"), sessionId: "s-grace", joinMode: "watch" });
    expect(grace.byType("hello")[0]).toMatchObject({ canEdit: false });
    expect(grace.byType("presence")[0]?.members).toHaveLength(2);
  });

  it("opens a doc, acks the editor, and broadcasts the update to peers", () => {
    rooms.join(roomId, human("ada@example.test"), "edit");
    rooms.join(roomId, human("grace@example.test"), "watch");
    const ada = new FakeSocket();
    const grace = new FakeSocket();
    transport.attach(rooms.get(roomId)!, ada, { clientId: "c-ada", principal: human("ada@example.test"), sessionId: "s-ada", joinMode: "edit" });
    transport.attach(rooms.get(roomId)!, grace, { clientId: "c-grace", principal: human("grace@example.test"), sessionId: "s-grace", joinMode: "watch" });

    transport.handleMessage(roomId, "c-ada", JSON.stringify({ type: "open", relPath: "src/app.ts" }));
    expect(ada.byType("snapshot")[0]).toMatchObject({ relPath: "src/app.ts", version: 0, text: "hello\nworld\n" });

    transport.handleMessage(roomId, "c-grace", JSON.stringify({ type: "open", relPath: "src/app.ts" }));
    expect(grace.byType("snapshot")[0]).toMatchObject({ version: 0 });

    const len = "hello\nworld\n".length;
    const changes = ChangeSet.of({ from: 0, to: 5, insert: "hi" }, len).toJSON();
    transport.handleMessage(roomId, "c-ada", JSON.stringify({ type: "update", relPath: "src/app.ts", baseVersion: 0, changes }));
    expect(ada.byType("ack")[0]).toMatchObject({ relPath: "src/app.ts", version: 1 });
    expect(grace.byType("update")[0]).toMatchObject({ relPath: "src/app.ts", version: 1, author: human("ada@example.test") });

    // A watch-only member is refused edits.
    transport.handleMessage(roomId, "c-grace", JSON.stringify({ type: "update", relPath: "src/app.ts", baseVersion: 0, changes }));
    expect(grace.byType("error")[0]).toMatchObject({ error: "not allowed to edit this workspace" });
    expect(docs.get(roomId, "src/app.ts")?.text).toBe("hi\nworld\n");
  });

  it("converges simultaneous edits from two editors", () => {
    rooms.join(roomId, human("ada@example.test"), "edit");
    rooms.join(roomId, human("bob@example.test"), "edit");
    const ada = new FakeSocket();
    const bob = new FakeSocket();
    transport.attach(rooms.get(roomId)!, ada, { clientId: "c-ada", principal: human("ada@example.test"), sessionId: "s-ada", joinMode: "edit" });
    transport.attach(rooms.get(roomId)!, bob, { clientId: "c-bob", principal: human("bob@example.test"), sessionId: "s-bob", joinMode: "edit" });

    const len = "hello\nworld\n".length;
    // Ada edits line 1, Bob edits line 2, both at baseVersion 0.
    transport.handleMessage(roomId, "c-ada", JSON.stringify({ type: "open", relPath: "src/app.ts" }));
    transport.handleMessage(roomId, "c-bob", JSON.stringify({ type: "open", relPath: "src/app.ts" }));
    transport.handleMessage(roomId, "c-ada", JSON.stringify({
      type: "update", relPath: "src/app.ts", baseVersion: 0,
      changes: ChangeSet.of({ from: 0, to: 5, insert: "hi" }, len).toJSON(),
    }));
    transport.handleMessage(roomId, "c-bob", JSON.stringify({
      type: "update", relPath: "src/app.ts", baseVersion: 0,
      changes: ChangeSet.of({ from: 6, to: 11, insert: "earth" }, len).toJSON(),
    }));
    expect(docs.get(roomId, "src/app.ts")?.text).toBe("hi\nearth\n");
  });

  it("flushes the room's dirty docs to disk", () => {
    rooms.join(roomId, human("ada@example.test"), "edit");
    const ada = new FakeSocket();
    transport.attach(rooms.get(roomId)!, ada, { clientId: "c-ada", principal: human("ada@example.test"), sessionId: "s-ada", joinMode: "edit" });
    const len = "hello\nworld\n".length;
    transport.handleMessage(roomId, "c-ada", JSON.stringify({ type: "open", relPath: "src/app.ts" }));
    transport.handleMessage(roomId, "c-ada", JSON.stringify({
      type: "update", relPath: "src/app.ts", baseVersion: 0,
      changes: ChangeSet.of({ from: 0, to: 5, insert: "hi" }, len).toJSON(),
    }));
    transport.handleMessage(roomId, "c-ada", JSON.stringify({ type: "flush" }));
    expect(readFileSync(join(worktree, "src", "app.ts"), "utf8")).toBe("hi\nworld\n");
    expect(ada.byType("flushed")[0]).toBeDefined();
  });

  it("closes sockets for a session, principal, or whole room", () => {
    rooms.join(roomId, human("ada@example.test"), "edit");
    rooms.join(roomId, human("bob@example.test"), "edit");
    const ada = new FakeSocket();
    const bob = new FakeSocket();
    transport.attach(rooms.get(roomId)!, ada, { clientId: "c-ada", principal: human("ada@example.test"), sessionId: "s-ada", joinMode: "edit" });
    transport.attach(rooms.get(roomId)!, bob, { clientId: "c-bob", principal: human("bob@example.test"), sessionId: "s-bob", joinMode: "edit" });
    expect(transport.size(roomId)).toBe(2);

    expect(transport.closeForSession("s-ada")).toBe(1);
    expect(ada.closed).toBe(true);
    expect(bob.closed).toBe(false);

    expect(transport.closeForPrincipal(human("bob@example.test"))).toBe(1);
    expect(bob.closed).toBe(true);
    expect(transport.size(roomId)).toBe(0);
  });

  it("mediates bot patches: applies non-overlapping edits and refuses overlaps", () => {
    rooms.join(roomId, human("ada@example.test"), "edit");
    const ada = new FakeSocket();
    transport.attach(rooms.get(roomId)!, ada, { clientId: "c-ada", principal: human("ada@example.test"), sessionId: "s-ada", joinMode: "edit" });
    transport.handleMessage(roomId, "c-ada", JSON.stringify({ type: "open", relPath: "src/app.ts" }));

    // Bot rewrites "world" on line 2 at baseVersion 0 with no human edits yet.
    const worldStart = "hello\n".length;
    const applied = transport.applyBotPatch(roomId, "b", "src/app.ts", 0, [{ from: worldStart, to: worldStart + 5, insert: "earth" }]);
    expect(applied).toEqual({ ok: true, version: 1 });
    expect(readFileSync(join(worktree, "src", "app.ts"), "utf8")).toBe("hello\nearth\n");
    expect(ada.byType("update")[0]).toMatchObject({ version: 1, author: { kind: "bot", id: "b" } });

    // A human edits line 1 at the now-current version 1.
    const len = "hello\nearth\n".length;
    transport.handleMessage(roomId, "c-ada", JSON.stringify({
      type: "update", relPath: "src/app.ts", baseVersion: 1,
      changes: ChangeSet.of({ from: 0, to: 5, insert: "hi" }, len).toJSON(),
    }));

    // A bot patch touching line 1 (now owned by the human edit) conflicts instead of overwriting.
    const overlap = transport.applyBotPatch(roomId, "b", "src/app.ts", 1, [{ from: 0, to: 5, insert: "xx" }]);
    expect(overlap).toMatchObject({ ok: false, status: 409 });
    expect(docs.get(roomId, "src/app.ts")?.text).toBe("hi\nearth\n");
  });
});
