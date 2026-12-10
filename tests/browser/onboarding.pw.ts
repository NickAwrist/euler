import type { Page } from "@playwright/test";
import {
  InputCapability,
  ModelProvider,
  ModelService,
} from "../../src/gen/euler/v1/models_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import {
  ApiKeyProvider,
  CatalogFreshness_Status,
  ProviderService,
} from "../../src/gen/euler/v1/providers_pb";
import { type MockApp, expect, ollamaModel, test } from "./support/test";

const chatGptStatus = (connected: boolean) => ({
  connected,
  email: connected ? "nick@example.com" : undefined,
  name: connected ? "Nick Example" : undefined,
  planEnabled: connected,
});

function setupOnboardingApp(app: MockApp) {
  app.ollamaConnected = false;
  app.models = [ollamaModel("qwen3:8b", { name: "Qwen 3 8B", lab: "Qwen" })];
  app.on(ProviderService.method.getModelCatalog, () => ({
    catalog: {
      freshness: { status: CatalogFreshness_Status.FRESH },
      discoveredPublishers: {},
    },
  }));
  app.on(ProviderService.method.getProviderBalance, () => ({}));
  app.on(PreferenceService.method.getEnvironment, () => ({
    ollamaHost: false,
  }));
  app.on(ProviderService.method.getChatGptStatus, () => ({
    status: chatGptStatus(false),
  }));
  app.on(ProviderService.method.getApiKey, () => ({
    state: { hasKey: false, environmentManaged: false },
  }));
  app.on(ProviderService.method.setApiKey, ({ apiKey }) => ({
    state: { hasKey: Boolean(apiKey), environmentManaged: false },
  }));
  app.on(ProviderService.method.testOllamaHost, () => ({
    result: { ok: true, version: "0.9.0" },
  }));
  app.on(ProviderService.method.getOllamaConfig, () => ({
    config: { host: "" },
  }));
  app.on(ProviderService.method.updateOllamaConfig, ({ host }) => ({
    config: { host },
  }));
}

async function enableOnboarding(page: Page, user: string) {
  await page.addInitScript((key) => {
    if (!window.localStorage.getItem(key)) {
      window.localStorage.setItem(key, "pending");
    }
  }, `euler:onboarding:${user}`);
}

async function expectSecretNotStored(page: Page, secret: string) {
  const stored = await page.evaluate(() =>
    [localStorage, sessionStorage].flatMap((storage) =>
      Object.keys(storage).map((key) => storage.getItem(key) ?? ""),
    ),
  );
  expect(stored.some((value) => value.includes(secret))).toBe(false);
}

const progress = (page: Page) =>
  page.getByRole("list", { name: "Setup progress" });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

test.describe("onboarding", { tag: "@desktop" }, () => {
  test.beforeEach(async ({ page, app, user }) => {
    setupOnboardingApp(app);
    await enableOnboarding(page, user);
  });

  test("optional steps, shared service forms and completion", async ({
    page,
    app,
    user,
  }) => {
    app.on(ProviderService.method.getApiKey, ({ provider }) => ({
      state: {
        hasKey: provider === ApiKeyProvider.OPENROUTER,
        environmentManaged: false,
      },
    }));

    await page.goto("/");
    await page.getByLabel("Name (optional)").fill("Nick");
    await page.getByLabel("Location (optional)").fill("Seattle");
    await page
      .getByLabel("Preferred response formats")
      .fill("Keep it concise and use practical examples.");
    await button(page, "Continue").click();

    await expect(
      page.getByRole("heading", { name: "Appearance" }),
    ).toBeFocused();
    await page.getByText("Nord", { exact: true }).click();
    await button(page, "Continue").click();

    await expect(
      page.getByRole("heading", { name: "OpenRouter", exact: true }),
    ).toBeFocused();
    await expect(page.getByText("Choose which models appear")).toBeVisible();
    await button(page, "Continue").click();

    await expect(
      page.getByRole("heading", { name: "Vercel AI Gateway", exact: true }),
    ).toBeFocused();
    await button(page, "Continue").click();

    // Typing only configures Ollama; a passing test is what connects it.
    await page.getByLabel("Server URL").fill("http://ollama.test:11434");
    await expect(progress(page)).toContainText(
      "OpenRouter configured, Ollama configured",
    );
    await button(page, "Test connection").click();
    await expect(
      page.getByText("Connected - Ollama version 0.9.0"),
    ).toBeVisible();
    await expect(progress(page)).toContainText("Ollama connected");
    await button(page, "Continue").click();

    await expect(
      page.getByRole("heading", { name: "ChatGPT", exact: true }),
    ).toBeFocused();
    await button(page, "Continue").click();

    await expect(
      page.getByRole("heading", { name: "Default model" }),
    ).toBeFocused();
    expect(
      app
        .calls(ProviderService.method.updateOllamaConfig)
        .map((call) => call.host),
    ).toEqual(["http://ollama.test:11434"]);
    await button(page, "Continue").click();

    await page.getByLabel("API key", { exact: true }).fill("brave-secret");
    await button(page, "Save key").click();
    await expect(page.getByText("Configured", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Finish setup" }).click();

    await expect(button(page, "Toggle chats")).toBeVisible();
    expect(
      app.calls(ProviderService.method.setApiKey).map((call) => ({
        provider: call.provider,
        apiKey: call.apiKey,
      })),
    ).toEqual([{ provider: ApiKeyProvider.BRAVE, apiKey: "brave-secret" }]);
    expect(app.prefs.get(user)?.settings).toMatchObject({
      name: "Nick",
      location: "Seattle",
    });
    await expectSecretNotStored(page, "brave-secret");
  });

  test("ChatGPT sign-in offers its models as the default", async ({
    page,
    app,
  }) => {
    const authorizationUrl = "https://auth.example.test/authorize?state=abc";
    let connected = false;

    await page.addInitScript(() => {
      const opened: string[] = [];
      (window as unknown as { __openedUrls: string[] }).__openedUrls = opened;
      window.open = ((url?: string | URL) => {
        if (url) opened.push(String(url));
        return null;
      }) as typeof window.open;
    });

    // The account is per user, so it must not need shared settings.
    app.fail(
      PreferenceService.method.getEnvironment,
      "unavailable",
      "Unavailable",
      "INTERNAL_ERROR",
    );
    app.on(ProviderService.method.startChatGptLogin, () => ({
      authorizationUrl,
    }));
    app.on(ProviderService.method.finishChatGptLogin, () => {
      connected = true;
      return { status: chatGptStatus(true) };
    });
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: chatGptStatus(connected),
    }));
    app.on(ModelService.method.listModels, () => ({
      models: connected
        ? [
            {
              id: "chatgpt:gpt-5.5",
              name: "GPT-5.5",
              provider: ModelProvider.CHATGPT,
              lab: "OpenAI",
              configured: true,
              inputCapabilities: [InputCapability.TEXT],
            },
          ]
        : [],
    }));

    await page.goto("/");
    for (let step = 0; step < 5; step++) await button(page, "Skip").click();
    await expect(
      page.getByRole("heading", { name: "ChatGPT", exact: true }),
    ).toBeFocused();
    await expect(
      page.getByText("Shared with everyone on this Euler server."),
    ).toBeHidden();
    await expect(page.getByRole("alert")).toBeHidden();

    await button(page, "Sign in with ChatGPT").click();
    await expect(page.getByLabel("Callback URL")).toBeVisible();
    await page
      .getByLabel("Callback URL")
      .fill("https://callback.example.test/auth/callback?code=c&state=abc");
    await button(page, "Connect").click();
    await expect(page.getByText("Nick Example")).toBeVisible();
    await expect(page.getByText("nick@example.com")).toHaveCSS(
      "filter",
      "blur(5px)",
    );
    await expect(progress(page)).toContainText("ChatGPT connected");

    await button(page, "Continue").click();
    await expect(
      page.getByRole("heading", { name: "Default model" }),
    ).toBeFocused();
    await expect(
      page.getByRole("button", { name: "Model: GPT-5.5" }),
    ).toBeVisible();

    // Going back reloads the saved account.
    await button(page, "Back").click();
    await expect(page.getByText("Nick Example")).toBeVisible();
    await expect(button(page, "Disconnect")).toBeVisible();
  });

  test("a failed save keeps the step and its draft", async ({
    page,
    app,
    user,
  }) => {
    app.allowError("Settings are unavailable.");
    app.fail(
      PreferenceService.method.updatePreferences,
      "unavailable",
      "Settings are unavailable.",
      "INTERNAL_ERROR",
    );

    await page.goto("/");
    await page.getByLabel("Name (optional)").fill("Unsaved");
    await button(page, "Continue").click();
    await expect(page.getByRole("alert")).toContainText(
      "Settings are unavailable.",
    );
    await expect(
      page.getByRole("heading", { name: "About you" }),
    ).toBeVisible();
    await expect(page.getByLabel("Name (optional)")).toHaveValue("Unsaved");
    expect(app.prefs.get(user)).toBeUndefined();
  });

  test("skipped drafts are discarded and never reach later saves", async ({
    page,
    app,
    user,
  }) => {
    app.setDefaultPreferences({ settings: { defaultModel: "qwen3:8b" } });

    await page.goto("/");
    await page.getByLabel("Name (optional)").fill("Leaked");
    await button(page, "Skip").click();
    await button(page, "Back").click();
    await expect(page.getByLabel("Name (optional)")).toHaveValue("");
    for (let step = 0; step < 4; step++) await button(page, "Skip").click();

    await page.getByLabel("Server URL").fill("http://draft-only:11434");
    await button(page, "Skip").click();
    await button(page, "Back").click();
    await expect(page.getByLabel("Server URL")).toHaveValue("");
    await button(page, "Skip").click();
    await button(page, "Skip").click();

    // A later save must carry only its own step.
    await page.getByRole("button", { name: "Reset default model" }).click();
    await button(page, "Continue").click();
    await expect(
      page.getByRole("heading", { name: "Web search" }),
    ).toBeFocused();
    expect(app.prefs.get(user)?.settings).toMatchObject({
      defaultModel: "",
      name: "",
    });

    await page.getByLabel("API key", { exact: true }).fill("skipped-secret");
    await button(page, "Skip").click();
    await expect(button(page, "Toggle chats")).toBeVisible();
    expect(app.calls(ProviderService.method.updateOllamaConfig)).toEqual([]);
    expect(app.calls(ProviderService.method.setApiKey)).toEqual([]);
    await expectSecretNotStored(page, "skipped-secret");
  });

  test("new UUID enters setup and finishing opens the app without a reload", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "About you" }),
    ).toBeVisible();
    // A full reload repaints a blank page before the app returns.
    await page.evaluate(() => {
      document.documentElement.dataset.setupPage = "kept";
    });
    for (let step = 0; step < 8; step++) await button(page, "Skip").click();
    await expect(button(page, "Toggle chats")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute(
      "data-setup-page",
      "kept",
    );

    await page.reload();
    await expect(button(page, "Toggle chats")).toBeVisible();
    await expect(page.getByRole("heading", { name: "About you" })).toBeHidden();
  });

  test("saved and environment-managed services are not rewritten", async ({
    page,
    app,
  }) => {
    app.on(PreferenceService.method.getEnvironment, () => ({
      ollamaHost: true,
    }));
    app.on(ProviderService.method.getOllamaConfig, () => ({
      config: { host: "http://env-ollama:11434" },
    }));

    await page.goto("/");
    for (let step = 0; step < 4; step++) await button(page, "Skip").click();
    await expect(page.getByLabel("Server URL")).toBeDisabled();
    await expect(page.getByLabel("Server URL")).toHaveValue(
      "http://env-ollama:11434",
    );
    await expect(page.getByText("Managed by the environment.")).toBeVisible();
    await expect(progress(page)).toContainText("Ollama configured");

    await button(page, "Continue").click();
    await button(page, "Continue").click();
    await button(page, "Continue").click();
    await page.getByRole("button", { name: "Finish setup" }).click();
    await expect(button(page, "Toggle chats")).toBeVisible();
    expect(app.calls(ProviderService.method.updateOllamaConfig)).toEqual([]);
    expect(app.calls(ProviderService.method.setApiKey)).toEqual([]);
  });

  test("sidebar returns to earlier steps and actions stay in place", async ({
    page,
  }) => {
    await page.goto("/");
    const current = progress(page).locator('[aria-current="step"]');
    await expect(current).toContainText("About you");
    const back = button(page, "Back");
    await expect(back).toBeDisabled();
    const backBox = (await back.boundingBox())!;
    // Only earlier steps can be revisited from the sidebar.
    await expect(progress(page).getByRole("button")).toHaveCount(0);

    await button(page, "Continue").click();
    await expect(
      page.getByRole("heading", { name: "Appearance" }),
    ).toBeFocused();
    // Appearance is much taller than About you; the actions must not move.
    const nextBackBox = (await back.boundingBox())!;
    expect(Math.abs(nextBackBox.y - backBox.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(nextBackBox.x - backBox.x)).toBeLessThanOrEqual(1);
    await expect(button(page, "Continue")).toBeInViewport();

    await button(page, "Skip").click();
    // A section lists its steps only while one of them is current.
    await expect(current).toContainText("OpenRouter");
    await expect(progress(page)).toContainText("Vercel AI Gateway");
    await expect(progress(page)).toContainText("Local models");

    await button(page, "Skip").click();
    await progress(page).getByRole("button", { name: "OpenRouter" }).click();
    await expect(
      page.getByRole("heading", { name: "OpenRouter", exact: true }),
    ).toBeFocused();
    await progress(page).getByRole("button", { name: "About you" }).click();
    await expect(
      page.getByRole("heading", { name: "About you" }),
    ).toBeFocused();
    await expect(progress(page)).not.toContainText("Local models");

    for (let step = 0; step < 8; step++) await button(page, "Skip").click();
    await expect(button(page, "Toggle chats")).toBeVisible();
  });
});

test(
  "onboarding mobile: step menu returns to earlier steps and actions stay pinned",
  { tag: "@mobile" },
  async ({ page, app, user }) => {
    setupOnboardingApp(app);
    await enableOnboarding(page, user);

    await page.goto("/");
    const menu = page.getByRole("button", { name: /^Setup steps/ });
    await expect(menu).toHaveAccessibleName("Setup steps, 1 of 5");
    await expect(progress(page)).toBeHidden();
    const continueButton = button(page, "Continue");
    const continueBox = (await continueButton.boundingBox())!;

    for (let step = 0; step < 4; step++) await button(page, "Skip").click();
    await expect(
      page.getByRole("heading", { name: "Local models" }),
    ).toBeFocused();
    await expect(menu).toHaveAccessibleName("Setup steps, 3 of 5");
    const nextContinueBox = (await continueButton.boundingBox())!;
    expect(Math.abs(nextContinueBox.y - continueBox.y)).toBeLessThanOrEqual(1);

    await menu.click();
    await expect(progress(page).locator('[aria-current="step"]')).toContainText(
      "Local models",
    );
    await progress(page).getByRole("button", { name: "Appearance" }).click();
    await expect(progress(page)).toBeHidden();
    await expect(
      page.getByRole("heading", { name: "Appearance" }),
    ).toBeFocused();
    await expect(menu).toHaveAccessibleName("Setup steps, 2 of 5");
  },
);
