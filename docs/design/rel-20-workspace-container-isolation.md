# REL-20 Design Spec — Workspace Container / VM Isolation Boundary

Status: **Draft for review** (2026-12-07). Grounded in `snment/NightShift` at `0f9077e91` (`server/container-computer.ts`, `server/container-isolation.ts`, `server/container-limits.ts`, `server/bot-box/plan.ts`, `server/engine-homes/`).

## 1. Decisions and security contract

From the 2026-12-07 operating choices:

- **Enforceable boundary:** **Container or VM per workspace (Docker / Podman / VM)** — replaces Linux-only `bubblewrap` (`server/bot-box/plan.ts`) so the same hard OS/container boundary runs on Windows (Docker Desktop / Podman / WSL2 VM), macOS, and Linux.
- **Scale target:** 2 partners + up to **8 concurrent bots/workers** (one isolated workspace container per active task/worktree).
- **Non-negotiable rule:** Tool-level path checks are advisory only and never count as isolation. Shell commands, coding engines (Codex, Claude, Antigravity, OpenCode), and shared terminals run *inside* the workspace container/VM.
- **Zero cross-talk:** A process inside workspace A must be unable to read/write workspace B, read host `DATA_DIR` (`messages.db`, `config.json`, `work-tasks.json`, tokens), read another bot's or partner's credentials, or signal/inspect another workspace's processes.

---

## 2. Container / VM runtime and hardening flags

Reuse and extend the existing container primitives in `server/container-computer.ts`, `server/container-isolation.ts`, and `server/container-limits.ts`:

- **Supported runtimes:** `docker`, `podman` (and VM-backed Docker/Podman on Windows/macOS). Runtime detection fails closed if no hardened runtime is available — never silently falls back to unboxed host execution.
- **Container identity:** Deterministic digest naming (same pattern as `perBotLocalVmTarget` in `server/container-computer.ts`):
  - `nightshift-ws-<sha256(taskId:epoch).slice(0, 16)>`
  - Labels: `com.nightshift.workspace=1`, `com.nightshift.task-id=<taskId>`, `com.nightshift.epoch=<epoch>`, `com.nightshift.owner=<principalId>`, `com.nightshift.flags-version=1`.
- **Mandatory hardening flags** (verified by `dockerSecurityIsHardened` / `podmanSecurityIsHardened` equivalents):
  - `--cap-drop=ALL`
  - `--security-opt=no-new-privileges:true`
  - `--read-only` root filesystem with bounded `tmpfs` on `/tmp` and `/run` (`noexec,nosuid,nodev,size=512m`)
  - `--pids-limit` (`PIDS_LIMIT` from `server/container-limits.ts`)
  - `--memory` and `--cpus` caps (sized so 8 concurrent workspaces stay within host limits, e.g., 2 GB RAM / 2 vCPU default, configurable)
  - Non-root guest user (`GUEST_UID = 1000`, `guestIdsFor` mapping on Linux Docker)
  - Separate PID namespace (default per container; never `--pid=host`)
  - Separate IPC namespace (never `--ipc=host`)

---

## 3. Filesystem, Git, credential, and network boundaries

### 3.1 Filesystem mounts

| Host source | Container mount | Mode | Purpose |
| --- | --- | --- | --- |
| `task.worktree_path` (or per-turn overlay when REL-19 collab active) | `/workspace` | `rw` | This task's files only |
| Scoped bot engine home (`server/engine-homes/<botId>`) | `/home/agent/.engine-home` | `rw` | This bot's own CLI login/state only |
| Bot `SOUL.md` (when applicable) | `/run/nightshift/SOUL.md` | `ro` | Read-only role instructions |
| Per-epoch harness/egress Unix sockets (or loopback bridge) | `/run/nightshift/sockets/` | `rw` | Authenticated gates only |

**Explicitly never mounted:**
- Host `DATA_DIR` (`~/.openmausbot`, `messages.db`, `config.json`, `work-tasks.json`, CLI tokens)
- Host user `$HOME` or personal engine homes (`~/.codex`, `~/.claude`, OpenCode / Antigravity personal provider dirs)
- Other tasks' worktrees or other bots' engine homes
- Docker/Podman socket (`/var/run/docker.sock`)

### 3.2 Scoped Git access inside a worktree container

A Git worktree's `.git` file points to `<main-repo>/.git/worktrees/<name>`, which references `<main-repo>/.git/objects` and `refs`. Mounting the entire host repo's `.git` read-write would let a container alter other branches or hooks.

Design rule:
- **Git write operations (`commit`, `branch`, `push`, `merge`)** stay mediated by the host harness gate (`/api/internal/git/*`, scoped to `task.branch` and checked against `ownership_epoch` + `DiffApproval` for push/merge/PR/deploy).
- **Read-only Git context inside the container** (`git status`, `git diff` against `task.base_branch`): mount `<main-repo>/.git/objects` read-only and bind a task-scoped gitdir (or expose a read-only `git` wrapper over the harness gate) so the container can inspect diffs and status without write access to other branches, `.git/hooks`, or `.git/config`.

### 3.3 Network & egress / harness gates

Carry over the exact network model from `server/bot-box/plan.ts`:

- Container starts with **`--network=none`** (loopback only inside the container; zero direct access to host LAN, Tailscale tailnet, cloud metadata `169.254.169.254`, or other containers).
- Two host-managed bridges are exposed via per-epoch sockets in `/run/nightshift/sockets/`:
  1. **Harness gate:** Reaches only `/api/internal/*` routes on the NightShift server, authenticated by a per-`(taskId, epoch)` bearer token bound to `execution_owner`. Rejects stale epochs (`409`) and revoked tokens (`401`).
  2. **Egress gate:** Every outbound connection (model APIs, package registries when allowed, NightShift search gateway) traverses the host egress proxy with Ask/policy logging. Native Codex hosted search remains disabled; search goes only through NightShift's authenticated search gateway.
- **Environment allow-list:** Only explicit non-secret variables + scoped bot engine env (`allowEnv` pattern from `server/bot-box/plan.ts`). Never pass host `OMB_*` server secrets, personal API keys, or other bots' credentials.

---

## 4. Lifecycle, takeover teardown, and live revocation

### 4.1 Workspace container lifecycle

1. **Start:** Created on demand when `execution_owner` (human terminal or bot turn) starts work on `(taskId, epoch)`. Verified hardened before first `exec`.
2. **Stop / Takeover (called by REL-19 Step 2):**
   - `docker/podman stop -t 5 <container>` followed by `kill` if still running, then `inspect --format '{{.State.Running}}'` until `false` is observed (bounded 15 s timeout).
   - `rm -f <container>` removes the container and detaches the `rw` bind mount of `task.worktree_path`.
3. **Server restart recovery (REL-26):**
   - On startup, list all containers with label `com.nightshift.workspace=1`.
   - Reconcile against `work-tasks.json`: orphan containers (unknown `taskId` or stale `epoch`) are stopped and removed; tasks with an active container from a prior server run are fenced (`epoch++`), container stopped, and checked for interrupted writes (`recovery-pending` if dirty).

### 4.2 Revoked team member access (live revocation)

When a team member is removed or revoked:

1. Revoke their user session and drop all active room WebSockets and preview WebSockets (`REL-08`) immediately (not at next login).
2. Rotate all harness-gate tokens for every workspace the revoked member had access to.
3. Increment `ownership_epoch` and kill + remove every container labeled `com.nightshift.owner=<revokedMemberId>` (confirming exit).
4. Remove any shared-terminal grants or bot control permissions held by the revoked member.
5. Audit-log the revocation event with the list of terminated containers and dropped sessions.

---

## 5. Boundary verification & negative-proof test matrix

Adopt the `BoxMutation` negative-proof pattern from `server/bot-box/plan.ts` (each test proves the boundary blocks an attack *from inside a real shell in the container*, and a mutated/weakened test config proves the test catches a broken boundary):

1. **Filesystem boundary (shell test):** Running `ls` / `cat` / `touch` from inside the workspace container cannot read or write host `DATA_DIR`, `$HOME`, another task's `worktree_path`, or `/etc` (read-only).
2. **Credential isolation (shell test):** Bot A's container cannot read Bot B's engine home, another partner's session/login material, or host `OMB_*` env secrets.
3. **Process & terminal isolation (shell test):** `ps` / `kill -0` from Workspace A's container cannot see, signal, or attach to processes in Workspace B's container or on the host.
4. **Network isolation (shell test):** Direct TCP connect from inside the container to host loopback (`127.0.0.1:8799`), Tailscale peer IP, or public IP fails (`--network=none`); only the authenticated harness gate and egress gate respond.
5. **Privilege escalation denied:** Running `setuid` / `capsh` / mounting inside the container fails under `--cap-drop=ALL` and `no-new-privileges:true`.
6. **Live revocation test:** While a member has an active workspace container, shared terminal, and open preview WebSocket (`REL-08`), revoking the member immediately kills their container, closes their terminal and preview sockets, and causes subsequent API/harness-gate requests with their old tokens to fail with `401`.
7. **Takeover teardown confirmation test:** A shell loop inside the container writing every 50 ms cannot land any write after `stopAndConfirmWorkspaceContainer()` resolves.
