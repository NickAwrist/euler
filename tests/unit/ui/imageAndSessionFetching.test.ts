import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  fetchAttachmentImage,
  releaseAttachmentImage,
  retainAttachmentImage,
} from "../../../ui/persist/attachments";
import { fetchSession } from "../../../ui/persist/sessions";
import { net } from "../../support/net";
import { unique } from "../../support/users";

const image = () =>
  Response.json({ mimeType: "image/png", data: btoa("image") });

const storageDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
);

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => "00000000-0000-4000-8000-000000000001" },
  });
});

afterEach(() => {
  if (storageDescriptor) {
    Object.defineProperty(globalThis, "localStorage", storageDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("image queue holds slots through body consumption, skips aborted work, and stays FIFO", async () => {
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const requests: string[] = [];
  net.on(
    (url) => url.pathname.endsWith("/GetAttachmentData"),
    (req) => {
      requests.push(req.json<{ id: string }>().id);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            bodies.push(controller);
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  );
  const finish = (index: number) => {
    bodies[index]!.enqueue(
      new TextEncoder().encode(
        JSON.stringify({ mimeType: "image/png", data: btoa("image") }),
      ),
    );
    bodies[index]!.close();
  };

  const firstId = unique("queue-first");
  const secondId = unique("queue-second");
  const cancelledId = unique("queue-cancelled");
  const thirdId = unique("queue-third");
  const fourthId = unique("queue-fourth");
  const first = fetchAttachmentImage(firstId);
  const second = fetchAttachmentImage(secondId);
  const controller = new AbortController();
  const cancelled = Promise.resolve(
    fetchAttachmentImage(cancelledId, controller.signal),
  ).catch((error: unknown) => error);
  const third = fetchAttachmentImage(thirdId);
  const fourth = fetchAttachmentImage(fourthId);
  await Promise.resolve();
  expect(requests).toHaveLength(2);
  controller.abort();
  expect(await cancelled).toBeInstanceOf(DOMException);
  finish(0);
  await first;
  expect(requests).toEqual([firstId, secondId, thirdId]);
  finish(1);
  await second;
  expect(requests[3]).toBe(fourthId);
  finish(2);
  finish(3);
  await Promise.all([third, fourth]);
});

test("active abort reaches fetch and frees its slot; failures can be retried", async () => {
  net.on(
    (url) => url.pathname.endsWith("/GetAttachmentData"),
    (req) =>
      new Promise((_resolve, reject) => {
        req.signal?.addEventListener(
          "abort",
          () => reject(req.signal?.reason),
          {
            once: true,
          },
        );
      }),
  );
  const controller = new AbortController();
  const request = Promise.resolve(
    fetchAttachmentImage(unique("abort-active"), controller.signal),
  );
  const result = request.catch((error: unknown) => error);
  controller.abort();
  expect(await result).toBeDefined();

  const retryId = unique("retry");
  net.on(
    (url) => url.pathname.endsWith("/GetAttachmentData"),
    () =>
      Response.json({ code: "internal", message: "failed" }, { status: 500 }),
  );
  await expect(
    Promise.resolve(fetchAttachmentImage(retryId)),
  ).rejects.toBeInstanceOf(Error);

  net.on(
    (url) => url.pathname.endsWith("/GetAttachmentData"),
    () => image(),
  );
  expect(await fetchAttachmentImage(retryId)).toStartWith("blob:");
});

test("image cache returns synchronously, evicts LRU entries, and keeps mounted URLs alive", async () => {
  let fetchCount = 0;
  net.on(
    (url) => url.pathname.endsWith("/GetAttachmentData"),
    () => {
      fetchCount += 1;
      return image();
    },
  );
  const revoke = spyOn(URL, "revokeObjectURL");
  const prefix = unique("cache");
  try {
    const pinnedId = `${prefix}-pinned`;
    const url = await fetchAttachmentImage(pinnedId);
    retainAttachmentImage(url);
    expect(fetchAttachmentImage(pinnedId)).toBe(url);
    expect(fetchCount).toBe(1);
    for (let i = 0; i < 60; i++) await fetchAttachmentImage(`${prefix}-${i}`);
    expect(revoke.mock.calls.some(([value]) => value === url)).toBe(false);
    releaseAttachmentImage(url);
    expect(revoke).toHaveBeenCalledWith(url);
    const calls = fetchCount;
    expect(typeof fetchAttachmentImage(`${prefix}-0`)).toBe("string");
    await fetchAttachmentImage(`${prefix}-extra`);
    expect(typeof fetchAttachmentImage(`${prefix}-0`)).toBe("string");
    await fetchAttachmentImage(`${prefix}-1`);
    expect(fetchCount).toBe(calls + 2);
  } finally {
    revoke.mockRestore();
  }
});

test("session requests share a pending promise and refetch after settling", async () => {
  const sessionId = unique("shared");
  let fetchCount = 0;
  const pending = Promise.withResolvers<Response>();
  net.on(
    (url) => url.pathname.endsWith("/GetSession"),
    () => {
      fetchCount += 1;
      return pending.promise;
    },
  );
  const first = fetchSession(sessionId);
  const second = fetchSession(sessionId);
  expect(second).toBe(first);
  expect(fetchCount).toBe(1);
  pending.resolve(
    Response.json({
      session: {
        id: sessionId,
        history: [{ role: "ROLE_USER", content: "full history" }],
      },
    }),
  );
  expect((await first)?.history).toHaveLength(1);
  await second;

  net.on(
    (url) => url.pathname.endsWith("/GetSession"),
    () => {
      fetchCount += 1;
      return Response.json(
        { code: "not_found", message: "Session not found" },
        { status: 404 },
      );
    },
  );
  expect(await fetchSession(sessionId)).toBeNull();
  expect(fetchCount).toBe(2);

  net.on(
    (url) => url.pathname.endsWith("/GetSession"),
    () => Promise.reject(new Error("offline")),
  );
  await expect(fetchSession(sessionId)).rejects.toThrow();

  net.on(
    (url) => url.pathname.endsWith("/GetSession"),
    () => Response.json({ session: { id: sessionId } }),
  );
  expect((await fetchSession(sessionId))?.id).toBe(sessionId);
});

test("stream completion requests fresh history without losing deduplication when the old snapshot settles", async () => {
  const sessionId = unique("stream-race");
  const older = Promise.withResolvers<Response>();
  const newer = Promise.withResolvers<Response>();
  let callIndex = 0;
  net.on(
    (url) => url.pathname.endsWith("/GetSession"),
    () => {
      callIndex += 1;
      return callIndex === 1 ? older.promise : newer.promise;
    },
  );
  const snapshot = fetchSession(sessionId);
  const completion = fetchSession(sessionId, { fresh: true });
  expect(completion).not.toBe(snapshot);
  older.resolve(Response.json({ session: { id: sessionId, history: [] } }));
  await snapshot;
  expect(fetchSession(sessionId)).toBe(completion);
  newer.resolve(
    Response.json({
      session: {
        id: sessionId,
        history: [{ role: "ROLE_ASSISTANT", content: "new" }],
      },
    }),
  );
  expect((await completion)?.history).toHaveLength(1);
});
