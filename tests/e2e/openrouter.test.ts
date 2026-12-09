import { describe, expect, spyOn, test } from "bun:test";
import { agentRuntime } from "../../src/agents/runtime/AgentRuntime";
import {
  createSessionRow,
  getOpenRouterApiKey,
  listOpenRouterModels,
  setOllamaHost,
  setOpenRouterApiKey,
  setVercelGatewayApiKey,
} from "../../src/db";
import {
  listModelFavorites,
  setModelFavorite,
  setOpenRouterModelEnabled,
} from "../../src/db/openrouter";
import {
  InputCapability,
  ModelProvider,
  Model_Availability,
} from "../../src/gen/euler/v1/models_pb";
import { ApiKeyProvider } from "../../src/gen/euler/v1/providers_pb";
import { Message_Role } from "../../src/gen/euler/v1/sessions_pb";
import {
  type CatalogResult,
  normalizeCatalog,
  openRouterCatalog,
} from "../../src/models/openRouterModels";
import { waitForActivation } from "../helpers/activation";
import { setOpenRouterScenario } from "../helpers/mockOpenRouter";
import { Code, rpc, rpcCode } from "../helpers/rpc";
import { TEST_USER_ID } from "../helpers/server";

describe("OpenRouter API integration", () => {
  test("exposes a provider-aware model catalog even when one provider fails", async () => {
    setOllamaHost("http://ollama.test");
    setOpenRouterApiKey("");
    const { models, providers } = rpc();
    let listed = await models.listModels({});
    expect(
      listed.models.find((model) => model.provider === ModelProvider.OLLAMA),
    ).toMatchObject({
      inputCapabilities: [InputCapability.TEXT, InputCapability.IMAGE],
      supportsTools: true,
    });
    expect(
      listed.models.some(
        (model) => model.provider === ModelProvider.OPENROUTER,
      ),
    ).toBeFalse();

    await providers.setApiKey({
      provider: ApiKeyProvider.OPENROUTER,
      apiKey: "sk-or-api-test",
    });
    await providers.getModelCatalog({ provider: ModelProvider.OPENROUTER });
    await providers.setCatalogModelEnabled({
      provider: ModelProvider.OPENROUTER,
      route: "openai/gpt-5.6-terra",
      enabled: true,
    });
    listed = await models.listModels({});
    expect(
      listed.models
        .filter((model) => model.provider === ModelProvider.OPENROUTER)
        .every((model) => model.configured),
    ).toBeTrue();
    expect(
      listed.models.find(
        (model) => model.id === "openrouter:openai/gpt-5.6-terra",
      )?.inputCapabilities,
    ).toEqual([InputCapability.TEXT, InputCapability.IMAGE]);
  });

  test("reads the cached catalog and refreshes only on request", async () => {
    const lookup = spyOn(openRouterCatalog, "get");
    const { providers } = rpc();
    try {
      await providers.getModelCatalog({ provider: ModelProvider.OPENROUTER });
      expect(lookup).toHaveBeenLastCalledWith(false);
      const refreshed = await providers.refreshModelCatalog({
        provider: ModelProvider.OPENROUTER,
      });
      expect(lookup).toHaveBeenLastCalledWith(true);
      expect(refreshed.catalog?.publishers.length).toBeGreaterThan(0);
    } finally {
      lookup.mockRestore();
    }
  });

  test("manages activation and independent favorites through settings", async () => {
    const { models, providers } = rpc();
    const route = "example/test-model";
    await providers.getModelCatalog({ provider: ModelProvider.OPENROUTER });
    await models.setFavorite({
      provider: ModelProvider.OPENROUTER,
      modelId: route,
      favorite: true,
    });
    expect(
      await rpcCode(
        models.setFavorite({
          provider: ModelProvider.OPENROUTER,
          modelId: `openrouter:${route}`,
          favorite: true,
        }),
      ),
    ).toBe(Code.InvalidArgument);
    expect(listOpenRouterModels()).toHaveLength(0);
    await providers.setCatalogModelEnabled({
      provider: ModelProvider.OPENROUTER,
      route,
      enabled: false,
    });
    expect(listOpenRouterModels()[0]?.enabled).toBe(0);
    await providers.setCatalogModelEnabled({
      provider: ModelProvider.OPENROUTER,
      route,
      enabled: true,
    });
    const catalog = await providers.getModelCatalog({
      provider: ModelProvider.OPENROUTER,
    });
    expect(catalog.catalog?.modelsByPublisher.example?.models).toMatchObject([
      { route, enabled: true, favorite: true },
    ]);
    expect(
      await rpcCode(
        providers.setCatalogModelEnabled({
          provider: ModelProvider.OPENROUTER,
          route: "unknown/model",
          enabled: true,
        }),
      ),
    ).toBe(Code.InvalidArgument);
    expect(
      await rpcCode(
        providers.trackCatalogPublisher({
          provider: ModelProvider.OPENROUTER,
          publisherId: "invented",
        }),
      ),
    ).toBe(Code.InvalidArgument);
    await providers.removeCatalogPublisher({
      provider: ModelProvider.OPENROUTER,
      publisherId: "example",
    });
    expect(listOpenRouterModels()[0]?.enabled).toBe(0);
    expect(
      listModelFavorites(TEST_USER_ID).some(
        (favorite) => favorite.model_id === route,
      ),
    ).toBeTrue();
    await providers.trackCatalogPublisher({
      provider: ModelProvider.OPENROUTER,
      publisherId: "example",
    });
    expect(listOpenRouterModels()[0]?.enabled).toBe(0);
    expect(
      await rpcCode(
        providers.removeCatalogPublisher({
          provider: ModelProvider.OPENROUTER,
          publisherId: "invented",
        }),
      ),
    ).toBe(Code.NotFound);
  });

  test("outages allow local changes and successful removal only affects composer availability", async () => {
    const model = normalizeCatalog({
      data: [
        {
          id: "openai/test",
          name: "Test",
          created: 100,
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["text"],
          },
        },
      ],
    })[0]!;
    setOpenRouterModelEnabled(model, true);
    setModelFavorite(TEST_USER_ID, "openrouter", model.route, true);
    setOpenRouterApiKey("key");
    let catalog: CatalogResult = {
      status: "unavailable",
      models: null,
      lastSuccessfulFetchAt: null,
      error: "offline",
    };
    const lookup = spyOn(openRouterCatalog, "get").mockImplementation(
      async () => catalog,
    );
    const cachedLookup = spyOn(openRouterCatalog, "peek").mockImplementation(
      () => catalog,
    );
    const { models, providers } = rpc();
    try {
      let listed = await models.listModels({});
      expect(
        listed.models.find((m) => m.id === "openrouter:openai/test")
          ?.availability,
      ).toBe(Model_Availability.UNVERIFIED);
      expect(
        await rpcCode(
          providers.setCatalogModelEnabled({
            provider: ModelProvider.OPENROUTER,
            route: "unknown/model",
            enabled: true,
          }),
        ),
      ).toBe(Code.Unavailable);
      lookup.mockClear();
      await providers.setCatalogModelEnabled({
        provider: ModelProvider.OPENROUTER,
        route: model.route,
        enabled: false,
      });
      await models.setFavorite({
        provider: ModelProvider.OPENROUTER,
        modelId: model.route,
        favorite: false,
      });
      expect(lookup).not.toHaveBeenCalled();
      setOpenRouterModelEnabled(model, true);
      setModelFavorite(TEST_USER_ID, "openrouter", model.route, true);
      catalog = {
        status: "fresh",
        models: [],
        lastSuccessfulFetchAt: Date.now(),
        error: null,
      };
      listed = await models.listModels({});
      expect(
        listed.models.some((m) => m.id === "openrouter:openai/test"),
      ).toBeFalse();
      expect(listOpenRouterModels()[0]?.enabled).toBe(1);
      expect(listModelFavorites(TEST_USER_ID)).toHaveLength(1);
      catalog = {
        ...catalog,
        models: [{ ...model, route: "openai/test:batch" }],
      };
      expect(
        await rpcCode(
          providers.setCatalogModelEnabled({
            provider: ModelProvider.OPENROUTER,
            route: "openai/test:batch",
            enabled: true,
          }),
        ),
      ).toBe(Code.InvalidArgument);
    } finally {
      lookup.mockRestore();
      cachedLookup.mockRestore();
    }
  });

  test("validates model configuration before enqueueing a turn", async () => {
    const id = crypto.randomUUID();
    createSessionRow(TEST_USER_ID, id, Date.now(), null);
    const { agent } = rpc();
    const send = (model: string) =>
      agent.sendMessage({
        sessionId: id,
        content: "Hello",
        settings: { model },
      });
    try {
      setOpenRouterApiKey("");
      expect(await rpcCode(send("openrouter:openai/gpt-5.6-terra"))).toBe(
        Code.InvalidArgument,
      );
      setOpenRouterApiKey("sk-or-run-test");
      await send("openrouter:openai/gpt-5.6-terra");
      const state = await waitForActivation(id);
      expect(state.history?.at(-1)?.content).toBe("Hello from OpenRouter.");
      expect(getOpenRouterApiKey()).toBe("sk-or-run-test");
    } finally {
      await agentRuntime.deleteSession(TEST_USER_ID, id);
    }
  });

  test("finishes and persists a run after its client goes away", async () => {
    const model = "openrouter:openai/gpt-5.6-terra";
    setOpenRouterApiKey("sk-or-background-run-test");
    setOpenRouterScenario("delayed-stream");
    const { sessions, agent, events } = rpc();
    const { id: sessionId } = await sessions.createSession({ model });
    // A client watching the stream disconnects right after sending.
    const controller = new AbortController();
    const stream = events.subscribe(
      { afterSequence: 0n },
      { signal: controller.signal },
    );
    await stream[Symbol.asyncIterator]().next();
    await agent.sendMessage({
      sessionId,
      content: "Keep going in the background",
      settings: { model },
    });
    controller.abort();

    const deadline = Date.now() + 2_000;
    let history = (await sessions.getSession({ id: sessionId })).session
      ?.history;
    while (Date.now() < deadline) {
      history = (await sessions.getSession({ id: sessionId })).session?.history;
      if (history?.some((message) => message.role === Message_Role.ASSISTANT))
        break;
      await Bun.sleep(20);
    }
    expect(history).toMatchObject([
      { role: Message_Role.USER, content: "Keep going in the background" },
      {
        role: Message_Role.ASSISTANT,
        content: "Hello after closing the app.",
        steps: expect.any(Array),
      },
    ]);
  });

  test("Vercel AI Gateway shares catalog, balance, favorites, and streaming chat", async () => {
    const { models, providers, agent } = rpc();
    const id = crypto.randomUUID();
    createSessionRow(TEST_USER_ID, id, Date.now(), null);
    try {
      setVercelGatewayApiKey("");
      expect(
        await rpcCode(
          agent.sendMessage({
            sessionId: id,
            content: "Hello",
            settings: { model: "vercel_gateway:anthropic/claude-sonnet-4" },
          }),
        ),
      ).toBe(Code.InvalidArgument);

      await providers.setApiKey({
        provider: ApiKeyProvider.VERCEL_GATEWAY,
        apiKey: "vck-e2e-test",
      });
      const balance = await providers.getProviderBalance({
        provider: ModelProvider.VERCEL_GATEWAY,
      });
      expect(balance.accountBalance).toBeCloseTo(12.5, 4);
      expect(balance.keyUsage).toBeCloseTo(3.25, 4);

      const catalog = await providers.getModelCatalog({
        provider: ModelProvider.VERCEL_GATEWAY,
      });
      // Image-only models are excluded from the interactive chat catalog.
      expect(catalog.catalog?.modelsByPublisher.bfl).toBeUndefined();
      expect(
        catalog.catalog?.modelsByPublisher.anthropic?.models[0],
      ).toMatchObject({
        route: "anthropic/claude-sonnet-4",
        name: "Claude Sonnet 4",
        supportsTools: true,
        contextLength: 200000,
      });

      await providers.setCatalogModelEnabled({
        provider: ModelProvider.VERCEL_GATEWAY,
        route: "anthropic/claude-sonnet-4",
        enabled: true,
      });
      await models.setFavorite({
        provider: ModelProvider.VERCEL_GATEWAY,
        modelId: "anthropic/claude-sonnet-4",
        favorite: true,
      });

      const listed = await models.listModels({});
      expect(listed.providers?.vercelGateway?.configured).toBe(true);
      expect(
        listed.models.find(
          (m) => m.id === "vercel_gateway:anthropic/claude-sonnet-4",
        ),
      ).toMatchObject({
        provider: ModelProvider.VERCEL_GATEWAY,
        lab: "Anthropic",
        favorite: true,
        configured: true,
        supportsTools: true,
        inputCapabilities: [
          InputCapability.TEXT,
          InputCapability.IMAGE,
          InputCapability.FILE,
        ],
      });

      await agent.sendMessage({
        sessionId: id,
        content: "Hi Vercel",
        settings: { model: "vercel_gateway:anthropic/claude-sonnet-4" },
      });
      const state = await waitForActivation(id);
      expect(state.history?.at(-1)?.content).toBe("Hello from OpenRouter.");
    } finally {
      await agentRuntime.deleteSession(TEST_USER_ID, id);
    }
  });

  test("listModels queries Ollama, gateways, and ChatGPT in parallel and reuses warm caches", async () => {
    const { rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { saveChatGptCredential } = await import("../../src/db/chatgpt");
    const { DATA_ROOT } = await import("../../src/db/constants");
    const { invalidateOllamaClientCache } = await import(
      "../../src/models/ollamaClient"
    );
    const { vercelGatewayCatalog } = await import(
      "../../src/models/openRouterModels"
    );
    let ollamaTags = 0;
    let openrouterFetches = 0;
    let chatgptFetches = 0;
    let arrived = 0;
    let releaseBarrier!: () => void;
    const allArrived = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const markArrived = () => {
      arrived++;
      if (arrived === 3) releaseBarrier();
      return allArrived;
    };
    const baseFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/api/tags")) {
          ollamaTags++;
          await markArrived();
          return baseFetch(input, init);
        }
        if (url === "https://openrouter.ai/api/v1/models") {
          openrouterFetches++;
          await markArrived();
          return baseFetch(input, init);
        }
        if (url === "https://api.openai.com/v1/models") {
          chatgptFetches++;
          await markArrived();
          return Response.json({
            models: [
              {
                slug: "gpt-fast",
                display_name: "GPT Fast",
                visibility: "list",
              },
            ],
          });
        }
        return baseFetch(input, init);
      },
      { preconnect: baseFetch.preconnect },
    );

    try {
      setOllamaHost("http://ollama.parallel.test");
      invalidateOllamaClientCache();
      setOpenRouterApiKey("sk-or-parallel");
      openRouterCatalog.reset();
      vercelGatewayCatalog.reset();
      setOpenRouterModelEnabled(
        normalizeCatalog({
          data: [
            {
              id: "openai/gpt-5.6-terra",
              name: "OpenAI: GPT-5.6 Terra",
              created: 1700000000,
              architecture: {
                input_modalities: ["text"],
                output_modalities: ["text"],
              },
            },
          ],
        })[0]!,
        true,
      );
      saveChatGptCredential(TEST_USER_ID, {
        clientId: "cid",
        subject: "sub",
        email: "a@example.com",
        name: "A",
        picture: null,
        accessToken: "tok",
        refreshToken: "ref",
        idToken: "id",
        scopes: ["chatgpt.tokens.use.direct"],
        expiresAt: Date.now() + 3_600_000,
      });

      const { models } = rpc();
      // All three providers must reach the barrier concurrently or this stalls.
      const first = await models.listModels({});
      expect(arrived).toBe(3);
      expect(
        first.models.some((m) => m.provider === ModelProvider.OLLAMA),
      ).toBe(true);
      expect(
        first.models.some((m) => m.provider === ModelProvider.OPENROUTER),
      ).toBe(true);
      expect(
        first.models.some((m) => m.provider === ModelProvider.CHATGPT),
      ).toBe(true);
      expect([ollamaTags, openrouterFetches, chatgptFetches]).toEqual([
        1, 1, 1,
      ]);

      const second = await models.listModels({});
      expect(second.models.length).toBe(first.models.length);
      expect([ollamaTags, openrouterFetches, chatgptFetches]).toEqual([
        1, 1, 1,
      ]);
    } finally {
      releaseBarrier();
      globalThis.fetch = baseFetch;
      rmSync(join(DATA_ROOT, "chatgpt", `${TEST_USER_ID}.json`), {
        force: true,
      });
    }
  });
});
