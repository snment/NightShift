import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { resolveWorkspaceFile, WorkspaceDocRegistry } from "./collab-doc.ts";

let root: string;
let worktree: string;
let outside: string;
let registry: WorkspaceDocRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nightshift-collab-"));
  worktree = join(root, "wt");
  outside = join(root, "outside");
  mkdirSync(join(worktree, "src"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(worktree, "src", "app.ts"), "const title = 'hello';\nconst body = 'world';\nconst count = 1;\n");
  writeFileSync(join(outside, "secret.txt"), "top-secret");
  symlinkSync(outside, join(worktree, "leak"), "junction");
  registry = new WorkspaceDocRegistry();
});

afterEach(() => {
  removeTempDir(root);
});

describe("collaborative workspace doc & mediated bot writes (REL-19)", () => {
  it("converges simultaneous human edits and flushes atomically with zero leftover temp files", () => {
    const doc = registry.open("room-1", worktree, "src/app.ts");
    expect(doc.version).toBe(0);

    // Client A edits line 1 ('hello' -> 'hi'), Client B concurrently edits line 3 ('1' -> '42') at baseVersion 0.
    const aRes = doc.pushHumanUpdate({
      clientId: "client-ada",
      author: { kind: "human", id: "ada@example.test" },
      baseVersion: 0,
      changes: { from: 15, to: 20, insert: "hi" },
    });
    expect(aRes).toMatchObject({ ok: true, version: 1 });

    const countOffset = doc.text.indexOf("1;");
    const originalCountOffset = "const title = 'hello';\nconst body = 'world';\nconst count = ".length;
    expect(countOffset).not.toBe(originalCountOffset);

    const bRes = doc.pushHumanUpdate({
      clientId: "client-grace",
      author: { kind: "human", id: "grace@example.test" },
      baseVersion: 0,
      changes: { from: originalCountOffset, to: originalCountOffset + 1, insert: "42" },
    });
    expect(bRes.ok).toBe(true);
    if (bRes.ok) {
      expect(bRes.version).toBe(2);
      expect(bRes.missedUpdates).toHaveLength(1);
    }

    expect(doc.text).toBe("const title = 'hi';\nconst body = 'world';\nconst count = 42;\n");
    expect(doc.isDirty).toBe(true);

    const flushed = doc.flushToDisk();
    expect(doc.isDirty).toBe(false);
    expect(readFileSync(flushed.path, "utf8")).toBe(doc.text);
    const dirFiles = readdirSync(join(worktree, "src"));
    expect(dirFiles.some((name) => name.includes(".ns-tmp-"))).toBe(false);
  });

  it("applies non-overlapping bot patches over concurrent human edits without losing keystrokes", () => {
    const doc = registry.open("room-1", worktree, "src/app.ts");
    const botBaseVersion = doc.version;

    // Human edits line 1 (shortening 'hello' to 'ok').
    const hRes = doc.pushHumanUpdate({
      clientId: "client-ada",
      author: { kind: "human", id: "ada@example.test" },
      baseVersion: 0,
      changes: { from: 15, to: 20, insert: "ok" },
    });
    expect(hRes.ok).toBe(true);

    // Bot submits a patch computed against baseVersion 0 replacing '1' -> '99' on line 3.
    const originalOneOffset = "const title = 'hello';\nconst body = 'world';\nconst count = ".length;
    const bRes = doc.applyBotPatch({
      botId: "b",
      baseVersion: botBaseVersion,
      replacements: [{ from: originalOneOffset, to: originalOneOffset + 1, insert: "99" }],
    });
    expect(bRes).toMatchObject({ ok: true, version: 2 });
    expect(doc.text).toBe("const title = 'ok';\nconst body = 'world';\nconst count = 99;\n");
    expect(doc.pendingConflicts).toHaveLength(0);
  });

  it("refuses overlapping bot patches with 409 conflict instead of silently overwriting human edits", () => {
    const doc = registry.open("room-1", worktree, "src/app.ts");
    const baseVersion = doc.version;

    // Human modifies line 2 ('world' -> 'nightshift').
    const worldStart = doc.text.indexOf("world");
    const hRes = doc.pushHumanUpdate({
      clientId: "client-ada",
      author: { kind: "human", id: "ada@example.test" },
      baseVersion,
      changes: { from: worldStart, to: worldStart + 5, insert: "nightshift" },
    });
    expect(hRes.ok).toBe(true);

    // Bot tries to modify the exact same 'world' token based on baseVersion 0.
    const bRes = doc.applyBotPatch({
      botId: "b",
      baseVersion,
      replacements: [{ from: worldStart, to: worldStart + 5, insert: "bot-value" }],
    });
    expect(bRes.ok).toBe(false);
    if (!bRes.ok) {
      expect(bRes.status).toBe(409);
      expect(bRes.conflict?.botId).toBe("b");
      expect(bRes.conflict?.relPath).toBe("src/app.ts");
    }
    // Human edit stays intact and conflict is tracked until resolved.
    expect(doc.text).toContain("nightshift");
    expect(doc.text).not.toContain("bot-value");
    expect(doc.pendingConflicts).toHaveLength(1);
    expect(doc.resolveConflict(doc.pendingConflicts[0]!.conflictId)).toBe(true);
    expect(doc.pendingConflicts).toHaveLength(0);

    // Same-offset concurrent point insertions also conflict rather than racing silently.
    const doc2 = registry.open("room-1", worktree, "src/new.ts", { allowCreate: true });
    expect(existsSync(doc2.absPath)).toBe(false);
    doc2.pushHumanUpdate({ clientId: "c1", author: { kind: "human", id: "ada@example.test" }, baseVersion: 0, changes: { from: 0, to: 0, insert: "a" } });
    const pointConflict = doc2.applyBotPatch({ botId: "b", baseVersion: 0, replacements: [{ from: 0, to: 0, insert: "b" }] });
    expect(pointConflict).toMatchObject({ ok: false, status: 409 });
  });

  it("blocks path traversal, backslashes, and symlink/junction escapes outside worktree", () => {
    expect(() => resolveWorkspaceFile(worktree, "../outside/secret.txt")).toThrow(/invalid workspace file path/);
    expect(() => resolveWorkspaceFile(worktree, "src\\app.ts")).toThrow(/invalid workspace file path/);
    expect(() => resolveWorkspaceFile(worktree, "/etc/passwd")).toThrow(/invalid workspace file path/);
    expect(() => registry.open("room-1", worktree, "leak/secret.txt")).toThrow(/escapes root/);
  });
});
