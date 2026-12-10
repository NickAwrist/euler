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
  test("thinking preferences survive model changes, reloads and new chats", async ({
    page,
    app,
  }) => {
    setupModelDefaults(app, "local", () => reasoningModels);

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

    const model = page.getByRole("button", { name: /^Model:/ });
    await model.click();
    await page.getByRole("tab", { name: "Test" }).click();
    await page
      .getByRole("button", { name: "Remote Thinking", exact: true })
      .click();
    await expect(thinking).toHaveAccessibleName("Thinking level: Medium");
    await thinking.click();
    await page.getByRole("menuitemradio", { name: "Off", exact: true }).click();

    await model.click();
    await page.getByRole("tab", { name: "Ollama" }).click();
    await page
      .getByRole("button", { name: "Local Thinking", exact: true })
      .click();
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    await page.reload();
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    await model.click();
    await page.getByRole("tab", { name: "Test" }).click();
    await page
      .getByRole("button", { name: "Remote Thinking", exact: true })
      .click();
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
  });

  test("ChatGPT thinking choices persist and reach the run", async ({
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

  test("thinking preferences stay synchronized across tabs via storage events", async ({
    page,
    app,
    user,
  }) => {
    setupModelDefaults(app, "local", () => reasoningModels);
    const preferenceKey = `euler:thinkingPreferences:${user}`;
    const thinking = page.getByRole("button", { name: /^Thinking level:/ });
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
    await expect(thinking).toHaveAccessibleName("Thinking level: Medium");
    await thinking.click();
    await page
      .getByRole("menuitemradio", { name: "High", exact: true })
      .click();
    await expect(thinking).toHaveAccessibleName("Thinking level: High");

    // Another tab updates localStorage and triggers a storage event.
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

    // Other users' preferences and sessionStorage must not affect this user.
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

    // Removing the key reverts to default.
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

    await thinking.click();
    await page.getByRole("menuitemradio", { name: "Low", exact: true }).click();
    await expect(thinking).toHaveAccessibleName("Thinking level: Low");

    // Clearing localStorage reverts to default.
    await page.evaluate(() => {
      localStorage.clear();
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: null,
          storageArea: window.localStorage,
        }),
      );
    });
    await expect(thinking).toHaveAccessibleName("Thinking level: Medium");
  });

  test("unavailable preference matches settings, new chats and ephemeral chats", async ({
    page,
    app,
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
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();
    // Home saves the chat on its first message, with the selected model.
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
    await expect(page).toHaveURL(/\/settings\/general$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/run\/ephemeral$/);
    await expect(badge).toBeVisible();
    await expect(page.getByPlaceholder("Send a message...")).toHaveValue(
      "Ephemeral draft",
    );
    expect(
      app.calls(SessionService.method.deleteSession).map((call) => call.id),
    ).not.toContain("ephemeral");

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

    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(badge).toBeVisible();
    await expect(page.getByPlaceholder("Send a message...")).toHaveValue(
      "Ephemeral draft",
    );
    expect(
      app.calls(SessionService.method.deleteSession).map((call) => call.id),
    ).not.toContain("ephemeral");

    await page
      .getByRole("button", { name: "New chat", exact: true })
      .first()
      .click();
    await expect(
      page.getByRole("button", { name: "Model: Remote", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Send message" }).click();
    await expect
      .poll(() => created.at(-1))
      .toEqual({ model: "openrouter:test/remote" });
  });

  test("the Home composer resolves its model when the catalog arrives", async ({
    page,
    app,
  }) => {
    const pending = Promise.withResolvers<ModelInit[]>();
    const created = setupModelDefaults(
      app,
      "openrouter:test/remote",
      () => pending.promise,
    );

    try {
      await page.goto("/");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await expect(
        page.getByText("Loading models...", { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Back to chat" }).click();
      await page
        .getByRole("button", { name: "New chat", exact: true })
        .first()
        .click();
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
  });

  test("empty catalogs show no default and cannot send", async ({
    page,
    app,
  }) => {
    const created = setupModelDefaults(app, "removed", () => []);

    await page.goto("/");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(
      page.getByText("No models available.", { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Model: No models found", exact: true }),
    ).toBeDisabled();

    await page.getByRole("button", { name: "Back to chat" }).click();
    await page
      .getByRole("button", { name: "New chat", exact: true })
      .first()
      .click();
    await page.getByPlaceholder("Send a message...").fill("Hello");
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled();
    expect(created).toEqual([]);
  });

  test("reset icon clears and saves the explicit preference", async ({
    page,
    app,
    user,
  }) => {
    setupModelDefaults(app, "openrouter:test/remote", () => models);

    await page.goto("/settings/general");
    await expect(
      page.getByText("New chats will use this model.", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", {
        name: "Use first available model",
        exact: true,
      }),
    ).toHaveCount(0);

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

    const save = page.getByRole("button", {
      name: "Save settings",
      exact: true,
    });
    await save.click();
    await expect(save).toBeHidden();
    expect(app.prefs.get(user)?.settings.defaultModel).toBe("");
  });

  test("preferences are shared per user and isolated between users", async ({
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

    // Reloading as the same user loads saved preferences.
    await page.goto("/settings/general");
    await expect(
      page.getByRole("button", { name: "Model: Remote", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "nord");

    // Switching to another user sees isolated defaults.
    await page.evaluate(
      (id) => localStorage.setItem("euler:userUuid", id),
      otherUser,
    );
    await page.goto("/settings/general");
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "default");

    // Switching back restores the first user's preferences.
    await page.evaluate(
      (id) => localStorage.setItem("euler:userUuid", id),
      user,
    );
    await page.goto("/settings/general");
    await expect(
      page.getByRole("button", { name: "Model: Remote", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "nord");
  });

  test("stale device saves preserve another device's changed fields", async ({
    page,
    app,
    user,
  }) => {
    setupModelDefaults(app, "local", () => models);

    await page.goto("/settings/general");
    await expect(
      page.getByRole("button", { name: "Model: Local", exact: true }),
    ).toBeVisible();

    // Simulate another device saving defaultModel and theme for this user.
    app.prefs.set(
      user,
      userPreferencesSchema.parse({
        settings: { defaultModel: "openrouter:test/remote" },
        appearance: { theme: "nord" },
      }),
    );

    // This stale device edits disjoint fields and saves.
    await page.getByText("Developer tools", { exact: true }).click();
    await page.getByRole("switch", { name: "Display debug button" }).click();
    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    await page.getByLabel("Font style", { exact: true }).selectOption("serif");
    const save = page.getByRole("button", {
      name: "Save settings",
      exact: true,
    });
    await save.click();
    await expect(save).toBeHidden();

    await page.getByRole("button", { name: "General", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Model: Remote", exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "nord");
    expect(app.prefs.get(user)?.settings.showDebugButton).toBe(true);
    expect(app.prefs.get(user)?.appearance.font).toBe("serif");
  });
});
