import { eventHub } from "../../src/events/eventHub";

type PendingWait = {
  description: string;
  cancel: () => void;
};

const pendingWaits = new Set<PendingWait>();

/**
 * Checks `predicate` once synchronously, then rechecks on every `eventHub` event.
 * Has no internal wall-clock deadline; Bun's test timeout is the only deadline.
 * Use ONLY for EventHub-driven runtime state; for fake boundaries use `gate.reached`,
 * `model.nextRequest()`, `sandbox.nextRun()`, or `watchEvents()`.
 */
export function until<T>(
  description: string,
  predicate: () => T | false | null | undefined,
): Promise<T> {
  const initial = predicate();
  if (initial) return Promise.resolve(initial);

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      pendingWaits.delete(entry);
    };

    const entry: PendingWait = {
      description,
      cancel: () => {
        cleanup();
        reject(new Error(`until() still pending at teardown: ${description}`));
      },
    };

    const check = () => {
      if (settled) return;
      try {
        const result = predicate();
        if (result) {
          cleanup();
          resolve(result);
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    };

    pendingWaits.add(entry);
    const unsubscribe = eventHub.observe(() => {
      // Recheck after the triggering publisher finishes updating state.
      queueMicrotask(check);
    });
    // Also recheck on next microtask in case state flipped between sync check and observe.
    queueMicrotask(check);
  });
}

export function assertNoPendingUntil(): void {
  if (pendingWaits.size === 0) return;
  const descriptions = [...pendingWaits].map((entry) => entry.description);
  for (const entry of [...pendingWaits]) entry.cancel();
  throw new Error(
    `Pending until() waiters left unresolved at test end: ${descriptions.join("; ")}`,
  );
}
