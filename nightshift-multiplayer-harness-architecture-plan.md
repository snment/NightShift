# NightShift — Multiplayer Harness & Swarm: Architecture and Implementation Plan

Repository handoff: this draft has unresolved review findings recorded in the
[canonical sprint tracker](nightshift-sprint-tracker.md#current-repository-handoff).
Read those findings before implementation; importing this plan does not approve
its proposed mechanisms.

Revision 3, 2026-12-07 (updated 2026-12-14 with multi-provider bot selection: Codex, Claude, Antigravity, OpenCode, plus REL-08 Done; records user-approved REL-01 and operating choices from the 2026-12-07 planning session; aligns milestone mapping and terminal audit secret redaction; reopens §2.4/REL-19 for simultaneous same-file collaborative editing). Companion to the sprint tracker (`nightshift-sprint-tracker.md`, REL-01–REL-26). Grounded in `snment/NightShift`, branch `nightshift/phase0` at `e38a385bc`. Detailed design drafts for review: [`docs/design/rel-19-collaborative-editing-and-takeover.md`](docs/design/rel-19-collaborative-editing-and-takeover.md) and [`docs/design/rel-20-workspace-container-isolation.md`](docs/design/rel-20-workspace-container-isolation.md).

## 1. What exists today (verified in repo)

- **Base:** OpenMausBot fork, package `openmausbot` v0.1.166, Node ≥24, pnpm 10.33, Electron desktop + `server/openmausbot.ts` server + Vite/React UI (`src/`). `enterprise/` deleted.
- **Review loop:** `server/review-loop/` — `model.ts` (task statuses To Do/Working/Needs Review/Done/Blocked; routing tags research/dev/review; `MAX_REVIEW_ROUNDS=3`, `MAX_DIFF_LINES=400`, `MAX_DIFF_FILES=10`; `DiffAction` push/merge/pr/deploy with `diff_sha256` pinning), `loop.ts`, `handoff.ts`, `human-approval.ts`, `git.ts`, `store.ts`, `audit.ts`, `routes.ts`, `memory.ts`/`memory-file.ts`, `wiki.ts`/`wiki-pass.ts`, `research-packet.ts`, `search-gateway.ts` + `search-backend.ts` + `public-page.ts`, `research-allow.ts`, `routine-research.ts`, `host.ts`. Tests beside each module.
- **Task worktrees ALREADY EXIST (Revision 1 was wrong — a code search returned incomplete results; direct file reads confirm):** `git.ts:74` `ensureBranch` creates the branch and `git worktree add`; `loop.ts:603` `ensureWorktree` records `worktree_path` on the task (`worktreeRoot` dep, `loop.ts:44`) and audits `task.branch-created`. Research packets are read from the task worktree (`loop.ts:705`); Builder instructions pin work to `task.worktree_path` on `task.branch` (`loop.ts:749`). **The release extends this lifecycle — sessions, recovery, previews, ownership — it does not build a second workspace system.**
- **Workspace rooms (new, 2026-12-08, local commit `48ee5bf2d`):** `server/review-loop/workspace-rooms.ts` binds one persisted room to each task worktree created by `ensureWorktree`, with explicit join modes, a single epoch-fenced execution owner, and `recovery-pending` reconciliation on restart. `server/review-loop/routes.ts` exposes join/leave/mode/claim/handoff/release/recovery-clear; a person's identity comes from their own session. This is the REL-05/REL-07 foundation only — previews, presence, collaborative buffers, process-stopping takeover, and team/room visibility authorization are still to build. See the canonical tracker's 2026-12-08 handoff for verified checks and open risks.
- **Team config:** `nightshift/team.yaml` — chief + Researcher/Builder/Reviewer/Keeper, all `approval: ask`, all `codex/gpt-6.1-sol`, `computer: off`, `browser: false`; Researcher `allowWithoutCard: [web_search, web_open, docs/research/]`. Souls in `nightshift/souls/`. Start via `nightshift/start.ps1`.
- **Routines:** `server/routines.ts` (schedule/webhook/connected-app triggers; no review-loop event trigger). Weekly scan Mon 06:00 UTC; wiki weekly Mon 07:00 UTC `enabled:false`.
- **Drivers/engines:** `server/drivers/` — `claude.ts`, `codex.ts` (+ approval/login/process/catalog/identity files), `grok.ts`, `antigravity.ts` (approved 2026-12-14 alongside Codex, Claude, and OpenCode as a NightShift multiplayer provider, pending REL-18 qualification; Gemini CLI remains excluded), `pi.ts`, `native.ts`, ACP under `drivers/acp/` (including `opencode-go.ts` for OpenCode, approved 2026-12-14 pending REL-18 qualification), agents bridge (`agents-bridge.ts`, `agents-mcp.ts`, `agents-search-gateway.ts`, `agents-call.ts`), `permission-command.ts`. `server/engine-homes/` (per-engine homes, sign-ins). `server/grok-local.ts` reads Grok Bot desktop exports (never opens login material).
- **Bot box (enforcement starting point):** `server/bot-box/` — bubblewrap sandbox per boxed process (`plan.ts`): image code read-only, private HOME with server data folder replaced by an empty private folder, only this turn's working folder + bot's own folder bound back, private `/proc` (own PID namespace), network namespace loopback-only with two bridged sockets (egress gate, harness gate to `/api/internal/` only). Plus `seccomp.ts`, `hidepid.ts`, `program-trust.ts`, `box-cleanup`, hostile-home/hardlink tests. **Linux-only (bubblewrap)** — see §2.5 for what that means for the deployment-target choice.
- **Multi-user/team substrate already in upstream code:** `server/cloud-team*.ts` (roster, owners, people, presence, policy, member-secrets, per-person, private-default, conversation-share, routines, templates), `bot-owners.ts`, `bot-visibility.ts`, `group-tasks`/`group-task-state.ts`, `fork-tasks`, `live-session-wiring.ts`, `channel-queue.ts`, `bot-browser-profile.ts`, `bot-logins.ts`. Docs: `team-sharing.md`, `team-cloud.md`, `bot-box.md`, `byo-vps.md`, `deploy-vps.md`, `self-hosting.md`.
- **Approvals/permissions:** `docs/approval-levels.md`, `docs/decision-model.md`, MCP gate (`server/mcp-gate.ts`, `mcp-bot-rules.ts`, `mcp-grant-spec.ts`), decision log (search gateway fsyncs before traffic).
- **Not present:** shared terminal/PTY streaming into rooms (no `node-pty` found in the files read; terminal work is net-new). CI: `.github/` + `docs/ci.md` + source-guard hook; CI result on `825ae1f49` still unchecked by the user.

## 2. Architecture: mechanisms, not just features

Principle: extend the review loop, the existing worktree lifecycle, the bot box, and the team substrate. New code lands as modules under `server/review-loop/` or `server/harness/`, task fields in `model.ts`, routes in `routes.ts` style, UI in `src/` rooms, tests beside modules, isolated-fixture verification per `AGENTS.md`.

### 2.1 Worktree lifecycle extension (existing `ensureBranch`/`ensureWorktree`)
- Task gains: `execution_owner` (human/bot id), `ownership_epoch` (monotonic), `session_id`, `preview` (port/route), `budget` (reserved/spent).
- Recovery (REL-26): on server start, reconcile `git worktree list --porcelain` vs store; half-made worktrees → `recovery-pending`, never auto-executed; stale worktrees listed + cleanable. Existing `ensureBranch` already throws if the target exists but is not a worktree — recovery must handle that case explicitly instead of blocking the task forever.
- Cleanup: worktree removed only after task Done + branch disposition recorded (merged / PR / discarded by human decision).

### 2.2 Sessions, live join, shared terminal
- Session object per task workspace: presence (human/bot), join mode per member (watch / shared-terminal-by-grant / edit), single `execution_owner`.
- Terminal: new `server/harness/terminal.ts` — one PTY per workspace (container/VM-hosted PTY, tmux where available), WebSocket stream to room members. Input accepted only from execution owner or a member with an explicit grant; terminal audit records redact/exclude secrets (hidden-echo prompts, credential/token patterns) rather than logging raw input lines verbatim. Terminal process runs inside the workspace container/VM (§2.5) so its filesystem view is the workspace only.

### 2.3 Takeover that actually stops writes (REL-19)
Ownership epochs alone do NOT stop an already-running shell/native editor — it can keep writing without another checked API call. Takeover triggers (decided 2026-12-07): explicit handoff, partner marked away (plus team lead override), or 1 hour of inactivity. Takeover requires, in order:
1. **Fence:** bump `ownership_epoch`; all server-mediated mutating calls check epoch.
2. **Stop processes:** terminate the outgoing owner's process tree inside the workspace container/VM and **confirm stopped** (process exit observed, not assumed). New owner does not proceed until confirmation or a bounded timeout escalates to a human.
3. **Revoke write access:** detach/stop the outgoing owner's container/VM write mount; a fresh runtime for the new owner receives the write bind, so no stale process retains a writable view.
4. **Interrupted-write recovery & checkpoint:** flush or reconcile in-flight writes atomically (or hold the workspace in `recovery-pending` for inspection if a partial write cannot be safely recovered), then write a handoff packet from worktree state; uncommitted changes stay in the worktree for the new owner.
Tests: bot mid-edit takeover, shell command running at takeover, bot process killed externally (stale worker), human returns while bot editing, disconnect/reconnect.
- **Partial implementation (2026-12-14, local unpushed):** `server/review-loop/takeover.ts` (`WorkspaceTakeoverCoordinator`, `detectInterruptedWrite()`), `workspace-rooms.ts` (`fenceForTakeover()`, `completeTakeover()`), and `routes.ts` (`POST /api/tasks/:id/room/execution/takeover`, fail-closed `503` without coordinator) implement the ordered 4-step sequence, all five triggers (including 1-hour inactivity), and interrupted-write detection (`.git/index.lock` dir/pointer + leftover temp files). Collaborative same-file editing (`§2.4`) and host wiring in `server/index.ts` remain open.

### 2.4 Shared editing — reopened for simultaneous same-file collaborative editing (REL-19)
User decision (2026-12-07): **simultaneous same-file collaborative editing** is in scope, which explicitly reopens REL-19 as a larger design (replacing the earlier per-file-lock proposal).
- Human-to-human editing in a joined workspace uses a shared CRDT/OT document state per open file so two partners can edit the same file concurrently without silent overwrites.
- Native bot writes inside a workspace container/VM cannot safely race a live collaborative buffer directly; REL-19 must specify mediated bot-write integration (e.g., bot patches/edits applied against the CRDT document version or staged in a bot working copy and merged into the shared document, with conflict surfacing when needed) before REL-11/REL-15 implementation.

### 2.5 Isolation: enforceable boundary (REL-20)
Tool-level path checks are advisory only — shell commands and native engine edits bypass them. User decision (2026-12-07): production isolation = **container or VM per workspace (Docker/Podman/VM)** rather than Linux-only bubblewrap. Each workspace container/VM mounts only its own task worktree and scoped bot engine home; credentials are never shared across workspaces or partner sessions; revoked team access kills the member's containers/VMs, drops sessions and previews, and rotates harness-gate tokens, verified by post-revocation tests.
- **Partial implementation (2026-12-14, local unpushed):** `server/harness/workspace-container.ts` (`WorkspaceContainerManager`, `buildWorkspaceContainerArgs()`, `verifyWorkspaceContainerInspect()`) implements deterministic container naming, fail-closed path/env validation, mandatory hardening flags (`--cap-drop=ALL`, `no-new-privileges:true`, `--read-only`, `--network=none`, `--pids-limit`, non-root `GUEST_UID`), post-start inspect enforcement, `stopAndConfirm()`, per-epoch gate tokens, `revokeOwner()`, and `reconcileOnRestart()`. Live container shell boundary tests and `server/index.ts` wiring remain open.

### 2.6 Budgets and usage tracking (REL-16)
User decision (2026-12-07): **no hard spend cap yet — track usage & alert only.**
- Every external model request still writes a persisted request record before dispatch (for usage tracking, alerting, and REL-26 no-blind-replay restart reconciliation).
- Alerts surface per-task and per-swarm spend in monitoring (REL-23); hard reservations/in-flight budget cancellation can be layered on later if a spend ceiling is enabled.

### 2.7 Preview authorization (REL-08)
- Preview route requires: authenticated session + workspace membership check on every request **and** on WebSocket upgrade; per-workspace origin/port separation (no shared origin across workspaces); revocation drops live preview sockets immediately; preview serves only that workspace's build output, never server data or other worktrees. Tests: non-member denied, revoked member's open preview dies, cross-workspace URL guessing fails.
- **Implemented (2026-12-10, 2026-12-12, and 2026-12-14, local unpushed — REL-08 Done):** `server/review-loop/workspace-preview.ts` plus the preview routes in `server/review-loop/routes.ts` cover session/membership checks on HTTP and WebSocket upgrade, worktree-only file containment, per-room loopback origin/port with short-lived room-scoped tokens revalidated on every request and upgrade, same-origin `Origin` checks on room-origin WebSocket upgrades, and automatic own-port registration for the egress registry. Verified end-to-end in `server/review-loop/workspace-preview.test.ts` with real `SessionRegistry.revokeMember` + `resolveRequestAuth` (both main-origin and room-origin sockets close immediately on revocation).

### 2.8 Human/bot substitution (REL-15), Multi-provider bot qualification (REL-18), swarm (REL-16/17)
- Substitution: `assignee` + substitution record on task; triggers = explicit handoff, partner marked away (+ team lead override), or 1 hour of inactivity; transfer uses §2.3 takeover; coexists with Execution Policy bot-unavailable wait rule.
- Providers (Codex, Claude, Antigravity, OpenCode): `drivers/codex.ts` (qualified in Phase 3), `drivers/claude.ts` (blocked on subscription 403), `drivers/antigravity.ts`, and `drivers/acp/opencode-go.ts` — each requires user-operated sign-in, isolated bot credentials (`server/engine-homes/`), coding tools through Ask hook + decision-log rows, approvals (including subagent tools), cancellation, concurrent sessions, restart recovery, and usage accounting before shared team use.
- Swarm Coordinator (`server/harness/coordinator.ts`): Antigravity `/swarm` style (decided 2026-12-07) — read-only plan, frozen interfaces, disjoint file ownership, up to 8 concurrent workers in separate worktrees/containers + adversarial verifiers, idle parking at $0, local integration branch for preview after verifier pass; merge-to-main/push/deploy via `human-approval.ts`. Failure: reassign once then Blocked; cancellation preserves worktree inspectable; retry cap = existing `MAX_REVIEW_ROUNDS`; usage tracked and alerted per §2.6.

### 2.9 Production readiness (REL-21–26)
Deployment/upgrades/rollback (rehearsed), backup + performed restore, monitoring/audit + cost visibility, load testing at team scale (2 partners, up to 8 concurrent bots/worktrees), CI green as release gate (early, from first change), recovery with persisted request records + reconciliation (no absolute no-duplicate-charge claim).

## 3. Milestone mapping (canonical, aligned with tracker REL IDs)

- **Prerequisite (not REL):** Phase 3 verification — gateway acceptance, Vitest baseline triage, commit review/push (`e38a385bc`), Codex home qualification, local guards green; live-workspace `start.ps1` + `team apply` + real Monday scan remain user-operated.
- **Milestone A (REL-01–REL-10):** `REL-01` Done (Tailscale-in-WSL first); `REL-02` partner live-join; `REL-03` new chat/branch per feature; `REL-04` shared terminal; `REL-05` worktree-per-task rooms (extending existing `ensureBranch`/`ensureWorktree`); `REL-06` private vs shared rooms; `REL-07` multi-user login; `REL-08` Done (per-workspace preview with explicit authorization, distinct origin/port, and real-session revocation); `REL-09` GitHub PR sync; `REL-10` board integration.
- **Milestone B (REL-11–REL-26):** `REL-11` multiplayer sessions; `REL-12` independent workspaces; `REL-13` shared multi-provider bots (Codex, Claude, Antigravity, OpenCode); `REL-14` shared sprint board; `REL-15` human/bot substitution; `REL-16` Swarm Coordinator; `REL-17` swarm-approach side-trial (if needed); `REL-18` multi-provider bot qualification; `REL-19` session & task ownership + collaborative editing + takeover; `REL-20` container/VM workspace isolation; `REL-21`–`REL-26` production readiness (deployment/rollback, backup/restore, monitoring/audit, load test, early CI gate, restart recovery). Dependencies (`REL-18`, `REL-19`, `REL-20`, `REL-25`) may execute early without changing milestone membership.

## 4. Rules throughout (unchanged from tracker)

All bots Ask. Merge-to-main/push/deploy need human exact-diff approval; local preview integration merges after verifier pass are the one exception, never pushed as-is. Native Codex search disabled permanently; gateway is the only search path. Isolated-fixture verification only (`AGENTS.md`). Real sign-ins + real Monday scan user-operated. No CreatorSupply/Clips in NightShift. Approved bot providers (2026-12-14): Codex, Claude, Antigravity, OpenCode (Gemini CLI excluded); each must pass REL-18 qualification before team use. Implementers estimate; user agrees priorities + target date.

## 5. Operating choices (decided by user, 2026-12-07)

- **Route C starting route (REL-01):** Tailscale-in-WSL first (live partner join from Milestone A).
- **Expected team size:** 2 partners (small core team, 2–5 scale).
- **Concurrent bot limit:** up to 8 concurrent bots/workers per sprint (1 per worktree).
- **Budget:** no hard spend cap yet (track usage & alert only; persisted request records + restart reconciliation per REL-26).
- **Deployment target & isolation boundary (REL-20/21):** container or VM per workspace (Docker/Podman/VM).
- **Editing model (REL-19):** simultaneous same-file collaborative editing (reopens REL-19 as CRDT/OT + mediated bot-write design).
- **Takeover triggers (REL-15/19):** explicit handoff, partner marked away (plus team lead override), or 1 hour of inactivity.
- **Swarm behaviour (REL-16):** Antigravity `/swarm` style (Coordinator disjoint-file split + frozen interfaces, parallel workers + adversarial verifiers, idle at $0, local preview merge only; human `APPROVE` for `main`/push/deploy).
- **Bot providers (2026-12-14):** Codex, Claude, Antigravity, and OpenCode (Codex qualified; Claude, Antigravity, and OpenCode pending REL-18 qualification; Grok optional/deferred).

## 6. Risks / unknowns to verify early

Local commits `59dd48386`/`16e0e209a` not on GitHub — review before building on them. 192 full-suite failures untriaged. Antigravity & OpenCode coding-driver home isolation + subagent hooks under Ask unverified; Claude live qualification blocked on subscription HTTP 403. WSL2/tmux partner-join route unproven on the user's machine. Keeper token booking / hard-kill token loss / hook-skip tools affect budget accounting. Bubblewrap availability on the chosen production target.
