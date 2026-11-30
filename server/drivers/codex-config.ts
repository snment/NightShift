import { decodeRoutedCodexConfig, type CodexEndpointConfig } from "./codex-endpoint-config.ts";

export interface CodexConfig {
  cli: string;
  fullAuto: boolean;
  authMode?: "chatgpt-plan";
  /** Opt in to a separate native Codex login and settings under DATA_DIR. No personal settings are imported. */
  nativeHome?: "app-owned";
  managed?: CodexEndpointConfig;
  endpoint?: CodexEndpointConfig;
}

export function decodeConfig(raw: unknown): CodexConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (o.nativeHome !== undefined && o.nativeHome !== "app-owned") throw new Error("Unknown native Codex home mode.");
  if (o.nativeHome && (o.authMode || o.endpoint || o.managed)) throw new Error("An app-owned native Codex home cannot be combined with a billing route.");
  if (o.authMode !== undefined && o.authMode !== "chatgpt-plan") throw new Error("Unknown Codex sign-in mode.");
  if (o.authMode && o.managed) throw new Error("ChatGPT plan and Company billing cannot be combined.");
  if (o.endpoint && (o.authMode || o.managed)) throw new Error("Direct API, ChatGPT plan and Company billing cannot be combined.");
  return {
    cli: typeof o.cli === "string" ? o.cli : "codex",
    fullAuto: o.fullAuto === true,
    ...(o.nativeHome === "app-owned" ? { nativeHome: "app-owned" as const } : {}),
    ...(o.authMode === "chatgpt-plan" ? { authMode: "chatgpt-plan" as const } : {}),
    ...(o.endpoint ? { endpoint: decodeRoutedCodexConfig(o.endpoint as object, "Direct API") } : {}),
    ...(o.managed && typeof o.managed === "object" ? { managed: decodeRoutedCodexConfig(o.managed) } : {}),
  };
}
