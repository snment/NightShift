import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import type { WorkspacePrincipal } from "../review-loop/model.ts";

export interface CollabUpdate {
  version: number;
  clientId: string;
  author: WorkspacePrincipal;
  changes: ChangeSet;
  at: number;
}

export interface CollabReplacement {
  from: number;
  to: number;
  insert: string;
}

export interface CollabConflict {
  conflictId: string;
  relPath: string;
  botId: string;
  baseVersion: number;
  currentVersion: number;
  botReplacements: CollabReplacement[];
  humanRanges: Array<{ from: number; to: number }>;
  createdAt: number;
}

export type HumanUpdateResult =
  | { ok: true; version: number; mappedChanges: ChangeSet; missedUpdates: CollabUpdate[] }
  | { ok: false; status: 400 | 409; error: string; currentVersion: number };

export type BotPatchResult =
  | { ok: true; version: number; appliedChanges: ChangeSet }
  | { ok: false; status: 400 | 409; error: string; conflict?: CollabConflict; currentVersion: number };

export interface FlushResult {
  path: string;
  sha256: string;
  bytes: number;
}

function normPath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function sameOrContained(root: string, target: string): boolean {
  const rel = relative(normPath(root), normPath(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function contained(root: string, target: string): boolean {
  const rel = relative(normPath(root), normPath(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function rangesOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  return (aFrom < bTo && bFrom < aTo)
    || (aFrom === aTo && bFrom === bTo && aFrom === bFrom)
    || (aFrom === aTo && bFrom < aFrom && aFrom < bTo)
    || (bFrom === bTo && aFrom < bFrom && bFrom < aTo);
}

function normalizeRelPath(relPath: string): string {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\") || relPath.startsWith("/")) {
    throw new Error(`invalid workspace file path: ${relPath}`);
  }
  const parts = relPath.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`invalid workspace file path: ${relPath}`);
  }
  return parts.join("/");
}

/** Resolves a relative path strictly inside `worktreePath`, blocking traversal and escaping symlinks/junctions. */
export function resolveWorkspaceFile(
  worktreePath: string,
  relPath: string,
  options?: { allowCreate?: boolean },
): string {
  const cleanRel = normalizeRelPath(relPath);
  const realRoot = realpathSync(worktreePath);
  const candidate = resolve(realRoot, ...cleanRel.split("/"));
  if (!contained(realRoot, candidate)) {
    throw new Error(`workspace path escapes root: ${relPath}`);
  }
  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    if (!contained(realRoot, realTarget) || statSync(realTarget).isDirectory()) {
      throw new Error(`workspace target escapes root or is a directory: ${relPath}`);
    }
    return realTarget;
  }
  if (!options?.allowCreate) {
    throw new Error(`workspace file does not exist: ${relPath}`);
  }
  let ancestor = dirname(candidate);
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!existsSync(ancestor) || !sameOrContained(realRoot, realpathSync(ancestor))) {
    throw new Error(`workspace parent escapes root: ${relPath}`);
  }
  return candidate;
}

/** Server-authoritative OT session per open file inside a workspace room (REL-19). */
export class WorkspaceDocSession {
  readonly relPath: string;
  readonly absPath: string;
  private doc: Text;
  private readonly updates: CollabUpdate[] = [];
  private readonly conflicts: CollabConflict[] = [];
  private diskSha256: string;
  private dirty = false;
  private readonly now: () => number;

  constructor(
    relPath: string,
    absPath: string,
    options?: { allowCreate?: boolean; now?: () => number },
  ) {
    this.relPath = relPath;
    this.absPath = absPath;
    this.now = options?.now ?? Date.now;
    const raw = existsSync(absPath)
      ? readFileSync(absPath, "utf8")
      : options?.allowCreate ? "" : (() => { throw new Error(`workspace file missing: ${relPath}`); })();
    this.doc = Text.of(raw.split("\n"));
    this.diskSha256 = sha256(this.doc.toString());
  }

  get version(): number {
    return this.updates.length;
  }

  get text(): string {
    return this.doc.toString();
  }

  get length(): number {
    return this.doc.length;
  }

  get sha256(): string {
    return this.diskSha256;
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  get pendingConflicts(): CollabConflict[] {
    return this.conflicts.map((conflict) => structuredClone(conflict));
  }

  updatesSince(version: number): CollabUpdate[] {
    return this.updates.slice(Math.max(0, version));
  }

  pushHumanUpdate(input: {
    clientId: string;
    author: WorkspacePrincipal;
    baseVersion: number;
    changes: ChangeSet | ChangeSpec;
  }): HumanUpdateResult {
    const { baseVersion } = input;
    if (!Number.isInteger(baseVersion) || baseVersion < 0 || baseVersion > this.updates.length) {
      return { ok: false, status: 409, error: `invalid baseVersion ${baseVersion}`, currentVersion: this.updates.length };
    }
    const baseLen = baseVersion === this.updates.length ? this.doc.length : this.updates[baseVersion]!.changes.length;
    let mapped: ChangeSet;
    try {
      mapped = input.changes instanceof ChangeSet ? input.changes : ChangeSet.of(input.changes, baseLen);
      if (mapped.length !== baseLen) {
        return {
          ok: false,
          status: 400,
          error: `changes length ${mapped.length} does not match document length ${baseLen} at version ${baseVersion}`,
          currentVersion: this.updates.length,
        };
      }
    } catch (error) {
      return {
        ok: false,
        status: 400,
        error: error instanceof Error ? error.message : String(error),
        currentVersion: this.updates.length,
      };
    }

    const missed = this.updates.slice(baseVersion);
    for (const update of missed) {
      mapped = mapped.map(update.changes, true);
    }
    this.doc = mapped.apply(this.doc);
    this.updates.push({
      version: this.updates.length + 1,
      clientId: input.clientId,
      author: { ...input.author },
      changes: mapped,
      at: this.now(),
    });
    this.dirty = true;
    return { ok: true, version: this.updates.length, mappedChanges: mapped, missedUpdates: missed };
  }

  applyBotPatch(input: {
    botId: string;
    baseVersion: number;
    replacements: CollabReplacement[];
  }): BotPatchResult {
    const { baseVersion, replacements } = input;
    if (!Number.isInteger(baseVersion) || baseVersion < 0 || baseVersion > this.updates.length) {
      return { ok: false, status: 409, error: `invalid baseVersion ${baseVersion}`, currentVersion: this.updates.length };
    }
    if (!Array.isArray(replacements) || replacements.length === 0) {
      return { ok: false, status: 400, error: "bot patch requires at least one replacement", currentVersion: this.updates.length };
    }
    const baseLen = baseVersion === this.updates.length ? this.doc.length : this.updates[baseVersion]!.changes.length;
    const sorted = [...replacements].sort((a, b) => a.from - b.from || a.to - b.to);
    for (let i = 0; i < sorted.length; i += 1) {
      const cur = sorted[i]!;
      if (!Number.isInteger(cur.from) || !Number.isInteger(cur.to) || cur.from < 0 || cur.from > cur.to || cur.to > baseLen) {
        return { ok: false, status: 400, error: "bot replacement range out of bounds", currentVersion: this.updates.length };
      }
      if (i > 0 && cur.from < sorted[i - 1]!.to) {
        return { ok: false, status: 400, error: "bot replacements must not overlap each other", currentVersion: this.updates.length };
      }
    }

    let botChanges: ChangeSet;
    try {
      botChanges = ChangeSet.of(sorted, baseLen);
    } catch (error) {
      return {
        ok: false,
        status: 400,
        error: error instanceof Error ? error.message : String(error),
        currentVersion: this.updates.length,
      };
    }

    const missed = this.updates.slice(baseVersion);
    let mapped = botChanges;
    if (missed.length > 0) {
      let intervening = ChangeSet.empty(baseLen);
      for (const update of missed) {
        intervening = intervening.compose(update.changes);
      }
      const humanRanges: Array<{ from: number; to: number }> = [];
      intervening.iterChangedRanges((fromA, toA) => {
        humanRanges.push({ from: fromA, to: toA });
      });
      const overlapping = sorted.some((rep) => humanRanges.some((hr) => rangesOverlap(rep.from, rep.to, hr.from, hr.to)));
      if (overlapping) {
        const conflict: CollabConflict = {
          conflictId: `cf-${randomUUID()}`,
          relPath: this.relPath,
          botId: input.botId,
          baseVersion,
          currentVersion: this.updates.length,
          botReplacements: sorted.map((rep) => ({ ...rep })),
          humanRanges,
          createdAt: this.now(),
        };
        this.conflicts.push(conflict);
        return {
          ok: false,
          status: 409,
          error: "bot patch overlaps concurrent human edits",
          conflict: structuredClone(conflict),
          currentVersion: this.updates.length,
        };
      }
      mapped = botChanges.map(intervening, true);
    }

    this.doc = mapped.apply(this.doc);
    this.updates.push({
      version: this.updates.length + 1,
      clientId: `bot:${input.botId}`,
      author: { kind: "bot", id: input.botId },
      changes: mapped,
      at: this.now(),
    });
    this.dirty = true;
    return { ok: true, version: this.updates.length, appliedChanges: mapped };
  }

  resolveConflict(conflictId: string): boolean {
    const before = this.conflicts.length;
    const next = this.conflicts.filter((one) => one.conflictId !== conflictId);
    if (next.length === before) return false;
    this.conflicts.splice(0, this.conflicts.length, ...next);
    return true;
  }

  flushToDisk(): FlushResult {
    const content = this.doc.toString();
    const buf = Buffer.from(content, "utf8");
    mkdirSync(dirname(this.absPath), { recursive: true });
    const tmp = `${this.absPath}.ns-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    let fd: number | null = null;
    try {
      fd = openSync(tmp, "wx", 0o600);
      writeSync(fd, buf, 0, buf.length);
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tmp, this.absPath);
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
    this.diskSha256 = sha256(content);
    this.dirty = false;
    return { path: this.absPath, sha256: this.diskSha256, bytes: buf.length };
  }
}

export class WorkspaceDocRegistry {
  private readonly rooms = new Map<string, Map<string, WorkspaceDocSession>>();

  open(
    roomId: string,
    worktreePath: string,
    relPath: string,
    options?: { allowCreate?: boolean; now?: () => number },
  ): WorkspaceDocSession {
    const cleanRel = normalizeRelPath(relPath);
    let docs = this.rooms.get(roomId);
    const existing = docs?.get(cleanRel);
    if (existing) return existing;
    const absPath = resolveWorkspaceFile(worktreePath, cleanRel, options);
    const session = new WorkspaceDocSession(cleanRel, absPath, options);
    if (!docs) {
      docs = new Map();
      this.rooms.set(roomId, docs);
    }
    docs.set(cleanRel, session);
    return session;
  }

  get(roomId: string, relPath: string): WorkspaceDocSession | undefined {
    try {
      const cleanRel = normalizeRelPath(relPath);
      return this.rooms.get(roomId)?.get(cleanRel);
    } catch {
      return undefined;
    }
  }

  activePaths(roomId: string): string[] {
    return [...(this.rooms.get(roomId)?.keys() ?? [])];
  }

  flushRoom(roomId: string): FlushResult[] {
    const docs = this.rooms.get(roomId);
    if (!docs) return [];
    const results: FlushResult[] = [];
    for (const doc of docs.values()) {
      if (doc.isDirty) results.push(doc.flushToDisk());
    }
    return results;
  }

  closeRoom(roomId: string, options?: { flush?: boolean }): void {
    if (options?.flush) this.flushRoom(roomId);
    this.rooms.delete(roomId);
  }
}
