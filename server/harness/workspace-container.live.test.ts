import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import {
  defaultContainerRunner,
  defaultContainerRuntime,
  WorkspaceContainerManager,
} from "./workspace-container.ts";

function probeDockerImage(): string | null {
  if (spawnSync("docker", ["info"], { timeout: 3000, stdio: "ignore", windowsHide: true }).status !== 0) {
    return null;
  }
  for (const candidate of ["alpine:latest", "node:22-alpine", "debian:bookworm-slim"]) {
    if (spawnSync("docker", ["image", "inspect", candidate], { timeout: 3000, stdio: "ignore", windowsHide: true }).status === 0) {
      return candidate;
    }
  }
  return null;
}

const liveImage = probeDockerImage();

describe("workspace container runtime detection", () => {
  it("resolves default runtime cleanly without throwing", () => {
    expect(["docker", "podman"]).toContain(defaultContainerRuntime());
  });
});

describe.runIf(liveImage !== null)("workspace container live Docker isolation boundary (REL-20)", () => {
  let root: string;
  let dataDir: string;
  let worktreePath: string;
  let manager: WorkspaceContainerManager;
  let startedEpoch = 1;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nightshift-live-container-"));
    dataDir = join(root, "data-dir");
    worktreePath = join(root, "worktree");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(dataDir, "secret.txt"), "host-secret");
    writeFileSync(join(worktreePath, "hello.txt"), "workspace-ok");
    manager = new WorkspaceContainerManager({ runtime: "docker", runner: defaultContainerRunner() });
  });

  afterEach(async () => {
    await manager.stopAndConfirm("live-task", startedEpoch, { timeoutMs: 5000 }).catch(() => undefined);
    removeTempDir(root);
  });

  it("enforces read-only rootfs, network=none, missing DATA_DIR, and stops active writer on stopAndConfirm", async () => {
    startedEpoch = 1;
    const handle = await manager.start({
      taskId: "live-task",
      epoch: startedEpoch,
      ownerId: "bot-b",
      image: liveImage!,
      worktreePath,
      dataDir,
      hostHome: join(root, "host-home"),
      command: ["sh", "-c", "while true; do sleep 1; done"],
    });

    const runner = defaultContainerRunner();
    const wsCheck = await runner("docker", ["exec", handle.name, "cat", "/workspace/hello.txt"]);
    expect(wsCheck.stdout.trim()).toBe("workspace-ok");

    await expect(runner("docker", ["exec", handle.name, "sh", "-c", "touch /etc/pwned"])).rejects.toThrow();
    await expect(runner("docker", ["exec", handle.name, "ls", dataDir])).rejects.toThrow();
    await expect(runner("docker", ["exec", handle.name, "sh", "-c", "nc -z -w 1 127.0.0.1 8799"])).rejects.toThrow();

    const stopped = await manager.stopAndConfirm("live-task", startedEpoch, { timeoutMs: 10_000 });
    expect(stopped).toEqual({ stopped: true, removed: true, tokenRevoked: true });
  });
});
