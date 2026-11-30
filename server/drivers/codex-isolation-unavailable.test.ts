import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexDriver } from "./codex.ts";
import { DATA_DIR } from "../config.ts";
import { keepChatsOutOfCodexHistory } from "./codex-shared-home.ts";
import { recordEvents } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import * as procs from "../procs.ts";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, symlinkSync: vi.fn<typeof fs.symlinkSync>((target, path, type) => {
    if (!fs.statSync(target).isDirectory()) throw Object.assign(new Error("synthetic denied file link"), { code: "EPERM" });
    return fs.symlinkSync(target, path, type);
  }) };
});

const roots: string[] = [];
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "omb-codex-denied-"));
  roots.push(root);
  const person = join(root, "person"); mkdirSync(person);
  return { root, person, env: { CODEX_HOME: person } };
};
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await removeTempDir(root);
});

describe("unavailable personal Codex isolation", () => {
  it("runs a local provider without OpenAI credentials while keeping its history out of the external home", async () => {
    const { root, person } = fixture();
    writeFileSync(join(person, "config.toml"), 'model = "gpt-5"\n');
    writeFileSync(join(person, "history.jsonl"), "synthetic personal history\n");
    const dump = join(root, "local-dump.json");
    const cli = fileURLToPath(new URL("../testing/fake-codex-app-server.ts", import.meta.url));
    const instance = await CodexDriver.create({ instanceId: "local-without-openai-login", displayName: "Fixture", enabled: true,
      environment: { CODEX_HOME: person, CODEX_SQLITE_HOME: person, HOME: root, USERPROFILE: root,
        UNSLOTH_STUDIO_AUTH_TOKEN: "synthetic-local-token", FAKE_CODEX_DUMP: dump }, config: { cli, fullAuto: false } });
    const recorder = recordEvents(instance.adapter);
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "local", text: "Synthetic local fixture", model: "unsloth::fixture-model" });
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      const seen: { env: { CODEX_HOME: string; CODEX_SQLITE_HOME: string }; calls: { method: string; params: unknown }[] } = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.env.CODEX_HOME).not.toBe(person);
      expect(seen.env.CODEX_SQLITE_HOME).toBe(seen.env.CODEX_HOME);
      expect(seen.calls).toContainEqual(expect.objectContaining({ method: "thread/start", params: expect.objectContaining({ modelProvider: "unsloth", model: "fixture-model" }) }));
      expect(readFileSync(join(person, "history.jsonl"), "utf8")).toBe("synthetic personal history\n");
      expect(existsSync(join(person, "auth.json"))).toBe(false);
      expect(existsSync(join(person, "sessions"))).toBe(false);
    } finally { recorder.stop(); await instance.dispose(); }
  });

  it("isolates a local provider without importing the personal OpenAI login or requiring its keyring", () => {
    const { root, person, env } = fixture();
    writeFileSync(join(person, "auth.json"), "synthetic personal login");
    writeFileSync(join(person, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    expect(keepChatsOutOfCodexHistory(env, "local-provider", {
      dataDir: join(root, "data"), teamCloud: false, managedConfigs: [], login: "own",
    })).toEqual({ kind: "isolated" });
    expect(env.CODEX_HOME).not.toBe(person);
    expect(existsSync(join(env.CODEX_HOME, "auth.json"))).toBe(false);
    expect(readFileSync(join(person, "auth.json"), "utf8")).toBe("synthetic personal login");
  });

  it("fails a denied-link turn before app-server spawn or session writes and leaves personal files byte-identical", async () => {
    const { person, env } = fixture();
    const files = { "auth.json": "{}", "config.toml": 'model = "gpt-5"\n', "history.jsonl": "synthetic personal history\n" };
    for (const [name, content] of Object.entries(files)) writeFileSync(join(person, name), content);
    const before = Object.fromEntries(Object.keys(files).map(name => [name, readFileSync(join(person, name))]));
    const cli = fileURLToPath(new URL("../testing/fake-codex-app-server.ts", import.meta.url));
    const instance = await CodexDriver.create({ instanceId: "denied-home", displayName: "Fixture", enabled: true, environment: env, config: { cli, fullAuto: false } });
    const recorder = recordEvents(instance.adapter);
    const spawn = vi.spyOn(procs, "spawnCli");
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "denied", text: "Synthetic fixture" });
      const completed = await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
      expect(completed).toMatchObject({ ok: false, stopReason: "isolation_unavailable" });
      expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: expect.stringMatching(/cannot isolate Codex history.*Settings/s) }));
      expect(spawn.mock.calls.filter(([, args]) => args?.includes("app-server"))).toHaveLength(0);
      expect(recorder.events.some(event => event.type === "session.started")).toBe(false);
      expect(existsSync(join(person, "sessions"))).toBe(false);
      for (const name of Object.keys(files)) expect(readFileSync(join(person, name))).toEqual(before[name]);
    } finally { recorder.stop(); await instance.dispose(); }
  });

  it.each([
    ["keyring", 'cli_auth_credentials_store = "keyring"\n', true],
    ["auto", "cli_auth_credentials_store = 'auto'\n", true],
    ["no-login", 'model = "gpt-5"\n', false],
  ])("refuses the external %s home without changing its environment", (_, config, auth) => {
    const { root, person, env } = fixture();
    writeFileSync(join(person, "config.toml"), config);
    if (auth) writeFileSync(join(person, "auth.json"), "{}");
    expect(keepChatsOutOfCodexHistory(env, "fixture", { dataDir: join(root, "data"), teamCloud: false, managedConfigs: [] })).toMatchObject({ kind: "unavailable" });
    expect(env).toEqual({ CODEX_HOME: person });
  });

  it("refuses managed credential-store settings without changing the personal home", () => {
    const { root, person, env } = fixture(); writeFileSync(join(person, "auth.json"), "{}");
    const managed = join(root, "managed.toml"); writeFileSync(managed, 'cli_auth_credentials_store = "file"\n');
    expect(keepChatsOutOfCodexHistory(env, "fixture", { dataDir: join(root, "data"), teamCloud: false, managedConfigs: [managed] })).toMatchObject({ kind: "unavailable" });
    expect(readdirSync(person)).toEqual(["auth.json"]);
  });

  it("refuses unreadable configuration rather than assuming file-backed credentials", () => {
    const { root, person, env } = fixture(); writeFileSync(join(person, "auth.json"), "{}");
    const managed = join(root, "managed.toml"); mkdirSync(managed);
    expect(keepChatsOutOfCodexHistory(env, "fixture", { dataDir: join(root, "data"), teamCloud: false, managedConfigs: [managed] })).toEqual({ kind: "unavailable" });
    mkdirSync(join(person, "config.toml"));
    expect(keepChatsOutOfCodexHistory(env, "fixture", { dataDir: join(root, "data"), teamCloud: false, managedConfigs: [] })).toEqual({ kind: "unavailable" });
  });

  it("reports an unavailable home when its directory cannot be created or its path cannot be resolved", () => {
    const { root, person, env } = fixture(); writeFileSync(join(person, "auth.json"), "{}");
    const data = join(root, "data"); writeFileSync(data, "a file");
    expect(keepChatsOutOfCodexHistory(env, "fixture", { dataDir: data, teamCloud: false, managedConfigs: [] })).toEqual({ kind: "unavailable" });
    expect(keepChatsOutOfCodexHistory({ CODEX_HOME: "relative" }, "fixture", { dataDir: data, teamCloud: false, managedConfigs: [] })).toEqual({ kind: "unavailable" });
    expect(env).toEqual({ CODEX_HOME: person });
  });

  it("runs an app-owned native turn when file links are denied", async () => {
    mkdirSync(DATA_DIR, { recursive: true }); const home = mkdtempSync(join(DATA_DIR, "codex-owned-")); roots.push(home);
    const dump = join(home, "dump.json");
    const cli = fileURLToPath(new URL("../testing/fake-codex-app-server.ts", import.meta.url));
    const instance = await CodexDriver.create({ instanceId: "owned-home", displayName: "Fixture", enabled: true,
      environment: { CODEX_HOME: home, FAKE_CODEX_DUMP: dump }, config: { cli, fullAuto: false } });
    const recorder = recordEvents(instance.adapter);
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "owned", text: "Synthetic fixture" });
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).env.CODEX_HOME).toBe(home);
    } finally { recorder.stop(); await instance.dispose(); }
  });

  it("fails closed on a retry, retires the active turn, and allows the next app-owned turn", async () => {
    const { root, person } = fixture(); writeFileSync(join(person, "auth.json"), "{}");
    mkdirSync(DATA_DIR, { recursive: true }); const home = mkdtempSync(join(DATA_DIR, "codex-retry-")); roots.push(home);
    const environment = { CODEX_HOME: home, FAKE_CODEX_LAUNCH_CRASHES: "1", FAKE_CODEX_STATE: join(root, "state.json"), FAKE_CODEX_RETRY_SCALE: "0.001" };
    const cli = fileURLToPath(new URL("../testing/fake-codex-app-server.ts", import.meta.url));
    const instance = await CodexDriver.create({ instanceId: "retry-home", displayName: "Fixture", enabled: true, environment, config: { cli, fullAuto: false } });
    const recorder = recordEvents(instance.adapter);
    const unsubscribe = instance.adapter.onEvent(event => { if (event.type === "turn.retrying") environment.CODEX_HOME = person; });
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "retry", text: "Synthetic fixture" });
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false, stopReason: "isolation_unavailable" });
      expect(recorder.events.filter(event => event.type === "turn.started" && event.turnId === turnId)).toHaveLength(1);
      environment.CODEX_HOME = home; environment.FAKE_CODEX_LAUNCH_CRASHES = "0";
      const next = await instance.adapter.sendTurn({ threadId: "retry", text: "Synthetic next fixture" });
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === next.turnId)).toMatchObject({ ok: true });
    } finally { unsubscribe(); recorder.stop(); await instance.dispose(); }
  });

  it("keeps an app-owned home and Team Cloud routing even without a login file", () => {
    const { root, person } = fixture(); const data = join(root, "data");
    for (const [home, cloud] of [[join(data, "native"), false], [person, true]] as const) {
      const env = { CODEX_HOME: home };
      expect(keepChatsOutOfCodexHistory(env, "fixture", { dataDir: data, teamCloud: cloud, managedConfigs: [] })).toEqual({ kind: "app-owned" });
      expect(env.CODEX_HOME).toBe(home);
    }
  });
});
