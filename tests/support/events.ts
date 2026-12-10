import type { Event } from "../../src/gen/euler/v1/events_pb";
import type { Api } from "./rpc";

type EventWaiter = {
  match: (event: Event) => boolean;
  resolve: (event: Event) => void;
  reject: (error: Error) => void;
};

const activeWatchers = new Set<() => void>();

export interface EventWatcher {
  readonly seen: readonly Event[];
  next(match: (event: Event) => boolean): Promise<Event>;
  stop(): void;
}

/**
 * Subscribes to `EventService/Subscribe`, waits for the initial `resync` frame
 * so live events are guaranteed not to race subscription startup, and auto-aborts
 * in `afterEach`.
 */
export async function watchEvents(api: Api): Promise<EventWatcher> {
  const controller = new AbortController();
  const seen: Event[] = [];
  const queue: Event[] = [];
  const waiters: EventWaiter[] = [];
  let closed = false;

  const stop = () => {
    if (closed) return;
    closed = true;
    activeWatchers.delete(stop);
    controller.abort();
    while (waiters.length > 0) {
      waiters.shift()?.reject(new Error("EventWatcher stopped before match"));
    }
  };

  activeWatchers.add(stop);

  const iterator = api.events
    .subscribe({ afterSequence: 0n }, { signal: controller.signal })
    [Symbol.asyncIterator]();

  // Wait for the initial resync frame before returning to the caller.
  const first = await iterator.next();
  if (first.done || !first.value?.event) {
    stop();
    throw new Error("Event stream ended before initial resync");
  }
  seen.push(first.value.event);

  void (async () => {
    try {
      while (!closed) {
        const result = await iterator.next();
        if (result.done || !result.value?.event) break;
        const event = result.value.event;
        seen.push(event);
        const matchIdx = waiters.findIndex((waiter) => waiter.match(event));
        if (matchIdx !== -1) {
          const [waiter] = waiters.splice(matchIdx, 1);
          waiter?.resolve(event);
        } else {
          queue.push(event);
        }
      }
    } catch {
      // Expected on abort during stop().
    } finally {
      if (!closed) stop();
    }
  })();

  return {
    seen,
    stop,
    next(match: (event: Event) => boolean): Promise<Event> {
      const queuedIdx = queue.findIndex(match);
      if (queuedIdx !== -1) {
        const [event] = queue.splice(queuedIdx, 1);
        return Promise.resolve(event!);
      }
      if (closed) {
        return Promise.reject(new Error("EventWatcher already stopped"));
      }
      return new Promise<Event>((resolve, reject) => {
        waiters.push({ match, resolve, reject });
      });
    },
  };
}

export function abortEventWatchers(): void {
  for (const stop of [...activeWatchers]) stop();
}
