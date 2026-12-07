/**
 * Keyed in-memory TTL cache with in-flight request coalescing and optional
 * stale-while-revalidate. Failed refreshes evict the cached entry so outages
 * and auth errors are never hidden behind stale data.
 */
export class KeyedTtlCache<T> {
  private readonly entries = new Map<string, { value: T; fetchedAt: number }>();
  private readonly inFlight = new Map<
    string,
    { token: symbol; promise: Promise<T> }
  >();

  constructor(
    private readonly ttlMs: number,
    private readonly staleWhileRevalidate: boolean,
  ) {}

  async get(
    key: string,
    loader: () => Promise<T>,
    options?: {
      cached?: boolean;
      now?: () => number;
      canCommit?: () => boolean;
    },
  ): Promise<T> {
    const now = options?.now ?? Date.now;
    const entry = this.entries.get(key);
    if (entry) {
      const fresh = now() - entry.fetchedAt < this.ttlMs;
      if (fresh || options?.cached) return entry.value;
      if (this.staleWhileRevalidate) {
        void this.load(key, loader, now, options?.canCommit).catch(() => {
          if (this.entries.get(key) === entry) {
            this.entries.delete(key);
          }
        });
        return entry.value;
      }
    }
    try {
      return await this.load(key, loader, now, options?.canCommit);
    } catch (error) {
      if (entry && this.entries.get(key) === entry) {
        this.entries.delete(key);
      }
      throw error;
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
    this.inFlight.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  private load(
    key: string,
    loader: () => Promise<T>,
    now: () => number,
    canCommit?: () => boolean,
  ): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing.promise;
    const token = Symbol();
    const promise = (async () => {
      try {
        const value = await Promise.resolve().then(loader);
        if (
          this.inFlight.get(key)?.token === token &&
          (canCommit?.() ?? true)
        ) {
          this.entries.set(key, { value, fetchedAt: now() });
        }
        return value;
      } finally {
        if (this.inFlight.get(key)?.token === token) {
          this.inFlight.delete(key);
        }
      }
    })();
    this.inFlight.set(key, { token, promise });
    return promise;
  }
}
