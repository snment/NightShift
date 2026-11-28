import type { Store } from "../store.ts";
import type { Surface } from "../surface.ts";

export type DirectTurnDispatchClaim = {
  id: string;
  botId: string;
  threadId: string;
  phase: "setup" | "dispatching";
};

export class DirectTurnSetupCancelled extends Error {}

export class ComputerWaitParked extends Error {
  readonly resource: string;
  readonly generation: string;
  constructor(message: string, resource: string, generation: string) {
    super(message);
    this.resource = resource;
    this.generation = generation;
  }
}
export function createDirectTurnSetup({ store }: { store(): Pick<Store, "taskByThread" | "patchTask"> }) {
  function clearFailedAutoPin(botId: string, threadId: string, place: Surface): boolean {
    const pinned = store().taskByThread(botId, threadId);
    if (pinned?.surface !== place || pinned.surfaceSource !== "auto") return false;
    store().patchTask(botId, threadId, { surface: undefined, surfaceSource: undefined });
    return true;
  }
  return { clearFailedAutoPin };
}
