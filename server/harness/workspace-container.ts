import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { CommandRunner } from "../container-computer.ts";
import { GUEST_UID } from "../container-isolation.ts";
import { PIDS_LIMIT } from "../container-limits.ts";
import { execFileInGroupAsync } from "../group-exec.ts";

export const WORKSPACE_CONTAINER_LABEL = "com.nightshift.workspace";
export const WORKSPACE_TASK_LABEL = "com.nightshift.task-id";
export const WORKSPACE_EPOCH_LABEL = "com.nightshift.epoch";
export const WORKSPACE_OWNER_LABEL = "com.nightshift.owner";
export const WORKSPACE_FLAGS_LABEL = "com.nightshift.flags-version";
export const WORKSPACE_FLAGS_VERSION = "1";

export const WORKSPACE_CONTAINER_WORKTREE = "/workspace";
export const WORKSPACE_CONTAINER_ENGINE_HOME = "/home/agent/.engine-home";
export const WORKSPACE_CONTAINER_SOUL = "/run/nightshift/SOUL.md";
export const WORKSPACE_CONTAINER_SOCKETS = "/run/nightshift/sockets";
export const WORKSPACE_CONTAINER_GIT_OBJECTS = "/run/nightshift/git-objects";

const DEFAULT_MEMORY_MB = 2048;
const DEFAULT_CPUS = 2;
const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_MS = 100;

const SAFE_BASE_ENV = new Set(["PATH", "HOME", "TERM", "LANG", "LC_ALL", "TZ", "NO_COLOR", "CI"]);
const BLOCKED_ENV_NAME = /^(?:OMB_|OPENMAUSBOT_|DOCKER_HOST$|DOCKER_CERT_PATH$|DOCKER_TLS_VERIFY$|PODMAN_)/i;
const PERSONAL_ENGINE_DIRS = [".codex", ".claude", ".grok", ".opencode", ".antigravity", join(".config", "opencode")] as const;
const CONTAINER_SOCKET_RE = /(?:^|[\\/])(?:docker\.sock|podman\.sock|docker_engine)$/i;

export type WorkspaceContainerRuntime = "docker" | "podman";

/** Strictly for negative-proof boundary tests (modeled on `BoxMutation` in `server/bot-box/plan.ts`). */
export type WorkspaceContainerMutation =
  | "no-cap-drop"
  | "allow-new-privs"
  | "writable-rootfs"
  | "share-net"
  | "share-pid"
  | "mount-data"
  | "mount-docker-sock"
  | "privileged";

export class WorkspaceIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceIsolationError";
  }
}

export interface WorkspaceContainerSpec {
  taskId: string;
  epoch: number;
  ownerId: string;
  image: string;
  worktreePath: string;
  dataDir: string;
  hostHome: string;
  engineHomePath?: string;
  soulPath?: string;
  socketsDir?: string;
  gitObjectsDir?: string;
  env?: Record<string, string | undefined>;
  allowEnv?: readonly string[];
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  guestUid?: number;
  guestGid?: number;
  command?: readonly string[];
  /** Test-only mutations that intentionally weaken one protection to verify boundary checks catch it. */
  mutate?: ReadonlySet<WorkspaceContainerMutation>;
}

export interface WorkspaceContainerHandle {
  name: string;
  runtime: WorkspaceContainerRuntime;
  taskId: string;
  epoch: number;
  ownerId: string;
  gateToken: string;
}

export type StopConfirmation =
  | { stopped: true; removed: boolean; tokenRevoked: boolean }
  | { stopped: false; reason: string };

export interface WorkspaceInspectMount {
  Source?: string;
  Destination?: string;
  RW?: boolean;
}

export interface WorkspaceInspectRecord {
  HostConfig?: {
    Privileged?: boolean;
    ReadonlyRootfs?: boolean;
    NetworkMode?: string;
    CapDrop?: string[] | null;
    SecurityOpt?: string[] | null;
    PidsLimit?: number | null;
    PidMode?: string;
    IpcMode?: string;
  };
  Mounts?: WorkspaceInspectMount[];
  State?: { Running?: boolean };
}

export type GateTokenCheck =
  | { ok: true; ownerId: string }
  | { ok: false; status: 401 | 409; error: string };

export function workspaceContainerName(taskId: string, epoch: number): string {
  const digest = createHash("sha256").update(`${taskId}:${epoch}`).digest("hex").slice(0, 16);
  return `nightshift-ws-${digest}`;
}

export function defaultContainerRuntime(): WorkspaceContainerRuntime {
  return process.env.NIGHTSHIFT_CONTAINER_RUNTIME?.trim().toLowerCase() === "podman" ? "podman" : "docker";
}

export function defaultContainerRunner(): CommandRunner {
  return (command, args, timeout) => execFileInGroupAsync(command, args, timeout ? { timeout } : {});
}

function normPath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

function pathsOverlap(a: string, b: string): boolean {
  const left = normPath(a);
  const right = normPath(b);
  const relAB = relative(left, right);
  const relBA = relative(right, left);
  return relAB === ""
    || (!relAB.startsWith("..") && !isAbsolute(relAB))
    || (!relBA.startsWith("..") && !isAbsolute(relBA));
}

function strictlyUnderDir(parent: string, candidate: string): boolean {
  const rel = relative(normPath(parent), normPath(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function allowedScopedDataSubdir(
  label: string,
  candidate: string,
  dataDir: string,
): boolean {
  if (label === "worktreePath" || label === "inspectWorktree") {
    return strictlyUnderDir(join(dataDir, "worktrees"), candidate);
  }
  if (label === "engineHomePath" || label === "inspectEngineHome") {
    return strictlyUnderDir(join(dataDir, "engine-homes"), candidate);
  }
  return false;
}

function assertSafeMountPath(
  label: string,
  candidate: string,
  context: { dataDir: string; hostHome: string; allowDataDir?: boolean; allowSocket?: boolean },
): string {
  if (!candidate || !isAbsolute(candidate)) {
    throw new WorkspaceIsolationError(`${label} must be an absolute path`);
  }
  if (!context.allowSocket && CONTAINER_SOCKET_RE.test(candidate.trim())) {
    throw new WorkspaceIsolationError(`${label} must not reference a container runtime socket`);
  }
  if (!context.allowDataDir && pathsOverlap(candidate, context.dataDir) && !allowedScopedDataSubdir(label, candidate, context.dataDir)) {
    throw new WorkspaceIsolationError(`${label} must not overlap server DATA_DIR`);
  }
  if (samePath(candidate, context.hostHome)) {
    throw new WorkspaceIsolationError(`${label} must not mount host HOME`);
  }
  for (const engineDir of PERSONAL_ENGINE_DIRS) {
    if (pathsOverlap(candidate, join(context.hostHome, engineDir))) {
      throw new WorkspaceIsolationError(`${label} must not overlap personal engine home (${engineDir})`);
    }
  }
  return candidate;
}

function filteredContainerEnv(
  env: Record<string, string | undefined> | undefined,
  allowEnv: readonly string[] | undefined,
): Array<[string, string]> {
  if (!env) return [];
  const allowed = new Set<string>(SAFE_BASE_ENV);
  for (const name of allowEnv ?? []) {
    if (!BLOCKED_ENV_NAME.test(name)) allowed.add(name);
  }
  const result: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || BLOCKED_ENV_NAME.test(key) || !allowed.has(key)) continue;
    result.push([key, value]);
  }
  return result;
}

/** Builds hardened `docker run` / `podman run` argv for a single task workspace container. */
export function buildWorkspaceContainerArgs(spec: WorkspaceContainerSpec): string[] {
  const mutate = spec.mutate ?? new Set<WorkspaceContainerMutation>();
  if (!spec.taskId.trim()) throw new WorkspaceIsolationError("taskId is required");
  if (!Number.isInteger(spec.epoch) || spec.epoch < 0) throw new WorkspaceIsolationError("epoch must be a non-negative integer");
  if (!spec.ownerId.trim()) throw new WorkspaceIsolationError("ownerId is required");
  if (!spec.image.trim()) throw new WorkspaceIsolationError("image is required");

  const allowDataDir = mutate.has("mount-data");
  const allowSocket = mutate.has("mount-docker-sock");
  const pathCtx = { dataDir: spec.dataDir, hostHome: spec.hostHome, allowDataDir, allowSocket };

  const worktree = assertSafeMountPath("worktreePath", spec.worktreePath, pathCtx);
  const engineHome = spec.engineHomePath ? assertSafeMountPath("engineHomePath", spec.engineHomePath, pathCtx) : null;
  const soul = spec.soulPath ? assertSafeMountPath("soulPath", spec.soulPath, pathCtx) : null;
  const sockets = spec.socketsDir ? assertSafeMountPath("socketsDir", spec.socketsDir, pathCtx) : null;
  const gitObjects = spec.gitObjectsDir ? assertSafeMountPath("gitObjectsDir", spec.gitObjectsDir, pathCtx) : null;

  const name = workspaceContainerName(spec.taskId, spec.epoch);
  const memoryMb = spec.memoryMb ?? DEFAULT_MEMORY_MB;
  const cpus = spec.cpus ?? DEFAULT_CPUS;
  const pidsLimit = spec.pidsLimit ?? PIDS_LIMIT;
  const uid = spec.guestUid ?? GUEST_UID;
  const gid = spec.guestGid ?? GUEST_UID;

  const args: string[] = ["run", "-d", "--name", name];

  if (mutate.has("privileged")) args.push("--privileged");
  if (!mutate.has("no-cap-drop")) args.push("--cap-drop=ALL");
  if (!mutate.has("allow-new-privs")) args.push("--security-opt=no-new-privileges:true");
  if (!mutate.has("writable-rootfs")) args.push("--read-only");
  args.push("--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=512m");
  args.push("--tmpfs", "/run:rw,noexec,nosuid,nodev,size=64m");
  args.push(mutate.has("share-net") ? "--network=bridge" : "--network=none");
  if (mutate.has("share-pid")) args.push("--pid=host");
  args.push("--pids-limit", String(pidsLimit));
  args.push("--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--cpus", String(cpus));
  args.push("--user", `${uid}:${gid}`);

  args.push(
    "--label", `${WORKSPACE_CONTAINER_LABEL}=1`,
    "--label", `${WORKSPACE_TASK_LABEL}=${spec.taskId}`,
    "--label", `${WORKSPACE_EPOCH_LABEL}=${spec.epoch}`,
    "--label", `${WORKSPACE_OWNER_LABEL}=${spec.ownerId}`,
    "--label", `${WORKSPACE_FLAGS_LABEL}=${WORKSPACE_FLAGS_VERSION}`,
  );

  args.push("-v", `${worktree}:${WORKSPACE_CONTAINER_WORKTREE}:rw`);
  if (engineHome) args.push("-v", `${engineHome}:${WORKSPACE_CONTAINER_ENGINE_HOME}:rw`);
  if (soul) args.push("-v", `${soul}:${WORKSPACE_CONTAINER_SOUL}:ro`);
  if (sockets) args.push("-v", `${sockets}:${WORKSPACE_CONTAINER_SOCKETS}:rw`);
  if (gitObjects) args.push("-v", `${gitObjects}:${WORKSPACE_CONTAINER_GIT_OBJECTS}:ro`);
  if (allowDataDir) args.push("-v", `${spec.dataDir}:/host-data:rw`);
  if (allowSocket) args.push("-v", `/var/run/docker.sock:/var/run/docker.sock:rw`);

  args.push("-w", WORKSPACE_CONTAINER_WORKTREE);
  for (const [key, value] of filteredContainerEnv(spec.env, spec.allowEnv)) {
    args.push("-e", `${key}=${value}`);
  }
  args.push(spec.image);
  args.push(...(spec.command ?? ["sleep", "infinity"]));
  return args;
}

/** Verifies container inspect metadata against the REL-20 hardening contract before any turn runs inside. */
export function verifyWorkspaceContainerInspect(
  inspect: WorkspaceInspectRecord,
  context: { dataDir: string },
): { ok: true } | { ok: false; violations: string[] } {
  const violations: string[] = [];
  const hc = inspect.HostConfig ?? {};
  if (hc.Privileged === true) violations.push("container must not run privileged");
  if (hc.ReadonlyRootfs !== true) violations.push("container rootfs must be read-only");
  if (hc.NetworkMode !== "none") violations.push(`container network must be none (got ${hc.NetworkMode ?? "unset"})`);
  const capDrop = (hc.CapDrop ?? []).map((cap) => cap.toUpperCase());
  if (!capDrop.includes("ALL")) violations.push("container must drop ALL capabilities");
  const secOpts = hc.SecurityOpt ?? [];
  if (!secOpts.some((opt) => opt === "no-new-privileges:true" || opt === "no-new-privileges" || opt === "no-new-privileges=true")) {
    violations.push("container must enforce no-new-privileges");
  }
  if (typeof hc.PidsLimit !== "number" || hc.PidsLimit <= 0) violations.push("container must enforce a positive pids-limit");
  if (hc.PidMode === "host") violations.push("container must not use host PID namespace");
  if (hc.IpcMode === "host") violations.push("container must not use host IPC namespace");

  for (const mount of inspect.Mounts ?? []) {
    if (!mount.Source) continue;
    if (CONTAINER_SOCKET_RE.test(mount.Source.trim())) violations.push("container must not mount container runtime socket");
    if (pathsOverlap(mount.Source, context.dataDir)) {
      const scopedWorktree = mount.Destination === WORKSPACE_CONTAINER_WORKTREE && allowedScopedDataSubdir("inspectWorktree", mount.Source, context.dataDir);
      const scopedEngine = mount.Destination === WORKSPACE_CONTAINER_ENGINE_HOME && allowedScopedDataSubdir("inspectEngineHome", mount.Source, context.dataDir);
      if (!scopedWorktree && !scopedEngine) violations.push("container must not mount server DATA_DIR");
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

function isMissingContainerError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /no such (?:container|object)|not found|is not running/i.test(text);
}

export class WorkspaceContainerManager {
  private readonly runtime: WorkspaceContainerRuntime;
  private readonly runner: CommandRunner;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly gateTokens = new Map<string, { taskId: string; epoch: number; ownerId: string }>();

  constructor(deps: {
    runtime: WorkspaceContainerRuntime;
    runner: CommandRunner;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  }) {
    this.runtime = deps.runtime;
    this.runner = deps.runner;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  async start(spec: WorkspaceContainerSpec): Promise<WorkspaceContainerHandle> {
    const args = buildWorkspaceContainerArgs(spec);
    const name = workspaceContainerName(spec.taskId, spec.epoch);
    await this.runner(this.runtime, args);
    const inspected = await this.runner(this.runtime, ["inspect", name]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(inspected.stdout);
    } catch (error) {
      await this.runner(this.runtime, ["rm", "-f", name]).catch(() => undefined);
      throw new WorkspaceIsolationError(`invalid ${this.runtime} inspect JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    const record = (Array.isArray(parsed) ? parsed[0] : parsed) as WorkspaceInspectRecord | undefined;
    if (!record || typeof record !== "object") {
      await this.runner(this.runtime, ["rm", "-f", name]).catch(() => undefined);
      throw new WorkspaceIsolationError(`missing ${this.runtime} inspect record for ${name}`);
    }
    const verdict = verifyWorkspaceContainerInspect(record, { dataDir: spec.dataDir });
    if (!verdict.ok) {
      await this.runner(this.runtime, ["rm", "-f", name]).catch(() => undefined);
      throw new WorkspaceIsolationError(`workspace container failed hardening check: ${verdict.violations.join("; ")}`);
    }
    const gateToken = `wg_${randomBytes(32).toString("hex")}`;
    this.gateTokens.set(gateToken, { taskId: spec.taskId, epoch: spec.epoch, ownerId: spec.ownerId });
    return { name, runtime: this.runtime, taskId: spec.taskId, epoch: spec.epoch, ownerId: spec.ownerId, gateToken };
  }

  async stopAndConfirm(
    taskId: string,
    epoch: number,
    options: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<StopConfirmation> {
    const name = workspaceContainerName(taskId, epoch);
    const stopped = await this.stopContainerByName(name, options);
    if (!stopped.stopped) return stopped;
    const tokenRevoked = this.deleteTokensForTaskEpoch(taskId, epoch);
    return { stopped: true, removed: true, tokenRevoked };
  }

  private async stopContainerByName(
    name: string,
    options: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<StopConfirmation> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    const deadline = this.now() + timeoutMs;

    try {
      await this.runner(this.runtime, ["stop", "-t", "5", name]);
    } catch (error) {
      if (!isMissingContainerError(error)) {
        try {
          await this.runner(this.runtime, ["kill", name]);
        } catch (killError) {
          if (!isMissingContainerError(killError)) {
            return { stopped: false, reason: killError instanceof Error ? killError.message : String(killError) };
          }
        }
      }
    }

    for (;;) {
      let running = false;
      try {
        const inspected = await this.runner(this.runtime, ["inspect", "--format", "{{.State.Running}}", name]);
        running = inspected.stdout.trim().toLowerCase() === "true";
      } catch (error) {
        if (isMissingContainerError(error)) running = false;
        else return { stopped: false, reason: error instanceof Error ? error.message : String(error) };
      }
      if (!running) break;
      if (this.now() >= deadline) return { stopped: false, reason: "outgoing-container-stop-timeout" };
      await this.sleep(pollMs);
    }

    try {
      await this.runner(this.runtime, ["rm", "-f", name]);
    } catch (error) {
      if (!isMissingContainerError(error)) {
        return { stopped: false, reason: `failed to remove container ${name}: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    return { stopped: true, removed: true, tokenRevoked: false };
  }

  rotateGateToken(taskId: string, previousEpoch: number, newEpoch: number, nextOwnerId?: string): string | null {
    this.deleteTokensForTaskEpoch(taskId, previousEpoch);
    if (!nextOwnerId) return null;
    const token = `wg_${randomBytes(32).toString("hex")}`;
    this.gateTokens.set(token, { taskId, epoch: newEpoch, ownerId: nextOwnerId });
    return token;
  }

  validateGateToken(token: string | undefined, taskId: string, currentEpoch: number): GateTokenCheck {
    if (!token) return { ok: false, status: 401, error: "invalid or revoked harness gate token" };
    const entry = this.gateTokens.get(token);
    if (!entry || entry.taskId !== taskId) return { ok: false, status: 401, error: "invalid or revoked harness gate token" };
    if (entry.epoch !== currentEpoch) return { ok: false, status: 409, error: "stale ownership epoch" };
    return { ok: true, ownerId: entry.ownerId };
  }

  async revokeOwner(
    ownerId: string,
    options: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<{ containers: string[]; tokensRevoked: number; failed: string[] }> {
    let tokensRevoked = 0;
    for (const [token, entry] of this.gateTokens) {
      if (entry.ownerId === ownerId) {
        this.gateTokens.delete(token);
        tokensRevoked += 1;
      }
    }
    const { stdout } = await this.runner(this.runtime, [
      "ps", "-a",
      "--filter", `label=${WORKSPACE_CONTAINER_LABEL}=1`,
      "--filter", `label=${WORKSPACE_OWNER_LABEL}=${ownerId}`,
      "--format", "{{.Names}}",
    ]);
    const names = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const containers: string[] = [];
    const failed: string[] = [];
    for (const name of names) {
      const res = await this.stopContainerByName(name, options);
      if (res.stopped) containers.push(name);
      else failed.push(name);
    }
    return { containers, tokensRevoked, failed };
  }

  async reconcileOnRestart(
    activeTaskEpochs: ReadonlyMap<string, number>,
    options: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<{ removed: string[]; fenced: string[]; failed: string[] }> {
    const { stdout } = await this.runner(this.runtime, [
      "ps", "-a",
      "--filter", `label=${WORKSPACE_CONTAINER_LABEL}=1`,
      "--format", `{{.Names}}\t{{.Label "${WORKSPACE_TASK_LABEL}"}}\t{{.Label "${WORKSPACE_EPOCH_LABEL}"}}\t{{.State}}`,
    ]);
    const removed: string[] = [];
    const fenced: string[] = [];
    const failed: string[] = [];
    for (const line of stdout.split(/\r?\n/).map((row) => row.trim()).filter(Boolean)) {
      const [name, taskId, epochRaw] = line.split("\t");
      if (!name) continue;
      const res = await this.stopContainerByName(name, options);
      if (!res.stopped) {
        failed.push(name);
        continue;
      }
      const expectedEpoch = taskId ? activeTaskEpochs.get(taskId) : undefined;
      if (taskId && expectedEpoch !== undefined && Number(epochRaw) === expectedEpoch) {
        fenced.push(taskId);
      } else {
        removed.push(name);
      }
    }
    return { removed, fenced, failed };
  }

  private deleteTokensForTaskEpoch(taskId: string, epoch: number): boolean {
    let deleted = false;
    for (const [token, entry] of this.gateTokens) {
      if (entry.taskId === taskId && entry.epoch === epoch) {
        this.gateTokens.delete(token);
        deleted = true;
      }
    }
    return deleted;
  }
}
