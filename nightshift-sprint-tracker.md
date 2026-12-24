# NightShift Sprint Tracker

## Current repository handoff

Handoff date: 2026-12-23. Approved commit `d5c0930ab` is pushed to both phase branches; `main` is untouched.

**Push receipt (local, uncommitted — not part of the approved diff):** the user approved the exact diff at `d5c0930ab`; it was fast-forward pushed to `origin/verify/codex-home-qualification` and `origin/nightshift/phase0` (`1214c48f6..d5c0930ab`). `git ls-remote` confirmed both at `d5c0930abd1948162584a54c265e4c375c4c1044`; `origin/main` remains `21acf05ca7d28a937e4b27558e2e7c7885018b43`. The pre-push hook again deferred lint and source guards to CI after Windows `ENOENT`; those guards were run locally and passed (see the session entry below). No merge to `main`, no deployment. This receipt stays uncommitted under the repo's exact-diff rule and accompanies the next substantive tracker change.

### Work session: 2026-12-23, mediated bot-write bridge implemented

Owner: Developer. Local, unpushed work on top of `d5c0930ab`. **REL-19** stays **In Progress** (`Production Release`: `2 / 26` Done — `REL-01`, `REL-08`; `REL-05`, `REL-07`, `REL-19`, `REL-20` In Progress; 20 open).

Implemented & verified locally:
- **`server/harness/collab-rooms.ts`** — `CollabRoomTransport.applyBotPatch(roomId, botId, relPath, baseVersion, replacements)` is the REL-19 §4.2 patch bridge: it opens the authoritative `WorkspaceDocSession`, applies the bot patch, broadcasts the accepted `ChangeSet` to connected editors (author `{ kind: "bot" }`), flushes the merged content to disk, and returns a `409 Conflict` (with `CollabConflict`) when a bot patch overlaps concurrent human edits instead of silently overwriting them.
- **`server/review-loop/routes.ts`** — `POST /api/tasks/:id/room/doc/patch` (bot-only: `as_bot` from a loopback shell; a signed-in person is refused `403`) routes bot file edits through the bridge.
- **`server/request-auth.ts`** — the patch route is added to `SERVICE_ALLOW` so a bot's shell on a shared server can reach the bridge, mirroring the existing review-loop `transition`/`approve-diff` entries.
- **Tests:** `server/harness/collab-rooms.test.ts` (now 6 tests) and `server/review-loop/collab-route.test.ts` (now 3 tests) cover: non-overlapping bot patch applied + broadcast + flushed to disk, overlapping bot patch returned `409 Conflict` with the human edit preserved, and the HTTP bridge refusing a signed-in person.

Checks actually run (all green): `pnpm exec vitest run server/harness/ server/review-loop/ server/request-auth.test.ts scripts/testing/index-route-ratchet.test.ts` (32 files, 415 tests, 10 skipped); `pnpm exec vitest run scripts/testing/file-size-ratchet.test.ts src/locales/vocabulary.test.ts scripts/testing/verification-docs.test.ts scripts/ci-scope.test.ts scripts/testing/duration-sequencer.test.ts scripts/testing/host-e2e.test.ts` (219 passed, 1 skipped); `pnpm typecheck`; `pnpm lint`. Evidence: [collab-rooms.ts](server/harness/collab-rooms.ts), [collab-rooms.test.ts](server/harness/collab-rooms.test.ts), [collab-route.test.ts](server/review-loop/collab-route.test.ts).

Remaining before REL-19 / REL-02 Done: CodeMirror client binding in `src/`, terminal audit secret redaction (`REL-04`), intercepting a bot's actual file-edit tool to route through this bridge (the bridge surface exists; the tool-level interception and the native container overlay/merge path for shell writes are still open), and bot-turn container execution dispatch (`REL-20`). `REL-02` partner live-join still needs the invite/join flow.

Next concrete action: the CodeMirror client binding (or tool-level interception of bot file edits), then terminal audit secret redaction; or run the live Docker container boundary suite once Docker Desktop is running.

### Work session: 2026-12-23, room WebSocket collaborative-editing / live-join transport implemented

Owner: Developer. Local, unpushed work on top of `5baf4d5a0`. **REL-19** stays **In Progress** (`Production Release`: `2 / 26` Done — `REL-01`, `REL-08`; `REL-05`, `REL-07`, `REL-19`, `REL-20` In Progress; 20 open).

Implemented & verified locally:
- **`server/harness/collab-rooms.ts`** — `CollabRoomTransport` exposes the `WorkspaceDocRegistry` OT engine over a room WebSocket (`GET /api/tasks/:id/room/collab`). Protocol: server sends `hello` (join mode + `canEdit`) and `presence` on join/leave; clients `open` a doc (→ `snapshot`), `update` (→ `ack` with rebased `ChangeSet` to the sender, `update` broadcast to peers), `flush`, `resolveConflict`, `ping`/`pong`. `ChangeSet` crosses the wire via `toJSON`/`fromJSON`. Edit permission follows the REL-19 join-mode matrix (`edit` members and the execution owner may edit; `watch` members read-only). Sockets are closed by session/principal/room via `closeForSession`/`closeForPrincipal`/`closeForRoom`/`closeAll`, wired into `onRevoked`, `onClose`, and room `leave`.
- **`server/review-loop/routes.ts`** — adds the `ROOM_COLLAB` WebSocket route (same-origin check, session + membership + recovery-pending gating, then upgrade and attach), constructs the default transport from `docs` + `rooms`, and drops collab sockets on member leave.
- **`server/review-loop/host.ts` / `server/index.ts` / `server/request-auth.ts`** — `docs` already lives on `NightShift`; the route factory now receives `docs` (0 net line change in `index.ts`), and `client`-scope sessions may reach the collab route.
- **Tests:** `server/harness/collab-rooms.test.ts` (5 tests: hello/presence, open/ack/broadcast, watch-only refusal, two-editor convergence, flush, socket closing) and `server/review-loop/collab-route.test.ts` (2 tests: end-to-end live-join editing between two WebSocket clients, plus non-member and cross-origin refusal).

Remaining before REL-19 / REL-02 Done:
- CodeMirror UI binding to this transport in `src/` (frontend editor), terminal audit secret redaction (`REL-04`), the mediated bot-write bridge (`applyBotPatch` wired to a bot-turn container write path), and bot-turn container execution dispatch (`REL-20`).
- `REL-02` partner live-join still needs the invite/join flow on top of this transport (the room socket is the editing/presence substrate, not the full join flow).

Next concrete action (superseded by the 2026-12-23 bot-write bridge session above): the mediated bot-write bridge is now implemented; remaining work is the CodeMirror client binding and terminal audit redaction.

### Work session: 2026-12-14, REL-19 collaborative editing engine and host/revocation container wiring implemented

Owner: Developer. Local, unpushed work on top of `7f110ef74`. **REL-19** and **REL-20** remain **In Progress** (`Production Release`: `2 / 26` Done — `REL-01`, `REL-08` Done; `REL-05`, `REL-07`, `REL-19`, `REL-20` In Progress; 20 open).

Implemented & verified locally:
- **`server/harness/collab-doc.ts`** — server-authoritative OT document sessions (`WorkspaceDocSession`, `WorkspaceDocRegistry`) using `@codemirror/state` (`ChangeSet`, `Text`): rebases concurrent human edits cleanly, transforms non-overlapping bot patches (`applyBotPatch`) over concurrent human edits, rejects overlapping bot edits with `409 Conflict` (`CollabConflict`) instead of silently overwriting, enforces strict worktree file/symlink containment (`resolveWorkspaceFile`), and writes atomic `O_CREAT|O_EXCL` temp + `fsync` + `rename` disk flushes (`flushToDisk`).
- **`server/harness/workspace-container.ts`** — adds `defaultContainerRuntime()` / `defaultContainerRunner()` and narrows `DATA_DIR` containment so scoped single-task worktrees (`<dataDir>/worktrees/<slug>`) and single engine homes (`<dataDir>/engine-homes/<id>`) mount cleanly while `DATA_DIR` root, sibling worktrees, personal homes, and sockets remain blocked.
- **`server/review-loop/host.ts` / `routes.ts` / `server/index.ts`** — `createNightShift` now instantiates `containers`, `docs`, and `takeover`, wires `revokeSession(sessionId)` (flushes open docs, fences rooms, stops/confirms workspace containers, revokes owner tokens, and audits `task.session-revoked`) and `reconcileContainersOnRestart()`, and hooks `takeover` + `revokeSession` into `createWorkTaskRoutes` in `server/index.ts` (0 net line change).
- **Tests:** `server/harness/collab-doc.test.ts` (4 tests), `server/review-loop/workspace-host.test.ts` (2 tests), and `server/harness/workspace-container.live.test.ts` (runtime check + Docker inside-container boundary test gated by `describe.runIf(liveImage !== null)`; skipped while Docker Desktop daemon was not running).

Remaining before REL-19 / REL-20 Done:
- Live Docker run of `server/harness/workspace-container.live.test.ts` with Docker Desktop running (`docker info` exited 1 in this session).
- `REL-19` room WebSocket transport + CodeMirror UI binding + terminal audit secret redaction (`REL-04`/`REL-19`), and bot-turn container execution dispatch (`REL-20`).

Next concrete action: add room WebSocket collaborative editing / live-join transport (`REL-02`/`REL-19`) or run `workspace-container.live.test.ts` once Docker Desktop is running (or reply `APPROVE` to push accumulated local commits).

### Work session: 2026-12-14, REL-19 takeover and REL-20 workspace container isolation foundation implemented

Owner: Developer. Local, unpushed work on top of `0aa4f2bfc`. **REL-19** and **REL-20** move from Backlog to **In Progress** (`Production Release`: `2 / 26` Done — `REL-01`, `REL-08` Done; `REL-05`, `REL-07`, `REL-19`, `REL-20` In Progress; 20 open).

Implemented & verified locally:
- **`server/harness/workspace-container.ts`** — REL-20 container-per-workspace manager: deterministic `nightshift-ws-<sha256>` naming, fail-closed path & env checks (rejects `DATA_DIR`, host `$HOME` root, personal engine dirs, `docker.sock`, and `OMB_*`/`OPENMAUSBOT_*`/`DOCKER_*`/`PODMAN_*` env names), mandatory hardening (`--cap-drop=ALL`, `no-new-privileges:true`, `--read-only`, `--network=none`, `--pids-limit`, non-root `GUEST_UID`, isolated PID/IPC), `verifyWorkspaceContainerInspect()` post-run check that deletes violating containers, `stopAndConfirm()` with polling + `kill` fallback + timeout reporting, 256-bit harness-gate token validation/rotation, `revokeOwner()`, and `reconcileOnRestart()`.
- **`server/review-loop/workspace-rooms.ts`** — adds atomic `fenceForTakeover()` (Step 1 epoch bump + clear owner before teardown) and `completeTakeover()` (Step 4 owner assignment at the fenced epoch).
- **`server/review-loop/takeover.ts`** — REL-19 `WorkspaceTakeoverCoordinator` enforcing strict 4-step order (`fence -> stop & confirm -> rotate token -> inspect & checkpoint`) across all 5 triggers (`handoff`, `away`, `team-lead`, 1-hour `inactivity`, `human-reclaim`), plus `detectInterruptedWrite()` checking `.git/index.lock` (both directories and worktree `gitdir:` pointer files) and leftover `.omb-tmp-`/`.ns-tmp-` partial writes (moving dirty workspaces to `recovery-pending`).
- **`server/review-loop/routes.ts`** — adds `POST /api/tasks/:id/room/execution/takeover` failing closed (`503`) when no runtime coordinator is supplied.
- **Tests:** `server/harness/workspace-container.test.ts` (5 tests) and `server/review-loop/takeover.test.ts` (4 tests, including a real child-process writer killed + exit-confirmed with zero writes after takeover).

Remaining before REL-19 / REL-20 Done:
- Live Docker/Podman inside-container negative-proof shell boundary test suite (`REL-20` §5).
- Production wiring of `WorkspaceContainerManager` and `WorkspaceTakeoverCoordinator` into `server/index.ts` + live member revocation killing workspace containers (`REL-20` §4.2).
- `REL-19` simultaneous same-file collaborative editing buffer (`@codemirror/collab`) + mediated bot-write bridge + terminal audit secret redaction.

Next concrete action: wire `WorkspaceContainerManager` / `WorkspaceTakeoverCoordinator` into host startup and run the live container boundary suite, or start `REL-19` collaborative editing / `REL-02` partner live-join (or reply `APPROVE` to push accumulated local commits).

### Work session: 2026-12-14, REL-08 closed with real SessionRegistry revocation and OpenCode added

Owner: You + Developer. Local, unpushed work on top of `2ab5080ba`. **REL-08 moves from In Review to Done** (`2 / 26` Production Release tasks Done), and **OpenCode** (`server/drivers/acp/opencode-go.ts`) is added to the approved multiplayer bot provider list alongside **Codex, Claude, and Antigravity**.

Implemented & verified:
- **`server/review-loop/workspace-preview.ts`** — `handleListenerUpgrade()` now enforces a same-origin `Origin` header check (`http://127.0.0.1:<listener.port>`) when an `Origin` header is present on room-origin WebSocket upgrades (403 on mismatch), keeping non-browser WS clients working.
- **`server/review-loop/workspace-preview.test.ts`** — added an isolated end-to-end fixture (`workspace preview real SessionRegistry revocation`) wired with real `SessionRegistry`, `resolveRequestAuth`, `createUpgrades`, and `createWorkTaskRoutes` (no injected preview hooks): pairs real `client`-scope members (`ada@example.test`, `grace@example.test`), proves non-member denial (404 HTTP / WS reject), opens both main-origin and room-origin WebSockets, verifies cross-origin WS refusal, calls `sessions.revokeMember("ada@example.test")`, and confirms both WebSockets close immediately and follow-up HTTP/WS requests return 404/401/reject.
- **OpenCode provider scope** — added OpenCode (`server/drivers/acp/opencode-go.ts`) to approved multiplayer bot providers (**Codex, Claude, Antigravity, OpenCode**); Codex is qualified from Phase 3, Claude remains blocked on subscription HTTP 403, and Antigravity & OpenCode require 7-check `REL-18` qualification before shared team use.

Follow-up risks (not REL-08 blockers): room-origin short-lived token in query string is not yet redacted in HTTP request logs, and there is no UI opener for workspace previews yet. CI still has no recorded workflow runs on `snment/NightShift`, so REL-25 stays gated.

Next concrete action: start **REL-19** takeover + **REL-20** workspace container isolation implementation (or push local commits upon `APPROVE`).

### Work session: 2026-12-14, multiplayer bot providers set to Codex, Claude, and Antigravity

Owner: You + Developer (docs/plan update only; no code or push).

The user selected **Codex, Claude, and Antigravity** as the target providers for NightShift's multiplayer bots, replacing the earlier Grok-only framing for `REL-13` and `REL-18` and lifting the 2026-11-04 `agy` exclusion for Antigravity (`server/drivers/antigravity.ts`, already present in `server/drivers/builtIn.ts`). Grok remains optional/deferred rather than release-blocking unless brought back into scope.

Qualification bar remains unchanged: Codex is already qualified (isolated app-owned home, gateway search, Ask gating, live trials); Claude (still blocked on subscription HTTP 403 until access is restored) and Antigravity must pass the 7-check `REL-18` qualification bar before being shared in multiplayer.

Next concrete action stays closing `REL-08` (one isolated fixture revoking a real paired member through `SessionRegistry.revokeMember`), followed by `REL-19` takeover and `REL-20` container isolation. No push is proposed.

### Work session: 2026-12-12, per-workspace preview origin and live revocation added

Owner: Developer. Unpushed local work on top of `5684a9ec3`. REL-08 moves from In Progress to **In Review**: its three Done conditions are implemented and covered by isolated tests, but Done still needs an end-to-end fixture through the real `SessionRegistry.revokeMember` path (this slice verifies the injected `onSessionRevoked` hook instead).

Implemented:
- **`server/review-loop/workspace-preview.ts`** — `open()` lazily gives each workspace room its own loopback listener on an ephemeral port (`http://127.0.0.1:<port>`), so every room has a distinct origin. The main-origin route `POST /api/tasks/:id/preview/session` mints a 256-bit, 30-minute token after the normal session/membership authorization. Every HTTP request and WebSocket upgrade on the room origin revalidates the token against session liveness, room existence, `recovery-pending`, explicit membership and chat-room visibility, then serves only files contained under that room's `worktree_path`. Listener ports are added to the browser egress registry's own-port set automatically by its `tracing:net.server.listen:asyncEnd` subscription — verified in the test with `OwnListeners("server").has(port)`. `closeAll()` closes listeners, grants and sockets; it is registered for shutdown through the route factory's `onClose` hook.
- **`server/review-loop/routes.ts`** / **`server/request-auth.ts`** / **`server/index.ts`** — add the `/preview/session` route, narrow `client`-scope access to it, and supply the shutdown hook without changing `index.ts`'s pinned line count.
- Cross-room guessing is refused: a token from room A gets 404 on room B's origin, and vice versa. Revocation (`onSessionRevoked`) and room leave delete grants and close open preview sockets immediately; every request also runs `recheck()`.

Checks actually run (all green): `pnpm exec vitest run server/review-loop/ server/request-auth.test.ts scripts/testing/index-route-ratchet.test.ts` (14 files, 235 tests); `pnpm exec vitest run server/review-loop/workspace-preview.test.ts` (5 tests, isolated temp worktrees/listeners, no live app); `pnpm exec vitest run scripts/ci-scope.test.ts scripts/testing/duration-sequencer.test.ts scripts/testing/verification-docs.test.ts scripts/testing/host-e2e.test.ts scripts/testing/file-size-ratchet.test.ts` (213 passed, 1 skipped); `pnpm typecheck`; `pnpm lint`. Evidence: [workspace-preview.ts](server/review-loop/workspace-preview.ts), [workspace-preview.test.ts](server/review-loop/workspace-preview.test.ts).

Open risks: the room-origin credential travels in the query string (browsers cannot set WebSocket headers) and is short-lived but not logged-redacted yet; there is no UI that opens a preview, and no Team Cloud e2e fixture proving a real member revocation disconnects it. CI still has no recorded runs (`gh run list --repo snment/NightShift --limit 5` returned none on 2026-12-12), so REL-25 remains gated.

Next concrete action: run one isolated fixture that revokes a real paired member through `SessionRegistry` and asserts the preview socket dies; then mark REL-08 Done and start REL-19 takeover integration. No push is proposed.

### Work session: 2026-12-10, REL-08 preview authorization foundation implemented

Owner: Developer. Local, unpushed work on top of `1214c48f6`. REL-08 stays **In Progress**: the authorization and revocation core is implemented and tested, but per-workspace origin/port separation is not, so the task is not Done.

Implemented:
- **`server/review-loop/workspace-preview.ts`** — `WorkspacePreview` authorizes a preview by requiring a signed-in, still-live session, an existing room whose workspace is not `recovery-pending`, and explicit `WorkspaceMember` membership (plus optional chat-room visibility when the room has a `room_id`). Denials for non-members and hidden rooms are 404 so a guessed URL cannot disclose another workspace. `serve()` reads only files resolved under `room.worktree_path`, rejecting `..`, absolute paths, backslashes and symlink/junction escapes (verified with a Windows junction), and sets strict sandbox/CSP/no-store headers. A socket registry tracks open previews by room, session and person and closes them on `recheck()`, session revocation, or room leave.
- **`server/review-loop/routes.ts`** — `GET /api/tasks/:id/preview/<path>` (GET/HEAD) and `GET /api/tasks/:id/preview/socket` (WebSocket upgrade through the shared `upgrades` gate, with same-origin check and authorization rechecked at upgrade). `POST .../room/leave` now drops that member's preview sockets. Execution claim/handoff/release and recovery-clear remain admin-only.
- **`server/review-loop/workspace-rooms.ts`** — adds `isMember()` as the shared membership predicate.
- **`server/request-auth.ts`** — narrowly allows `client`-scope sessions to read `/api/tasks/:id/room` and `/preview/...` and to `POST .../room/join|leave`; execution and recovery routes stay `admin`.
- **`server/index.ts`** — the existing `createWorkTaskRoutes` call now supplies the upgrade gate, session-liveness check, revocation hook and chat-room visibility predicate, with no change to the file's pinned line count.

Checks actually run (all green): `pnpm exec vitest run server/review-loop/ server/request-auth.test.ts scripts/testing/index-route-ratchet.test.ts` (14 files, 234 tests); `pnpm exec vitest run server/review-loop/workspace-preview.test.ts` (4 tests, isolated temp worktrees and a stub `TaskGit`, no live app); `pnpm typecheck`; `pnpm lint`; `pnpm exec vitest run scripts/testing/file-size-ratchet.test.ts src/locales/vocabulary.test.ts` (7 tests); `pnpm exec vitest run scripts/ci-scope.test.ts scripts/testing/duration-sequencer.test.ts scripts/testing/verification-docs.test.ts scripts/testing/host-e2e.test.ts` (212 passed, 1 skipped). Evidence: [workspace-preview.ts](server/review-loop/workspace-preview.ts), [workspace-preview.test.ts](server/review-loop/workspace-preview.test.ts).

Open risks / remaining for REL-08: no per-workspace origin or port yet — previews still share the product server's host, and the egress port registry has not been taught about a per-room listener; a per-room listener is required before REL-08 is Done. The chat-room visibility predicate is wired in production but is not exercised by a Team Cloud fixture here; `visible` denial is covered at the service level only. The `WorkTask.ownership` mirror remains non-transactional with the room store, and takeover/process-stopping (REL-19) is still unbuilt.

Next concrete action: add a per-workspace preview listener with its own origin/port, register its ports in the egress registry, then verify revocation through the real `onSessionRevoked` path in an isolated fixture. No push is proposed for this slice.

### Work session: 2026-12-08, Milestone A foundation implemented (REL-05 / REL-07)

Owner: Developer. Commits **`48ee5bf2d`** (implementation) and **`1214c48f6`** (handoff) on `verify/codex-home-qualification`, both pushed and verified on `origin/nightshift/phase0` and `origin/verify/codex-home-qualification` (see push receipt below). This is a foundation slice, not a completed task, and no release task moves to Done.

Implemented, grounded in the existing worktree lifecycle (no second workspace system):
- **`server/review-loop/workspace-rooms.ts`** — `WorkspaceRoomStore` persists one room per task worktree in `<data>/workspace-rooms.json` through `OwnedFile` (temp + fsync + rename). Rooms hold explicit `watch` / `shared-terminal` / `edit` members, a single `execution_owner`, a monotonic `ownership_epoch`, last-owner-activity time, and `clean` / `recovery-pending` state. Claim, handoff, release and recovery-clear are epoch-checked; a `recovery-pending` room refuses execution. `reconcile()` binds worktrees that have no room and fences rooms whose task or worktree disappeared, without auto-executing them.
- **`server/review-loop/model.ts`** — adds `WorkspacePrincipal`, `JoinMode`, `WorkspaceRecoveryState`, `WorkspaceOwnership` and an optional `WorkTask.ownership` mirror, matching the approved REL-19 spec's field names.
- **`server/review-loop/loop.ts` / `host.ts` / `server/index.ts`** — `ensureWorktree` binds the room (and mirrors initial ownership onto the task); `recoverAfterRestart` reconciles rooms; the production route table receives the same registry the loop uses.
- **`server/review-loop/routes.ts`** — `/api/tasks/:id/room`, `/join`, `/leave`, `/mode`, `/execution/claim`, `/execution/handoff`, `/execution/release`, `/recovery/clear`. A person's identity comes from their own signed-in session; `as_bot` is accepted only from a loopback shell, so a signed-in person cannot claim a bot identity.

Checks actually run (all green):
- `pnpm exec vitest run server/review-loop/`: 11 files, 161 tests passed.
- `pnpm exec vitest run server/review-loop/workspace-rooms.test.ts server/review-loop/workspace-room-routes.test.ts`: 2 files, 8 tests passed (isolated temp dirs and a stub `TaskGit`; no live app or user data).
- `pnpm typecheck`: passed. `pnpm lint` (`oxlint --deny-warnings .`): passed.
- `pnpm exec vitest run scripts/testing/file-size-ratchet.test.ts src/locales/vocabulary.test.ts`: 2 files, 7 tests passed.
- `git diff --cached --check`: passed. Evidence: [workspace-rooms.test.ts](server/review-loop/workspace-rooms.test.ts), [workspace-room-routes.test.ts](server/review-loop/workspace-room-routes.test.ts).

Open risks / decisions (none resolved by this slice):
- Room join, mode change and recovery-clear authorize any signed-in person; team/room visibility checks belong to REL-06/REL-08 before those routes are Done. Recovery-clear also needs a human inspection of the diff, not just a session.
- `WorkTask.ownership` is a mirror of the authoritative room store; the two atomic writes are not one transaction, so a crash between them can leave a stale mirror until the next bind/reconcile.
- No preview wiring, presence, collaborative buffer, or process-stopping takeover yet (REL-04, REL-08, REL-11, REL-19, REL-20).
- REL-25: local source guards passed, but no green, linked CI result for `48ee5bf2d` was checked; CI is not claimed green. A separate docs check (`scripts/testing/analytics-docs.test.ts`) fails on a pre-existing MausBot/NightShift wording mismatch between `docs/analytics.md` and `apps/docs/content/docs/security/analytics.mdx` — neither file is touched by this commit; `verification-docs.test.ts` and `modelgo-links.test.ts` passed.

**Push receipt (local, uncommitted — not part of the approved diff):** the user approved the exact diff at `1214c48f6`; it was fast-forward pushed to `origin/verify/codex-home-qualification` (`7f83cb1ab..1214c48f6`) and `origin/nightshift/phase0` (`7f83cb1ab..1214c48f6`). `git ls-remote` confirmed both at `1214c48f64a892f91fd19d47feea15bccdeafca3`; `origin/main` remains `21acf05ca7d28a937e4b27558e2e7c7885018b43`. The pre-push hook again deferred lint and source guards to CI after Windows `ENOENT`; those guards were run locally and passed (see checks above). No merge to `main` and no deployment. This receipt stays uncommitted under the repo's exact-diff rule and accompanies the next substantive tracker change.

CI check (2026-12-10): `gh run list --repo snment/NightShift --commit 1214c48f6 --limit 5` and `gh run list --repo snment/NightShift --limit 10` both returned no runs. There is no green, linked CI result to record, so REL-25 stays gated.

Next concrete action (2026-12-10): implement REL-08 preview authorization (owner Developer, assigned above) — membership checks on HTTP and WebSocket upgrade, per-workspace separation, live revocation — and tighten the coarse room join/recovery-clear authorization recorded above. Takeover integration (REL-19) follows in a later slice. No further push is proposed.

### Work session: 2026-12-07, REL-19 and REL-20 design specs drafted

Drafted code-grounded design specs for the two blocking architectural items:
- [REL-19 collaborative editing, ownership, and takeover spec](docs/design/rel-19-collaborative-editing-and-takeover.md): server-authoritative `@codemirror/collab` simultaneous same-file editing, mediated bot-write integration (no silent overwrites), single execution owner + epoch fencing, 4-step takeover with 1-hour inactivity trigger, interrupted-write recovery (`recovery-pending`), and test matrix.
- [REL-20 workspace container/VM isolation spec](docs/design/rel-20-workspace-container-isolation.md): Docker/Podman/VM-per-workspace hardening (extending `server/container-computer.ts` and `server/container-isolation.ts`), scoped Git access, `--network=none` + per-epoch harness/egress gates, live revocation, and negative-proof boundary tests.

Next: user reviews/approves the REL-19 and REL-20 design specs (or requests adjustments), then begin Milestone A implementation (`REL-05` worktree-per-task rooms + `REL-07` multi-user login + `REL-25` early CI gate).

### Work session: 2026-12-07, Production Release started: REL-01 and operating choices decided

The user authorized starting Production Release (`REL-01`–`REL-26`) and locked in
**REL-01** plus all seven operating choices:
- **REL-01 (Done):** Route C starts with **Tailscale-in-WSL first** (live partner join from Milestone A).
- **Expected team size:** 2 partners (small core team, 2–5 scale).
- **Concurrent bot limit:** up to 8 concurrent bots/workers per sprint (1 per worktree).
- **Budget:** no hard spend cap yet (track usage & alert only; persisted request records + explicit restart reconciliation still required by REL-26).
- **Deployment target & isolation boundary (REL-20 / REL-21):** container or VM per workspace (Docker/Podman/VM) — replaces Linux-only bubblewrap as the production boundary.
- **Editing model (REL-19):** **simultaneous same-file collaborative editing** (reopens REL-19 as a larger CRDT/OT + mediated bot-write design instead of per-file locking).
- **Takeover triggers (REL-15 / REL-19):** explicit handoff, partner marked away (plus team lead override), or 1 hour of inactivity.
- **Swarm behaviour (REL-16):** Antigravity `/swarm` style (Coordinator splits by disjoint files + frozen interfaces, parallel workers + adversarial verifiers, parks idle at $0, local preview integration merge after verifier pass; human exact-diff `APPROVE` for `main`/push/deploy).

Production Release progress is now **1 / 26 Done** (`REL-01` Done; `REL-02`–`REL-26` open).
Companion architecture plan updated to Revision 3 (`nightshift-multiplayer-harness-architecture-plan.md`).
Next: finalize the remaining open design details (reopened REL-19 collaborative editing + interrupted-write recovery, REL-20 container/VM workspace boundary), assign owners/estimates, and begin Milestone A foundation work.

### Work session: 2026-12-07, e38a385bc pushed to nightshift/phase0 and verify/codex-home-qualification

User-approved commit `e38a385bc` was fast-forward pushed to both
`origin/verify/codex-home-qualification` (`92990853b..e38a385bc`) and
`origin/nightshift/phase0` (`99225b3bd..e38a385bc`), and local
`nightshift/phase0` was updated to `e38a385bc`. `git ls-remote` confirmed:
- `refs/heads/nightshift/phase0`: `e38a385bc68cf4e696f606b749eb7fa9f275f2e5`
- `refs/heads/verify/codex-home-qualification`: `e38a385bc68cf4e696f606b749eb7fa9f275f2e5`
- `refs/heads/main`: `21acf05ca7d28a937e4b27558e2e7c7885018b43` (untouched)

All local checks (lint, typecheck, file-size ratchet, vocabulary guard,
`check:electron`, and `packaged-user-data.node-test.mjs`) passed before push;
the pre-push hook again deferred after Windows `ENOENT`. This local push
receipt is uncommitted and can accompany the next substantive tracker change.

### Work session: 2026-12-07, Electron file-size ratchet fixed and guards green

Extracted `preservePackagedUserDataPath(app)` out of `electron/main.mjs` into
`electron/packaged-user-data.mjs` (with unit tests in
`electron/packaged-user-data.node-test.mjs`) and collapsed one multi-line
import in `electron/main.mjs`, bringing `electron/main.mjs` from 3,163 to
3,157 lines (under the 3,160-line ratchet cap).

Checks run locally on `verify/codex-home-qualification`:
- `node --test electron/packaged-user-data.node-test.mjs`: passed (2/2 tests).
- `pnpm lint` (`oxlint --deny-warnings .`): passed (0 warnings, 0 errors on 6,983 files).
- `pnpm vitest run scripts/testing/file-size-ratchet.test.ts src/locales/vocabulary.test.ts`: passed (2/2 files, 7/7 tests).
- `pnpm check:electron`: passed (450 Electron modules syntax-checked).
- `pnpm typecheck`: passed (`tsc -b`, `tsconfig.server.json`, `packages/phone-protocol/tsconfig.json`).

Next: user reviews the final exact diff (`.omb-scratch/electron-ratchet-followup.patch`
since `92990853b`, and `.omb-scratch/phase0-merge-review.patch` vs `99225b3bd`)
and replies APPROVE to push `verify/codex-home-qualification` and update
`nightshift/phase0`. Live-workspace `nightshift\start.ps1` + `team apply`
remains user-operated.

### Work session: 2026-12-05, local guards and merge review prepared

Local verification on `verify/codex-home-qualification` (`92990853b`):
- `pnpm lint` (`oxlint --deny-warnings .`): passed (0 warnings, 0 errors on 6,981 files).
- `pnpm typecheck`: passed (`tsc -b`, `tsconfig.server.json`, `packages/phone-protocol/tsconfig.json`).
- `pnpm i18n:check`: passed (16 languages, 11,018 English strings).
- `src/locales/vocabulary.test.ts`: passed (6/6 tests).
- `scripts/testing/file-size-ratchet.test.ts`: failed (`electron/main.mjs` is 3,163 lines vs 3,160 pinned in the ratchet; the +3 lines came from Phase 0 commit `d5c877d59`).
- `gh run list --repo snment/NightShift --limit 5`: exited 0 with no workflow runs found.

Merge-target and live-workspace check:
- `verify/codex-home-qualification` (`92990853b`) is 34 commits ahead of local `nightshift/phase0` (`16e0e209a`, 39 changed files) and 43 changed files ahead of remote `origin/nightshift/phase0` (`99225b3bd`). Both descend from `844b91ecb`, whereas `origin/main` (`21acf05ca`) is 11,927 commits ahead of `844b91ecb`.
- Exact diff from `99225b3bd` to `HEAD` written to `.omb-scratch/phase0-merge-review.patch` for review.
- Live workspace checks (read-only): `$HOME\.openmausbot` and `$HOME\.nightshift-cli-token` are absent and `127.0.0.1:8799` is not listening.

Next: decide whether to trim 3 lines from `electron/main.mjs` before landing, confirm target branch (`nightshift/phase0` vs `main`), and run user-operated `nightshift\start.ps1` + `team apply nightshift/team.yaml`.

### Work session: 2026-12-03, manual wiki decision published

User-approved commit 92990853b was pushed to
origin/verify/codex-home-qualification. git ls-remote confirmed
92990853bbb8ba1c1c0079549e146cbcee2fb438. That branch contains the
manual wiki decision and 13/15 tracker for repo-connected readers.
The pre-push hook again deferred lint and source guards after ENOENT.

Claude live logging remains blocked on working subscription access.
Tier-2 fetching remains deferred. This local push receipt is uncommitted
and can accompany the next substantive tracker change.


### Work session: 2026-12-03, wiki routine stays manual

The user chose Keep manual for now. The Keeper wiki schedule remains
disabled in nightshift/team.yaml. The stored Monday 07:00 UTC schedule
will run only if it is enabled later. The scheduling decision is Done;
this records the user's choice without claiming a manual wiki run.

Phase 3 is now 13/15 Done locally. Claude live logging is still Blocked
by the recorded subscription refusal, and tier-2 fetching is Deferred.
The published branch remains eb3f4a750 with its 12/15 snapshot. This
tracker-only follow-up is ready for the next exact-diff push approval.

Next, publish the decision after approval. Resuming Claude qualification
requires working Claude subscription access; tier-2 fetching remains
deferred until explicitly brought into scope.


### Work session: 2026-12-03, authentication follow-up push verified

The user approved eb3f4a750. Push to
origin/verify/codex-home-qualification succeeded; git ls-remote confirmed
eb3f4a7508d0335965caeb96a2eefce374c02769. That branch now contains the
12/15 tracker and real authentication evidence for repo-connected readers.
The pre-push lint and source-guard commands again reported ENOENT and
deferred to CI; the previously recorded scoped checks passed.

Next, resolve the user's wiki routine choice: manual or Monday 07:00 UTC.
The choice is pending and the configured routine remains disabled.
Claude live logging remains blocked by the recorded subscription refusal;
tier-2 fetching is deferred. This local push receipt can be included with
the next approved tracker change.


### Work session: 2026-12-01, real Codex authentication qualified

Owner: Developer, with user-operated reconnect. Same-home CLI status,
a real turn, and driver recreation verified reconnect. The installed
0.172.0 app-server then accepted account/read with refreshToken true.
It returned a ChatGPT account and modified the credential file. The
probe inspected metadata without reading credential contents. Another
real production-driver turn returned NIGHTSHIFT_ISOLATED_OK with zero
tool requests and no runtime errors; authentication survived recreation.
The supported proactive refresh flow was exercised.
[Authentication evidence](docs/verification/evidence/codex-home/2026-12-02-auth-qualification.json).

Together with the prior observed sign-out, the native home task is Done.
Phase 3 is 12/15 Done locally. Remaining tasks are Claude live logging
(Blocked), wiki schedule (user decision), and tier-2 fetching (Deferred).
The approved remote commit remains bcfac94f5, with its 10/15 snapshot.
These follow-up results require approval of a new exact diff before push.

Next, publish this authentication follow-up after approval so Muse can
read the current 12/15 tracker on verify/codex-home-qualification.


### Work session: 2026-12-01, approved push verified and real sign-out passed

The user approved exact commit bcfac94f5. It was pushed to
origin/verify/codex-home-qualification, and git ls-remote confirmed
bcfac94f5ab5b4a4ad51030b9f0afa83478a28ad. Repo-connected readers can
read the approved tracker on that branch. The pre-push hook reported ENOENT
for its lint and source-guard commands and deferred them to CI. The recorded
scoped lint, server typecheck, and verification documentation tests passed.

Developer then signed out through the production Codex driver in the
separate acceptance home. Authentication was false after sign-out and
after instance recreation. A fresh CLI process returned Not logged in,
exit 1. [Sign-out evidence](docs/verification/evidence/codex-home/2026-12-02-signout.json).
The UTC evidence date is December 2; local work-session date is December 1.

A user-operated reconnect window is open. Next, the user completes browser
login, then verify reconnect and continue real-refresh qualification.
Real refresh remains unverified. No personal home or live app data was used.
These post-push notes and sign-out evidence are local pending inclusion in
a later approved diff. The approved remote commit remains bcfac94f5.

Phase 3 is 11/15 Done locally, with review and push complete. The remote
tracker at the approved commit records 10/15 until this follow-up is pushed.


### Work session: 2026-12-01, Vitest triage complete and push review prepared

Owner: Developer. All 32 shard pairs completed against 99225b3bd.
The original current run recorded 393 failing distinct test names: 374
also failed on baseline and 19 passed on isolated reruns, including fixes.
Both renamed baseline cases are mapped explicitly. Published-apps passed
isolated reruns on both checkouts. Phone-relay failed the same two tests
on both checkouts; its original setup timeout remains separately recorded.
No assertion failure remains unclassified.
[Consolidated evidence](docs/verification/vitest-baseline-comparison.md).

Server typecheck, scoped lint, and diff checks passed. One evidence JSON
byte-order mark was removed. Current shards span local fixture revisions;
the evidence distinguishes original results from verified reruns. Ancillary
test runners were outside this Vitest comparison. Baseline failures and
real Codex sign-out/refresh qualification remain outstanding.

Phase 3 is now 10/15 Done. The accumulated committed diff is ready for
user review. Push is pending the user's APPROVE for that exact diff.
No merge or deployment is proposed. The unrelated working-tree entry
packages/phone-protocol/src/carved-bodies.ts was preserved.

Next: user approves the exact committed diff for publication to
origin/verify/codex-home-qualification. Repo-connected readers must select
that branch to see these updates.


### Work session: 2026-12-01, final triage in progress

The user authorized all four remaining steps: investigate skill-bench and
guest-shell, match the two unmatched cases, finish all shards, and review
the accumulated diff for push approval. The first two steps are verified
in 3b81e4e6b. Pair 29 has completed: current 1092 passed, zero failed,
43 pending; baseline 1085 passed, seven failed, 20 pending. Pairs 30-32
remain. Server typecheck, scoped lint, and accumulated diff checks passed.

Phone-relay reruns failed with matching fetch errors on both checkouts
(two tests each). Local reports are phone-relay-{current,baseline}.json
under .omb-scratch/suite-triage/. The earlier published-apps setup error
passed isolated reruns on both checkouts.

Continue until all reports and follow-ups are consolidated. Prepare a
reviewable exact diff and request the user's APPROVE before pushing.
Remote branches checked this session remain docs/sprint-handoff at
c5e89ebc7, nightshift/phase0 at 99225b3bd, and main at 21acf05ca.


### Work session: 2026-12-01, guest-shell and skill-bench follow-up

Developer changed the guest-shell fake Codex configuration to app-owned.
The guest-shell and skill-bench suites then passed all 31 tests. Skill-bench
required no code change; its earlier failure did not reproduce. Scoped lint
and git diff --check passed. Local report:
.omb-scratch/suite-triage/guest-skill-after.json.

Both unmatched shared-home cases were mapped to renamed baseline cases
that fail at the same assertions.
[Mapping evidence](docs/verification/evidence/codex-home/2026-12-01-renamed-baseline-cases.json).

The first 27 shard pairs have completed; shard 28 is active. Finish 28-32,
review the automatic comparison, consolidate all follow-ups, then prepare
an exact committed diff for user push approval. Full-suite triage remains
In Progress.


### Work session: 2026-12-01, follow-up at shard 21

The first 21 shard pairs finished. Two approval rendering cases passed
after the fake Codex instance was configured with an app-owned home.
The approval contract and isolation refusal rerun passed all 25 tests.
Scoped lint and git diff --check passed. The local report is at
.omb-scratch/suite-triage/approval-contract-after.json.

The published-apps suite-level setup error did not reproduce in isolated
reruns: both checkouts passed all seven tests. Local reports are
published-apps-{current,baseline}.json in the same triage directory.

Two additional Codex end-to-end fixtures now specify app-owned homes.
Their rerun passed all eight tests in codex-e2e-after.json. The cloud
startup and independent thread rerun finished with 18 passed, zero failed,
and one pending in noncodex-recheck.json. Both earlier failing cases passed
in isolation. Continue reviewing new shard results. Full-suite triage
remains In Progress.


### Work session: 2026-12-01, first eight Vitest shards compared

Developer matched all 89 failures from the first eight shards against
baseline by file and test name, including the baseline follow-up. 81 also
failed at 99225b3bd. Eight passed on baseline, and all eight now pass with
the safety-floor fixture fix in 3b08747c8. No branch-only failure remains
unresolved among the tests compared so far.
[Comparison evidence](docs/verification/evidence/codex-home/2026-12-01-shards-1-8.json).

Shards 9-32 are queued in the local runner, with one shard per checkout
running at a time. Baseline shard 9 finished with 1320 passed, 16 failed,
and 118 pending. The current shard 9 is still running. A separate local
finish-review.mjs process waits for shard 32 on both checkouts, runs baseline
follow-ups for missing failing cases, and writes automatic-review.json.
Both scripts are under .omb-scratch/suite-triage/. Review unresolved results
when that process completes, then continue fixes and verification. Full-suite
triage remains In Progress. The user requested continuous authorized work
in this session without repeated prompts to continue.


### Work session: 2026-12-01, safety-floor fixture corrected

Developer set the fake Codex instance in self-answer-safety-floor.test.ts
to use a disposable app-owned home. All 14 safety-floor tests and all 12
isolation refusal tests passed. The production guard and safety-floor
assertions are unchanged. Scoped lint passed. The local report is at
.omb-scratch/suite-triage/safety-floor-after.json.

Shards 5-8 started on the current checkout with the fixture fix and on
baseline 99225b3bd. Next, compare completed reports by test name and run
paired follow-ups for any unmatched failures. Full-suite triage remains
In Progress.


### Work session: 2026-12-01, first four Vitest shards compared

Developer collected four reports per checkout. Current had 32 failures
across 208 files. Shard assignments differed, so a separate baseline run
covered ten missing files. After that follow-up, 24 current failures also
failed on baseline and eight passed there. All eight are in
server/drivers/self-answer-safety-floor.test.ts. Raw reports and the
baseline follow-up are under .omb-scratch/suite-triage/shards/.

Next, isolate that file and check its Codex fixture before attributing
the failures to production code. Continue shards 5-32. Full-suite triage
remains In Progress.


### Work session: 2026-12-01, combined Codex comparison complete

The run with the fixture changes at 109d61eda ended with 342 passed,
11 failed, and one pending. Baseline 99225b3bd ended with 323 passed,
11 failed, and one pending. All 19 extra tests passed. Nine failures match
by name, including both driver failures. The other two on each side are
the shared-home cases with revised names and assertions. No test that
passed on baseline failed in this combined run. Local evidence:
.omb-scratch/suite-triage/fixture-final.json and focused-baseline.json.

The review-loop and headless team-apply batch also matched: 176 passed
across ten files on both checkouts, with zero failures or pending tests.
Local reports: .omb-scratch/suite-triage/review-loop-{current,baseline}.json.

Developer started shards 1-4 of a 32-shard Vitest run at cfe3135a5 and
baseline 99225b3bd. Each shard writes a separate report, log, and exit
status under .omb-scratch/suite-triage/shards/. The local commands are
node .omb-scratch/suite-triage/run-shards.mjs 1 4 and
node .omb-scratch/suite-triage/compare-shards.mjs. The comparison matches
tests across completed shards by relative file path and full test name.
Next, check the first reports, rerun mismatches, and continue with shards
5-32. Full-suite triage remains In Progress.


### Work session: 2026-12-01, Codex supporting suites compared

Developer ran the login, identity, process, plan token, endpoints, catalog,
and device auth suites at 109d61eda and baseline 99225b3bd. Both runs exited
zero with 76 passing, zero failing, and one pending test across seven files.
Local reports are in .omb-scratch/suite-triage/adjacent-{current,baseline}.json.

The combined Codex driver report is pending. The next batch, covering
server/review-loop and headless team apply, started on both checkouts.
Next, compare those reports and continue the rest of Vitest in smaller
batches. Full-suite triage remains In Progress.


### Work session: 2026-12-01, remaining Codex fixtures corrected

Developer moved the shell policy, MCP settings, and sign-in recovery fixtures
to disposable app-owned homes. Tests that explicitly check personal home
linking still exercise that path. Production code is unchanged.
The grouped rerun passed 47 tests and the separate shell-filter case passed,
covering all 36 driver failures that passed on baseline. Scoped lint and
git diff --check passed. Two driver failures and nine shared-home failures
from the previous run still need to be compared in the next combined report.

Next: compare the combined Codex report against the baseline and run the
broader suite in smaller shards. Full-suite triage remains In Progress.


### Work session: 2026-12-01, Codex fixture rerun complete

Developer compared the four-suite rerun after 30dc6c12c with the earlier
run. The rerun finished with 306 passed, 47 failed, and 1 pending, down
from 238 failures. The owned-home and isolation suites passed. Nine failures
remain in shared-home and 38 in the driver suite. Of the driver failures,
36 had passed on baseline. They include scoped shell policy, custom MCP
configuration, and sign-in recovery cases. The local report is at
.omb-scratch/suite-triage/fixture-current.json.

Full-suite triage remains In Progress. Next, isolate a remaining case from
each group and check its home setup before changing fixtures or driver code.


### Work session: 2026-12-01, Codex driver fixture corrected

Developer reproduced the team-tools failure in isolation. Ordinary fake
app-server turns were configured with a personal-style home and no file
login, so the isolation guard could refuse them before launch. Generic turn
fixtures now use a disposable home inside the test data directory. Tests that
explicitly exercise personal sign-in and provider routing retain their own
homes. Production code is unchanged.

Three selected tests that previously failed now pass. Scoped lint passed.
The driver, shared-home, owned-home, and isolation suites are rerunning
together. The report will be at .omb-scratch/suite-triage/fixture-current.json
once the run finishes. Next, compare the completed report against baseline
and investigate remaining differences. Full-suite triage is still In Progress.


### Work session: 2026-11-30, focused baseline comparison

Both broad Vitest runs stopped without final JSON reports. The historical
192 failures remain unverified. The focused home suites finished with 22
passing and 9 failing tests at 722c78917, versus 3 passing and 9 failing at
99225b3bd. Seven failures match by file and test name. The other two failures
on each side are in shared-home cases whose names and assertions changed.
The 19 tests in the two new home/isolation suites passed.
[Focused comparison](docs/verification/evidence/codex-home/2026-11-30-test-comparison.json).

The broader Codex comparison finished with 115 passed, 238 failed, and 1
pending at 722c78917 versus 323 passed, 11 failed, and 1 pending at 99225b3bd.
Nine failures match by path and test name. Of the 229 unmatched current
failures, two are the renamed shared-home cases above and 227 passed on baseline.
Raw reports are in .omb-scratch/suite-triage/focused-{current,baseline}.json.
Several driver failures occur before the fake app-server records a turn.
Full-suite triage remains In Progress. Next, isolate one newly failing
fake app-server test and verify whether the fail-closed home guard rejects
its fixture before launch. Then rerun the driver suite before reviewing the push.


### Work session: 2026-11-30, Codex reconnect verified

Owner: Developer, this agent. The user reported logging out and back in to
the isolated acceptance profile. A fresh production-driver smoke completed
with the exact reply NIGHTSHIFT_ISOLATED_OK, zero tool requests, and no runtime
errors. Authentication remained present after driver recreation. Evidence:
[reconnect report](docs/verification/evidence/codex-gateway-live/2026-11-30-reconnect.json).

The signed-out interval was not observed, so sign-out persistence remains
unverified. Real token refresh also remains unverified; reconnect is not proof
of refresh. Phase 3 remains 9/15 Done. No live app data was used.
Next action: full-suite failure triage; the Codex-home task remains Blocked
on the outstanding authentication checks. This evidence is local, not pushed
or deployed.


### Work session: 2026-11-30, real Codex gateway acceptance passed

User-operated sign-in was confirmed in the separate acceptance home. A real
`gpt-6.1-sol` turn passed through the production driver, and authentication
remained present after driver recreation. The fresh Windows profile needed
`windows.sandbox = "unelevated"`; before that configuration, the driver correctly
refused a read-only resolved session instead of sending the prompt. Only the
acceptance profile changed; Ask approvals and disabled native search were retained.

Three unattended Researcher tasks reached Done in three distinct conversations
and throwaway worktrees on a service-trust fixture. All six gateway requests
matched durable decisions and successful results. Packet validation and persisted
same-task URL/access-date provenance passed for all three. No owner sign-in,
operator send-message API call, or owner-card answer occurred during the trials.
The application stores one internal handoff as a user-role transcript row per
case; all three usage rows attribute execution to `trigger.kind: bot`.

Evidence: [`docs/verification/codex-gateway-live.md`](docs/verification/codex-gateway-live.md).
The initial sandbox/setup refusals were retained. The third Keeper report was
not awaited; the gate established here is Researcher gateway acceptance, not
delivery of all Keeper reports or weekly scheduling. The fixture server stopped
and its SearXNG container was removed. Signed-in acceptance data was retained.

Next actions: user-operated sign-out/reconnect and real-refresh qualification
remain open for the Codex-home task. Full-suite failure triage can proceed
independently before approval of the accumulated local changes. No push or
production deployment occurred. The multiplayer release design issues remain open.

### Work session: 2026-11-30, acceptance sign-in prepared

Source: `7cb89afa8` on `verify/codex-home-qualification`. A fresh acceptance
data directory was prepared outside the repository and the live app data:
`C:\Users\SNMENT\AppData\Local\NightShiftAcceptance\codex-04a7ac11b63a457c80c48ed174a8fb1f`.
Its native `codex` instance uses `nativeHome: "app-owned"` and `fullAuto: false`.
No credentials or settings were imported from the personal Codex home.

An interactive PowerShell window was opened for the user's own `codex login`,
with both Codex home variables pinned to this acceptance instance and inherited
OpenAI API/route credentials removed. Sign-in output is visible to the user,
not captured in repository evidence. Sign-in success has not been verified.
Non-secret local setup metadata is in `.omb-scratch/codex-acceptance-session.json`;
the launcher is `.omb-scratch/start-codex-acceptance-login.ps1`.

Next action: the user completes browser sign-in and reports completion. Then
check login status using this same owned home, qualify real-account behavior,
and run the three fresh gateway research trials. Do not read auth-file contents,
copy credentials, use the personal home, or mark live acceptance Done yet.

### Work session: 2026-11-30, Codex offline qualification

Owner: Developer, this agent, with an independent read-only code review.
Current branch: `verify/codex-home-qualification`, based on `afa7278e3`.
Original commits `59dd48386` and `16e0e209a` were copied locally as `cefe8f90c`
and `6b72e776c`; original branches were preserved. Review found an authless
custom-provider regression. It was reproduced with a failing fake-CLI fixture
and fixed without allowing writes to personal history or importing OpenAI auth
into the custom-provider home.

Final qualification: 95 passing tests across nine files, one existing pending
test, plus one passing selected existing custom-provider test. Server typecheck
and scoped lint passed. Nine legacy shared-home failures also reproduced in
that suite at untouched baseline `99225b3bd`; they are recorded separately and
do not establish a verdict on the historical 192 full-suite failures.

Evidence and exact rerun commands:
[`docs/verification/codex-home-qualification.md`](docs/verification/codex-home-qualification.md).
The app-owned path passed offline checks. Real sign-in, refresh, and the three
live gateway research trials are not performed. No personal credentials or
live app data were accessed. Nothing from this qualification has been pushed.

Next action: the user signs in to an explicitly separate acceptance data
directory using the owned-home guide; then qualify real-account behavior and
run the three gateway trials. Failure triage can proceed independently. Do not
enable the option in the live app or copy credentials to bypass sign-in.

### Work session: 2026-11-30, gateway verification

Owner: Developer, this agent. Working branch: `docs/sprint-handoff`, starting
commit `c5e89ebc7`. Phase 3 gateway acceptance was started. Eight focused files
passed with 136 tests. An isolated fake-engine server passed doctor and a fresh
conversation smoke check. A separate real SearXNG/public-page probe recorded
3 of 3 synthetic gateway decisions/results and verified persisted provenance.
The PowerShell 5.1 SearXNG secret-generation command was corrected and exercised.

Evidence and rerun commands:
[`docs/verification/nightshift-gateway.md`](docs/verification/nightshift-gateway.md).
These are backend and synthetic-caller checks, not the three required live
Codex research trials. Those trials remain blocked on isolated Codex
qualification and user-operated sign-in; no personal credentials were copied.
Local Codex commits `59dd48386` and `16e0e209a` remain outside this branch.

Next execution action: review/qualify those local Codex changes and prepare an
isolated signed-in Codex environment, then run the three fresh research tasks.
Failure triage can proceed independently. The 192-failure claim remains
unverified; the 136 passing focused tests do not establish a full-suite baseline.
This session has not pushed or deployed changes. The release design issues below
remain open.

Recorded 2026-11-30. This is the canonical repository tracker, imported from
attachment revision 8. Update this file as tasks are tackled; do not create
numbered copies. The companion design is
[`nightshift-multiplayer-harness-architecture-plan.md`](nightshift-multiplayer-harness-architecture-plan.md),
imported from architecture revision 2. Recheck historical Git snapshots below
against the repository before work starts.

The release scope has been reviewed, but the architecture is not yet approved
for implementation. The latest review left these design issues open:

- Enforce file ownership for native bot writes. Detecting a changed hash after
  a write does not prevent an overwrite; decide on mediated writes or a separate
  bot working copy with version-checked application of changes.
- Define interrupted-write recovery. Stopping a process can leave a partial
  file; provide atomic writes or recoverable snapshots, or block takeover in
  `recovery-pending` until the workspace is inspected.
- Define budget guarantees. Estimated reservations and cancellation alone do
  not guarantee a hard ceiling; use enforceable request maxima or specify a soft
  limit and overshoot allowance. Retain uncertain reservations until resolved.
- Exclude secrets from terminal audit records instead of logging every input line.
- Align architecture milestone descriptions with the tracker REL IDs;
  dependencies may execute early without changing milestone membership.

Next planning action: resolve these mechanisms, confirm the operating choices,
then have implementers estimate and assign release tasks. Phase 3 verification
remains outstanding as described below. Adding these documents does not mark any
implementation or acceptance task Done and does not authorize a push or deployment.

This file is the sprint tracker for NightShift — the persistent agent team system. Give it to an agent as its starting brief: it states what is done, what is active, what is blocked, and what must not happen without approval.

Last state reflected: 2026-11-30, corrected the same day from local Git history and the actual remote branches (agent check of the local repo, not a live-app test). Remote branch `nightshift/phase0` is at `99225b3bd`, `origin/main` at `21acf05`. Local HEAD is `16e0e209a`, with only two commits ahead of remote. Phase 3 has already been partially pushed — it is not local-only. There are now 15 commits after `825ae1f49`, not 11.

## Finish line — the user's stated end-of-sprint goal (2026-11-30)

> By the end of the sprint: a **production-ready multiplayer coding harness** with a Grok-bot system, where users can join into each other's coding session or work separately on different worktrees. It is a multiplayer coding system to stay on track with partners, use the same Grok bots, set sprints and tackle them together — where not only the partners are tackling the sprint at the same time, **the bot can replace the partners (humans)**. Plus a **swarm system like Antigravity**.

What this changes:

- The AQ layer and half the backlog stop being "later" — they are the finish line. They are now **one production release** (see **Production Release — Multiplayer Harness & Swarm** below), organised as milestones inside the release, not as overlapping sprints.
- A sprint belongs to a **team**. Its contributors can be humans, Grok bots, or both, interchangeably.
- **Human/bot substitution** is a first-class feature: a bot can take over an absent partner's task with its context and hand it back. There is **no conflict** with the Execution Policy's unpicked default (3): "wait when a bot is unavailable" (no bot can take the work, so wait) and "a bot can replace an absent human" (a bot *is* available and the human is not) are different situations and coexist. What remains to define — in the substitution task — is **when takeover happens and how the human reclaims control**, not whether substitution is allowed. The user already requested it.
- **Live join is a release requirement, not an option.** "Solo + GitHub sync first, live join deferred" may be an intermediate milestone on the way, but the release **cannot finish there** — a release without partner live-join does not meet this finish line.
- **Grok bot qualification is core release work**, not a low-priority backlog swap (see REL-18). The goal requires shared Grok *coding* bots, so authentication, coding tools, approvals, cancellation, concurrent sessions, restart recovery, and usage accounting must be explicitly checked, with user login kept separate from the credentials bots use.
- Nothing in this section authorises starting the release work. Phase 3 verification (Next actions 1–4) remains the immediate work; the release starts only on the user's instruction. **Estimates are the implementers' to make; the user agrees priorities and the target date** — until implementers have estimated and the user has agreed priorities and a target date, this is a scoped release plan, not a committed sprint.

## How to use this tracker

- Work moves left to right: Backlog → To Do → In Progress → In Review → Blocked / Done.
- A task is Done only when its checks pass and, where the task says so, its commit exists locally. Done does not mean pushed.
- Blocked means the task cannot progress without an outside change, a decision, or another task finishing. Record the blocker in the task — do not work around it silently.
- Update this file when you move a task: change its column, add the new commit SHA if it created one, and note any deviation from the spec.
- Do not create a new sprint without the user's instruction. New ideas go in the Backlog pool.

## Non-negotiable rules

- All bots stay at Ask. Never set a bot to Full access by default.
- No push, merge to `main`, or deploy without the user's approval of the exact diff. Local commits only until the user replies APPROVE for that diff. **Preview-merge exception (same rule as REL-16):** assembling verified branches into a local, temporary integration branch for preview is permitted after verifier pass and needs no per-merge approval; that integration branch is never pushed as-is, and merging it — or any branch — to `main`, pushing, or deploying still requires the user's approval of the exact diff.
- No CreatorSupply or Clips work inside NightShift tasks.
- Approved multiplayer bot providers (updated 2026-12-14): **Codex, Claude, Antigravity, and OpenCode** (replaces the 2026-11-04 Antigravity exclusion; Gemini CLI remains excluded unless explicitly added). Every shared provider must pass REL-18 qualification before team use.
- Native Codex search stays disabled — permanently, including after gateway acceptance. Per `docs/nightshift-search-gateway.md` (line 3), native hosted search remains disabled; the gateway is the only search path. No silent fallback to it. The gateway implementation already exists (`72eb6a83b`) — do not rebuild it from `8e8461461`.
- Browser/computer use by a bot, on any host including Orgo, goes through the permission hook with a decision-log row — same rule as search and fetch. No unlogged browser access.
- API keys and tokens never go in this file, in the repo, in `team.yaml`, or in chat. Environment variables only.

## Current state at a glance

| Sprint | Status | Progress |
| --- | --- | --- |
| Phase 1 — Review Loop | Completed | 2 / 2 done |
| Phase 2 — Routines & Service Trust | Completed | 4 / 4 done |
| Phase 3 — Live Search & Wiki | Active | 13 / 15 done, 1 blocked |
| Production Release — Multiplayer Harness & Swarm (one release, milestones inside) | Active — planning / Milestone A implementation started | 2 / 26 done (REL-01, REL-08 Done; REL-05, REL-07, REL-19, REL-20 In Progress; 20 open) — breakdown in its own section below |
| Backlog pool (no sprint) | Pool | 21 tasks |

Total tracked: 68 tasks (2 + 4 + 15 + 26 + 21).

Phase 3 breakdown: 0 in To Do, 1 Deferred, 0 in In Progress, 0 in In Review, 1 Blocked, 13 Done.

Gateway acceptance trials have passed. The active sprint now needs real-account sign-out/refresh qualification, full-suite failure triage, and review of the accumulated local changes. Do not restart Step 5 from `8e8461461` — that would repeat work already committed as `72eb6a83b`. The Production Release is the finish line the user set on 2026-11-30; it does not displace Phase 3 verification as the immediate next work, and it does not start without the user's instruction.

Evidence status (2026-11-30 correction): the 192 full-suite failures and the trial costs quoted in this tracker are worker-reported figures carried over from earlier reports. They have no linked, dated evidence in this tracker and must not be treated as verified facts until that evidence is attached.

Coverage note (2026-11-30): this tracker also covers the items that were previously only in notes or missing entirely — bot computers, the Orgo host + bot browser, the Execution Policy decisions, the review-loop event trigger, applying the Codex config to the live workspace, housekeeping (CI, name clearance, bot names), the Phase 2/3 residuals promoted to tasks, and a full breakdown of the AQ layer. The 2026-11-30 correction also adds tier-2 fetching as deferred/outstanding, and the two newer Codex changes (isolation failure handling `59dd48386`, opt-in app-owned Codex home `16e0e209a`) with their pending qualification. Audit corrections applied the same day: the former Sprint 4 + Sprint 5 are merged into **one Production Release** (REL-01–REL-26) with milestones inside; the invented substitution "conflict" is removed (the two rules coexist; takeover triggers and reclaim mechanics are what need defining); "live join deferred" is an intermediate milestone only, never a completion route; Grok bot qualification is promoted to core release work (REL-18); new release tasks cover session/task ownership (REL-19), security isolation beyond worktrees (REL-20), and production readiness split into six owned tasks (REL-21–REL-26); the swarm merge rule is resolved (local integration merges for preview are permitted after verifier pass; merge to main / push / deploy still require human exact-diff approval); and the Paseo/Up.computer/Antigravity comparison is marked **proposed, unvalidated** — an Antigravity-like swarm request does not by itself select Paseo as the implementation. Estimates are for the implementers to provide; the user agrees priorities and the target date.

Consistency corrections (2026-11-30, second audit): (1) the preview-merge exception is now stated in the central Non-negotiable rules, not only in REL-16, so the merge rule no longer contradicts itself; (2) REL-19 now gives one consistent shared-editing definition — multiple contributors may edit files while exactly one execution owner controls commands and commits, with a defined stop-writes procedure on takeover; (3) estimation is assigned to the implementers throughout — the user agrees priorities and the target date only; (4) the absolute "no duplicate charge" guarantee is replaced with persisted request records, no blind replay of uncertain operations, and explicit reconciliation of uncertain outcomes; (5) CI (REL-25) is moved earlier — it validates changes throughout implementation and gates release approval, instead of waiting for deployment work. An **Operating choices still to fill in** list is added in the Production Release section; owners and acceptance criteria are finalised against those choices. This review assesses the document; it does not establish that its production requirements have been implemented or tested. The next useful artifact after these corrections is an architecture and implementation plan grounded in the existing code, not another longer tracker.

Architecture-alignment corrections (2026-11-30, Revision 7 review of the architecture plan): (1) **Task worktrees already exist at the cited baseline `99225b3bd`** — `server/review-loop/git.ts:74` (`ensureBranch`) creates Git worktrees and `server/review-loop/loop.ts:603` (`ensureWorktree`) records them on tasks. Earlier "not present" wording was wrong. The release **extends this lifecycle** (sessions, recovery, previews, ownership) — it does not build a second workspace system. (2) **Isolation must be an enforceable OS/container boundary** (REL-20), not a tool-level path check: shell commands and native engine edits bypass path checks. The existing bot-box implementation (`server/bot-box/plan.ts`) is the starting point. (3) **Takeover must stop already-running processes** (REL-19): ownership epochs alone do not stop a stale shell or native editor that keeps writing without another checked API call. (4) **Shared editing is reconciled to one implementation choice** (REL-19): enforced per-file ownership + version-checked saves — simultaneous same-file collaborative editing is **not** in this release. (5) **Hard budgets use reservations and cancellation rules** (REL-16), including in-flight work at the limit. (6) **Preview access requires explicit authorization** (REL-08): membership checks, revocation, WebSocket access, and per-workspace separation — a route alone establishes none of these. **Milestone mapping is now unified (see Production Release section):** Prerequisite = Phase 3 verification (not a release milestone, no REL IDs); Milestone A = REL-01–REL-10; Milestone B = REL-11–REL-26. There is no separate Milestone C — production work lives in REL-21–REL-26 inside Milestone B. Read the architecture plan (`nightshift-multiplayer-harness-architecture-plan.md`, Revision 2) through this same mapping.

Source-link status (2026-11-30): the Orgo, AQ layer, and Execution Policy history in this tracker is carried over from conversation notes and has no source links attached in this file. Treat that history as unconfirmed until source links are added — do not cite it as verified fact.

## Engineering systems — Paseo vs Up.computer (comparison, 2026-11-29) — PROPOSED, UNVALIDATED

**Evidence status:** this section introduces architectural choices and factual claims (token overhead, feature sets, merge behaviour) **without supporting evidence linked in this file**. Treat everything below as **proposed approaches to validate**, not settled facts or decisions. In particular: the user's request for an Antigravity-like swarm **does not by itself select Paseo** as its implementation — Paseo is one candidate, to be validated or rejected by the side-trial (REL-17). Do not switch NightShift's base or runner to either system on the strength of this section.

**Up.computer — the queue system (what the user runs today).**

- Saved workers triggered by task status + tag: Developer picks up To Do, Reviewer picks up Needs Review. Bots are permanent chats with their own memory that hand jobs to workers.
- The tuned loop lives here: Developer→Reviewer, handoff packet, diff-only review, 3 failed rounds then stop for the user, agents commit only to their own branches, never push/merge/deploy.
- Weakness for swarm/multiplayer: task agents work in the project's own folder, not separate worktrees. If two tasks edit the same files, they must stay in one queue — isolation is an instruction rule, not hard-coded. Good for sequential work, wrong for parallel editing.
- Verdict: keep Up.computer for live CreatorSupply/Scheduler work; do not switch mid-flight. Its loop is already ported into NightShift as Phase 1.

**Paseo — the daemon system (better primitives, loop not included).**

- Daemon-first: the daemon owns agents, worktrees, terminals, schedules, and MCP; desktop, native iOS/Android, web, and CLI all connect to it. Cleaner always-on + phone story than Up.computer's desktop + PWA.
- Orchestration primitives: parallel agents each in their own worktree, agents can create worktrees and launch/message other agents across providers, cron + heartbeats, plugins, TypeScript SDK, Docker. Lowest token overhead in the 2026-11-26 check (22.2K for "hi" vs T3 Code's 52.7K).
- Swarm pieces as skills: `/paseo-handoff` (hand work between agents), `/paseo-advisor` (second-opinion agent), `/paseo-committee` (two contrasting agents root-cause + plan), `/paseo-loop` (loop against acceptance criteria, optional verifier).
- Merge behaviour differs from Antigravity `/swarm`: Paseo does **not** auto-merge — the user inspects diffs and chooses what to merge. `/swarm`'s coordinator merges verified branches itself. NightShift keeps the user's rule either way (see Non-negotiable rules): human gate with exact-diff approval for merge to `main` / push / deploy, with the preview-only local integration-merge exception after verifier pass.
- A swarm-style trial for Paseo was drafted (see REL-17). Draft only, nothing installed.
- Verdict (2026-11-29, unvalidated): Paseo looked like the better daemon; Up.computer is better for the user today. Proposed for NightShift: borrow Paseo's daemon/SDK/schedule patterns; do not switch base. This verdict is a hypothesis for the REL-17 trial to confirm or overturn.

**How both might be used inside the release (proposed — to validate, not decided):**

1. **From Up.computer (already ported, Phase 1 — this part is built):** the sequential quality loop — packet → build → diff-only review → 3-round cap → human gate. Proposed as the per-task engine inside every worktree, whether a human or a bot owns the task.
2. **From Paseo (candidate, unvalidated):** the parallel layer — daemon-owned terminals/schedules, agent-launching-agent, handoff/loop skills as NightShift bot tools, per-worktree preview URLs. Note: NightShift task worktrees already exist in the review loop (see REL-05) — Paseo is not needed to "add worktrees," and no second workspace system is to be built. Proposed as what makes "work separately" and "bot replaces a partner" safe **together with** the REL-20 OS/container boundary (worktree separation alone is not isolation). Whether NightShift uses Paseo itself, ports its patterns, or builds its own is decided by the REL-17 trial, not by this section.
3. **From Antigravity `/swarm` (pattern on top):** a Coordinator bot that splits work by file ownership, spins up workers + adversarial verifiers, parks idle at zero cost, then assembles verified branches into one integration branch for preview. **Merge rule (resolved, no contradiction):** assembling verified branches into a *local, temporary integration branch for preview* is permitted after verifier pass and needs no per-merge approval; **merging to `main`, pushing, or deploying always requires the user's approval of the exact diff.** The integration branch is never pushed as-is.
4. **Human/bot substitution** is proposed to fall out of 1 + 2: a task's context = handoff packet + worktree + chat. When a partner drops out, the Coordinator reassigns the worktree to a bot with the packet; when the partner returns, the bot hands back with a fresh packet. Ownership and reclaim rules are defined in REL-15 / REL-19, not assumed here.

## Sprint 1 — Phase 1: Review Loop

Status: completed. Goal: Developer→Reviewer loop with handoff packet, diff-only review, and a human diff-approval gate.

| Task | Column | Priority | Assignee | Label |
| --- | --- | --- | --- | --- |
| Developer→Reviewer loop with handoff packet and diff-only review | Done | High | Developer | Phase 1 |
| Human diff-approval gate: no push, merge, or deploy without approval of the exact diff | Done | High | Chief | Phase 1 |

Details:

- **Developer→Reviewer loop with handoff packet and diff-only review** — Ported from the Up.computer Developer→Reviewer loop; 3-round cap, then stop for the user.
- **Human diff-approval gate** — Bots work on `feat/<task>` branches; nothing ships without the user's approval.

## Sprint 2 — Phase 2: Routines & Service Trust

Status: completed. Goal: Unattended weekly routine under service trust, with MEMORY.md diff-before-save. Pushed at `825ae1f49` on `nightshift/phase0`.

| Task | Column | Priority | Assignee | Label |
| --- | --- | --- | --- | --- |
| Weekly scan routine runs unattended (Mon 06:00 UTC) | Done | High | Researcher | Phase 2 |
| Service trust: local-command approvals refused (`OMB_LOOPBACK_TRUST=service`) | Done | High | Developer | Phase 2 |
| Fresh conversation per research task; cost flat at ~$0.30/run | Done | Medium | Developer | Phase 2 |
| MEMORY.md changes only via Keeper diff cards, approved by the user | Done | Medium | Keeper | Phase 2 |

Details:

- **Weekly scan routine** — Fires only if the server runs via `nightshift\start.ps1`. Researcher writes its packet; Keeper reports; zero cards answered by an agent.
- **Service trust** — Approvals come from a signed-in browser or app session; the CLI needs a token file kept outside every bot folder.
- **Fresh conversation per research task** — Fixed the Step 3 context growth (166k→393k input tokens) so weekly runs stay flat at about $0.30 per run (worker-reported cost, unverified — see Evidence status at the top).
- **MEMORY.md via Keeper diff cards** — File stays untouched while a card is pending; Keeper re-proposes a fuller change each run.

Known residuals from Phase 2 (not sprint blockers): Keeper's chat grows about 6k input tokens per run, Keeper re-proposes a fuller MEMORY.md change each run so older cards go stale, a hard kill loses the token count for part of a turn, Keeper turns are booked only in the ledger, and bot identity is self-declared for a bot's own step but cannot approve under service trust. The actionable residuals are now also tracked as backlog tasks below — do not treat this paragraph as their only record.

## Sprint 3 — Phase 3: Live Search & Wiki

Status: active. Goal: Live search with citations and a Keeper-maintained wiki in `docs/wiki/`. 15 commits after `825ae1f49`; remote `nightshift/phase0` is at `99225b3bd` (partially pushed), local HEAD is `16e0e209a` with only two commits ahead of remote. `origin/main` is still `21acf05`.

### To Do

No tasks in To Do.

### Deferred

| Task | Priority | Assignee | Label |
| --- | --- | --- | --- |
| Tier-2 fetching: Crawl4AI / Obscura readers | Medium | Developer | Phase 3 · Step 5 |

- **Tier-2 fetching: Crawl4AI / Obscura readers** — Deferred / outstanding. Earlier versions of this tracker described tier-2 fetching as part of the gateway plan, but the gateway documentation (`docs/nightshift-search-gateway.md`, line 81) explicitly says those readers are unimplemented. Tier 1 is the only fetch path that exists. Do not describe tier 2 as built, and do not block gateway acceptance on it unless the user says so.

### In Progress

No tasks in progress.

### In Review

No tasks in review.

### Blocked

| Task | Priority | Assignee | Label |
| --- | --- | --- | --- |
| Verify live WebSearch/WebFetch logging in fresh trials | High | Researcher | Phase 3 · Step 4 |

- **Verify live WebSearch/WebFetch logging in fresh trials** — All three live Claude trials failed with HTTP 403 (subscription refusal) before any tool ran, so live logging counts are unverified. On the Codex path this is covered by the gateway trial instead.



### Done

| Task | Priority | Assignee | Label |
| --- | --- | --- | --- |
| Step 5: verify the gateway and complete acceptance trials | Critical | Developer | Phase 3 · Step 5 |
| Phase 3 build: live-search packets with citations + wiki proposals (Steps 1–2) | High | Developer | Phase 3 |
| Step 3: Agent/Task tools removed at Ask; every WebFetch forced through the hook | High | Developer | Phase 3 · Step 3 |
| Step 4: WebSearch forced through the permission hook (Claude fix, `dd738fd98`) | High | Developer | Phase 3 · Step 4 |
| All five roles switched to Codex (`ee5db7ec0`) — not applied to the live workspace | Medium | Developer | Phase 3 |
| Native Codex search disabled; research blocks until the gateway is ready (`8e8461461`) | High | Developer | Phase 3 |
| Step 5: gateway implementation on SearXNG (`72eb6a83b`) — acceptance trials passed | High | Developer | Phase 3 · Step 5 |
| Codex isolation failure handling (`59dd48386`) | Medium | Developer | Phase 3 · Codex |
| Opt-in app-owned Codex home (`16e0e209a`) — implementation only, qualification pending | Medium | Developer | Phase 3 · Codex |
| Compare the Vitest suite against baseline | High | Developer | Phase 3 |
| Review the remaining local commits and approve the push | High | You | Phase 3 |
| Qualify the app-owned Codex home: real sign-in and refresh | High | You + Developer | Phase 3 · Codex |
| Decide the wiki routine schedule: manual, disabled | Medium | You | Phase 3 |

Details:

- **Phase 3 build (Steps 1–2)** — Packets cite opened pages with URL and access date; sources reranked by freshness with the reason in the packet. Wiki routine is weekly (Mon 07:00 UTC) and still `enabled: false`.
- **Step 3 (`09c825b82`)** — Claude Code treated Agent as needing no permission, so calls skipped the hook and left no decision-log row. Fix: Agent and Task removed from the tool list at Ask for every bot; every WebFetch forced through the hook.
- **Step 4 (`dd738fd98`)** — WebSearch joins WebFetch in the forced-ask rule. Focused tests, lint, build, broker tests and packaged smoke passed.
- **All five roles switched to Codex (`ee5db7ec0`)** — Claude subscription ran out; Codex-only for now. Three Codex research trials finished; packet writes approved and logged. Not applied to the live workspace.
- **Native Codex search disabled (`8e8461461`)** — Codex native search has no equivalent approval hook, so it stays off rather than run unlogged. It remains disabled after gateway acceptance too — per `docs/nightshift-search-gateway.md` (line 3), native hosted search remains disabled and the gateway is the only search path.
- **Step 5 gateway implementation (`72eb6a83b`)** — The NightShift-controlled search gateway exists. This task is the implementation only; verifying it and completing its acceptance trials is the separate To Do task above.
- **Codex isolation failure handling (`59dd48386`)** — Newer Codex change, previously absent from this tracker. Recorded here as implemented per the 2026-11-30 local-repo check.
- **Opt-in app-owned Codex home**: implementation, offline tests, user-operated reconnect, observed sign-out persistence, proactive real refresh, and a post-refresh turn are verified. See [qualification evidence](docs/verification/codex-home-qualification.md).

- **Step 5: verify the gateway and complete acceptance trials**. Passed on 2026-11-30: three real Codex Researcher tasks reached Done in fresh conversations; six gateway calls matched six decisions/results; every packet passed same-task source provenance checks. See [live acceptance evidence](docs/verification/codex-gateway-live.md), including attribution notes and the retained setup failures. This does not qualify real refresh/sign-out or the multiplayer release.

## Production Release — Multiplayer Harness & Swarm (one release, active)

Status: active (2026-12-07) — **this is the finish line, as ONE production release**. The former "Sprint 4 (AQ layer)" and "Sprint 5 (harness)" overlapped and are merged here: one release, two implementation milestones inside it (Milestone A: joinable-session core; Milestone B: harness, bots, swarm, production). No task in this release is "later backlog" — all 26 are release scope. **Canonical milestone mapping (use this everywhere, including the architecture plan):** *Prerequisite (not a milestone, no REL IDs)* = Phase 3 verification (Next actions 1–6); *Milestone A* = REL-01–REL-10; *Milestone B* = REL-11–REL-26. Foundation work the architecture plan groups early (worktree-lifecycle extension, ownership/takeover, isolation boundary, Grok qualification, CI) is tracked under its REL IDs wherever they sit — REL-05/REL-08 in Milestone A and REL-18/REL-19/REL-20/REL-25 in Milestone B — and may be sequenced early by dependency without creating a third milestone. There is no Milestone C. **Estimates: to be provided by the implementers for every task (shown as TBD until they do). Target date: to be agreed with the user.** Owners: tasks marked Unassigned get a named owner before work starts; no task starts ownerless. Gate at release start: REL-01 route choice decided (2026-12-07: Tailscale-in-WSL first). Source-link status: the AQ/Orgo history summarised here has no source links attached in this file and is unconfirmed until they are added.

**Operating choices (decided by user, 2026-12-07):**

- **Expected team size:** **2 partners** (small core team scale, 2–5 concurrent humans).
- **Concurrent bot limit:** **Up to 8 concurrent bots/workers per sprint** (1 per worktree; sizes REL-16 swarm concurrency and REL-24 load testing).
- **Budget:** **No hard spend cap yet — track usage & alert only** (REL-16 tracks per-task/per-swarm spend and alerts; persisted request records and explicit restart reconciliation still apply per REL-26).
- **Deployment target (with its isolation boundary):** **Container or VM per workspace (Docker/Podman/VM)** — enforceable OS/container isolation boundary for REL-20 and deployment target for REL-21 (replaces Linux-only bubblewrap assumption).
- **Editing model:** **Simultaneous same-file collaborative editing** — explicitly **reopens REL-19 as a larger design** (CRDT/OT shared editing + mediated bot-write integration, replacing the earlier per-file-lock proposal).
- **Takeover triggers:** **Explicit handoff, partner marked away (plus team lead override), or 1 hour of inactivity** (defined in REL-15 / REL-19).
- **Precise swarm behaviour wanted:** **Antigravity `/swarm` style** — Coordinator splits by disjoint files + frozen interfaces, parallel workers + adversarial verifiers, parks idle at $0, local preview integration merge after verifier pass, human exact-diff `APPROVE` for `main`/push/deploy (REL-16).
- **Bot providers (decided 2026-12-14):** **Codex, Claude, Antigravity, and OpenCode** (replaces Grok-only scope; Codex already qualified, Claude/Antigravity/OpenCode require REL-18 qualification before shared team use; Grok optional/deferred).

**Release acceptance test (the release is not Done until ALL of this passes):** two partners and several qualified bots (across Codex, Claude, Antigravity, and/or OpenCode) complete one sprint together, demonstrating: joining a session; working in separate worktrees; **safe takeover** (a bot replaces an unavailable human under the REL-19 ownership rules, and the human reclaims cleanly — including returning while the bot is mid-edit); **revoked access** (a removed team member loses session, worktree, and credential access, verified by test); **failed workers** (a swarm worker fails, is cancelled, or the budget is exhausted — in-flight work is cancelled at a safe checkpoint under the REL-16 reservation rules, remaining work is retried within limits or escalated, never silently lost or silently overspent); **preview authorization** (a non-member is denied a workspace preview and a revoked member's open preview disconnects, per REL-08); resolving conflicting changes under the REL-19 editing model (per-file ownership + version-checked saves — no silent overwrite); and **recovery from a restart without duplicate execution** — no task is executed twice and no commit is duplicated after the server restarts mid-work. For external model/API requests there is **no absolute "no duplicate charge" guarantee**: after a crash, a request may have incurred a charge before its result was recorded. Recovery must instead show: every external request is persisted (request record written before or atomically with dispatch, with its outcome state), uncertain operations are **never blindly replayed**, and every uncertain outcome is **explicitly reconciled** (checked against the provider/usage record and marked charged-succeeded, charged-failed, or not-charged) before the task resumes or is retried.

### Milestone A — Joinable-session core (REL-01–REL-10)

Goal: a joinable system like AQ — partner live-join, shared sessions, and a board — on top of the NightShift core. No code written. Spec delivered (Route C: WSL2 + tmux + worktrees + Tailscale, Tuff as the board); the route choice (REL-01) is still pending and **must be decided at the start of the release** — nothing else in the release starts until it is picked.

| ID | Task | Column | Priority | Owner | Depends on | Estimate |
| --- | --- | --- | --- | --- | --- | --- |
| REL-01 | Decide Route C route: Tailscale-in-WSL first (decided 2026-12-07) | Done | High | You | — | Done |
| REL-02 | Partner live-join: a partner can join a live NightShift session | Backlog | Critical | Unassigned | REL-01, REL-07 | TBD |
| REL-03 | New chat / new branch per feature workflow | Backlog | Medium | Unassigned | REL-01 | TBD |
| REL-04 | Shared terminal inside a joined session | Backlog | Medium | Unassigned | REL-02 | TBD |
| REL-05 | Worktree-per-task rooms: extend the existing task-worktree lifecycle with sessions, recovery, and previews (one room per task) | In Progress | Medium | Developer | REL-01 | 3d |
| REL-06 | Private vs shared rooms, with who can see/join each | Backlog | Medium | Unassigned | REL-02 | TBD |
| REL-07 | Multi-user login: each person signs in with their own login | In Progress | Medium | Developer | REL-01 | 2d |
| REL-08 | Per-workspace preview with explicit authorization: membership checks, revocation, WebSocket access, per-workspace separation | Done | Low | Developer | REL-05, REL-07, REL-20 | 3d |
| REL-09 | GitHub PR sync for room/task branches | Backlog | Medium | Unassigned | REL-05 | TBD |
| REL-10 | Board integration (board view of tasks/rooms) | Backlog | Low | Unassigned | REL-03 | TBD |

Details:

- **REL-01 route choice** — Nothing else in the release starts until the user picks the route, at release start. The two options are not a sequence; do not merge them into one plan. **Correction:** "solo + GitHub sync first, live join deferred" is **not a valid completion route** — it conflicts with the finish line. It may be an *intermediate milestone* (build solo+sync first, then live-join), but the release cannot finish there: REL-02 (partner live-join) must be Done for the release to be Done.
- **REL-05 Worktree lifecycle (EXISTING — extend, do not rebuild)** — Task worktrees already exist at baseline `99225b3bd`: `server/review-loop/git.ts:74` (`ensureBranch`) runs `git worktree add`, and `server/review-loop/loop.ts:603` (`ensureWorktree`) records `worktree_path` on the task. REL-05 extends that lifecycle with room/session binding, recovery (see REL-26), and preview wiring (REL-08). Building a second workspace/worktree system is out of scope and a review failure.
- **REL-08 Preview authorization (a route alone is not a boundary)** — A `/preview/<taskId>/` route by itself establishes nothing. Done requires: (1) authenticated session **and** workspace-membership check on every preview request **and** on WebSocket upgrade; (2) per-workspace separation — distinct origin/port (or equivalent) per workspace, and a preview serves only its own workspace's build output, never server data or another worktree; (3) **revocation is live** — removing a member drops their open preview sockets immediately, not at next login. Required tests: non-member denied; revoked member's open preview dies; cross-workspace URL guessing fails.
- **Own-AQ context** — Option 1 (one shared Orgo computer for both partners) was picked, then Orgo was parked on 2026-11-23 in favour of developing on Windows first. That pick and the parking both stand until the user changes them. Source-link status: this history has no source links attached in this file and is unconfirmed until they are added.

### Milestone B — Harness, multi-provider bots, swarm, production (REL-11–REL-26)

Goal: the finish line stated at the top of this file — a production-ready harness where a sprint belongs to a team, contributors can be humans or multi-provider bots (Codex, Claude, Antigravity, OpenCode) interchangeably, partners can join the same live session or work separately in worktrees, and a swarm coordinates parallel bot work. These tasks build on Milestone A; they do not duplicate its rows. The release acceptance test is stated at the top of this release section.

| ID | Task | Column | Priority | Owner | Depends on | Estimate |
| --- | --- | --- | --- | --- | --- | --- |
| REL-11 | Multiplayer sessions: invite a partner, join their session, see activity (edit/terminal/execution rights per REL-19) | Backlog | Critical | Unassigned | REL-02, REL-04, REL-06, REL-19 | TBD |
| REL-12 | Independent workspaces: isolated worktrees per task, simultaneous execution, previews, conflict-aware review/merge | Backlog | Critical | Unassigned | REL-05, REL-08, REL-09 | TBD |
| REL-13 | Shared multi-provider bots (Codex, Claude, Antigravity, OpenCode): persistent roles and instructions, team access, task ownership, controlled access to credentials and tools | Backlog | Critical | Unassigned | REL-07, REL-18, REL-20 | TBD |
| REL-14 | Shared sprint board: goals, dependencies, assignments, acceptance criteria, and progress visible to humans and bots | Backlog | High | Unassigned | REL-10 | TBD |
| REL-15 | Human/bot substitution: a bot takes over an absent partner's task with its context, reports blockers, and hands it back | Backlog | Critical | Unassigned | REL-13, REL-19 | TBD |
| REL-16 | Swarm Coordinator: Antigravity `/swarm` pattern (implementation approach proposed, not pre-selected — see REL-17), with the resolved merge rule and failure/cancel/retry rules plus budget reservations and in-flight cancellation at the limit | Backlog | Critical | Unassigned | REL-12, REL-13, REL-17 | TBD |
| REL-17 | Swarm-approach side-trial: evaluate candidate primitives (e.g. Paseo) against the Up.computer baseline (draft only, not authorised) | Backlog | Medium | Unassigned | REL-01 | TBD |
| REL-18 | Multi-provider bot qualification (CORE — Codex, Claude, Antigravity, OpenCode): shared coding bots pass auth, tools, approvals, cancellation, concurrency, restart, and usage checks (Codex qualified; Claude, Antigravity & OpenCode pending) | Backlog | Critical | You + Developer | REL-07, REL-20 | TBD |
| REL-19 | Session & task ownership: join modes, single-execution-owner rules, per-file editing ownership + version-checked saves, takeover that stops and confirms processes stopped | In Progress | Critical | Developer | REL-02, REL-04 | 5d |
| REL-20 | Security isolation beyond worktrees: enforceable OS/container boundary (bot-box starting point), workspace/credential/process boundaries, boundary and revoked-access tests | In Progress | Critical | Developer | REL-05, REL-07 | 5d |
| REL-21 | Production: deployment, upgrades, and rollback — documented, rehearsed, reversible | Backlog | Critical | Unassigned | REL-11–REL-20 | TBD |
| REL-22 | Production: backups and tested restore — a restore is rehearsed, not just configured | Backlog | Critical | Unassigned | REL-21 | TBD |
| REL-23 | Production: monitoring and audit records — health, usage, and decision logs observable in one place | Backlog | High | Unassigned | REL-21 | TBD |
| REL-24 | Production: load testing — concurrent sessions/worktrees at team scale, with measured limits | Backlog | High | Unassigned | REL-11, REL-12 | TBD |
| REL-25 | Production: CI / source-guard — runs throughout implementation from the first release changes; CI green is a gate before release approval, result checked and linked | Backlog | High | Reviewer | REL-01 (starts with implementation; no dependency on REL-21/deployment) | TBD |
| REL-26 | Production: unfinished-worktree recovery — restart mid-work resumes or safely discards, with no duplicate execution and reconciled uncertain external requests | Backlog | Critical | Unassigned | REL-12 | TBD |

Details:

- **REL-11 Multiplayer sessions** — Invite a partner, join their session, and see activity. Who may edit files, who may use the terminal, and who controls commands and commits are **not** redefined here — they follow the single definition in REL-19 (multiple contributors may edit; exactly one execution owner controls commands and commits). Built on REL-02, REL-04, REL-06, REL-07; join *modes* are defined by REL-19.
- **REL-12 Independent workspaces** — Simultaneous execution across the **existing** task worktrees (extended by REL-05 — no new workspace system), previews under REL-08's authorization rules, and a review/merge process that handles conflicts. Built on REL-05, REL-08, REL-09. Note: worktrees separate *file changes only* — they are not a security boundary (see REL-20).
- **REL-13 Shared multi-provider bots (Codex, Claude, Antigravity, OpenCode)** — Persistent roles and instructions, team access, task ownership, and controlled access to credentials and tools. Bots are shared team members across Codex, Claude, Antigravity, and OpenCode, not per-user copies. All bots stay at Ask; credential/tool access is scoped per role and logged. Depends on multi-provider qualification (REL-18) — unqualified providers/bots are not shared.
- **REL-14 Shared sprint board** — Goals, dependencies, assignments, acceptance criteria, and progress visible to everyone — humans and bots. Built on REL-10; this tracker is the interim board.
- **REL-15 Human/bot substitution** — A bot can take over an absent partner's task, receive its context (**handoff packet + worktree + chat** — substitution moves all three), report blockers, and hand it back when the partner returns; reclaiming hands back a fresh packet. **No Execution Policy conflict:** "wait when a bot is unavailable" and "a bot replaces an absent human" coexist — they describe opposite availability situations. What this task must still define: **takeover triggers** (e.g. partner marks themselves away, misses a check-in, or explicitly hands off — and who may trigger takeover: the partner, the team lead, or the Coordinator) and **reclaim mechanics** (how a returning human retakes ownership mid-work, what happens to the bot's in-progress edits, and the single-owner rule from REL-19). Do not invent a conflict to resolve; define these mechanics and get the user's approval for them.
- **REL-16 Swarm Coordinator** — Antigravity `/swarm` pattern, **not** Antigravity's auto-merge, and **not pre-committed to Paseo** — the implementation approach is whatever REL-17 validates. A Coordinator bot: splits a sprint task by **disjoint file ownership** with **frozen interfaces**, spins up parallel workers in their own worktrees plus **adversarial verifiers**, parks idle at zero cost, then assembles verified branches into **one integration branch for preview**. **Merge rule (resolved):** local, temporary integration merges *for preview* are permitted once a branch passes verification — no per-merge approval needed; **merge to `main`, push, and deploy each require the user's approval of the exact diff**, and the preview integration branch is never pushed as-is. **Failure rules (must be specified before build, defaults to confirm with the user):** a failed worker's task returns to the Coordinator for reassignment; cancellation stops the worker and leaves its worktree inspectable, never half-merged; retries are capped (proposed: same 3-round cap as the review loop) before escalation to the user. **Budget rules — reservations, not just a cap:** stopping *new* workers after exhaustion does not stop spending by workers already running, so a hard budget needs both halves: (1) **reservations** — every external model request reserves its estimated cost against the task/swarm budget *before* dispatch, in the same persisted request record used for no-blind-replay reconciliation; the reservation settles to actual cost on completion, and an uncertain outcome is reconciled (charged-succeeded / charged-failed / not-charged) before any retry; concurrent workers therefore cannot collectively oversubscribe the budget. (2) **cancellation at the limit** — at exhaustion, no new reservations are granted; **in-flight work is cancelled at its next safe checkpoint** (the current tool call finishes or is stopped under the REL-19 stop procedure), workers park, and the swarm reports spent vs cap and reserved vs settled. Existing workers never silently continue spending past the limit, and parked work is never silently dropped. Caps on **concurrency, cost, and permissions** apply throughout. Per-task work inside each worktree still runs the Up.computer loop (packet → diff-only review → 3-round cap).
- **REL-17 Swarm-approach side-trial** — Draft only, **not authorised**: do not install Paseo (or any candidate) or run this trial without the user's instruction. As drafted for Paseo: Codex-first Coordinator (read-only plan + frozen interfaces + disjoint file ownership), Worker-A/B in their own worktrees, Verifier = Reviewer, append-only board file + handoff packets, throwaway repo first, 3-round cap, no push/merge/deploy. Purpose: measure the candidate's primitives against the Up.computer baseline **before** choosing the swarm implementation. The trial may validate Paseo, reject it, or point elsewhere — REL-16 follows its result. Trial task pick (throwaway vs CreatorSupply slice vs Scheduler slice) is still open.
- **REL-18 Multi-provider bot qualification (CORE — Codex, Claude, Antigravity, OpenCode)** — Updated 2026-12-14 from Grok-only to Codex, Claude, Antigravity, and OpenCode (Grok optional/deferred); qualification is release-blocking per shared provider. Explicit checks, each pass/fail with dated evidence: (1) **authentication** — bot sessions authenticate reliably; **user login is separate from bot credentials** (a partner's personal login is never the credential a bot runs on, and revoking one does not break the other); (2) **coding tools** — the bot can read/edit/run/test in its worktree through the same tool surface as other engines; (3) **approvals** — Ask gating works for every tool call, including any subagent tool; (4) **cancellation** — a running task can be cancelled cleanly with no orphan process; (5) **concurrent sessions** — multiple bots/sessions run at once without cross-talk; (6) **restart recovery** — sessions resume or fail visibly after a server restart, with no duplicate task execution; external requests follow the persisted-record / no-blind-replay / explicit-reconciliation rule (see the release acceptance test and REL-26) rather than an absolute no-duplicate-charge guarantee; (7) **usage accounting** — usage/cost is recorded per bot and per task. Real sign-in, where required, is **user-operated**; agent checks use isolated fixtures. Current state: **Codex** passed Phase 3 qualification; **Claude** is blocked on subscription HTTP 403 until access is restored; **Antigravity** and **OpenCode** require full 7-check qualification.
- **REL-19 Session & task ownership** — Define, before REL-11/REL-15 are built: **join modes** — joining a session can mean (a) *watch* (see activity/terminal, no input or edits), (b) *shared terminal* (terminal input by explicit grant from the session owner), or (c) *shared editing* (see below) — and which mode is default (proposed: watch; grants are explicit and revocable). **Shared editing — one implementation choice (reconciled):** editing files and executing are separate rights, and the editing mechanism is **enforced per-file ownership + version-checked saves** (user to confirm — see Operating choices). Git cannot recover an edit that another writer silently overwrote before commit, so the earlier tracker wording promising *preservation of simultaneous same-file edits* is withdrawn: under the chosen model, **a file has at most one editor at a time** (per-file ownership, visible in the UI, released on save or idle timeout), while **different files in the same worktree may be edited simultaneously by different contributors**. Every save is **version-checked** (the base content hash must still match; a mismatch surfaces as a conflict — never a silent overwrite), and native engine edits inside the box are detected by hash change and attributed. True simultaneous same-file collaborative editing is **explicitly not in this release**; wanting it reopens this task as a separate, larger decision. **Exactly one contributor at a time — the execution owner — controls execution:** running commands and tests, using the shared terminal for execution, and committing. Non-owners may edit (subject to per-file ownership), watch, and comment, but may not run commands or commit; editing does not grant execution rights. **Takeover — epochs alone do not stop writes:** an ownership epoch only fences *server-mediated* calls. An already-running shell or native editor can keep writing without making another checked API call, so takeover must also stop processes, in this order: (1) **fence** — bump the ownership epoch; server-mediated mutating calls from the old epoch are rejected; (2) **stop processes** — terminate the outgoing owner's process tree inside its box (PID-namespace kill / box teardown) and **confirm stopped** (process exit observed, not assumed); the new owner does not proceed until confirmation, or a bounded timeout escalates to a human; (3) **revoke write access** — the old box's worktree bind is gone with the box (mount plan is per-process); a fresh box for the new owner receives the write bind, so no stale process retains a writable view; (4) **checkpoint** — the outgoing owner (or the server, if it died) writes a fresh handoff packet from worktree state (files touched, in-progress intent, uncommitted changes); uncommitted changes stay in the worktree for the new owner, and a file is never left half-written (an in-flight write either completed as a whole before the stop or is discarded to its pre-write state). A bot that does not acknowledge the stop is treated as a stale worker: fenced, processes stopped per (2), worktree left inspectable, ownership passes without waiting for its cooperation. **Required tests:** disconnect and reconnect mid-session; a stale worker (process alive, owner gone) is detected, its processes are stopped and confirmed stopped, and its ownership is released; **a human returning while a bot is editing** — the bot's processes stop under the procedure above, it hands back a fresh packet, and it does not execute or write after transfer; a shell command running at the moment of takeover cannot write after takeover completes; two contributors attempting execution simultaneously — the second is refused, not queued silently; a second contributor attempting to edit a file already owned for editing is refused/queued visibly, and a version-mismatched save surfaces as a conflict with no silent overwrite.
- **REL-20 Security isolation beyond worktrees** — Worktrees separate file changes; they do **not** stop a bot from reading another workspace, reaching credentials, or touching another bot's processes. **A tool-level path check does not enforce this boundary** — shell commands and native engine edits bypass it — so this task must select and build an **enforceable OS/container boundary** for the production target. Starting point: the existing bot-box implementation, `server/bot-box/plan.ts` (bubblewrap sandbox: private mounts, PID namespace, loopback-only network with egress/harness gates, seccomp) — per workspace, the worktree is bound read-write and everything else follows the box plan; credentials come only from that bot's engine home. Bubblewrap is Linux-only, so the deployment-target choice (see Operating choices) must name the equivalent boundary if the target is not Linux (WSL2-hosted boxes, containers, or VM per workspace). This task defines and tests the real boundaries: (1) a bot process cannot read/write outside its own worktree and bot folder (filesystem boundary enforced by the box, tested from inside a shell — not via the tool layer); (2) credentials are scoped per bot/role and never readable by another bot or another partner's session (tested); (3) a bot cannot signal, inspect, or attach to another workspace's processes/terminals (tested); (4) **revoked team access** — removing a team member kills their boxes, drops their sessions (including previews, REL-08), rotates harness-gate tokens, and revokes worktree access and any shared-bot control they had, verified by test after revocation, not just at the login screen. Production acceptance requires these boundary tests passing; "it runs in a different worktree" and "the tool checked the path" are not evidence of isolation.
- **REL-21–REL-26 Production readiness (split — no single "readiness" row)** — Each row has its own owner and measurable acceptance: **REL-21** deployment documented and rehearsed end-to-end, upgrade applied and **rolled back** successfully in rehearsal; **REL-22** backup taken and a **restore actually performed** into a clean environment (a configured backup that was never restored does not pass); **REL-23** monitoring shows server health, per-bot usage/cost, and the decision/audit log from one place, with an alert path for failures; **REL-24** load test at expected team scale (partners + bots + concurrent worktrees) with measured limits recorded; **REL-25** CI/source-guard runs **throughout implementation** — set up with the first release changes (depends on REL-01, not on deployment work), validates every release change as it lands, and a green, linked CI result is a **gate before release approval**, not a check performed only at the end; **REL-26** killing the server mid-task and restarting resumes or safely discards the unfinished worktree with **no duplicate execution** (no double commit or double task run). For external model/API requests, an absolute "no duplicate charge" guarantee is **not** claimed — a request may have been charged before its result was recorded. REL-26 passes only if: request records are persisted for every external request, uncertain operations are never blindly replayed on restart, and each uncertain outcome is explicitly reconciled against the provider/usage record before any retry. A demo that only works on one laptop with the server running is not production-ready.

## Backlog pool

Tasks with no sprint yet. Do not start these without the user's instruction.

| Task | Priority | Assignee | Label |
| --- | --- | --- | --- |
| Orgo host + bot browser (shared computer first) | Medium | Unassigned | Platform · Bot computer |
| Per-bot computers: VM/container per bot as its own computer | Low | Unassigned | Platform · Bot computer |
| Live browser/computer use for bots under Ask logging | Medium | Unassigned | Platform · Bot computer |
| Always-on host for NightShift | Medium | Unassigned | Platform |
| Apply the Codex team config to the live workspace (after push approval) | High | Developer | Phase 3 follow-up |
| Live-workspace verification: `start.ps1` + sign-in/token + a real Monday scan firing (user-operated production acceptance) | High | You | Phase 3 follow-up |
| Review-loop event trigger for routines (webhook/connected-app triggers already exist) | Low | Unassigned | Routines |
| Execution Policy: decide the 3 open defaults | Medium | You | Policy |
| Role library beyond the 4 starter bots | Low | Unassigned | Vision |
| Proactive watcher and group coordinator (plan-first) | Low | Unassigned | Vision |
| Check the CI / source-guard result for pushed commits | Medium | Reviewer | Housekeeping |
| Clear the NightShift name: trademark + domain check | Low | Unassigned | Housekeeping |
| Choose final bot names | Low | You | Housekeeping |
| Keeper token booking on the task (not ledger only) | Low | Developer | Residual |
| Hard-kill token loss: bound or fix token accounting across a kill | Low | Developer | Residual |
| Bot identity beyond self-declared for a bot's own step | Low | Developer | Residual |
| Wiki overlap: a wiki pass sees pending proposals before re-proposing | Low | Developer | Residual |
| Wiki dangling links: cite durable sources, not worktree packet files | Low | Developer | Residual |
| Half-made worktree recovery: test and fix | Low | Developer | Residual |
| Hook-skip tools (`Read` / `Glob` / `Grep` / `TodoWrite` / `ToolSearch`): decide logging or accepted residual | Low | Developer | Residual |
| Keeper chat growth (~6k input tokens per run; ~7.4k per report in Phase 3): bound or accept | Low | Developer | Residual |

Details:

- **Orgo host + bot browser** — If NightShift is hosted on an Orgo computer, it can use that computer's browser: the Orgo desktop is always on, so the bot browser is available 24/7 even when the user's laptop is closed, and the Monday scan fires because the server never sleeps. This is the natural first home for the bot-computer idea — one shared computer first, per-bot computers later. Context: Own-AQ Option 1 (one shared Orgo computer) was already picked; the Orgo subscription is currently inactive and Orgo was parked on 2026-11-23 (Windows-first). Do not restart the subscription or move hosting without the user's instruction. Source-link status: this Orgo history has no source links attached in this file and is unconfirmed until they are added. Acceptance checks — all three must pass before this is Done:
  1. Per-bot browser profiles/contexts: bots, the user, and the partner do not share one browser profile, cookies, logins, or tabs by default. Tab/profile collisions are prevented, or the user explicitly accepts sharing.
  2. Browser is an Ask surface: every navigation, click, and typing action goes through the permission hook with a decision-log row. No unlogged browser hole of the kind the Agent tool created in Phase 3.
  3. Sizing and cost verified: the previous Orgo Starter was $29/mo for 1 Medium (2 vCPU / 8 GB). Test NightShift server + browser + engine CLIs under that size, or cost a Large and get the user's approval for the total monthly cost before committing.
- **Per-bot computers** — A VM/container per bot as its own computer (the user asked about Docker for this on 2026-11-29). Separate from the shared-Orgo step above: shared computer first, per-bot computers only if scaling requires them. No design picked yet.
- **Live browser/computer use for bots** — Today the Researcher is `computer: off, browser: false` (in Phase 2, `computer: local` needed the desktop app and failed on the server alone). Enabling live browser/computer use on any host needs the same hook + decision-log treatment as the Orgo task's acceptance check 2.
- **Always-on host** — Today NightShift only runs while the Windows machine runs `start.ps1`. Orgo is parked by decision; Cloudroom noted only. Without this, a Monday scan is missed whenever the machine is off. The Orgo task above is one route to this; they are tracked separately because always-on could also be solved another way.
- **Apply the Codex team config to the live workspace** — The all-Codex config (`ee5db7ec0`) was trialled in isolation only and has not been applied to the live workspace. Apply only after the remaining local commits are approved and pushed.
- **Live-workspace verification** — User-operated production acceptance, not agent verification. After applying: the user starts via `nightshift\start.ps1` (service trust), completes the one-time browser sign-in / CLI token setup, and confirms a real Monday 06:00 UTC weekly scan fires end-to-end. Agent verification must use isolated fixtures only (per `AGENTS.md`) — an agent must not run or claim this production check. Trial success does not count as this check.
- **Review-loop event trigger for routines** — Narrower than "event-triggered routines don't exist": webhook and connected-app triggers already exist (see `docs/nightshift-routines-memory.md`, Events, line 169). What is missing is a routine trigger for review-loop events. That missing piece is this task; do not rebuild the existing triggers.
- **Execution Policy: decide the 3 open defaults** — The spec was delivered earlier; its three defaults are still unpicked: (1) Keeper never approves non-code, (2) no auto-approve mode, (3) wait when a bot is unavailable. The user picks; do not assume them. **No conflict with substitution:** default (3) covers the case where *no bot is available* to take work; REL-15 substitution covers the opposite case (a bot is available, the human is not). Both rules stand together — deciding (3) is **not** a gate for substitution. What substitution still needs is its takeover/reclaim mechanics, defined in REL-15. Source-link status: this history has no source links attached in this file and is unconfirmed until they are added.
- **Role library** — Beyond the 4 starter bots (Researcher, Builder, Reviewer, Keeper). Not started.
- **Grok as Researcher engine swap** — **Removed from the backlog 2026-11-30:** superseded by REL-18 (Grok bot qualification, core release work). The old framing — a low-priority Researcher-only swap once Grok access exists — understated the finish line, which requires qualified shared Grok *coding* bots. Grok CLI is installed but not signed in; sign-in is user-operated.
- **Proactive watcher and group coordinator** — Part of the original persistent-team vision; not started. Note: the swarm-specific Coordinator is now tracked separately as REL-16 in the Production Release; this backlog task is the general watcher/coordinator vision, not a duplicate of it.
- **CI / source-guard check** — The pre-push hook could not run its source-guard locally (ENOENT) and deferred to CI; the CI result has not been checked.
- **NightShift name clearance** — NightShift is a codename only. Trademark and domain are not cleared; do not ship under this name without clearance.
- **Final bot names** — Starter bot names are still unchosen (role names above are functional, not final).
- **Residual tasks** — Keeper token booking, hard-kill token loss, self-declared bot identity, wiki overlap, wiki dangling links, half-made worktree recovery, the hook-skip tools, and Keeper chat growth were previously listed only as notes under Phase 2, Phase 3, and Key facts. They are tasks now; each needs its own fix-or-accept decision, not silent carry-over.

## Next actions, in order

1. Gateway acceptance, Vitest baseline triage, and native Codex authentication qualification are complete. Keep native search disabled. Publish the local authentication follow-up after exact-diff approval.
2. Vitest baseline triage is complete. Review the consolidated comparison and accumulated committed diff for push approval. Historical 192-failure figures remain unverified; the dated comparison above supersedes them.
3. User reviews the remaining local commits (two ahead of remote, local HEAD `16e0e209a`), then approves the push. Review scope depends on recorded approval, not push status — already pushed does not prove already reviewed or approved, so any Phase 3 commit without a recorded approval is also in scope if the user asks. Verify remote HEAD after push and that `main` is still `21acf05`.
4. Qualify the app-owned Codex home (`16e0e209a`): real sign-in and refresh, per `docs/verification/codex-native-home.md`. Sign-in is user-operated (guide, line 36) — you complete it; the developer supports fixture checks and evidence collection.
5. Wiki routine decision is complete: keep manual, with the schedule disabled.
6. After the push only: apply the Codex team config to the live workspace, then the user runs the live-workspace verification (`start.ps1` + sign-in/token + a real Monday scan) as production acceptance. Agent verification uses isolated fixtures only. Both are backlog tasks above — they do not happen as part of the push itself.

Everything in the Production Release (REL-01–REL-26) and the rest of the backlog pool waits for its own instruction. The release is the finish line, but Phase 3 verification above is still the immediate work — do not skip it to start release, swarm, or trial work. When the release does start, its first decision is the REL-01 route choice; substitution needs no Execution Policy "flip" (the rules coexist — see REL-15), only its takeover/reclaim mechanics defined. In particular, do not restart Orgo, move hosting, install Paseo, or start the Orgo host + bot browser task because it appears in this tracker.

## Key facts for the agent

- Repository: fork of OpenMausBot (Apache-2.0 core, `enterprise/` deleted), branch `nightshift/phase0`. Remote at `99225b3bd`, local HEAD `16e0e209a` (two commits ahead), `origin/main` at `21acf05`. 15 commits in total after `825ae1f49`.
- Bots: Researcher, Builder, Reviewer, Keeper, plus chief — all at Ask.
- Engines: Codex only for now (Claude subscription out). Gateway must be engine-agnostic so Claude roles can return via `team.yaml` only.
- Search backend: SearXNG default (self-hosted Docker, $0, no key, AGPL — run as a separate unmodified service, JSON API, pinned engine set). Brave Search API is the documented fallback (config + key only, no code change).
- Search gateway: implementation committed as `72eb6a83b`; acceptance verification and trials are still outstanding (see Next actions). Do not rebuild it from `8e8461461`.
- Fetch: tier 1 plain fetch only. Tier 2 (Crawl4AI / Obscura readers) is unimplemented, per `docs/nightshift-search-gateway.md` line 81 — tracked as Deferred in Phase 3. Public pages only, no login or paywall bypass.
- Codex isolation and app-owned home changes are implemented and qualified. Observed sign-out persistence, user-operated reconnect, proactive real refresh, and a post-refresh turn passed. See [qualification evidence](docs/verification/codex-home-qualification.md).
- Native search: native Codex/hosted search remains disabled permanently, including after gateway acceptance, per `docs/nightshift-search-gateway.md` (line 3). The gateway is the only search path.
- Gateway reference: use the gateway documentation in the repo, `docs/nightshift-search-gateway.md`. `nightshift-phase3-step5-search-gateway.md` is not in the repository.
- Live verification ownership: the real Monday scan is user-operated production acceptance. Agent verification must use isolated fixtures only, per `AGENTS.md`.
- Routine triggers: webhook and connected-app triggers already exist (`docs/nightshift-routines-memory.md`, Events, line 169). What is missing is a routine trigger for review-loop events only.
- Orgo / AQ / Execution Policy history: no source links are attached in this file for that history — treat it as unconfirmed until source links are added.
- Schedules: weekly scan Monday 06:00 UTC (01:00 Toronto, 02:00 in daylight saving), fires only if the server runs via `nightshift\start.ps1`. Wiki pass Monday 07:00 UTC, `enabled: false`.
- Costs from trials (worker-reported, unverified — no linked, dated evidence in this tracker): a full research run about $0.30–$0.34, a wiki pass about $0.13–$0.14. The 192 full-suite failures are likewise worker-reported and unverified until evidence is linked.
- Known residuals, out of scope unless a task says otherwise: wiki passes re-propose overlapping pages, wiki links cite worktree packet files that dangle after cleanup, Keeper chat growth, half-made worktree recovery untested, and Read / Glob / Grep / TodoWrite / ToolSearch skipping the hook. The actionable ones are tracked as backlog tasks above.
- Finish line (updated 2026-12-14): production-ready multiplayer coding harness with shared multi-provider bots (**Codex, Claude, Antigravity, OpenCode**), joinable sessions or separate worktrees, a shared sprint board, bots that can replace partners (humans) mid-sprint, and an Antigravity-style swarm. Tracked as **one Production Release, REL-01–REL-26** (Milestone A: REL-01–REL-10; Milestone B: REL-11–REL-26). Active; REL-01 and REL-08 Done, REL-05/REL-07 In Progress. Estimates: implementers estimate; the user agrees priorities and target date.
- AQ layer: not built — no partner live-join, shared terminal, worktree *rooms*, multi-user login, per-workspace preview, GitHub PR sync, or board integration exists yet. **Correction:** task worktrees themselves **do** exist (`server/review-loop/git.ts:74`, `loop.ts:603` at `99225b3bd`) — what is missing is the room/session/recovery/preview layer on top of them (REL-05 extends the existing lifecycle; no second workspace system). Milestone A above is a breakdown only. "Live join deferred" is an intermediate milestone at most, never a completion route.
- Isolation/takeover/editing/budget/preview mechanisms (Revision 7 alignment): isolation = enforceable OS/container boundary from the bot box (`server/bot-box/plan.ts`), never a tool-level path check (REL-20); takeover = fence + stop processes and confirm stopped + revoke the write bind + checkpoint, because epochs alone do not stop running processes (REL-19); shared editing = enforced per-file ownership + version-checked saves, simultaneous same-file editing not in this release (REL-19); hard budgets = pre-dispatch reservations + in-flight cancellation at the limit (REL-16); previews = membership-checked, revocable, WebSocket-gated, per-workspace separated (REL-08). Milestone mapping is canonical as: Prerequisite = Phase 3 verification; Milestone A = REL-01–REL-10; Milestone B = REL-11–REL-26; no Milestone C.
- Engineering systems (PROPOSED, UNVALIDATED — no evidence linked in this file): Up.computer supplies the per-task quality loop (already ported, Phase 1); Paseo is a *candidate* for the parallel layer (worktrees, agent-launching-agent, handoff/loop tools, previews); Antigravity `/swarm` supplies the Coordinator pattern on top. The swarm request does not by itself select Paseo — REL-17's trial decides. Swarm merge rule: local integration merges for preview are permitted after verifier pass; merge to main / push / deploy require human exact-diff approval. See the Engineering systems section. Side-trial is draft only, not authorised; do not install Paseo.
- Multi-provider bots (updated 2026-12-14): qualification is core release work (REL-18) for **Codex, Claude, Antigravity, and OpenCode** (Grok optional/deferred) — auth (user login separate from bot credentials), coding tools, approvals, cancellation, concurrent sessions, restart recovery, usage accounting. Codex qualified in Phase 3; Claude blocked on subscription HTTP 403; Antigravity and OpenCode pending full qualification; real sign-in is user-operated.
- Orgo: subscription inactive, parked 2026-11-23 (Windows-first). Own-AQ Option 1 (one shared Orgo computer) remains the picked option. An Orgo host would give bots that computer's always-on browser, subject to the three acceptance checks in the Orgo backlog task.
- Execution Policy: spec delivered, 3 defaults unpicked (Keeper never approves non-code; no auto-approve mode; wait when a bot is unavailable). Default (3) does **not** conflict with substitution (REL-15): it covers no-bot-available; substitution covers human-unavailable. They coexist; no flip is required or pending.
- Housekeeping open: CI/source-guard result unchecked, NightShift trademark/domain not cleared, final bot names unchosen.
