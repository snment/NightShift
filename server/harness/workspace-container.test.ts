import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import {
  buildWorkspaceContainerArgs,
  verifyWorkspaceContainerInspect,
  workspaceContainerName,
  WorkspaceContainerManager,
  WorkspaceIsolationError,
  type WorkspaceContainerSpec,
  type WorkspaceInspectRecord,
} from "./workspace-container.ts";

let root: string;
let dataDir: string;
let hostHome: string;
let worktreePath: string;
let engineHomePath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nightshift-ws-container-"));
  dataDir = join(root, "data-dir");
  hostHome = join(root, "host-home");
  worktreePath = join(root, "worktrees", "task-1");
  engineHomePath = join(root, "engine-homes", "bot-1");
});

afterEach(() => {
  removeTempDir(root);
});

const baseSpec = (): WorkspaceContainerSpec => ({
  taskId: "wt-123",
  epoch: 2,
  ownerId: "bot-builder",
  image: "nightshift/workspace:latest",
  worktreePath,
  dataDir,
  hostHome,
  engineHomePath,
  env: {
    PATH: "/usr/bin:/bin",
    HOME: "/home/agent",
    CODEX_HOME: "/home/agent/.engine-home",
    OMB_GATE_SECRET: "should-strip",
    OPENMAUSBOT_TOKEN: "should-strip",
    DOCKER_HOST: "tcp://127.0.0.1:2375",
    UNLISTED_SECRET: "should-strip",
  },
  allowEnv: ["CODEX_HOME", "OMB_GATE_SECRET", "DOCKER_HOST"],
});

const cleanInspect = (): WorkspaceInspectRecord => ({
  HostConfig: {
    Privileged: false,
    ReadonlyRootfs: true,
    NetworkMode: "none",
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges:true"],
    PidsLimit: 4096,
    PidMode: "",
    IpcMode: "private",
  },
  Mounts: [
    { Source: worktreePath, Destination: "/workspace", RW: true },
    { Source: engineHomePath, Destination: "/home/agent/.engine-home", RW: true },
  ],
  State: { Running: true },
});

describe("workspace container isolation (REL-20)", () => {
  it("builds deterministic names and hardened run args while refusing unsafe paths and secret env vars", () => {
    const name = workspaceContainerName("wt-123", 2);
    expect(name).toMatch(/^nightshift-ws-[0-9a-f]{16}$/);
    expect(name).not.toBe(workspaceContainerName("wt-123", 3));

    const args = buildWorkspaceContainerArgs(baseSpec());
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges:true");
    expect(args).toContain("--read-only");
    expect(args).toContain("--network=none");
    expect(args).toContain("--pids-limit");
    expect(args).toContain("com.nightshift.workspace=1");
    expect(args).toContain("com.nightshift.task-id=wt-123");
    expect(args).toContain("com.nightshift.epoch=2");
    expect(args).toContain("com.nightshift.owner=bot-builder");
    expect(args).toContain(`${worktreePath}:/workspace:rw`);
    expect(args).toContain(`${engineHomePath}:/home/agent/.engine-home:rw`);

    const joined = args.join("\n");
    expect(joined).toContain("CODEX_HOME=/home/agent/.engine-home");
    expect(joined).not.toContain("OMB_GATE_SECRET");
    expect(joined).not.toContain("OPENMAUSBOT_TOKEN");
    expect(joined).not.toContain("DOCKER_HOST");
    expect(joined).not.toContain("UNLISTED_SECRET");

    expect(() => buildWorkspaceContainerArgs({ ...baseSpec(), worktreePath: "relative/path" })).toThrow(WorkspaceIsolationError);
    expect(() => buildWorkspaceContainerArgs({ ...baseSpec(), worktreePath: dataDir })).toThrow(WorkspaceIsolationError);
    expect(() => buildWorkspaceContainerArgs({ ...baseSpec(), worktreePath: join(dataDir, "nested") })).toThrow(WorkspaceIsolationError);
    expect(() => buildWorkspaceContainerArgs({ ...baseSpec(), worktreePath: hostHome })).toThrow(WorkspaceIsolationError);
    for (const dir of [".codex", ".claude", ".opencode", ".antigravity"]) {
      expect(() => buildWorkspaceContainerArgs({ ...baseSpec(), worktreePath: join(hostHome, dir) })).toThrow(WorkspaceIsolationError);
      expect(() => buildWorkspaceContainerArgs({ ...baseSpec(), engineHomePath: join(hostHome, dir) })).toThrow(WorkspaceIsolationError);
    }
    expect(() => buildWorkspaceContainerArgs({ ...baseSpec(), socketsDir: "/var/run/docker.sock" })).toThrow(WorkspaceIsolationError);
  });

  it("verifies inspect metadata and catches every weakened mutation", () => {
    expect(verifyWorkspaceContainerInspect(cleanInspect(), { dataDir })).toEqual({ ok: true });

    const cases: Array<() => WorkspaceInspectRecord> = [
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, Privileged: true } }),
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, ReadonlyRootfs: false } }),
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, NetworkMode: "bridge" } }),
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, CapDrop: [] } }),
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, SecurityOpt: [] } }),
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, PidsLimit: 0 } }),
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, PidMode: "host" } }),
      () => ({ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, IpcMode: "host" } }),
      () => ({ ...cleanInspect(), Mounts: [{ Source: dataDir, Destination: "/host-data", RW: true }] }),
      () => ({ ...cleanInspect(), Mounts: [{ Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }] }),
    ];

    for (const buildMutated of cases) {
      const verdict = verifyWorkspaceContainerInspect(buildMutated(), { dataDir });
      expect(verdict.ok).toBe(false);
    }
  });

  it("starts hardened containers, fails closed on inspect violations, and validates/rotates gate tokens", async () => {
    const calls: string[][] = [];
    const manager = new WorkspaceContainerManager({
      runtime: "docker",
      runner: async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "inspect") return { stdout: JSON.stringify([cleanInspect()]) };
        return { stdout: "" };
      },
    });

    const handle = await manager.start(baseSpec());
    expect(handle.name).toBe(workspaceContainerName("wt-123", 2));
    expect(handle.gateToken.startsWith("wg_")).toBe(true);
    expect(manager.validateGateToken(handle.gateToken, "wt-123", 2)).toEqual({ ok: true, ownerId: "bot-builder" });
    expect(manager.validateGateToken(handle.gateToken, "wt-123", 3)).toMatchObject({ ok: false, status: 409 });
    expect(manager.validateGateToken("wg_wrong", "wt-123", 2)).toMatchObject({ ok: false, status: 401 });

    const nextToken = manager.rotateGateToken("wt-123", 2, 3, "ada@example.test")!;
    expect(manager.validateGateToken(handle.gateToken, "wt-123", 2)).toMatchObject({ ok: false, status: 401 });
    expect(manager.validateGateToken(nextToken, "wt-123", 3)).toEqual({ ok: true, ownerId: "ada@example.test" });

    const removed: string[] = [];
    const unsafeManager = new WorkspaceContainerManager({
      runtime: "docker",
      runner: async (_cmd, args) => {
        if (args[0] === "inspect") {
          return { stdout: JSON.stringify([{ ...cleanInspect(), HostConfig: { ...cleanInspect().HostConfig, NetworkMode: "bridge" } }]) };
        }
        if (args[0] === "rm") removed.push(args[2]!);
        return { stdout: "" };
      },
    });
    await expect(unsafeManager.start(baseSpec())).rejects.toThrow(WorkspaceIsolationError);
    expect(removed).toEqual([workspaceContainerName("wt-123", 2)]);
  });

  it("stops and confirms container exit, falls back to kill, and reports stop timeouts", async () => {
    let clock = 0;
    let polls = 0;
    const cmds: string[][] = [];
    const mgr = new WorkspaceContainerManager({
      runtime: "docker",
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      runner: async (_cmd, args) => {
        cmds.push(args);
        if (args[0] === "run") return { stdout: "cid" };
        if (args[0] === "inspect" && args[1] !== "--format") return { stdout: JSON.stringify([cleanInspect()]) };
        if (args[0] === "stop") throw new Error("stop refused");
        if (args[0] === "kill") return { stdout: "" };
        if (args[0] === "inspect" && args[1] === "--format") {
          polls += 1;
          return { stdout: polls < 2 ? "true\n" : "false\n" };
        }
        return { stdout: "" };
      },
    });
    const handle = await mgr.start(baseSpec());
    const stopped = await mgr.stopAndConfirm("wt-123", 2, { timeoutMs: 1000, pollMs: 50 });
    expect(stopped).toEqual({ stopped: true, removed: true, tokenRevoked: true });
    expect(cmds.some((args) => args[0] === "kill")).toBe(true);
    expect(cmds.some((args) => args[0] === "rm" && args[1] === "-f")).toBe(true);
    expect(mgr.validateGateToken(handle.gateToken, "wt-123", 2)).toMatchObject({ ok: false, status: 401 });

    let stuckClock = 0;
    const stuckMgr = new WorkspaceContainerManager({
      runtime: "docker",
      now: () => stuckClock,
      sleep: async (ms) => { stuckClock += ms; },
      runner: async (_cmd, args) => {
        if (args[0] === "inspect" && args[1] === "--format") return { stdout: "true\n" };
        return { stdout: "" };
      },
    });
    expect(await stuckMgr.stopAndConfirm("wt-123", 2, { timeoutMs: 250, pollMs: 100 })).toEqual({
      stopped: false,
      reason: "outgoing-container-stop-timeout",
    });
  });

  it("revokes all containers and tokens for an owner and reconciles containers on restart", async () => {
    const removed: string[] = [];
    const mgr = new WorkspaceContainerManager({
      runtime: "docker",
      runner: async (_cmd, args) => {
        if (args[0] === "run") return { stdout: "cid" };
        if (args[0] === "inspect" && args[1] !== "--format") return { stdout: JSON.stringify([cleanInspect()]) };
        if (args[0] === "inspect" && args[1] === "--format") return { stdout: "false\n" };
        if (args[0] === "rm") removed.push(args[2]!);
        if (args[0] === "ps" && args.includes(`label=com.nightshift.owner=ada@example.test`)) {
          return { stdout: `${workspaceContainerName("wt-123", 2)}\n` };
        }
        if (args[0] === "ps") {
          return { stdout: "nightshift-ws-orphan\twt-gone\t1\trunning\nnightshift-ws-live\twt-123\t2\trunning\n" };
        }
        return { stdout: "" };
      },
    });

    const handle = await mgr.start({ ...baseSpec(), ownerId: "ada@example.test" });
    const revoked = await mgr.revokeOwner("ada@example.test");
    expect(revoked).toEqual({
      containers: [workspaceContainerName("wt-123", 2)],
      tokensRevoked: 1,
      failed: [],
    });
    expect(mgr.validateGateToken(handle.gateToken, "wt-123", 2)).toMatchObject({ ok: false, status: 401 });

    const reconciled = await mgr.reconcileOnRestart(new Map([["wt-123", 2]]));
    expect(reconciled).toEqual({
      removed: ["nightshift-ws-orphan"],
      fenced: ["wt-123"],
      failed: [],
    });
    expect(removed).toContain("nightshift-ws-orphan");
    expect(removed).toContain("nightshift-ws-live");
  });
});
