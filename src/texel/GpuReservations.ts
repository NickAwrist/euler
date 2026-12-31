import { type Client, Code, ConnectError } from "@connectrpc/connect";
import { logEvent } from "../observability/logger";
import type { Queued, ReservationService } from "./gen/texel/v1/reservation_pb";

export type TexelClient = Client<typeof ReservationService>;

export type GpuWait = { position: number; blockedBy: string[] };

type Listener = (wait: GpuWait) => void;

const DEFAULT_RENEW_MS = 10_000;

/**
 * One request to Texel and the reservation it became. Texel only coordinates,
 * so when it cannot be reached the model runs without a reservation.
 */
class Reservation {
  readonly #abort = new AbortController();
  readonly #listeners = new Set<Listener>();
  readonly settled: Promise<void>;
  /** Never granted, or gone since. The next model call asks again. */
  lost = false;
  #id: string | undefined;
  #renewal: ReturnType<typeof setInterval> | undefined;
  #wait: GpuWait | undefined;

  constructor(
    private readonly client: TexelClient,
    model: string,
    contextTokens: number,
  ) {
    this.settled = this.#acquire(model, contextTokens);
  }

  /** Reports the current place in the queue and every later one. */
  listen(listener: Listener): () => void {
    this.#listeners.add(listener);
    if (this.#wait) listener(this.#wait);
    return () => this.#listeners.delete(listener);
  }

  async #acquire(model: string, contextTokens: number): Promise<void> {
    try {
      const events = this.client.acquire(
        {
          client: "euler",
          workload: {
            kind: { case: "ollama", value: { model, contextTokens } },
          },
        },
        { signal: this.#abort.signal },
      );
      for await (const { event } of events) {
        if (event.case === "queued") this.#queued(event.value);
        if (event.case !== "granted") continue;
        const id = event.value.reservation?.id;
        if (!id) throw new Error("Texel granted no reservation");
        this.#wait = undefined;
        this.#id = id;
        const seconds = Number(event.value.renewInterval?.seconds ?? 0);
        this.#renewal = setInterval(
          () => void this.#renew(id),
          seconds * 1000 || DEFAULT_RENEW_MS,
        );
        return;
      }
      throw new Error("Texel ended the request without an answer");
    } catch (error) {
      this.lost = true;
      if (!this.#abort.signal.aborted)
        logEvent("warn", "gpu.reservation_failed", { model }, error);
    }
  }

  #queued({ position, blockedBy }: Queued): void {
    this.#wait = { position, blockedBy: blockedBy.map((r) => r.client) };
    for (const listener of this.#listeners) listener(this.#wait);
  }

  async #renew(id: string): Promise<void> {
    try {
      await this.client.renew({ reservationId: id });
    } catch (error) {
      logEvent("warn", "gpu.renewal_failed", {}, error);
      // Texel restarted, or this process stalled past the expiry.
      if (ConnectError.from(error).code === Code.NotFound) this.#forget();
    }
  }

  #forget(): void {
    clearInterval(this.#renewal);
    this.#id = undefined;
    this.lost = true;
  }

  release(): void {
    const id = this.#id;
    this.#forget();
    this.#abort.abort();
    if (!id) return;
    this.client.release({ reservationId: id }).catch((error: unknown) => {
      // It expires by itself.
      logEvent("warn", "gpu.release_failed", {}, error);
    });
  }
}

type Shared = { reservation: Reservation; holders: number };

/**
 * The GPU reservations of every chat. A chat's agents share one per model: a
 * subagent that queued separately could wait behind a job that is itself
 * waiting for the parent.
 */
export class GpuReservations {
  readonly #shared = new Map<string, Shared>();

  constructor(private readonly client: TexelClient) {}

  hold(sessionId: string): GpuHold {
    let key: string | undefined;
    const release = () => {
      if (key === undefined) return;
      const shared = this.#shared.get(key);
      if (shared && --shared.holders === 0) {
        this.#shared.delete(key);
        shared.reservation.release();
      }
      key = undefined;
    };
    return {
      release,
      use: async (model, contextTokens, signal, onWait) => {
        const wanted = `${sessionId}\n${model}`;
        const ask = () => new Reservation(this.client, model, contextTokens);
        let shared = this.#shared.get(wanted);
        if (!shared) {
          shared = { reservation: ask(), holders: 0 };
          this.#shared.set(wanted, shared);
        }
        if (key !== wanted) {
          release();
          shared.holders++;
          key = wanted;
        }
        if (shared.reservation.lost) shared.reservation = ask();
        await settledOrAborted(shared.reservation, signal, onWait);
      },
    };
  }
}

export interface GpuHold {
  /**
   * Waits until this chat may run the model, or `signal` aborts. Keeps the
   * reservation until `release`, or until another model is used.
   */
  use(
    model: string,
    contextTokens: number,
    signal: AbortSignal,
    onWait: Listener,
  ): Promise<void>;
  release(): void;
}

async function settledOrAborted(
  reservation: Reservation,
  signal: AbortSignal,
  onWait: Listener,
): Promise<void> {
  if (signal.aborted) return;
  const aborted = Promise.withResolvers<void>();
  const onAbort = () => aborted.resolve();
  signal.addEventListener("abort", onAbort, { once: true });
  const stop = reservation.listen(onWait);
  try {
    await Promise.race([reservation.settled, aborted.promise]);
  } finally {
    stop();
    signal.removeEventListener("abort", onAbort);
  }
}
