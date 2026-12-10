import { afterEach, beforeEach, expect, test } from "bun:test";
import { sessionClient } from "../../../ui/lib/rpc";
import {
  USER_ID_HEADER,
  USER_ID_STORAGE_KEY,
  createBrowserUuid,
  getOrCreateUserId,
  normalizeUserId,
  resetFallbackUserIdForTests,
  switchUserId,
} from "../../../ui/persist/userIdentity";
import { net } from "../../support/net";

const storageDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage",
);

beforeEach(() => {
  resetFallbackUserIdForTests();
});

afterEach(() => {
  resetFallbackUserIdForTests();
  if (storageDescriptor) {
    Object.defineProperty(globalThis, "localStorage", storageDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("browser UUID falls back through getRandomValues when randomUUID is absent or throws, and without Web Crypto", () => {
  let called = false;
  const fromGetRandomValues = createBrowserUuid({
    getRandomValues(values) {
      called = true;
      values.forEach((_, index) => {
        values[index] = index;
      });
      return values;
    },
  });
  expect(called).toBeTrue();
  expect(normalizeUserId(fromGetRandomValues)).toBe(fromGetRandomValues);
  expect(fromGetRandomValues[14]).toBe("4");
  expect(["8", "9", "a", "b"]).toContain(fromGetRandomValues.charAt(19));

  const fromThrowingRandomUuid = createBrowserUuid({
    randomUUID() {
      throw new TypeError("randomUUID is unavailable");
    },
    getRandomValues(values) {
      values.fill(255);
      return values;
    },
  });
  expect(fromThrowingRandomUuid).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");

  const fromLastResort = createBrowserUuid(null, () => 0);
  expect(fromLastResort).toBe("00000000-0000-4000-8000-000000000000");
  expect(normalizeUserId(fromLastResort)).toBe(fromLastResort);
});

test("getOrCreateUserId returns the same in-memory ID across repeated calls when localStorage getItem and setItem throw", () => {
  let getCalls = 0;
  let setCalls = 0;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem() {
        getCalls += 1;
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
      setItem() {
        setCalls += 1;
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    },
  });

  const firstId = getOrCreateUserId();
  expect(firstId).toBeString();
  expect(normalizeUserId(firstId)).toBe(firstId);
  expect(getCalls).toBe(1);
  expect(setCalls).toBe(1);

  const secondId = getOrCreateUserId();
  expect(secondId).toBe(firstId);
  expect(getCalls).toBe(2);
  expect(setCalls).toBe(1);

  const thirdId = getOrCreateUserId();
  expect(thirdId).toBe(firstId);
  expect(getCalls).toBe(3);
  expect(setCalls).toBe(1);
});

test("RPC calls attach a consistent header with the fallback ID when localStorage throws", async () => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
      setItem() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    },
  });

  const capturedHeaders: Headers[] = [];
  net.on(
    (url) => url.pathname.endsWith("/ListSessions"),
    (req) => {
      capturedHeaders.push(req.headers);
      return Response.json({ sessions: [] });
    },
  );

  await sessionClient.listSessions({});
  await sessionClient.listSessions({});

  expect(capturedHeaders).toHaveLength(2);
  const id1 = capturedHeaders[0]!.get(USER_ID_HEADER);
  const id2 = capturedHeaders[1]!.get(USER_ID_HEADER);
  expect(id1).toBeTruthy();
  expect(normalizeUserId(id1)).toBe(id1);
  expect(id1).toBe(id2);
});

test("getOrCreateUserId persists a new UUID and reads an existing stored UUID when localStorage is available", () => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) {
        return store.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        store.set(key, value);
      },
      removeItem(key: string) {
        store.delete(key);
      },
    },
  });

  const id = getOrCreateUserId();
  expect(normalizeUserId(id)).toBe(id);
  expect(store.get(USER_ID_STORAGE_KEY)).toBe(id);
  expect(getOrCreateUserId()).toBe(id);

  const existingId = "01234567-89ab-4cde-8f01-23456789abcd";
  store.set(USER_ID_STORAGE_KEY, existingId);
  resetFallbackUserIdForTests();
  expect(getOrCreateUserId()).toBe(existingId);
});

test("switchUserId updates fallback user ID for valid UUIDs and rejects invalid IDs when localStorage throws", () => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
      setItem() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    },
  });

  const initialId = getOrCreateUserId();
  expect(switchUserId("not-a-valid-uuid")).toBeFalse();
  expect(getOrCreateUserId()).toBe(initialId);

  const nextId = "11111111-2222-4333-8444-555555555555";
  expect(switchUserId(nextId)).toBeTrue();
  expect(getOrCreateUserId()).toBe(nextId);
  expect(getOrCreateUserId()).not.toBe(initialId);
});

test("getOrCreateUserId retains identity if localStorage throws after initial read", () => {
  const existingId = "22222222-3333-4444-8555-666666666666";
  let throws = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) {
        if (throws) throw new DOMException("Insecure", "SecurityError");
        return key === USER_ID_STORAGE_KEY ? existingId : null;
      },
      setItem() {
        if (throws) throw new DOMException("Insecure", "SecurityError");
      },
    },
  });

  const firstId = getOrCreateUserId();
  expect(firstId).toBe(existingId);

  // Storage starts throwing
  throws = true;
  const secondId = getOrCreateUserId();
  expect(secondId).toBe(existingId);
});

test("new UUIDs start onboarding and existing UUIDs keep their completion state", async () => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  const { needsOnboarding, completeOnboarding } = await import(
    "../../../ui/persist/onboarding"
  );
  expect(needsOnboarding()).toBe(true);
  const id = getOrCreateUserId();
  completeOnboarding();
  resetFallbackUserIdForTests();
  expect(getOrCreateUserId()).toBe(id);
  expect(needsOnboarding()).toBe(false);
  values.clear();
  resetFallbackUserIdForTests();
  values.set(USER_ID_STORAGE_KEY, "12345678-1234-4234-9234-123456789abc");
  expect(needsOnboarding()).toBe(false);
});
