import {
  AgentRuntime,
  agentRuntime,
} from "../../src/agents/runtime/AgentRuntime";
import { getDb } from "../../src/db/connection";

const registeredRuntimes = new Set<AgentRuntime>();

/** Creates an isolated `AgentRuntime` registered for automatic `afterEach` draining. */
export function createRuntime(options?: { maxRunning?: number }): AgentRuntime {
  const runtime =
    options?.maxRunning !== undefined
      ? new AgentRuntime(options.maxRunning)
      : new AgentRuntime();
  registeredRuntimes.add(runtime);
  return runtime;
}

/** Cancels and drains every active session across the global and local runtimes. */
export async function drainRuntimes(): Promise<void> {
  const runtimes = [...registeredRuntimes, agentRuntime];
  registeredRuntimes.clear();

  let sessions: Array<{ id: string; owner_uuid: string }> = [];
  try {
    sessions = getDb()
      .query<{ id: string; owner_uuid: string }, []>(
        "SELECT id, owner_uuid FROM sessions",
      )
      .all();
  } catch {
    sessions = [];
  }

  for (const runtime of runtimes) {
    for (const row of sessions) {
      await runtime.deleteSession(row.owner_uuid, row.id);
    }
    for (const row of sessions) {
      if (runtime.busy(row.owner_uuid, row.id)) {
        throw new Error(
          `Runtime remained busy after afterEach drain for session ${row.id}`,
        );
      }
    }
  }
}
