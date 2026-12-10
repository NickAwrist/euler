import type { Page } from "@playwright/test";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import {
  CatalogFreshness_Status,
  OllamaContextWindow,
  ProviderService,
} from "../../src/gen/euler/v1/providers_pb";
import { type MockApp, expect, test } from "./support/test";

function mockSettings(app: MockApp) {
  app.on(PreferenceService.method.getEnvironment, () => ({
    ollamaHost: false,
  }));
  app.on(ProviderService.method.getChatGptStatus, () => ({
    status: { connected: false },
  }));
  app.on(ProviderService.method.getApiKey, () => ({
    state: { hasKey: false, environmentManaged: false },
  }));
  app.on(ProviderService.method.getModelCatalog, () => ({
    catalog: { freshness: { status: CatalogFreshness_Status.FRESH } },
  }));
  app.on(ProviderService.method.getOllamaConfig, () => ({
    config: {
      host: "http://saved.ollama.test",
      effectiveHost: "http://saved.ollama.test",
    },
  }));
}

async function enableOnboarding(page: Page, user: string) {
  await page.addInitScript((key) => {
    if (!window.localStorage.getItem(key)) {
      window.localStorage.setItem(key, "pending");
    }
  }, `euler:onboarding:${user}`);
}

test.describe("shared settings", { tag: "@desktop" }, () => {
  test.beforeEach(({ app }) => {
    mockSettings(app);
  });

  for (const screen of ["Settings", "Onboarding"] as const) {
    test(`${screen} ignores a connection result after its address changes`, async ({
      page,
      app,
      user,
    }) => {
      const oldGate = Promise.withResolvers<void>();
      const oldStarted = Promise.withResolvers<void>();

      app.on(ProviderService.method.testOllamaHost, async ({ host }) => {
        const old = host === "http://old.ollama.test";
        if (old) {
          oldStarted.resolve();
          await oldGate.promise;
        }
        return {
          result: {
            ok: true,
            version: old ? "old-version" : "current-version",
          },
        };
      });

      if (screen === "Settings") {
        await page.goto("/settings/ollama");
      } else {
        await enableOnboarding(page, user);
        await page.goto("/");
        for (let step = 0; step < 4; step++) {
          await page.getByRole("button", { name: "Skip", exact: true }).click();
        }
      }

      const address = page.locator("#ollamaUri");
      const testConnection = page.getByRole("button", {
        name: "Test connection",
        exact: true,
      });
      await expect(address).toBeEnabled();
      await address.fill("http://old.ollama.test");
      await testConnection.click();
      await oldStarted.promise;

      await address.fill("http://current.ollama.test");
      await testConnection.click();
      const current = page.getByText(
        "Connected - Ollama version current-version",
        { exact: true },
      );
      await expect(current).toBeVisible();

      const oldResponse = page.waitForResponse((response) => {
        if (!response.url().includes("TestOllamaHost")) return false;
        const body = response.request().postDataJSON() as { host?: string };
        return body?.host === "http://old.ollama.test";
      });
      oldGate.resolve();
      await (await oldResponse).finished();

      await expect(current).toBeVisible();
      await expect(
        page.getByText("Connected - Ollama version old-version", {
          exact: true,
        }),
      ).toBeHidden();

      await address.fill("http://untested.ollama.test");
      await expect(current).toBeHidden();
    });
  }

  test("saving a user preference does not rewrite shared provider configurations", async ({
    page,
    app,
    user,
  }) => {
    await page.goto("/settings/general");
    await page.getByText("Developer tools", { exact: true }).click();
    await page.getByRole("switch", { name: "Display debug button" }).click();
    const save = page.getByRole("button", {
      name: "Save settings",
      exact: true,
    });
    await save.click();
    await expect(save).toBeHidden();

    expect(app.calls(ProviderService.method.updateOllamaConfig)).toEqual([]);
    expect(app.calls(ProviderService.method.setOllamaContextWindow)).toEqual(
      [],
    );
    expect(app.calls(ProviderService.method.setApiKey)).toEqual([]);
    expect(app.prefs.get(user)?.settings.showDebugButton).toBe(true);
  });

  test("the Ollama context window saves without rewriting the address", async ({
    page,
    app,
  }) => {
    app.on(
      ProviderService.method.setOllamaContextWindow,
      ({ contextWindow }) => ({ contextWindow }),
    );

    await page.goto("/settings/ollama");
    const contextWindow = page.getByLabel("Context window");
    await expect(contextWindow).toHaveValue("low");
    await contextWindow.selectOption({ label: "High - 256k" });
    const save = page.getByRole("button", {
      name: "Save settings",
      exact: true,
    });
    await expect(page.locator("footer")).toContainText(
      "Unsaved changes in Ollama",
    );
    await save.click();
    await expect(save).toBeHidden();
    await expect(contextWindow).toHaveValue("high");

    expect(
      app
        .calls(ProviderService.method.setOllamaContextWindow)
        .map((call) => call.contextWindow),
    ).toEqual([OllamaContextWindow.HIGH]);
    expect(app.calls(ProviderService.method.updateOllamaConfig)).toEqual([]);
  });

  test("Show QR displays the saved user ID", async ({ page, user }) => {
    await page.goto("/settings/general");
    // An unsaved draft is not what the phone should scan.
    await page.locator("#userUuid").fill("draft");
    await page.getByRole("button", { name: "Show QR", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "User ID" });
    const code = dialog.getByRole("img", { name: `QR code for ${user}` });
    await expect(code).toBeVisible();
    const box = (await code.boundingBox())!;
    expect(box.width).toBeGreaterThan(200);
    expect(Math.abs(box.height - box.width)).toBeLessThanOrEqual(2);
    await expect(dialog).toContainText(user);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Show QR", exact: true }),
    ).toBeFocused();
  });
});
