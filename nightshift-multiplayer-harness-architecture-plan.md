# NightShift — Multiplayer Harness & Swarm: Architecture and Implementation Plan

Repository handoff: this draft has unresolved review findings recorded in the
[canonical sprint tracker](nightshift-sprint-tracker.md#current-repository-handoff).
Read those findings before implementation; importing this plan does not approve
its proposed mechanisms.

Revision 2, 2026-11-30 (fixes the Revision 1 factual error on worktrees and the enforcement gaps from review). Companion to the sprint tracker (board `nightshift-sprint-tracker` + `nightshift-sprint-tracker.md`, REL-01–REL-26). Grounded in the actual code on `snment/NightShift`, branch `nightshift/phase0` at `99225b3bd` (read via GitHub 2026-11-30). Does not authorise starting any of this work. Phase 3 verification (gateway acceptance, 192-failure triage, commit review, Codex home qualification) stays first.

## 1. What exists today (verified in repo)

- **Base:** OpenMausBot fork, package `openmausbot` v0.1.166, Node ≥24, pnpm 10.33, Electron desktop + `server/openmausbot.ts` server + Vite/React UI (`src/`). `enterprise/` deleted.
- **Review loop:** `server/review-loop/` — `model.ts` (task statuses To Do/Working/Needs Review/Done/Blocked; routing tags research/dev/review; `MAX_REVIEW_ROUNDS=3`, `MAX_DIFF_LINES=400`, `MAX_DIFF_FILES=10`; `DiffAction` push/merge/pr/deploy with `diff_sha256` pinning), `loop.ts`, `handoff.ts`, `human-approval.ts`, `git.ts`, `store.ts`, `audit.ts`, `routes.ts`, `memory.ts`/`memory-file.ts`, `wiki.ts`/`wiki-pass.ts`, `research-packet.ts`, `search-gateway.ts` + `search-backend.ts` + `public-page.ts`, `research-allow.ts`, `routine-research.ts`, `host.ts`. Tests beside each module.
- **Task worktrees ALREADY EXIST (Revision 1 was wrong — a code search returned incomplete results; direct file reads confirm):** `git.ts:74` `ensureBranch` creates the branch and `git worktree add`; `loop.ts:603` `ensureWorktree` records `worktree_path` on the task (`worktreeRoot` dep, `loop.ts:44`) and audits `task.branch-created`. Research packets are read from the task worktree (`loop.ts:705`); Builder instructions pin work to `task.worktree_path` on `task.branch` (`loop.ts:749`). **The release extends this lifecycle — sessions, recovery, previews, ownership — it does not build a second workspace system.**
- **Team config:** `nightshift/team.yaml` — chief + Researcher/Builder/Reviewer/Keeper, all `approval: ask`, all `codex/gpt-6.1-sol`, `computer: off`, `browser: false`; Researcher `allowWithoutCard: [web_search, web_open, docs/research/]`. Souls in `nightshift/souls/`. Start via `nightshift/start.ps1`.
- **Routines:** `server/routines.ts` (schedule/webhook/connected-app triggers; no review-loop event trigger). Weekly scan Mon 06:00 UTC; wiki weekly Mon 07:00 UTC `enabled:false`.
- **Drivers/engines:** `server/drivers/` — `claude.ts`, `codex.ts` (+ approval/login/process/catalog/identity files), `grok.ts`, `antigravity.ts` (upstream driver exists — agy is still NOT a NightShift runtime backend per the 2026-11-04 ruling), `pi.ts`, `native.ts`, ACP under `drivers/acp/`, agents bridge (`agents-bridge.ts`, `agents-mcp.ts`, `agents-search-gateway.ts`, `agents-call.ts`), `permission-command.ts`. `server/engine-homes/` (per-engine homes, sign-ins). `server/grok-local.ts` reads Grok Bot desktop exports (never opens login material).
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
- Terminal: new `server/harness/terminal.ts` — one PTY per workspace (node-pty on Windows; tmux where available), WebSocket stream to room members. Input accepted only from execution owner or a member with an explicit grant; every input line audit-logged. Terminal process runs inside the bot box (§2.5) so its filesystem view is the workspace only.

### 2.3 Takeover that actually stops writes (REL-19)
Ownership epochs alone do NOT stop an already-running shell/native editor — it can keep writing without another checked API call. Takeover therefore requires, in order:
1. **Fence:** bump `ownership_epoch`; all server-mediated mutating calls check epoch.
2. **Stop processes:** terminate the outgoing owner's process tree inside the box (PID namespace kill / box teardown) and **confirm stopped** (process exit observed, not assumed). New owner does not proceed until confirmation or a bounded timeout escalates to a human.
3. **Revoke write access:** unbind/remount the worktree read-only for the old box (bot-box mount plan is per-process, so a fresh box for the new owner gets the write bind; the old box is gone).
4. **Checkpoint:** outgoing owner (or server, if it died) writes handoff packet from worktree state; uncommitted changes stay in the worktree for the new owner.
Tests: bot mid-edit takeover, shell command running at takeover, bot process killed externally (stale worker), human returns while bot editing, disconnect/reconnect.

### 2.4 Shared editing — one implementation choice (reconciles tracker vs plan)
Git cannot recover an edit silently overwritten before commit, so "preserve simultaneous same-file edits" needs a mechanism. **Chosen model (user to confirm): enforced file ownership + version-checked saves.**
- Each file in a workspace has at most one editor at a time (per-file ownership, visible in UI, auto-released on save/idle timeout). Different files may be edited simultaneously by different contributors.
- Every save is version-checked (base content hash must match; mismatch → conflict surfaced, never silent overwrite). Server-mediated editor saves go through this check; native engine edits inside the box are detected by hash change and attributed.
- Same-file simultaneous editing (collaborative/OT) is explicitly NOT in this release; the tracker wording "preservation of simultaneous same-file edits" is satisfied by *preventing* silent loss (ownership + version check), not by merging keystrokes. If the user wants true collaborative editing, that is a separate, larger decision.

### 2.5 Isolation: enforceable boundary (REL-20)
Tool-level path checks are advisory only — shell commands and native engine edits bypass them. Production isolation = the **bot box** (bubblewrap: private mounts, PID namespace, loopback-only network + egress/harness gates, seccomp). Per workspace: worktree bound read-write, everything else as `plan.ts` already specifies; credentials only from that bot's engine home; revoked team access = kill boxes + drop sessions + rotate harness-gate tokens, verified by post-revocation test.
**Deployment-target consequence (operating choice):** bubblewrap is Linux-only. If the production target stays Windows-first, an equivalent enforceable boundary must be chosen (WSL2-hosted boxes, containers, or VM per workspace) — "Windows with path checks" does not meet REL-20. This choice gates Milestone A estimates.

### 2.6 Budgets: reservations, not just caps (REL-16)
- Every external model request **reserves** estimated cost against the task/swarm budget before dispatch (persisted request record — same record used for no-blind-replay reconciliation, §2.8). Reservation settles to actual cost on completion; uncertain outcomes reconcile explicitly (charged-succeeded / charged-failed / not-charged) before any retry.
- At budget exhaustion: no new reservations; **in-flight work** is cancelled at the next safe checkpoint (current tool call finishes or is killed per §2.3 stop procedure), workers park, swarm reports spent vs cap. Existing workers never silently continue spending.

### 2.7 Preview authorization (REL-11/12)
- Preview route requires: authenticated session + workspace membership check on every request **and** on WebSocket upgrade; per-workspace origin/port separation (no shared origin across workspaces); revocation drops live preview sockets immediately; preview serves only that workspace's build output, never server data or other worktrees. Tests: non-member denied, revoked member's open preview dies, cross-workspace URL guessing fails.

### 2.8 Human/bot substitution (REL-15), Grok qualification (REL-18), swarm (REL-16/17)
- Substitution: `assignee` + substitution record on task; trigger = operating choice (explicit reassign vs absence timeout); transfer uses §2.3 takeover; coexists with Execution Policy bot-unavailable wait rule.
- Grok: `drivers/grok.ts` qualification — user-operated sign-in, bot credentials separate (engine-homes), coding tools through Ask hook + decision-log rows, approvals, cancellation, concurrent sessions, restart recovery, usage accounting, subagent-tool hook test.
- Swarm Coordinator (`server/harness/coordinator.ts`, proposed — REL-17 trial decides route): read-only plan, frozen interfaces, disjoint file ownership, child tasks via existing loop, idle parking, local integration branch for preview after verifier pass; merge-to-main/push/deploy via `human-approval.ts`. Failure: reassign once then Blocked; cancellation preserves worktree inspectable; retry cap = existing `MAX_REVIEW_ROUNDS`; budget per §2.6.

### 2.9 Production readiness (REL-21–26)
Deployment/upgrades/rollback (rehearsed), backup + performed restore, monitoring/audit + cost visibility, load testing at swarm concurrency, CI green as release gate (early, from first change), recovery with persisted request records + reconciliation (no absolute no-duplicate-charge claim).

## 3. Milestone mapping (one mapping, to tracker REL IDs)

- **Prerequisite (not REL):** Phase 3 verification — gateway acceptance, 192-failure triage, commit review by recorded approval, Codex home qualification, apply Codex team config, user-operated Monday scan, CI checked green.
- **Tracker Milestone A (REL-01–REL-10):** Route C decision (live join required to finish; solo-first is intermediate only), worktree lifecycle extension + recovery, session/ownership + takeover (§2.3), editing model (§2.4), isolation boundary decision + bot-box per workspace (§2.5), Grok qualification, CI gate.
- **Tracker Milestone B (REL-11–REL-26):** live join + terminal, previews with authorization (§2.7), substitution, swarm coordinator + trial, budgets (§2.6), board/PR sync, production readiness split, end-to-end acceptance (two partners + several bots: join, separate worktrees, replace unavailable human, safe reclaim mid-edit, revoked access, failed workers, restart recovery without duplicate execution).

## 4. Rules throughout (unchanged from tracker)

All bots Ask. Merge-to-main/push/deploy need human exact-diff approval; local preview integration merges after verifier pass are the one exception, never pushed as-is. Native Codex search disabled permanently; gateway is the only search path. Isolated-fixture verification only (`AGENTS.md`). Real sign-ins + real Monday scan user-operated. No CreatorSupply/Clips in NightShift. agy/Gemini not a runtime backend. Implementers estimate; user agrees priorities + target date. Paseo/Up.computer/Antigravity = proposed approaches until REL-17 validates.

## 5. Operating choices (user to fill before Milestone A estimates)

Team size; concurrent bot limit; budget (per run/per sprint); **deployment target with its isolation boundary** (Linux host + bubblewrap vs WSL2/containers/VM on Windows — §2.5); takeover triggers; precise swarm behavior; editing-model confirmation (§2.4: enforced file ownership + version-checked saves).

## 6. Risks / unknowns to verify early

Local commits `59dd48386`/`16e0e209a` not on GitHub — review before building on them. 192 full-suite failures untriaged. Grok coding-driver maturity + subagent hook unknown. WSL2/tmux partner-join route unproven on the user's machine. Keeper token booking / hard-kill token loss / hook-skip tools affect budget accounting. Bubblewrap availability on the chosen production target.
