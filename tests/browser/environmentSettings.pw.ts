import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import {
  CatalogFreshness_Status,
  ProviderService,
} from "../../src/gen/euler/v1/providers_pb";
import { RpcFailure, T0, at, expect, test } from "./support/test";

test(
  "environment settings: locked fields, editable defaults, and loading failure",
  { tag: "@desktop" },
  async ({ page, app }) => {
    let managed = true;
    let failOwnership = false;
    let ownershipGate: PromiseWithResolvers<void> | null =
      Promise.withResolvers<void>();

    app.on(ProviderService.method.getOllamaConfig, () => ({
      config: { host: "http://ollama.test" },
    }));
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: { connected: false },
    }));
    app.on(PreferenceService.method.getEnvironment, async () => {
      if (ownershipGate) await ownershipGate.promise;
      return failOwnership
        ? new RpcFailure("internal", "Unavailable", "INTERNAL_ERROR")
        : { ollamaHost: managed };
    });
    app.on(ProviderService.method.getApiKey, () => ({
      state: { hasKey: true, environmentManaged: managed },
    }));
    app.on(ProviderService.method.testOllamaHost, () => ({
      result: { ok: true, version: "test" },
    }));
    app.on(ProviderService.method.getModelCatalog, () => ({
      catalog: {
        freshness: {
          status: CatalogFreshness_Status.FRESH,
          lastSuccessfulFetchAt: at(T0),
        },
      },
    }));
    app.on(ProviderService.method.getProviderBalance, () => ({}));

    await page.goto("/settings/ollama");
    await expect(page.locator("#ollamaUri")).toBeDisabled();
    await expect(
      page.getByText("Checking environment settings..."),
    ).toBeVisible();

    ownershipGate.resolve();
    ownershipGate = null;

    await expect(page.locator("#ollamaUri")).toBeDisabled();
    await expect(page.locator("#ollamaUri")).toHaveValue("http://ollama.test");
    await expect(
      page.getByText("Managed by the environment.", { exact: false }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(
      page.getByRole("button", { name: "Test connection" }),
    ).toBeEnabled();
    await expect(page.locator("#ollamaContextWindow")).toBeEnabled();
    await page.locator("#ollamaContextWindow").selectOption("high");
    await expect(
      page.getByRole("button", { name: "Save settings" }),
    ).toBeEnabled();

    for (const tab of ["OpenRouter", "Vercel AI Gateway", "Web Search"]) {
      await page.getByRole("button", { name: tab, exact: true }).click();
      await expect(page.getByLabel("API key", { exact: true })).toBeDisabled();
      await expect(page.getByLabel("API key", { exact: true })).toHaveValue(
        "••••••••",
      );
      await expect(
        page.getByRole("button", { name: "Remove key" }),
      ).toHaveCount(0);
    }

    expect(app.calls(ProviderService.method.testOllamaHost)).toHaveLength(1);
    expect(app.calls(PreferenceService.method.updatePreferences)).toEqual([]);

    managed = false;
    await page.goto("/settings/ollama");
    await expect(page.locator("#ollamaUri")).toBeEnabled();
    await page.getByRole("button", { name: "OpenRouter", exact: true }).click();
    await page.getByRole("button", { name: "Update key" }).click();
    await expect(page.getByLabel("API key", { exact: true })).toBeEnabled();
    await expect(
      page.getByRole("button", { name: "Remove key" }),
    ).toBeEnabled();

    failOwnership = true;
    await page.goto("/settings/ollama");
    await expect(
      page.getByText("Could not load environment settings.", { exact: false }),
    ).toBeVisible();
    await expect(page.locator("#ollamaUri")).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Save settings" }),
    ).toBeHidden();
  },
);
