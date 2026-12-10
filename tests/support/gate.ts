/** A synchronization barrier where a fake pauses until the test opens or fails it. */
export interface Gate<T = void> {
  /** Resolves when the fake enters the gate (work is now in flight). */
  readonly reached: Promise<void>;
  /** Called by fakes to pause at the gate; rejects immediately if `signal` aborts. */
  wait(signal?: AbortSignal | null): Promise<T>;
  open(value: T): void;
  fail(error: Error): void;
  readonly isReached: boolean;
  readonly isSettled: boolean;
}

export function gate<T = void>(): Gate<T> {
  const reachedDeferred = Promise.withResolvers<void>();
  const doneDeferred = Promise.withResolvers<T>();
  // Avoid unhandled rejections if fail() is called before wait().
  doneDeferred.promise.catch(() => {});

  let reached = false;
  let settled = false;

  return {
    reached: reachedDeferred.promise,
    get isReached() {
      return reached;
    },
    get isSettled() {
      return settled;
    },
    wait(signal?: AbortSignal | null): Promise<T> {
      if (!reached) {
        reached = true;
        reachedDeferred.resolve();
      }
      if (!signal) return doneDeferred.promise;
      if (signal.aborted) {
        return Promise.reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException("Aborted", "AbortError"),
        );
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException("Aborted", "AbortError"),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        doneDeferred.promise.then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    },
    open(value: T) {
      if (settled) return;
      settled = true;
      doneDeferred.resolve(value);
    },
    fail(error: Error) {
      if (settled) return;
      settled = true;
      doneDeferred.reject(error);
    },
  };
}
