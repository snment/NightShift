import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CodexDriver } from "./codex.ts";
import { DATA_DIR } from "../config.ts";
import { recordEvents } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { engineHomes } from "../engine-homes/engine-homes.ts";
import { nativeCodexHome, ownedNativeCodexEnv } from "./codex-owned-home.ts";
import { writeStartupModelCache } from "../startup-model-catalog.ts";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, symlinkSync: vi.fn(() => { throw Object.assign(new Error("fixture denies links"), { code: "EPERM" }); }) };
});

const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) await removeTempDir(root); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "nightshift-owned-codex-")); roots.push(root);
  const person = join(root, "person"); mkdirSync(person);
  for (const name of ["auth.json", "config.toml", "history.jsonl"]) writeFileSync(join(person, name), `personal synthetic ${name}`);
  const calls = join(root, "calls.jsonl");
  const cli = join(root, "codex.mjs");
  const fake = new URL("../testing/fake-codex-app-server.ts", import.meta.url).href;
  writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
appendFileSync(process.env.OWNED_CALLS, JSON.stringify({args, home, sqlite: process.env.CODEX_SQLITE_HOME, api: process.env.OPENAI_API_KEY}) + '\\n');
if (args.join(' ') === '--version') console.log('codex-cli 0.167.2');
else if (args.join(' ') === 'login status') {
 console.error(existsSync(join(home, 'auth.json')) ? 'Logged in using ChatGPT' : 'Not logged in');
 process.exitCode = existsSync(join(home, 'auth.json')) ? 0 : 1;
} else if (args.join(' ') === 'login --device-auth') {
 console.error('https://auth.openai.com/codex/device\\nTEST-12345\\n');
 setTimeout(() => { writeFileSync(join(home, 'auth.json'), '{}'); console.error('Successfully logged in'); }, 80);
} else if (args.join(' ') === 'logout') {
 unlinkSync(join(home, 'auth.json')); console.error('Successfully logged out');
} else if (args[0] === 'exec') {
 console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: 'Synthetic background answer'}}));
 console.log(JSON.stringify({type: 'turn.completed'}));
 process.stdin.resume();
} else if (args[0] === 'app-server') await import(${JSON.stringify(fake)});
else process.exitCode = 2;
`, { mode: 0o700 });
  const instanceId = `owned-${root.split(/[\\/]/).at(-1)}`;
  const environment = { CODEX_HOME: person, CODEX_SQLITE_HOME: person, HOME: root, USERPROFILE: root, OWNED_CALLS: calls,
    OPENAI_API_KEY: "synthetic-must-not-inherit", FAKE_CODEX_MODE: "resume", FAKE_CODEX_DUMP: join(root, "dump.json"), FAKE_CODEX_DUMP_TURNS_ONLY: "1" };
  const create = () => CodexDriver.create({ instanceId, displayName: "Fixture", enabled: true, environment,
    config: CodexDriver.decodeConfig({ cli, nativeHome: "app-owned" }) });
  return { root, person, calls, create, environment, instanceId };
}

it("requires explicit native opt-in and rejects billing-route combinations", () => {
  expect(CodexDriver.decodeConfig({}).nativeHome).toBeUndefined();
  expect(CodexDriver.decodeConfig({ nativeHome: "app-owned" }).nativeHome).toBe("app-owned");
  expect(() => CodexDriver.decodeConfig({ nativeHome: "typo" })).toThrow(/home/i);
  for (const route of [{ authMode: "chatgpt-plan" }, { endpoint: {} }, { managed: {} }]) {
    expect(() => CodexDriver.decodeConfig({ ...route, nativeHome: "app-owned" })).toThrow(/native/i);
  }
});

it("owns sign-in, catalogs, identity, rotation, resume, restart and sign-out without personal mutation or file links", async () => {
  const f = fixture();
  const before = readdirSync(f.person).map(name => [name, readFileSync(join(f.person, name))] as const);
  let instance = await f.create();
  const calls = (): { args: string[]; home: string; sqlite: string; api?: string }[] => readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  try {
    expect(await instance.snapshot()).toMatchObject({ authenticated: false });
    const home = calls()[0]!.home;
    roots.push(join(home, ".."));
    expect(home.startsWith(join(DATA_DIR, "providers", "codex-native") + sep)).toBe(true);
    expect(home).not.toBe(f.person);
    expect(readdirSync(home)).toEqual(["config.toml"]);
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain('cli_auth_credentials_store = "file"');
    const started = await instance.startAuthentication!();
    await expect.poll(() => instance.getAuthentication!(started.flowId!), { timeout: 10000 }).toMatchObject({ phase: "succeeded" });
    expect(await instance.snapshot()).toMatchObject({ authenticated: true, account: { email: "ada@example.test" } });
    await instance.refreshModels!();
    expect(await instance.generateMemoryText!("Synthetic background fixture")).toBe("Synthetic background answer");
    // Synthetic atomic refresh, performed only in the new owned home.
    writeFileSync(join(home, "auth.next"), '{"synthetic_rotation":2}');
    renameSync(join(home, "auth.next"), join(home, "auth.json"));
    appendFileSync(join(home, "history.jsonl"), "owned history\n");
    const recorder = recordEvents(instance.adapter);
    try {
      const pids = new Set<number>();
      for (const [index, model] of ["gpt-5", "gpt-6.1-sol"].entries()) {
        const turn = await instance.adapter.sendTurn({ threadId: "owned", text: "Synthetic fixture", model,
          ...(index ? { resumeCursor: "codex-thread-1" } : {}) });
        expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === turn.turnId)).toMatchObject({ ok: true });
        const dump = JSON.parse(readFileSync(join(f.root, "dump.json"), "utf8"));
        pids.add(dump.pid);
        expect(dump.env.CODEX_HOME).toBe(home);
        expect(dump.calls).toContainEqual(expect.objectContaining({ method: index ? "thread/resume" : "thread/start",
          params: expect.objectContaining({ model, modelProvider: "openai" }) }));
        expect(dump.argv).not.toContain('model_provider="openai_chatgpt_plan"');
      }
      expect(pids.size).toBe(2);
      vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
      Object.assign(f.environment, { FAKE_CODEX_LAUNCH_CRASHES: "1", FAKE_CODEX_STATE: join(f.root, "retry-state") });
      const retried = await instance.adapter.sendTurn({ threadId: "retry-owned", text: "Synthetic retry fixture", model: "gpt-5" });
      expect(await recorder.until(e => e.type === "turn.completed" && e.turnId === retried.turnId)).toMatchObject({ ok: true });
      expect(recorder.events.some(e => e.type === "turn.retrying" && e.turnId === retried.turnId)).toBe(true);
    } finally { recorder.stop(); }
    await instance.dispose();
    instance = await f.create();
    expect(await instance.snapshot()).toMatchObject({ authenticated: true });
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe('{"synthetic_rotation":2}');
    await instance.signOut!();
    await instance.dispose();
    instance = await f.create();
    expect(await instance.snapshot()).toMatchObject({ authenticated: false });
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(readFileSync(join(home, "history.jsonl"), "utf8")).toBe("owned history\n");
    expect(calls().every(call => call.home === home && call.sqlite === home && call.api === undefined)).toBe(true);
    expect(calls().some(call => call.args.includes("logout"))).toBe(true);
    expect(calls().some(call => call.args[0] === "exec")).toBe(true);
    for (const [name, bytes] of before) expect(readFileSync(join(f.person, name))).toEqual(bytes);
    expect(readdirSync(f.person)).toEqual(before.map(([name]) => name));
    expect(readdirSync(home).every(name => !lstatSync(join(home, name)).isSymbolicLink())).toBe(true);
  } finally { await instance.dispose(); }
});

it("refuses a linked credential before status or logout can reach its target", async () => {
  const f = fixture(); const instance = await f.create();
  try {
    await instance.snapshot();
    const home = JSON.parse(readFileSync(f.calls, "utf8").split("\n")[0]!).home;
    roots.push(join(home, ".."));
    linkSync(join(f.person, "auth.json"), join(home, "auth.json"));
    const before = readFileSync(f.calls, "utf8");
    await expect(instance.snapshot()).rejects.toThrow(/link/i);
    await expect(instance.refreshModels!()).rejects.toThrow(/link/i);
    await expect(instance.signOut!()).rejects.toThrow(/link/i);
    expect(readFileSync(f.calls, "utf8")).toBe(before);
    expect(readFileSync(join(f.person, "auth.json"), "utf8")).toBe("personal synthetic auth.json");
  } finally { await instance.dispose(); }
});

it("does not import the personal-mode startup catalog when opting the same instance into an owned home", async () => {
  const f = fixture();
  mkdirSync(DATA_DIR, { recursive: true });
  const bots = join(DATA_DIR, "bots.json");
  writeFileSync(bots, '[{"id":"synthetic"}]');
  writeStartupModelCache(f.instanceId, { default: "personal-provider-model", options: [{ id: "personal-provider-model", label: "Personal" }] });
  const instance = await f.create();
  try { expect(instance.models.options.some(option => option.id === "personal-provider-model")).toBe(false); }
  finally { await instance.dispose(); writeFileSync(bots, "[]"); }
});

it("refuses the local native-home option on Team Cloud before preparing a home", async () => {
  const f = fixture();
  engineHomes.start({ dataDir: join(f.root, "team"), audienceOf: () => "team", threads: () => [] });
  try { await expect(f.create()).rejects.toThrow(/Team Cloud/); }
  finally { engineHomes.stop(); }
  expect(existsSync(f.calls)).toBe(false);
});

it("keeps instance homes stable, separate and preserves their own settings", () => {
  const f = fixture(); const data = join(f.root, "data");
  const first = { CODEX_HOME: f.person, CODEX_SQLITE_HOME: f.person };
  ownedNativeCodexEnv(first, "first", data);
  const second = { CODEX_HOME: f.person, CODEX_SQLITE_HOME: f.person };
  ownedNativeCodexEnv(second, "second", data);
  expect(first.CODEX_HOME).not.toBe(second.CODEX_HOME);
  expect(first.CODEX_HOME).toBe(nativeCodexHome("first", data));
  const config = join(first.CODEX_HOME, "config.toml");
  writeFileSync(config, 'cli_auth_credentials_store = "file"\nmodel = "gpt-5"\n');
  ownedNativeCodexEnv(first, "first", data);
  expect(readFileSync(config, "utf8")).toContain('model = "gpt-5"');
  expect(() => nativeCodexHome("first", "relative")).toThrow(/absolute/);
});

it("refuses a whole-home junction without modifying its personal target", async () => {
  const f = fixture(); const data = join(f.root, "data");
  const home = nativeCodexHome("junction", data);
  mkdirSync(join(home, ".."), { recursive: true });
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  fs.symlinkSync(f.person, home, process.platform === "win32" ? "junction" : "dir");
  expect(() => ownedNativeCodexEnv({}, "junction", data)).toThrow(/link/);
  expect(readFileSync(join(f.person, "config.toml"), "utf8")).toBe("personal synthetic config.toml");
});
