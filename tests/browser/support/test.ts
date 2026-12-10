import { randomUUID } from "node:crypto";
import { test as base, expect } from "@playwright/test";
import { USER_ID_STORAGE_KEY } from "../../../ui/persist/userIdentity";
import { type FixtureBackend, startFixtureBackend } from "./backend";
import {
  type MockApp,
  type MockAppController,
  installMockApp,
} from "./mockApp";

type TestFixtures = {
  /** Per-test UUID injected into localStorage before the page boots. */
  user: string;
  /** Strict Connect-JSON router installed on the page before the test runs. */
  app: MockApp;
  /** Auto-fixture: fails the test on any uncaught pageerror or unexpected console.error. */
  pageErrors: undefined;
};

type WorkerFixtures = {
  /** Lazy real fixture backend; only spawned when a `@live` test requests it. */
  backend: FixtureBackend;
};

export const test = base.extend<TestFixtures, WorkerFixtures>({
  user: async ({ page }, use) => {
    const id = randomUUID().toLowerCase();
    await page.addInitScript(
      ([key, value]) => {
        if (window !== window.top) return;
        if (!window.localStorage.getItem(key)) {
          window.localStorage.setItem(key, value);
        }
      },
      [USER_ID_STORAGE_KEY, id] as const,
    );
    await use(id);
  },

  app: async ({ page, user }, use) => {
    const controller = await installMockApp(page, user);
    // Stash controller so pageErrors can consult allowError() rules.
    controllers.set(page, controller);
    try {
      await use(controller.app);
    } finally {
      await controller.dispose();
      controllers.delete(page);
    }
    const unmocked = controller.unmockedCalls();
    if (unmocked.length > 0) {
      throw new Error(`Unmocked RPC call(s): ${unmocked.join(", ")}`);
    }
  },

  pageErrors: [
    async ({ page }, use) => {
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];

      const onPageError = (error: Error) => {
        pageErrors.push(error.stack ?? error.message);
      };
      const onConsole = (msg: import("@playwright/test").ConsoleMessage) => {
        if (msg.type() !== "error") return;
        const text = msg.text();
        const controller = controllers.get(page);
        if (controller?.isErrorAllowed(text)) return;
        consoleErrors.push(text);
      };

      page.on("pageerror", onPageError);
      page.on("console", onConsole);

      await use(undefined);

      page.off("pageerror", onPageError);
      page.off("console", onConsole);

      if (pageErrors.length > 0 || consoleErrors.length > 0) {
        const parts: string[] = [];
        if (pageErrors.length > 0) {
          parts.push(`Uncaught pageerror(s):\n${pageErrors.join("\n")}`);
        }
        if (consoleErrors.length > 0) {
          parts.push(
            `Unexpected console.error(s):\n${consoleErrors.join("\n")}`,
          );
        }
        throw new Error(parts.join("\n\n"));
      }
    },
    { auto: true },
  ],

  backend: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright worker fixture requires destructured first argument.
    async ({}, use) => {
      const backend = await startFixtureBackend();
      try {
        await use(backend);
      } finally {
        await backend.stop();
      }
    },
    { scope: "worker" },
  ],
});

const controllers = new WeakMap<
  import("@playwright/test").Page,
  MockAppController
>();

export { expect };
export type { FixtureBackend } from "./backend";
export { FIXTURE_MODEL } from "./backend";
export * from "./factories";
export type { MockApp } from "./mockApp";
export { RpcFailure } from "./rpc";
