import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DATA_DIR } from "../config.ts";
import { engineHomes } from "../engine-homes/engine-homes.ts";

/** Separate from codex-own, which can contain links to the person's login and settings. */
export function nativeCodexHome(instanceId: string, dataDir = DATA_DIR): string {
  if (!isAbsolute(dataDir)) throw new Error("Native Codex requires an absolute data directory.");
  return join(resolve(dataDir), "providers", "codex-native", createHash("sha256").update(instanceId).digest("hex"), "codex");
}

function assertUnlinked(path: string, recursive: boolean): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && stat.nlink > 1)) {
    throw new Error("The app-owned native Codex home contains a link. Remove the link before using this provider.");
  }
  if (recursive && stat.isDirectory()) for (const name of readdirSync(path)) assertUnlinked(join(path, name), true);
}

/** No personal-home reads, copies or links. Both session stores and the file-backed login belong to this instance. */
export function ownedNativeCodexEnv(env: Record<string, string | undefined>, instanceId: string, dataDir = DATA_DIR): void {
  if (engineHomes.active()) throw new Error("App-owned native Codex homes are local-only; Team Cloud owns its conversation homes.");
  const home = nativeCodexHome(instanceId, dataDir);
  const directories: string[] = [];
  for (let path = home; ; path = dirname(path)) {
    directories.unshift(path);
    if (path === dirname(path)) break;
  }
  for (const path of directories) {
    try { assertUnlinked(path, false); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (creation) { if (!(creation instanceof Error && "code" in creation && creation.code === "EEXIST")) throw creation; }
      assertUnlinked(path, false);
    }
  }
  assertUnlinked(home, true);
  try { writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "file"\n', { flag: "wx", mode: 0o600 }); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
  env.CODEX_HOME = home;
  env.CODEX_SQLITE_HOME = home;
}
