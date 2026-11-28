import { isAbsolute } from "node:path";

/** RequestPermissionProfile uses null for permission families that were not
 * requested; GrantedPermissionProfile requires those keys to be absent. */
export function grantedPermissions(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== null && value !== undefined));
}

export function additionalPermissionSummary(permissions: unknown, reason: unknown): string {
  const requested = grantedPermissions(permissions);
  const exact = JSON.stringify(requested);
  const prefix = typeof reason === "string" && reason.trim() ? `${reason.trim()} — ` : "";
  return `${prefix}Requested permissions: ${exact}`;
}

export function patchWritePaths(changes: unknown): string[] | undefined {
  if (!Array.isArray(changes) || !changes.length) return undefined;
  const paths: string[] = [];
  const entries: unknown[] = changes;
  for (const change of entries) {
    if (!change || typeof change !== "object" || !("path" in change) || typeof change.path !== "string" || !isAbsolute(change.path) || !("kind" in change)) return undefined;
    const kind = change.kind;
    if (!kind || typeof kind !== "object" || !("type" in kind) || (kind.type !== "add" && kind.type !== "update")) return undefined;
    if ("movePath" in kind && kind.movePath != null) return undefined;
    paths.push(change.path);
  }
  return paths;
}
