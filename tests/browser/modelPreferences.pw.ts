import {
  InputCapability,
  ModelProvider,
  ModelService,
} from "../../src/gen/euler/v1/models_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import type { CatalogModel } from "../../src/models/openRouterModels";
import {
  POPULAR_PUBLISHERS,
  publisherName,
} from "../../src/models/openRouterPublishers";
import {
  type CatalogSettings,
  modelCatalogWire,
} from "../../src/models/openRouterWire";
import {
  type MockApp,
  RpcFailure,
  T0,
  expect,
  ollamaModel,
  openRouterModel,
  test,
} from "./support/test";

const T0_SEC = Math.floor(T0 / 1000);

function mockBaseSettings(app: MockApp) {
  app.on(ProviderService.method.getOllamaConfig, () => ({
    config: { host: "http://ollama.test" },
  }));
  app.on(PreferenceService.method.getEnvironment, () => ({
    ollamaHost: false,
  }));
  app.on(ProviderService.method.getChatGptStatus, () => ({
    status: { connected: false },
  }));
  app.on(ProviderService.method.getProviderBalance, () => ({}));
}

function catalogSample(
  route: string,
  name: string,
  ageDays: number,
  tools = true,
  free = false,
): CatalogModel {
  return {
    route,
    name,
    publisherId: route.split("/")[0]!,
    description: "Demo model",
    created: T0_SEC - ageDays * 86400,
    contextLength: 128000,
    promptPricePerMillion: free ? 0 : 2,
    completionPricePerMillion: free ? 0 : 8,
    inputCapabilities: ["text", "image"],
    outputCapabilities: ["text"],
    supportsTools: tools,
  };
}

function installCatalogMock(app: MockApp, options: { large?: boolean } = {}) {
  const initialModels = [
    catalogSample("anthropic/demo-sonnet", "Sonnet · Demo", 5),
    catalogSample("anthropic/demo-opus", "Opus · Demo", 45),
    catalogSample("openai/demo-reasoning", "Reasoning · Demo", 3),
    catalogSample("openai/demo-mini", "Mini · Demo", 30),
    catalogSample("google/demo-flash", "Flash · Demo", 2),
    catalogSample("google/demo-chat:free", "Free chat · Demo", 12, false, true),
    catalogSample("deepseek/demo-chat", "DeepSeek chat · Demo", 7, false),
    catalogSample("cohere/demo-command", "Command · Demo", 1),
  ];
  const archived = catalogSample(
    "openai/demo-retired",
    "Retired model · Demo",
    90,
  );
  const models = [...initialModels];
  if (options.large) {
    models.push(
      ...Array.from({ length: 24 }, (_, index) =>
        catalogSample(
          `anthropic/demo-extra-${index}`,
          `Additional model ${index + 1} · Demo`,
          30,
        ),
      ),
      ...Array.from({ length: 24 }, (_, index) =>
        catalogSample(
          `publisher-${index}/demo-model`,
          `Publisher model ${index + 1}`,
          30,
        ),
      ),
    );
  }
  const knownModels = [...models, archived];
  const choices = new Map<string, boolean>([
    ["anthropic/demo-sonnet", true],
    ["openai/demo-reasoning", true],
    ["openai/demo-mini", false],
    [archived.route, true],
  ]);
  const favorites = new Set<string>([
    "openrouter:anthropic/demo-sonnet",
    `openrouter:${archived.route}`,
    "ollama:local-model",
  ]);
  const publishers = new Set(POPULAR_PUBLISHERS.map((p) => p.id));
  const subscriptions = new Map<string, number>();
  let configured = true;
  let refreshGate: PromiseWithResolvers<void> | null = null;

  const publisherModels = (
    id: string,
  ): CatalogSettings["modelsByPublisher"][string] => {
    const visible = models.filter((m) => m.publisherId === id);
    const saved = knownModels.filter(
      (m, i, all) =>
        m.publisherId === id &&
        choices.has(m.route) &&
        all.findIndex((entry) => entry.route === m.route) === i &&
        !visible.some((entry) => entry.route === m.route),
    );
    return [...visible, ...saved].map((m) => ({
      ...m,
      enabled: choices.get(m.route) === true,
      favorite: favorites.has(`openrouter:${m.route}`),
      availability: models.some((entry) => entry.route === m.route)
        ? ("available" as const)
        : ("unavailable" as const),
      isNew: (T0_SEC - m.created) / 86400 <= 21 && m.created <= T0_SEC,
    }));
  };

  const snapshot = (): CatalogSettings => {
    const ids = new Set([...publishers, ...models.map((m) => m.publisherId)]);
    return {
      catalog: {
        status: "fresh",
        lastSuccessfulFetchAt: T0,
        error: null,
      },
      publishers: [...publishers].map((id) => ({
        id,
        name: publisherName(id),
        subscribed: subscriptions.has(id),
        subscribedAt: subscriptions.get(id) ?? null,
        enabledCount: publisherModels(id).filter((m) => m.enabled).length,
        recentCount: publisherModels(id).filter(
          (m) => m.isNew && m.availability === "available",
        ).length,
      })),
      modelsByPublisher: Object.fromEntries(
        [...ids].map((id) => [id, publisherModels(id)]),
      ),
      discoveredPublishers: [...new Set(models.map((m) => m.publisherId))].map(
        (id) => ({
          id,
          name: publisherName(id),
          tracked: publishers.has(id),
        }),
      ),
    };
  };

  mockBaseSettings(app);
  app.on(ProviderService.method.getApiKey, () => ({
    state: { hasKey: configured, environmentManaged: false },
  }));
  app.on(ProviderService.method.setApiKey, ({ apiKey }) => {
    configured = Boolean(apiKey.trim());
    return { state: { hasKey: configured, environmentManaged: false } };
  });
  app.on(ProviderService.method.getModelCatalog, () => ({
    catalog: modelCatalogWire(snapshot()),
  }));
  app.on(ProviderService.method.refreshModelCatalog, async () => {
    if (refreshGate) await refreshGate.promise;
    return { catalog: modelCatalogWire(snapshot()) };
  });
  app.on(
    ProviderService.method.setCatalogModelEnabled,
    ({ route, enabled }) => {
      const found = models.find((entry) => entry.route === route);
      if (enabled && !found) {
        return new RpcFailure(
          "invalid_argument",
          "Model is not available for interactive use",
          "INVALID_REQUEST",
        );
      }
      if (enabled && found) publishers.add(found.publisherId);
      choices.set(route, enabled);
      return {};
    },
  );
  app.on(ProviderService.method.trackCatalogPublisher, ({ publisherId }) => {
    publishers.add(publisherId);
    return {};
  });
  app.on(ProviderService.method.removeCatalogPublisher, ({ publisherId }) => {
    publishers.delete(publisherId);
    subscriptions.delete(publisherId);
    for (const model of knownModels) {
      if (model.publisherId === publisherId && choices.has(model.route)) {
        choices.set(model.route, false);
      }
    }
    return {};
  });
  app.on(
    ProviderService.method.setCatalogSubscription,
    ({ publisherId, subscribed }) => {
      if (subscribed) subscriptions.set(publisherId, T0_SEC);
      else subscriptions.delete(publisherId);
      return {};
    },
  );
  app.on(ModelService.method.setFavorite, ({ provider, modelId, favorite }) => {
    const prefix = provider === ModelProvider.OLLAMA ? "ollama" : "openrouter";
    const key = `${prefix}:${modelId}`;
    if (favorite) favorites.add(key);
    else favorites.delete(key);
    return {};
  });
  app.on(ModelService.method.listModels, () => ({
    models: [
      ollamaModel("local-model", {
        name: "Local",
        favorite: favorites.has("ollama:local-model"),
      }),
    ],
  }));

  return {
    holdRefresh() {
      refreshGate = Promise.withResolvers<void>();
      return refreshGate;
    },
    clearRefreshHold() {
      refreshGate = null;
    },
  };
}

test.describe("model preferences", { tag: "@desktop" }, () => {
  test("catalog states, mutations, favorites and keyboard controls", async ({
    page,
    app,
  }) => {
    let enabled = false;
    let favorite = false;
    let localFavorite = false;
    let subscribed = false;
    let failMutation = false;
    let holdWrites: PromiseWithResolvers<void> | null = null;
    let status: "fresh" | "stale" | "unavailable" = "fresh";
    let available = true;
    let tracked = false;
    let catalogReads = 0;

    const model = () => ({
      route: "openai/test",
      name: "Test",
      publisherId: "openai",
      description: "",
      created: T0_SEC,
      enabled,
      favorite,
      supportsTools: true,
      availability:
        status === "unavailable"
          ? ("unverified" as const)
          : available
            ? ("available" as const)
            : ("unavailable" as const),
      isNew: true,
      contextLength: 128000,
      promptPricePerMillion: 0,
      completionPricePerMillion: 2,
      inputCapabilities: ["text" as const, "image" as const],
      outputCapabilities: ["text"],
    });

    const snapshot = () => ({
      catalog: modelCatalogWire({
        catalog: {
          status,
          lastSuccessfulFetchAt: status === "unavailable" ? null : T0,
          error: status === "fresh" ? null : "Refresh failed",
        },
        publishers: [
          {
            id: "openai",
            name: "OpenAI",
            subscribed,
            subscribedAt: subscribed ? 101 : null,
            enabledCount: Number(enabled),
            recentCount: status === "unavailable" ? null : 1,
          },
        ],
        modelsByPublisher: { openai: [model()] },
        discoveredPublishers:
          status === "unavailable"
            ? null
            : [{ id: "example", name: "Example", tracked }],
      }),
    });

    const saved = async (apply: () => void) => {
      if (holdWrites) await holdWrites.promise;
      if (failMutation) {
        return new RpcFailure(
          "internal",
          "Preference could not be saved",
          "INTERNAL_ERROR",
        );
      }
      apply();
      return {};
    };

    mockBaseSettings(app);
    app.on(ProviderService.method.getModelCatalog, () => {
      catalogReads++;
      return snapshot();
    });
    app.on(ProviderService.method.refreshModelCatalog, async () => {
      const result = await saved(() => {});
      return result instanceof RpcFailure ? result : snapshot();
    });
    app.on(ModelService.method.setFavorite, (request) =>
      saved(() => {
        if (request.provider === ModelProvider.OLLAMA) {
          localFavorite = request.favorite;
        } else {
          favorite = request.favorite;
        }
      }),
    );
    app.on(ProviderService.method.setCatalogModelEnabled, (request) =>
      saved(() => {
        enabled = request.enabled;
      }),
    );
    app.on(ProviderService.method.setCatalogSubscription, (request) =>
      saved(() => {
        subscribed = request.subscribed;
      }),
    );
    app.on(ProviderService.method.trackCatalogPublisher, () =>
      saved(() => {
        tracked = true;
      }),
    );
    app.on(ProviderService.method.getApiKey, () => ({
      state: { hasKey: true, environmentManaged: false },
    }));
    app.on(ModelService.method.listModels, () => ({
      models: [
        ollamaModel("local-model", {
          name: "Local",
          favorite: localFavorite,
        }),
        ...(enabled && available
          ? [
              openRouterModel("openai/test", {
                name: "Test",
                lab: "OpenAI",
                favorite,
                inputCapabilities: [
                  InputCapability.TEXT,
                  InputCapability.IMAGE,
                ],
                supportsTools: true,
              }),
            ]
          : []),
      ],
    }));

    await page.goto("/settings/openrouter");
    await expect(page.getByText("Configured", { exact: true })).toBeVisible();
    const card = page.getByRole("button", { name: /^OpenAI/ });
    await card.waitFor();
    const readsBeforeOpening = catalogReads;
    await expect(card.getByText("New", { exact: true })).toBeVisible();
    await expect(card).not.toContainText("1 new");

    await card.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "OpenAI" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("openai/test · 128K context · $0 in / $2 out", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(dialog.getByRole("img", { name: "Vision" })).toBeVisible();
    await expect(dialog.getByRole("img", { name: "Tools" })).toBeVisible();

    const enable = dialog.getByRole("switch", { name: "Enable Test" });
    holdWrites = Promise.withResolvers<void>();
    await dialog
      .getByRole("button", { name: "Favorite Test", exact: true })
      .click();
    // Only the pending control is locked; a different preference remains usable.
    await expect(enable).toBeEnabled();
    await enable.focus();
    await page.keyboard.press("Space");
    await expect(enable).toBeChecked();
    await expect(
      dialog.getByRole("switch", { name: "Auto-enable new models" }),
    ).toBeEnabled();
    holdWrites.resolve();
    holdWrites = null;
    await expect(
      dialog.getByRole("button", { name: "Unfavorite Test", exact: true }),
    ).toBeEnabled();
    await expect(enable).toBeChecked();

    await dialog
      .getByRole("switch", { name: "Auto-enable new models" })
      .click();
    await expect.poll(() => subscribed).toBe(true);
    expect(catalogReads).toBe(readsBeforeOpening);
    await expect(
      dialog.getByRole("button", { name: "Refresh catalog" }),
    ).toHaveCount(0);

    await dialog.getByRole("searchbox").fill("no match");
    await expect(
      dialog.getByText("No matching interactive models."),
    ).toBeVisible();
    await dialog.getByRole("searchbox").fill("");

    failMutation = true;
    await enable.click();
    await expect(dialog.getByRole("alert")).toHaveText(
      "Couldn't save change. Try again.",
    );
    await expect(enable).toBeChecked();
    await dialog.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    failMutation = false;

    status = "stale";
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Refresh catalog", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Refresh catalog", exact: true }),
    ).toBeEnabled();
    await card.click();
    await expect(
      dialog.getByText(/Showing the last known catalog/),
    ).toBeVisible();

    status = "unavailable";
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Refresh catalog", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Refresh catalog", exact: true }),
    ).toBeEnabled();
    await card.click();
    await expect(
      dialog.getByText(/ · Availability unverified( · |$)/),
    ).toBeVisible();
    await enable.click();
    await expect(enable).not.toBeChecked();
    await expect(enable).toBeDisabled();
    await expect(
      dialog.getByRole("button", { name: "Unfavorite Test", exact: true }),
    ).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(card).toBeFocused();
    await expect(card).toContainText("Recent count unavailable");

    // Verify favorites in the real chat model picker.
    await page.getByRole("button", { name: "Back to chat" }).click();
    const trigger = page.getByRole("button", { name: "Model: Local" });
    await trigger.click();
    const picker = page.getByRole("dialog", { name: "Choose model" });
    await picker.getByRole("tab", { name: "Favorites", exact: true }).click();
    await expect(
      picker.getByText("Favorite enabled models to find them here."),
    ).toBeVisible();
    await picker.getByRole("tab", { name: "Ollama", exact: true }).click();
    await picker
      .getByRole("button", { name: "Favorite Local", exact: true })
      .click();
    await expect(
      picker.getByRole("button", { name: "Unfavorite Local", exact: true }),
    ).toBeEnabled();
    await expect(trigger).toBeVisible();
    await picker.getByRole("tab", { name: "Favorites", exact: true }).click();
    await expect(
      picker.getByRole("button", { name: "Local Chat only", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    // Return to OpenRouter settings for publisher tracking & unavailable cleanup.
    await page.goto("/settings/openrouter");
    status = "fresh";
    await page
      .getByRole("button", { name: "Refresh catalog", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Refresh catalog", exact: true }),
    ).toBeEnabled();
    await page
      .getByRole("button", { name: "Add publisher", exact: true })
      .click();
    const add = page.getByRole("dialog", { name: "Add publisher" });
    await add.getByRole("searchbox").fill("example");
    await add.getByRole("button", { name: "Example Add", exact: true }).click();
    await expect(
      add.getByRole("button", { name: "Example Added", exact: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");

    available = false;
    enabled = true;
    await page
      .getByRole("button", { name: "Refresh catalog", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Refresh catalog", exact: true }),
    ).toBeEnabled();
    await card.click();
    await expect(dialog.getByText(/ · Unavailable( · |$)/)).toBeVisible();
    await enable.click();
    await expect(enable).toBeDisabled();
    await page.mouse.click(4, 4);
    await expect(dialog).not.toBeVisible();
    await expect(card).toBeFocused();
  });

  test("stable publisher order, model slug, refresh spinner, and key management", async ({
    page,
    app,
  }) => {
    const controls = installCatalogMock(app);
    await page.goto("/settings/openrouter");

    const cards = page.getByRole("button", { name: /, \d+ enabled/ });
    const expectAlphabetical = async () => {
      const names = await cards.evaluateAll((elements) =>
        elements.map((element) => element.ariaLabel?.split(",")[0] ?? ""),
      );
      expect(names.length).toBeGreaterThan(1);
      expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    };

    await expect(cards.first()).toBeVisible();
    await expectAlphabetical();

    await page
      .getByRole("button", { name: "Add publisher", exact: true })
      .click();
    const add = page.getByRole("dialog", { name: "Add publisher" });
    const slug = add.getByLabel("Add model by slug");
    await slug.fill("cohere/not-a-model");
    await add.getByRole("button", { name: "Add model", exact: true }).click();
    await expect(add.getByRole("alert")).toContainText("not available");

    await slug.fill("cohere/demo-command");
    await add.getByRole("button", { name: "Add model", exact: true }).click();
    await expect(slug).toHaveValue("");
    await page.keyboard.press("Escape");
    await expectAlphabetical();

    const cohere = page.getByRole("button", { name: /^Cohere, 1 enabled/ });
    await cohere.click();
    const publisher = page.getByRole("dialog", { name: "Cohere" });
    await expect(
      publisher.getByRole("switch", { name: "Enable Command · Demo" }),
    ).toBeChecked();
    await publisher.getByRole("button", { name: "Remove publisher" }).click();
    await expect(publisher).not.toBeVisible();
    await expectAlphabetical();

    const refresh = page.getByRole("button", {
      name: "Refresh catalog",
      exact: true,
    });
    const gate = controls.holdRefresh();
    try {
      await refresh.click();
      await expect(refresh).toBeDisabled();
      await expect(refresh).toHaveCSS("opacity", "0.45");
      await expect(refresh).toHaveAttribute("aria-busy", "true");
      await expect(refresh.locator("svg")).toHaveClass(/animate-spin/);
    } finally {
      controls.clearRefreshHold();
      gate.resolve();
    }
    await expect(refresh).toBeEnabled();
    await expectAlphabetical();

    await page.getByRole("button", { name: /^OpenAI,/ }).click();
    const openai = page.getByRole("dialog", { name: "OpenAI" });
    await expect(openai.locator("article h3")).toHaveText([
      "Retired model · Demo",
      "Reasoning · Demo",
      "Mini · Demo",
    ]);
    await openai
      .getByRole("button", { name: "Favorite Mini · Demo", exact: true })
      .click();
    await expect(openai.locator("article h3")).toHaveText([
      "Retired model · Demo",
      "Mini · Demo",
      "Reasoning · Demo",
    ]);
    await page.keyboard.press("Escape");

    await expect(page.getByLabel("API key", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Update key", exact: true }).click();
    const keyInput = page.getByLabel("API key", { exact: true });
    await keyInput.fill("discard-this-key");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(keyInput).toHaveCount(0);

    await page.getByRole("button", { name: "Update key", exact: true }).click();
    await expect(keyInput).toHaveValue("");
    await page.getByRole("button", { name: "Remove key", exact: true }).click();
    await expect(
      page.getByText("Not configured", { exact: true }),
    ).toBeVisible();
    await expect(cards).toHaveCount(0);
    await expect(refresh).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Add publisher", exact: true }),
    ).toHaveCount(0);

    await keyInput.fill("demo-test-key");
    await page.getByRole("button", { name: "Save key", exact: true }).click();
    await expect(page.getByText("Configured", { exact: true })).toBeVisible();
    await expect(keyInput).toHaveCount(0);
    await expect(cards.first()).toBeVisible();
  });
});

for (const tag of ["@desktop", "@mobile"] as const) {
  test(
    `model preferences (${tag.slice(1)}): long catalog keeps dialog controls clear of scrolling lists`,
    { tag },
    async ({ page, app }) => {
      installCatalogMock(app, { large: true });
      await page.goto("/settings/openrouter");
      await page.getByRole("button", { name: /^Anthropic,/ }).click();

      for (const name of ["Anthropic", "Add publisher"]) {
        const dialog = page.getByRole("dialog", { name, exact: true });
        await expect(dialog).toBeVisible();
        await dialog.evaluate((element) =>
          Promise.all(
            element
              .getAnimations({ subtree: true })
              .map((animation) => animation.finished),
          ),
        );
        const search = dialog.getByRole("searchbox");
        const controls = search.locator("..");
        const list = controls.locator("xpath=following-sibling::div[1]");
        const first =
          name === "Anthropic"
            ? list.locator("article").first()
            : list.getByRole("button").first();
        await expect(first).toBeVisible();

        const controlBounds = (await controls.boundingBox())!;
        const searchBounds = (await search.boundingBox())!;
        const firstBounds = (await first.boundingBox())!;
        expect(searchBounds.y + searchBounds.height).toBeLessThanOrEqual(
          controlBounds.y + controlBounds.height + 1,
        );
        expect(firstBounds.y).toBeGreaterThanOrEqual(
          controlBounds.y + controlBounds.height - 1,
        );
        if (name === "Anthropic") {
          const footerBounds = (await dialog.locator("footer").boundingBox())!;
          const listBounds = (await list.boundingBox())!;
          expect(listBounds.y + listBounds.height).toBeLessThanOrEqual(
            footerBounds.y + 1,
          );
        }

        expect(
          await list.evaluate(
            (element) => element.scrollHeight > element.clientHeight,
          ),
        ).toBe(true);
        await list.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        expect(
          await list.evaluate((element) => element.scrollTop),
        ).toBeGreaterThan(0);

        const afterScrollSearch = (await search.boundingBox())!;
        expect(
          Math.abs(afterScrollSearch.y - searchBounds.y),
        ).toBeLessThanOrEqual(1);

        await search.fill(name === "Anthropic" ? "demo-sonnet" : "cohere");
        await expect(
          name === "Anthropic"
            ? list.locator("article")
            : list.getByRole("button"),
        ).toHaveCount(1);

        await page.keyboard.press("Escape");
        if (name === "Anthropic") {
          await page
            .getByRole("button", { name: "Add publisher", exact: true })
            .click();
        }
      }
    },
  );
}
