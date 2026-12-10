import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  NAVIGATION_EVENT,
  type NavigationGuard,
  addNavigationGuard,
  initializeNavigation,
  navigate,
  parseRoute,
  replaceNavigation,
} from "../../ui/lib/navigation";

type HistoryEntry = {
  state: Record<string, unknown> | null;
  pathname: string;
};

type FakeWindow = EventTarget & {
  location: { pathname: string };
  history: {
    readonly state: Record<string, unknown> | null;
    replaceState: (
      state: Record<string, unknown> | null,
      unused: string,
      url?: string,
    ) => void;
    pushState: (
      state: Record<string, unknown> | null,
      unused: string,
      url: string,
    ) => void;
    go: (delta: number) => void;
  };
  resetHistory: (pathname: string) => void;
};

function createFakeWindow(initialPath: string): FakeWindow {
  const target = new EventTarget();
  let entries: HistoryEntry[] = [{ state: null, pathname: initialPath }];
  let cursor = 0;

  const win = Object.assign(target, {
    location: {
      get pathname() {
        return entries[cursor]!.pathname;
      },
      set pathname(value: string) {
        entries[cursor]!.pathname = value;
      },
    },
    history: {
      get state() {
        return entries[cursor]!.state;
      },
      replaceState(
        state: Record<string, unknown> | null,
        _unused: string,
        url?: string,
      ) {
        entries[cursor] = {
          state,
          pathname: url ?? entries[cursor]!.pathname,
        };
      },
      pushState(
        state: Record<string, unknown> | null,
        _unused: string,
        url: string,
      ) {
        entries = entries.slice(0, cursor + 1);
        entries.push({ state, pathname: url });
        cursor = entries.length - 1;
      },
      go(delta: number) {
        const next = cursor + delta;
        if (next < 0 || next >= entries.length) return;
        cursor = next;
        queueMicrotask(() => {
          target.dispatchEvent(new Event("popstate"));
        });
      },
    },
    resetHistory(pathname: string) {
      entries = [{ state: null, pathname }];
      cursor = 0;
    },
  });

  return win;
}

async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

describe("route parsing", () => {
  test("customization routes select a section and default to personalization", () => {
    for (const tab of ["personalization", "skills", "tools"] as const) {
      expect(parseRoute(`/customization/${tab}`)).toEqual({
        view: "customization",
        tab,
      });
    }
    for (const path of ["/customization", "/customization/unknown"]) {
      expect(parseRoute(path)).toEqual({
        view: "customization",
        tab: "personalization",
      });
    }
    expect(parseRoute("/customization-other")).toEqual({
      view: "run",
      sessionId: null,
    });
  });

  test("settings, usage, and run routes parse known tabs and decode session IDs", () => {
    expect(parseRoute("/settings/appearance")).toEqual({
      view: "settings",
      tab: "appearance",
    });
    expect(parseRoute("/settings/unknown")).toEqual({
      view: "settings",
      tab: "general",
    });
    expect(parseRoute("/usage")).toEqual({ view: "usage" });
    expect(parseRoute("/run/chat%201")).toEqual({
      view: "run",
      sessionId: "chat 1",
    });
    expect(parseRoute("/run/%E0%A4%A")).toEqual({
      view: "run",
      sessionId: null,
    });
  });
});

const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
// ui/lib/navigation.ts binds its popstate listener once per process, so reuse
// the same EventTarget across --rerun-each reloads of this test file.
const NAV_WINDOW_KEY = Symbol.for("euler.test.navigationWindow");
const sharedGlobals = globalThis as Record<PropertyKey, unknown>;
const fakeWindow =
  (sharedGlobals[NAV_WINDOW_KEY] as FakeWindow | undefined) ??
  createFakeWindow("/run/a");
sharedGlobals[NAV_WINDOW_KEY] = fakeWindow;

describe("navigation guard composition", () => {
  const cleanups: Array<() => void> = [];
  let events: Array<{ historyTraversal: boolean; previousPath: string }> = [];

  const onNavigate = (event: Event) => {
    const detail = (
      event as CustomEvent<{ historyTraversal: boolean; previousPath: string }>
    ).detail;
    events.push(detail);
  };

  function registerGuard(guard: NavigationGuard): () => void {
    const remove = addNavigationGuard(guard);
    cleanups.push(remove);
    return remove;
  }

  beforeAll(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: fakeWindow,
    });
    initializeNavigation();
  });

  beforeEach(() => {
    events = [];
    fakeWindow.resetHistory("/run/a");
    replaceNavigation("/run/a");
    fakeWindow.addEventListener(NAVIGATION_EVENT, onNavigate);
  });

  afterEach(() => {
    fakeWindow.removeEventListener(NAVIGATION_EVENT, onNavigate);
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  afterAll(() => {
    if (windowDescriptor) {
      Object.defineProperty(globalThis, "window", windowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("runs guards in order, short-circuits on rejection, and manages beforeunload", async () => {
    const calls: string[] = [];
    const removeFirst = registerGuard(async (path, historyTraversal) => {
      calls.push(`first:${path}:${historyTraversal}`);
      return false;
    });
    const removeSecond = registerGuard(async (path, historyTraversal) => {
      calls.push(`second:${path}:${historyTraversal}`);
      return true;
    });

    const blockedUnload = new Event("beforeunload", { cancelable: true });
    fakeWindow.dispatchEvent(blockedUnload);
    expect(blockedUnload.defaultPrevented).toBe(true);

    await navigate("/settings/general");
    expect(calls).toEqual(["first:/settings/general:false"]);
    expect(fakeWindow.location.pathname).toBe("/run/a");
    expect(events).toEqual([]);

    removeFirst();
    await navigate("/settings/general");
    expect(calls).toEqual([
      "first:/settings/general:false",
      "second:/settings/general:false",
    ]);
    expect(fakeWindow.location.pathname).toBe("/settings/general");
    expect(events).toEqual([
      { historyTraversal: false, previousPath: "/run/a" },
    ]);

    removeSecond();
    const allowedUnload = new Event("beforeunload", { cancelable: true });
    fakeWindow.dispatchEvent(allowedUnload);
    expect(allowedUnload.defaultPrevented).toBe(false);
  });

  test("expires an approved guard on programmatic navigation when a later guard cancels", async () => {
    let firstApprovals = 0;
    let allowSecond = false;

    registerGuard(async () => {
      firstApprovals += 1;
      return true;
    });
    registerGuard(async () => allowSecond);

    await navigate("/usage");
    expect(firstApprovals).toBe(1);
    expect(fakeWindow.location.pathname).toBe("/run/a");
    expect(events).toEqual([]);

    // The earlier guard's approval must not carry over to the next attempt.
    await navigate("/usage");
    expect(firstApprovals).toBe(2);
    expect(fakeWindow.location.pathname).toBe("/run/a");

    allowSecond = true;
    await navigate("/usage");
    expect(firstApprovals).toBe(3);
    expect(fakeWindow.location.pathname).toBe("/usage");
    expect(events).toEqual([
      { historyTraversal: false, previousPath: "/run/a" },
    ]);
  });

  test("expires an approved guard on history traversal when a later guard cancels", async () => {
    await navigate("/customization/personalization");
    events = [];

    const firstCalls: Array<{ path: string; historyTraversal: boolean }> = [];
    let allowSecond = false;

    registerGuard(async (path, historyTraversal) => {
      firstCalls.push({ path, historyTraversal });
      return true;
    });
    registerGuard(async () => allowSecond);

    for (let attempt = 1; attempt <= 2; attempt++) {
      fakeWindow.history.go(-1);
      await flush();
      expect(firstCalls).toHaveLength(attempt);
      expect(firstCalls[attempt - 1]).toEqual({
        path: "/run/a",
        historyTraversal: true,
      });
      expect(fakeWindow.location.pathname).toBe(
        "/customization/personalization",
      );
      expect(events).toEqual([]);
    }

    allowSecond = true;
    fakeWindow.history.go(-1);
    await flush();
    expect(firstCalls).toHaveLength(3);
    expect(fakeWindow.location.pathname).toBe("/run/a");
    expect(events).toEqual([
      {
        historyTraversal: true,
        previousPath: "/customization/personalization",
      },
    ]);
  });
});
