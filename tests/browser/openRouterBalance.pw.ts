import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import {
  CatalogFreshness_Status,
  ProviderService,
} from "../../src/gen/euler/v1/providers_pb";
import { RpcFailure, T0, at, expect, test } from "./support/test";

test(
  "OpenRouter balance refresh and key changes",
  { tag: "@desktop" },
  async ({ page, app }) => {
    let hasKey = true;
    let fail = false;
    let accountBalance: number | null = 18.75;
    let keyLimit: number | null = 20;
    let reads = 0;

    app.on(ProviderService.method.getOllamaConfig, () => ({
      config: { host: "http://ollama.test" },
    }));
    app.on(PreferenceService.method.getEnvironment, () => ({
      ollamaHost: false,
    }));
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: { connected: false },
    }));
    app.on(ProviderService.method.getProviderBalance, () => {
      reads++;
      if (fail) {
        return new RpcFailure("internal", "Failed", "INTERNAL_ERROR");
      }
      return {
        accountBalance: accountBalance ?? undefined,
        keyLimit: keyLimit ?? undefined,
        keyRemaining: keyLimit === null ? undefined : 7.5,
        keyLimitReset: "monthly",
        keyUsage: 32.5,
      };
    });
    app.on(ProviderService.method.getApiKey, () => ({
      state: { hasKey, environmentManaged: false },
    }));
    app.on(ProviderService.method.setApiKey, ({ apiKey }) => {
      hasKey = Boolean(apiKey);
      return { state: { hasKey, environmentManaged: false } };
    });
    app.on(ProviderService.method.getModelCatalog, () => ({
      catalog: {
        freshness: {
          status: CatalogFreshness_Status.FRESH,
          lastSuccessfulFetchAt: at(T0),
        },
      },
    }));

    await page.goto("/settings/openrouter");
    const card = page.getByRole("region", { name: "OpenRouter credits" });
    await expect(card).toContainText("$18.75");
    await expect(card).toContainText("$7.50");
    await expect(card).toContainText("$32.50");

    fail = true;
    await card.getByRole("button", { name: "Refresh balance" }).click();
    await expect(card.getByRole("alert")).toContainText("Could not load");
    await expect(card).not.toContainText("$18.75");

    fail = false;
    accountBalance = null;
    keyLimit = null;
    await card.getByRole("button", { name: "Refresh balance" }).click();
    await expect(card).toContainText("Unavailable for this key");
    await expect(card).toContainText("No spending limit");

    accountBalance = 42;
    await page.getByRole("button", { name: "Update key" }).click();
    await page.getByLabel("API key", { exact: true }).fill("replacement-key");
    await page.getByRole("button", { name: "Save key", exact: true }).click();
    await expect(card).toContainText("$42.00");

    const readsBeforeRemoval = reads;
    await page.getByRole("button", { name: "Update key" }).click();
    await page.getByRole("button", { name: "Remove key" }).click();
    await expect(card).toBeHidden();
    expect(reads).toBe(readsBeforeRemoval);
  },
);
