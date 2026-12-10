import { AgentService } from "../../src/gen/euler/v1/agent_pb";
import {
  InputCapability,
  ModelProvider,
  Model_Availability,
} from "../../src/gen/euler/v1/models_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import {
  CatalogFreshness_Status,
  ProviderService,
} from "../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../src/gen/euler/v1/sessions_pb";
import {
  type ModelInit,
  T0,
  at,
  chatSession,
  expect,
  ollamaModel,
  openRouterModel,
  sessionSummary,
  test,
} from "./support/test";

const CATALOG_MODELS: ModelInit[] = [
  ollamaModel("gemma4:e4b", {
    inputCapabilities: [InputCapability.TEXT, InputCapability.IMAGE],
    supportsTools: true,
  }),
  openRouterModel("anthropic/claude-sonnet", {
    name: "Claude Sonnet",
    lab: "Anthropic",
  }),
  openRouterModel("anthropic/claude-opus", {
    name: "Claude Opus",
    lab: "Anthropic",
  }),
  openRouterModel("openai/gpt", {
    name: "GPT",
    lab: "OpenAI",
    availability: Model_Availability.UNVERIFIED,
  }),
];

test(
  "desktop model selector: provider tabs, search, keyboard, unavailable models, and draft preservation",
  { tag: "@desktop" },
  async ({ page, app }) => {
    let sessionModel = "openrouter:anthropic/claude-sonnet";
    let sessionReads = 0;
    const runs: { model: string; content: string }[] = [];

    app.models = [...CATALOG_MODELS];
    app.sessions = [sessionSummary("selector", { preview: "Selector test" })];
    app.on(SessionService.method.getSession, ({ id }) => {
      if (id !== "selector") return {};
      sessionReads++;
      return {
        session: chatSession("selector", { model: sessionModel }),
      };
    });
    app.on(SessionService.method.updateSession, ({ model }) => {
      if (model) sessionModel = model;
      return {};
    });
    app.on(AgentService.method.sendMessage, ({ settings, content }) => {
      runs.push({ model: settings?.model ?? "", content });
      return { messageId: BigInt(runs.length), queued: false };
    });
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    app.on(PreferenceService.method.getEnvironment, () => ({}));
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: { connected: false },
    }));
    app.on(ProviderService.method.getProviderBalance, () => ({}));
    app.on(ProviderService.method.getApiKey, () => ({
      state: { hasKey: true, environmentManaged: false },
    }));
    app.on(ProviderService.method.getModelCatalog, () => ({
      catalog: {
        freshness: {
          status: CatalogFreshness_Status.FRESH,
          lastSuccessfulFetchAt: at(T0),
        },
      },
    }));
    // Exercise icon failure without depending on an external service.
    await app.onHttp("https://openrouter.ai/**", (route) => route.abort());

    await page.goto("/run/selector");
    const model = page.getByRole("button", { name: /^Model:/ });
    const input = page.getByPlaceholder("Send a message...");
    await input.fill("Keep this draft");

    await page.keyboard.press("Control+m");
    const menu = page.getByRole("dialog", { name: "Choose model" });
    await expect(menu).toBeVisible();
    await expect(page.getByRole("tab", { name: "Anthropic" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(
      menu.getByRole("button", { name: "Claude Sonnet Chat only" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      menu.getByRole("button", {
        name: "GPT Availability unverified",
        exact: true,
      }),
    ).toHaveCount(0);

    await menu.getByRole("searchbox").fill("OPUS");
    await expect(
      menu.getByRole("button", { name: "Claude Sonnet Chat only" }),
    ).toHaveCount(0);
    await menu.getByRole("button", { name: "Claude Opus Chat only" }).click();
    await expect(menu).toBeHidden();
    await expect(model).toHaveAccessibleName("Model: Claude Opus");
    await expect(input).toHaveValue("Keep this draft");

    await model.click();
    await page.getByRole("tab", { name: "OpenAI" }).click();
    await expect(menu.getByRole("searchbox")).toHaveValue("");
    await menu
      .getByRole("button", {
        name: "GPT Availability unverified",
        exact: true,
      })
      .click();
    await expect(model).toHaveAccessibleName("Model: GPT");
    await expect(
      page.getByRole("button", {
        name: "The selected model does not accept images",
      }),
    ).toBeDisabled();
    expect(runs).toHaveLength(0);

    await model.click();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(model).toBeFocused();

    await model.click();
    const main = page.locator("main");
    const { width } = (await main.boundingBox())!;
    await main.click({ position: { x: width - 50, y: 50 } });
    await expect(menu).toBeHidden();
    await expect.poll(() => sessionModel).toBe("openrouter:openai/gpt");

    await model.click();
    await page.getByRole("tab", { name: "Ollama" }).click();
    await menu.getByRole("searchbox").fill("no-such-model");
    await expect(menu.getByText("No matching models")).toBeVisible();
    await menu.getByRole("searchbox").fill("gemma");
    await page.keyboard.press("ArrowDown");
    await expect(
      menu.getByRole("button", { name: "gemma4:e4b Vision Tools" }),
    ).toBeFocused();
    await menu.getByRole("searchbox").press("Enter");
    await expect(model).toHaveAccessibleName("Model: gemma4:e4b");
    await expect(model.locator('img[src="/icons/ollama.svg"]')).toBeVisible();

    await page.getByRole("button", { name: "Send message" }).click();
    await expect.poll(() => runs.length).toBe(1);
    expect(runs[0]).toEqual({
      model: "gemma4:e4b",
      content: "Keep this draft",
    });
    await expect(input).toHaveValue("");

    // Desktop keyboard handling: Shift+Enter inserts newline, Enter / Meta+Enter send.
    await input.fill("Draft line 1");
    await input.press("Shift+Enter");
    await input.press("a");
    await expect(input).toHaveValue("Draft line 1\na");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await input.dispatchEvent("keydown", { key: "Enter", repeat: true });
    expect(runs).toHaveLength(1);
    await input.press("Enter");
    await expect.poll(() => runs.length).toBe(2);
    expect(runs[1]?.content).toBe("Draft line 1\na");

    await input.fill("Send with Command");
    await input.press("Meta+Enter");
    await expect.poll(() => runs.length).toBe(3);
    expect(runs[2]?.content).toBe("Send with Command");

    // A refreshed catalog must not silently replace the selected model.
    app.models = CATALOG_MODELS.filter(
      (entry) => entry.provider === ModelProvider.OPENROUTER,
    );
    await page.evaluate(() =>
      window.dispatchEvent(new Event("model-preferences-changed")),
    );
    await expect(model).toHaveAccessibleName("Model: gemma4:e4b (unavailable)");
    await input.fill("Explicit replacement required");
    await expect(
      page.getByRole("button", { name: "Send message" }),
    ).toBeDisabled();
    expect(sessionModel).toBe("gemma4:e4b");

    // Missing model on reload keeps draft unsent and disables keyboard shortcuts.
    sessionModel = "missing-model";
    app.models = [];
    await page.reload();
    await expect(model).toBeEnabled();
    await expect(model).toHaveAccessibleName(
      "Model: missing-model (unavailable)",
    );
    await input.fill("Keep this unsent draft");
    await expect(
      page.getByRole("button", { name: "Send message" }),
    ).toBeDisabled();
    await input.press("Enter");
    await input.press("Control+Enter");
    await input.press("Meta+Enter");
    await expect(input).toHaveValue("Keep this unsent draft");
    expect(runs).toHaveLength(3);

    const readsBeforeSettings = sessionReads;
    await model.click();
    await menu.getByRole("button", { name: "Choose models" }).click();
    await expect(
      page.getByRole("heading", { name: "Publishers", exact: true }),
    ).toBeVisible();
    expect(sessionReads).toBe(readsBeforeSettings);
    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(input).toHaveValue("Keep this unsent draft");
  },
);

test(
  "mobile touch composer: Enter inserts newline while Control+Enter and Meta+Enter send",
  { tag: "@mobile" },
  async ({ page, app }) => {
    const runs: { model: string; content: string }[] = [];
    app.models = [...CATALOG_MODELS];
    app.sessions = [sessionSummary("selector", { preview: "Selector test" })];
    app.chats.set("selector", chatSession("selector", { model: "gemma4:e4b" }));
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    app.on(SessionService.method.updateSession, () => ({}));
    app.on(AgentService.method.sendMessage, ({ settings, content }) => {
      runs.push({ model: settings?.model ?? "", content });
      return { messageId: BigInt(runs.length), queued: false };
    });

    await page.goto("/run/selector");
    const model = page.getByRole("button", { name: /^Model:/ });
    const input = page.getByPlaceholder("Send a message...");

    // Tapping the model button opens the popover within the mobile viewport.
    await model.tap();
    const menu = page.getByRole("dialog", { name: "Choose model" });
    await expect(menu).toBeVisible();
    await page.getByRole("tab", { name: "Ollama" }).tap();
    await expect(menu.getByRole("img", { name: "Vision" })).toBeVisible();
    await menu.getByRole("button", { name: "gemma4:e4b Vision Tools" }).tap();
    await expect(menu).toBeHidden();

    // On coarse touch pointers, Enter inserts a newline instead of sending.
    await input.fill("Line 1");
    await input.press("Enter");
    await expect(input).toHaveValue("Line 1\n");
    await input.press("Shift+Enter");
    await input.press("a");
    await expect(input).toHaveValue("Line 1\n\na");
    expect(runs).toHaveLength(0);

    await input.dispatchEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      isComposing: true,
    });
    await input.dispatchEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      repeat: true,
    });
    expect(runs).toHaveLength(0);

    await input.press("Control+Enter");
    await expect.poll(() => runs.length).toBe(1);
    expect(runs[0]).toEqual({ model: "gemma4:e4b", content: "Line 1\n\na" });
    await expect(input).toHaveValue("");

    await input.fill("Send with Command");
    await input.press("Meta+Enter");
    await expect.poll(() => runs.length).toBe(2);
    expect(runs[1]?.content).toBe("Send with Command");
  },
);
