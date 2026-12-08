# REL-19 Design Spec — Collaborative Editing, Ownership, and Takeover

Status: **Draft for review** (2026-12-07). Grounded in `snment/NightShift` at `0f9077e91` (`server/review-loop/model.ts`, `server/review-loop/git.ts`, `server/review-loop/loop.ts`, `package.json` CodeMirror 6 + `ws`).

## 1. Decisions and constraints

From the 2026-12-07 operating choices recorded in `nightshift-sprint-tracker.md`:

- **Team & bot scale:** 2 partners (2–5 scale); up to 8 concurrent bots/workers per sprint (1 per worktree).
- **Editing model:** **Simultaneous same-file collaborative editing** (reopens REL-19 from the earlier per-file-lock proposal).
- **Execution model:** Exactly **one execution owner** per task workspace at a time (controls commands, tests, shared terminal execution, and git commits). Editing does not grant execution rights.
- **Takeover triggers (REL-15 / REL-19):** Explicit handoff, partner marked away (plus team lead override), or **1 hour of inactivity** (`3_600_000 ms` since last owner activity).
- **Isolation boundary (REL-20):** Container or VM per workspace (`docs/design/rel-20-workspace-container-isolation.md`). All bot and terminal processes run inside that container/VM, never directly on the host.
- **Non-negotiable rules:** All bots stay at Ask; no push, merge to `main`, or deploy without human exact-diff `APPROVE`.

---

## 2. Data model extensions

Extend `WorkTask` in `server/review-loop/model.ts` (persisted in `<data>/work-tasks.json`):

```ts
export type WorkspacePrincipal =
  | { kind: "human"; id: string }
  | { kind: "bot"; id: string };

export type JoinMode = "watch" | "shared-terminal" | "edit";

export type WorkspaceRecoveryState =
  | { status: "clean" }
  | { status: "recovery-pending"; reason: string; snapshotRef: string | null; detectedAt: number };

export interface WorkspaceOwnership {
  session_id: string | null;
  execution_owner: WorkspacePrincipal | null;
  /** Monotonically incremented on every ownership transfer or revocation. */
  ownership_epoch: number;
  last_owner_activity_at: number;
  recovery_state: WorkspaceRecoveryState;
}
```

- `WorkTask` gains an optional `ownership?: WorkspaceOwnership` field so existing Phase 1–3 tasks remain backward compatible.
- `server/review-loop/git.ts` (`ensureBranch`) and `server/review-loop/loop.ts` (`ensureWorktree`) remain the single worktree lifecycle; REL-05 binds each room/session to `task.worktree_path`.

---

## 3. Join modes and permission matrix

Each room member has an explicit, revocable `JoinMode` (default: `watch`):

| Mode | View chat / files / terminal | Edit files (collab) | Terminal input | Run commands / tests / commit |
| --- | --- | --- | --- | --- |
| `watch` (default) | Yes | No | No | No |
| `shared-terminal` | Yes | No (unless also `edit`) | Only while explicit grant from `execution_owner` is active | Only via granted terminal under `execution_owner`'s epoch |
| `edit` | Yes | Yes (simultaneous same-file) | No (unless also granted) | **No** — only `execution_owner` |
| `execution_owner` | Yes | Yes | Yes | Yes |

- A second contributor attempting execution (command, test run, commit) while another principal holds `execution_owner` receives `409 Conflict` (`execution_owner_mismatch`), never silent queueing.
- Terminal input audit records (REL-04 / REL-23) redact secrets (hidden-echo PTY prompts, token/password patterns, `OMB_*` / API-key env assignments) instead of logging raw input lines verbatim.

---

## 4. Simultaneous same-file collaborative editing + mediated bot writes

### 4.1 Human-to-human collaborative editing

CodeMirror 6 (`codemirror`, `@codemirror/state`, `@codemirror/language`) and `ws` are already dependencies in `package.json`.

- **Authority:** Server-authoritative Operational Transformation using `@codemirror/collab` (one `WorkspaceDocSession` per open relative file path inside a task worktree).
  - Why `@codemirror/collab` over peer-to-peer CRDT: NightShift already has one authoritative server per workspace room, needs deterministic sequencing with bot patches and disk flushes, and avoids dual-state drift between CRDT binary blobs and Git worktree files.
- **Lifecycle of a `WorkspaceDocSession`:**
  1. Opened lazily when the first editor opens `relPath` (validated strictly inside `task.worktree_path`). Base content and `baseSha256` are loaded from disk at `version = 0`.
  2. Clients send `{ path, version, updates, clientId }` over the room WebSocket; the server rebases/accepts updates in order, bumps `version`, persists an append-only journal entry for crash recovery, and broadcasts accepted updates + cursor/presence metadata to room members.
  3. **Atomic disk flush:** On explicit save, 500 ms idle debounce, before any command/commit by `execution_owner`, and during takeover, the server writes the current document text to a sibling temp file (`<file>.omb-tmp-<pid>-<nonce>`), calls `fsync`, and atomically `rename`s it over the target file, updating `diskSha256`.

### 4.2 Mediated bot writes (resolves open review issue #1)

A native coding engine running inside a container/VM cannot safely write directly to a file that humans are actively editing in memory — detecting a hash change *after* the write does not prevent an overwrite.

Two coordinated paths enforce mediation:

1. **Before a bot turn starts:**
   - The server flushes all open `WorkspaceDocSession` buffers to `task.worktree_path` and records a lightweight pre-turn Git tree snapshot (`git write-tree` / stash-style commit object on an internal ref `refs/nightshift/snapshots/<taskId>/<epoch>-<turnId>`, never touching the branch HEAD).
   - Files currently open in any human `edit` session are listed in the turn's active-collab set.
2. **Applying bot edits:**
   - **Mediated file-edit tool / patch bridge (primary):** Bot file edits go through the harness bridge (`apply_patch` / `write_file`), which converts the edit into a versioned patch against `WorkspaceDocSession` at `baseVersion`:
     - If the bot's hunks do not overlap human edits made since `baseVersion`, the server transforms/applies the patch as an attributed bot transaction (`author: { kind: "bot", id }`). Connected human editors immediately see the bot's changes live without losing keystrokes.
     - If the bot's hunks overlap human edits on the same lines, the server rejects silent overwrite, surfaces a conflict card/marker in the room UI with both versions, and pauses the bot's write until resolved.
   - **Native container writes (shell commands / engine direct writes):**
     - While humans have open collaborative buffers for specific files, the bot's container runs against a **per-turn staging copy / overlay** (or read-only bind for actively edited files) when simultaneous human editing is active, OR on turn completion/checkpoint the server diffs the container's upper layer against the pre-turn snapshot:
       - Untouched-by-human files are atomically promoted to `task.worktree_path`.
       - Files also modified in an open `WorkspaceDocSession` are 3-way merged against the pre-turn base; clean merges apply as attributed bot transactions into `WorkspaceDocSession`, while overlapping hunks open a conflict resolution card (never silently overwriting human edits).

---

## 5. Takeover protocol and interrupted-write recovery

### 5.1 Triggers

Takeover may be initiated when any of the following holds:

1. **Explicit handoff:** Current `execution_owner` hands off to a bot or partner.
2. **Partner marked away / team lead override:** Partner status is `away`, or a team lead invokes takeover.
3. **Inactivity timeout:** `Date.now() - ownership.last_owner_activity_at >= 3_600_000` (1 hour with no editor updates, terminal input, or task commands).
4. **Human reclaim:** A returning human partner reclaims their task from a bot, even while the bot is mid-edit.

### 5.2 Ordered 4-step takeover sequence

Ownership epochs alone do not stop an already-running process. Takeover executes strictly in this order:

1. **Fence (`ownership_epoch++`):**
   - Persist `ownership_epoch = prev + 1` and mark transfer `in-progress`.
   - Every server-mediated mutating API call, harness bridge call, and WebSocket command carrying `epoch < ownership_epoch` is immediately rejected with `409 Conflict`.
2. **Stop processes and confirm stopped:**
   - Signal graceful stop, then force-kill the outgoing owner's workspace container/VM (`REL-20` §4) and wait for the container runtime to report **exited / stopped** (process exit observed, never assumed).
   - Timeout: `15_000 ms`. If exit cannot be confirmed within the timeout, abort ownership transfer, set `recovery_state = { status: "recovery-pending", reason: "outgoing-container-stop-timeout", ... }`, and escalate to a human.
3. **Revoke write access:**
   - Remove/detach the outgoing container's read-write bind mount for `task.worktree_path` (container removal guarantees no lingering writable view).
   - Rotate the task's harness-gate token so no orphaned network client can authenticate.
4. **Interrupted-write recovery & checkpoint (resolves open review issue #2):**
   - Inspect `task.worktree_path` for signs of an interrupted write:
     - Leftover `.git/index.lock` or `.omb-tmp-*` files.
     - Unmerged staging/overlay writes that failed mid-flush, or files modified after the last clean atomic flush whose hash does not match either the last committed/flushed `diskSha256` or a valid collaborative document revision.
   - **If interrupted/dirty state is detected:** Set `recovery_state = { status: "recovery-pending", reason, snapshotRef, detectedAt }`. Block the incoming owner from executing commands or bot turns until a human inspects the diff against `snapshotRef` and chooses **Keep workspace** or **Restore pre-turn snapshot**.
   - **If clean:** Flush all `WorkspaceDocSession` buffers atomically, generate a fresh handoff packet (touched files, in-progress intent, uncommitted `git diff --stat`), assign `execution_owner` to the new owner, reset `last_owner_activity_at`, and start the new owner's fresh workspace container with the read-write worktree bind.

A bot that fails to acknowledge a stop is treated as a stale worker: fenced in Step 1, container force-killed and confirmed stopped in Step 2, worktree left inspectable, and ownership transferred without waiting for bot cooperation.

---

## 6. Verification & test matrix (isolated fixtures only)

All tests run against isolated temporary repos/fixtures (`AGENTS.md`):

1. **Simultaneous same-file human editing:** Two clients edit different lines and adjacent lines of the same file concurrently via `@codemirror/collab`; both converge to identical content and atomic disk flush preserves both edits.
2. **Human + bot concurrent editing (non-overlapping):** Human edits top of file while bot patches bottom of file; bot edit applies as an attributed transaction visible to the human with zero lost keystrokes.
3. **Human + bot concurrent editing (overlapping):** Human and bot edit the same line; no silent overwrite occurs; conflict card surfaces both versions.
4. **Single execution owner enforcement:** Two contributors attempt simultaneous command/commit execution; the second is rejected with `409 Conflict`, never silently queued.
5. **Human reclaims mid-edit from bot:** Bot is running a command/edit inside its workspace container when human reclaims; epoch bumps, container is killed and confirmed stopped, bot cannot write after transfer, and a fresh handoff packet is written.
6. **Stale worker / running shell at takeover:** A shell loop writing to a file every 50 ms is running at takeover; after takeover completes, zero further writes land in `task.worktree_path`.
7. **Interrupted-write recovery:** Simulated mid-write crash (`.git/index.lock` or partial unverified write) moves the task to `recovery-pending`, blocks the new owner from executing, and allows clean restore from `snapshotRef`.
8. **1-hour inactivity trigger & disconnect/reconnect:** Advancing fake clock past `3_600_000 ms` enables bot takeover; mid-session WebSocket disconnect/reconnect resyncs from the authoritative document version without data loss.
9. **Terminal audit redaction:** Secret/password input in the shared terminal is redacted from audit logs while command metadata remains recorded.
