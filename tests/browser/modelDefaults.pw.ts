import type { Page } from "@playwright/test";
import { AgentService } from "../../src/gen/euler/v1/agent_pb";
import { ModelProvider, ModelService } from "../../src/gen/euler/v1/models_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../src/gen/euler/v1/sessions_pb";
import { userPreferencesSchema } from "../../src/schemas/userPreferences";
import {
  type MockApp,
  type ModelInit,
  at,
  expect,
  ollamaModel,
  openRouterModel,
  test,
} from "./support/test";

const models: ModelInit[] = [
  ollamaModel("local", { name: "Local" }),
  openRouterModel("test/remote", { name: "Remote", lab: "Test" }),
];

const reasoningModels: ModelInit[] = models.map((model) => ({
  ...model,
  reasoning: {
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    defaultEnabled: true,
    mandatory: false,
  },
}));

function setupModelDefaults(
  app: MockApp,
  saved: string,
  catalog: () => Promise<ModelInit[]> | ModelInit[],
) {
  const created: Array<{ model?: string; ephemeral?: boolean }> = [];
  let sessionModel: string | undefined;

  app.setDefaultPreferences({ settings: { defaultModel: saved } });
  app.on(ProviderService.method.getOllamaConfig, () => ({
    config: { host: "http://ollama.test" },
  }));
  app.on(PreferenceService.method.getEnvironment, () => ({
    ollamaHost: false,
  }));
  app.on(ProviderService.method.getChatGptStatus, () => ({
    status: { connected: false },
  }));
  app.on(ModelService.method.listModels, async () => ({
    models: await catalog(),
  }));
  app.on(SessionService.method.createSession, ({ model, ephemeral }) => {
    created.push({
      ...(model === undefined ? {} : { model }),
      ...(ephemeral ? { ephemeral } : {}),
    });
    if (ephemeral) {
      return {
        id: "ephemeral",
        expiresAt: at(Date.UTC(2030, 0, 1)),
      };
    }
    sessionModel = model;
    return { id: "new" };
  });
  app.on(SessionService.method.updateSession, ({ id, model }) => {
    if (id === "new" && model !== undefined) sessionModel = model;
    return {};
  });
  app.on(SessionService.method.getSession, ({ id }) =>
    id === "new" ? { session: { id: "new", model: sessionModel } } : {},
  );
  app.on(SessionService.method.deleteSession, () => ({}));
  app.on(AgentService.method.sendMessage, () => ({ messageId: 1n }));

  return created;
}

test.describe("model defaults", { tag: "@desktop" }, () => {
  test("thinking preferences survive model switches, reloads, new chats, and cross-tab storage events", async ({
    page,
    app,
    user,
  }) => {
    setupModelDefaults(app, "local", () => reasoningModels);
    const preferenceKey = `euler:thinkingPreferences:${user}`;
    const chooseModel = async (tab: Page, remote: boolean) => {
      await tab.getByRole("button", { name: /^Model:/ }).click();
      await tab.getByRole("tab", { name: remote ? "Test" : "Ollama" }).click();
      await tab
        .getByRole("button", {
          name: remote ? "Remote Thinking" : "Local Thinking",
          exact: true,
        })
        .click();
    };

    await page.goto("/");
    await page
      .getByRole("button", { name: "New chat", exact: true })
      .first()
      .click();
    const thinking = page.getByRole("button", { name: /^Thinking level:/ });
    await expect(thinking).toHaveAccessibleName("Thinking level: Medium");
    await thinking.click();
    await page
      .getByRole("menuitemradio", { name: "High", exact: true })
      .click();

    await chooseModel(page, true);
    await expect(thinking).toHaveAccessibleName("Thinking level: Medium");
    await thinking.click();
    await page.getByRole("menuitemradio", { name: "Off", exact: true }).click();

    await chooseModel(page, false);
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    await page.reload();
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    await chooseModel(page, true);
    await expect(thinking).toHaveAccessibleName("Thinking level: Off");

    await page
      .getByRole("button", { name: "New chat", exact: true })
      .first()
      .click();
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    await page.getByPlaceholder("Send a message...").fill("Use my preference");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect
      .poll(() =>
        app.calls(AgentService.method.sendMessage).map((call) => ({
          model: call.settings?.model,
          reasoningEffort: call.settings?.reasoningEffort,
        })),
      )
      .toEqual([{ model: "local", reasoningEffort: "high" }]);

    // Cross-tab localStorage updates sync while ignoring other users and sessionStorage.
    await page.evaluate(
      ([key, value]) => {
        localStorage.setItem(key, value);
        window.dispatchEvent(
          new StorageEvent("storage", {
            key,
            newValue: value,
            storageArea: window.localStorage,
          }),
        );
      },
      [
        preferenceKey,
        JSON.stringify({ local: "low", "openrouter:test/remote": "high" }),
      ] as const,
    );
    await expect(thinking).toHaveAccessibleName("Thinking level: Low");

    await chooseModel(page, true);
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    await page.evaluate((key) => {
      const otherKey = `${key}-other-user`;
      const payload = JSON.stringify({ "openrouter:test/remote": "low" });
      localStorage.setItem(otherKey, payload);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: otherKey,
          newValue: payload,
          storageArea: window.localStorage,
        }),
      );
      sessionStorage.setItem(key, payload);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          newValue: payload,
          storageArea: window.sessionStorage,
        }),
      );
    }, preferenceKey);
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    await page.evaluate((key) => {
      localStorage.removeItem(key);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          newValue: null,
          storageArea: window.localStorage,
        }),
      );
    }, preferenceKey);
    await expect(thinking).toHaveAccessibleName("Thinking level: Medium");
  });

  test("ChatGPT mandatory thinking choices persist and reach the run", async ({
    page,
    app,
  }) => {
    setupModelDefaults(app, "chatgpt:gpt-example", () => [
      {
        id: "chatgpt:gpt-example",
        name: "GPT Example",
        provider: ModelProvider.CHATGPT,
        lab: "OpenAI",
        configured: true,
        reasoning: {
          mandatory: true,
          defaultEnabled: true,
          supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
          defaultEffort: "medium",
        },
      },
    ]);

    await page.goto("/");
    const thinking = page.getByRole("button", { name: /^Thinking level:/ });
    await expect(thinking).toHaveAccessibleName("Thinking level: Medium");
    await thinking.click();
    await expect(page.getByRole("menuitemradio")).toHaveCount(5);
    await expect(
      page.getByRole("menuitemradio", { name: "Off", exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole("menuitemradio", { name: "Extra High", exact: true })
      .click();

    await page.reload();
    await expect(thinking).toHaveAccessibleName("Thinking level: Extra High");

    await page
      .getByPlaceholder("Send a message...")
      .fill("Use extra high reasoning");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect
      .poll(() =>
        app.calls(AgentService.method.sendMessage).map((call) => ({
          model: call.settings?.model,
          reasoningEffort: call.settings?.reasoningEffort,
        })),
      )
      .toEqual([{ model: "chatgpt:gpt-example", reasoningEffort: "xhigh" }]);
  });

  test("unavailable defaults fall back cleanly, isolate ephemeral chats, and reset explicitly", async ({
    page,
    app,
    user,
  }) => {
    const created = setupModelDefaults(app, "removed", () => models);

    await page.goto("/");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Saved model removed is unavailable.", { exact: false }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Back to chat" }).click();
    await page
      .getByRole("button", { name: "New chat", exact: true })
      .first()
      .click();
    expect(created).toEqual([]);
    await page.getByPlaceholder("Send a message...").fill("Hello");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect.poll(() => created).toEqual([{ model: "local" }]);

    // A previous chat's model must not become the next ephemeral chat's default.
    await page
      .getByRole("button", { name: "Model: Local", exact: true })
      .click();
    await page.getByRole("tab", { name: "Test" }).click();
    await page
      .getByRole("button", { name: "Remote Chat only", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Model: Remote", exact: true }),
    ).toBeVisible();

    await page.getByTitle("Ephemeral chat - deleted automatically").click();
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();
    expect(created.at(-1)).toEqual({ ephemeral: true });

    const badge = page.getByTitle(
      "Messages and files are deleted when this chat expires.",
    );
    await page.getByPlaceholder("Send a message...").fill("Ephemeral draft");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.goBack();
    await expect(page).toHaveURL(/\/run\/ephemeral$/);
    await expect(badge).toBeVisible();
    await expect(page.getByPlaceholder("Send a message...")).toHaveValue(
      "Ephemeral draft",
    );

    // Selecting Remote as default saves it and applies to new chats.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("button", { name: "Model: Local", exact: true })
      .click();
    await page.getByRole("tab", { name: "Test" }).click();
    await page.getByPlaceholder("Search models...").fill("Remote");
    await page
      .getByRole("button", { name: "Remote Chat only", exact: true })
      .click();
    const save = page.getByRole("button", {
      name: "Save settings",
      exact: true,
    });
    await save.click();
    await expect(save).toBeHidden();

    // Reset clears the explicit default model back to empty.
    const reset = page.getByRole("button", {
      name: "Reset default model",
      exact: true,
    });
    await expect(reset).toBeEnabled();
    await reset.click();
    await expect(reset).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();
    await save.click();
    await expect(save).toBeHidden();
    expect(app.prefs.get(user)?.settings.defaultModel).toBe("");
  });

  test("deferred and empty model catalogs gate sending until a model is ready", async ({
    page,
    app,
  }) => {
    const pending = Promise.withResolvers<ModelInit[]>();
    let currentCatalog: () => Promise<ModelInit[]> | ModelInit[] = () =>
      pending.promise;
    const created = setupModelDefaults(app, "openrouter:test/remote", () =>
      currentCatalog(),
    );

    try {
      await page.goto("/");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await expect(
        page.getByText("Loading models...", { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Back to chat" }).click();
      await page.getByPlaceholder("Send a message...").fill("Hello");
      await expect(
        page.getByRole("button", { name: "Send message", exact: true }),
      ).toBeDisabled();

      pending.resolve(models);
      await expect(
        page.getByRole("button", { name: "Model: Remote", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Send message", exact: true }),
      ).toBeEnabled();
      expect(created).toEqual([]);
    } finally {
      pending.resolve(models);
    }

    // Empty catalogs show no default and keep Send disabled.
    currentCatalog = () => [];
    await page.reload();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(
      page.getByText("No models available.", { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Model: No models found", exact: true }),
    ).toBeDisabled();
    await page.getByRole("button", { name: "Back to chat" }).click();
    await page.getByPlaceholder("Send a message...").fill("Hello");
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled();
  });

  test("preferences isolate per user and preserve another device's disjoint edits", async ({
    page,
    app,
    user,
  }) => {
    setupModelDefaults(app, "local", () => models);
    const otherUser = "22222222-2222-4222-8222-222222222222";

    await page.goto("/settings/general");
    await page
      .getByRole("button", { name: "Model: Local", exact: true })
      .click();
    await page.getByRole("tab", { name: "Test" }).click();
    await page
      .getByRole("button", { name: "Remote Chat only", exact: true })
      .click();
    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    await page.getByText("Nord", { exact: true }).click();
    const save = page.getByRole("button", {
      name: "Save settings",
      exact: true,
    });
    await save.click();
    await expect(save).toBeHidden();

    // Another user sees isolated defaults; switching back restores the first user's preferences.
    await page.evaluate(
      (id) => localStorage.setItem("euler:userUuid", id),
      otherUser,
    );
    await page.goto("/settings/general");
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "default");

    await page.evaluate(
      (id) => localStorage.setItem("euler:userUuid", id),
      user,
    );
    await page.goto("/settings/general");
    await expect(
      page.getByRole("button", { name: "Model: Remote", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "nord");

    // Stale device saves disjoint fields without clobbering another device's update.
    app.prefs.set(
      user,
      userPreferencesSchema.parse({
        settings: { defaultModel: "local" },
        appearance: { theme: "dracula" },
      }),
    );
    await page.getByText("Developer tools", { exact: true }).click();
    await page.getByRole("switch", { name: "Display debug button" }).click();
    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    await page.getByLabel("Font style", { exact: true }).selectOption("serif");
    await save.click();
    await expect(save).toBeHidden();

    await page.getByRole("button", { name: "General", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dracula");
    expect(app.prefs.get(user)?.settings.showDebugButton).toBe(true);
    expect(app.prefs.get(user)?.appearance.font).toBe("serif");
  });
});
