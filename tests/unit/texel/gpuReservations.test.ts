import { expect, test } from "bun:test";
import {
  Code,
  ConnectError,
  createClient,
  createRouterTransport,
} from "@connectrpc/connect";
import {
  GpuReservations,
  type GpuWait,
} from "../../../src/texel/GpuReservations";
import { ReservationService } from "../../../src/texel/gen/texel/v1/reservation_pb";
import { type Gate, gate } from "../../support/gate";

const NEVER = new AbortController().signal;
const ignoreWait = () => {};

/** A Texel that grants everything, after the gate opens if there is one. */
function fakeTexel(turn?: Gate) {
  const asked: string[] = [];
  const released: string[] = [];
  const hungUp = Promise.withResolvers<void>();
  const allReleased = Promise.withResolvers<void>();
  const state = { down: false };
  const transport = createRouterTransport(({ service }) => {
    service(ReservationService, {
      async *acquire({ workload }, { signal }) {
        if (state.down) throw new ConnectError("down", Code.Unavailable);
        asked.push(
          workload?.kind.case === "ollama" ? workload.kind.value.model : "",
        );
        const id = `r${asked.length}`;
        if (turn) {
          yield {
            event: {
              case: "queued",
              value: { position: 1, blockedBy: [{ client: "frame" }] },
            },
          } as const;
          try {
            await turn.wait(signal);
          } catch (error) {
            hungUp.resolve();
            throw error;
          }
        }
        yield { event: { case: "granted", value: { reservation: { id } } } };
      },
      release({ reservationId }) {
        released.push(reservationId);
        allReleased.resolve();
        return {};
      },
    });
  });
  return {
    reservations: new GpuReservations(
      createClient(ReservationService, transport),
    ),
    asked,
    released,
    hungUp: hungUp.promise,
    firstRelease: allReleased.promise,
    state,
  };
}

test("a chat keeps one reservation across model calls and subagents until the last one ends", async () => {
  const texel = fakeTexel();
  const parent = texel.reservations.hold("chat");
  const subagent = texel.reservations.hold("chat");
  await parent.use("qwen", 8192, NEVER, ignoreWait);
  await parent.use("qwen", 8192, NEVER, ignoreWait);
  await subagent.use("qwen", 8192, NEVER, ignoreWait);
  expect(texel.asked).toEqual(["qwen"]);

  parent.release();
  parent.release();
  expect(texel.released).toEqual([]);
  subagent.release();
  await texel.firstRelease;
  expect(texel.released).toEqual(["r1"]);
});

test("other chats and other models reserve separately", async () => {
  const texel = fakeTexel();
  const first = texel.reservations.hold("one");
  await first.use("qwen", 8192, NEVER, ignoreWait);
  await texel.reservations.hold("two").use("qwen", 8192, NEVER, ignoreWait);
  await first.use("gemma", 8192, NEVER, ignoreWait);
  await texel.firstRelease;
  expect(texel.asked).toEqual(["qwen", "qwen", "gemma"]);
  expect(texel.released).toEqual(["r1"]);
});

test("waits for its turn and says who is in the way", async () => {
  const turn = gate();
  const texel = fakeTexel(turn);
  const waits: GpuWait[] = [];
  const ready = texel.reservations
    .hold("chat")
    .use("qwen", 8192, NEVER, (wait) => waits.push(wait));
  await turn.reached;
  turn.open();
  await ready;
  expect(waits).toEqual([{ position: 1, blockedBy: ["frame"] }]);
});

test("stopping a waiting chat leaves the queue", async () => {
  const turn = gate();
  const texel = fakeTexel(turn);
  const stop = new AbortController();
  const hold = texel.reservations.hold("chat");
  const ready = hold.use("qwen", 8192, stop.signal, ignoreWait);
  await turn.reached;
  stop.abort();
  await ready;
  hold.release();
  await texel.hungUp;
  expect(texel.released).toEqual([]);
});

test("runs without a reservation while Texel is down and asks again afterwards", async () => {
  const texel = fakeTexel();
  const hold = texel.reservations.hold("chat");
  texel.state.down = true;
  await hold.use("qwen", 8192, NEVER, ignoreWait);
  expect(texel.asked).toEqual([]);

  texel.state.down = false;
  await hold.use("qwen", 8192, NEVER, ignoreWait);
  expect(texel.asked).toEqual(["qwen"]);
  hold.release();
  await texel.firstRelease;
});
