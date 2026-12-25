import { expect, spyOn, test } from "bun:test";
import { saveChatGptCredential } from "../../src/db/chatgpt";
import { setOpenRouterModelEnabled } from "../../src/db/openrouter";
import {
  InputCapability,
  ModelProvider,
  Model_Availability,
} from "../../src/gen/euler/v1/models_pb";
import { ApiKeyProvider } from "../../src/gen/euler/v1/providers_pb";
import {
  type CatalogResult,
  normalizeCatalog,
  openRouterCatalog,
} from "../../src/models/openRouterModels";
import { watchEvents } from "../support/events";
import { T0 } from "../support/factories";
import { useScriptedModel } from "../support/model";
import { net } from "../support/net";
import { Code, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

const SAMPLE_CATALOG = {
  data: [
    {
      id: "example/test-model",
      name: "Example AI: Test Model",
      created: 1700000000,
      architecture: {
        input_modalities: ["text"],
        output_modalities: ["text"],
      },
    },
    {
      id: "openai/gpt-5.6-terra",
      name: "OpenAI: GPT-5.6 Terra",
      created: 1700000000,
      supported_parameters: ["tools"],
      context_length: 128000,
      pricing: { prompt: "0", completion: "0.000002" },
      architecture: {
        input_modalities: ["text", "image", "future-input"],
        output_modalities: ["text"],
      },
    },
  ],
};

test("listModels exposes provider-aware capabilities across Ollama and OpenRouter", async () => {
  const { api } = newUser();
  net.json(/\/api\/tags$/, {
    models: [
      {
        name: "llama3:latest",
        model: "llama3:latest",
        details: {
          parent_model: "",
          format: "gguf",
          family: "llama",
          families: ["llama"],
          parameter_size: "8B",
          quantization_level: "Q4_0",
        },
      },
    ],
  });
  net.json(/\/api\/show$/, {
    capabilities: ["completion", "vision", "tools"],
  });
  net.json("https://openrouter.ai/api/v1/models", SAMPLE_CATALOG);

  await api.providers.updateOllamaConfig({ host: "http://ollama.test" });
  let listed = await api.models.listModels({});
  expect(
    listed.models.find((model) => model.provider === ModelProvider.OLLAMA),
  ).toMatchObject({
    inputCapabilities: [InputCapability.TEXT, InputCapability.IMAGE],
    supportsTools: true,
  });
  expect(
    listed.models.some((model) => model.provider === ModelProvider.OPENROUTER),
  ).toBeFalse();

  await api.providers.setApiKey({
    provider: ApiKeyProvider.OPENROUTER,
    apiKey: "sk-or-api-test",
  });
  await api.providers.getModelCatalog({ provider: ModelProvider.OPENROUTER });
  await api.providers.setCatalogModelEnabled({
    provider: ModelProvider.OPENROUTER,
    route: "openai/gpt-5.6-terra",
    enabled: true,
  });
  listed = await api.models.listModels({});
  expect(
    listed.models.find(
      (model) => model.id === "openrouter:openai/gpt-5.6-terra",
    ),
  ).toMatchObject({
    configured: true,
    inputCapabilities: [InputCapability.TEXT, InputCapability.IMAGE],
  });
});

test("catalog RPCs manage activation, favorites, publisher tracking, and validation errors", async () => {
  const { api } = newUser();
  net.json("https://openrouter.ai/api/v1/models", SAMPLE_CATALOG);
  const route = "example/test-model";

  await api.providers.getModelCatalog({ provider: ModelProvider.OPENROUTER });
  await api.models.setFavorite({
    provider: ModelProvider.OPENROUTER,
    modelId: route,
    favorite: true,
  });
  expect(
    await rpcCode(
      api.models.setFavorite({
        provider: ModelProvider.OPENROUTER,
        modelId: `openrouter:${route}`,
        favorite: true,
      }),
    ),
  ).toBe(Code.InvalidArgument);

  await api.providers.setCatalogModelEnabled({
    provider: ModelProvider.OPENROUTER,
    route,
    enabled: true,
  });
  const catalog = await api.providers.getModelCatalog({
    provider: ModelProvider.OPENROUTER,
  });
  expect(catalog.catalog?.modelsByPublisher.example?.models).toMatchObject([
    { route, enabled: true, favorite: true },
  ]);

  expect(
    await rpcCode(
      api.providers.setCatalogModelEnabled({
        provider: ModelProvider.OPENROUTER,
        route: "unknown/model",
        enabled: true,
      }),
    ),
  ).toBe(Code.InvalidArgument);
  expect(
    await rpcCode(
      api.providers.trackCatalogPublisher({
        provider: ModelProvider.OPENROUTER,
        publisherId: "invented",
      }),
    ),
  ).toBe(Code.InvalidArgument);

  await api.providers.removeCatalogPublisher({
    provider: ModelProvider.OPENROUTER,
    publisherId: "example",
  });
  expect(
    await rpcCode(
      api.providers.removeCatalogPublisher({
        provider: ModelProvider.OPENROUTER,
        publisherId: "invented",
      }),
    ),
  ).toBe(Code.NotFound);
});

test("catalog outages expose UNVERIFIED availability, allow local edits, and reject batch variants", async () => {
  const { api } = newUser();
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
  await api.providers.setApiKey({
    provider: ApiKeyProvider.OPENROUTER,
    apiKey: "key",
  });

  let catalog: CatalogResult = {
    status: "unavailable",
    models: null,
    lastSuccessfulFetchAt: null,
    error: "offline",
  };
  const lookup = spyOn(openRouterCatalog, "get").mockImplementation(
    async () => catalog,
  );
  spyOn(openRouterCatalog, "peek").mockImplementation(() => catalog);

  let listed = await api.models.listModels({});
  expect(
    listed.models.find((m) => m.id === "openrouter:openai/test")?.availability,
  ).toBe(Model_Availability.UNVERIFIED);
  expect(
    await rpcCode(
      api.providers.setCatalogModelEnabled({
        provider: ModelProvider.OPENROUTER,
        route: "unknown/model",
        enabled: true,
      }),
    ),
  ).toBe(Code.Unavailable);

  lookup.mockClear();
  await api.providers.setCatalogModelEnabled({
    provider: ModelProvider.OPENROUTER,
    route: model.route,
    enabled: false,
  });
  expect(lookup).not.toHaveBeenCalled();

  setOpenRouterModelEnabled(model, true);
  catalog = {
    status: "fresh",
    models: [{ ...model, route: "openai/test:batch" }],
    lastSuccessfulFetchAt: T0,
    error: null,
  };
  listed = await api.models.listModels({});
  expect(
    listed.models.some((m) => m.id === "openrouter:openai/test"),
  ).toBeFalse();
  expect(
    await rpcCode(
      api.providers.setCatalogModelEnabled({
        provider: ModelProvider.OPENROUTER,
        route: "openai/test:batch",
        enabled: true,
      }),
    ),
  ).toBe(Code.InvalidArgument);
});

test("validates OpenRouter key configuration before enqueueing a turn", async () => {
  const { api } = newUser();
  const model = useScriptedModel({ configureKey: false });
  model.reply({ text: "Hello from OpenRouter." });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({});

  expect(
    await rpcCode(
      api.agent.sendMessage({
        sessionId,
        content: "Hello",
        settings: { model: model.id },
      }),
    ),
  ).toBe(Code.InvalidArgument);

  await api.providers.setApiKey({
    provider: ApiKeyProvider.OPENROUTER,
    apiKey: "sk-or-run-test",
  });
  await api.agent.sendMessage({
    sessionId,
    content: "Hello",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");

  const { session } = await api.sessions.getSession({ id: sessionId });
  expect(session?.history.at(-1)?.content).toBe("Hello from OpenRouter.");
});

test("Vercel AI Gateway shares catalog, balance, favorites, and streaming chat", async () => {
  const { api } = newUser();
  const model = useScriptedModel({ configureKey: false });
  model.reply({ text: "Hello from Vercel Gateway." });

  net.json("https://ai-gateway.vercel.sh/v1/credits", {
    balance: "12.50",
    total_used: "3.25",
  });
  net.json("https://ai-gateway.vercel.sh/v1/models", {
    data: [
      { id: "bfl/flux-2-pro", name: "FLUX.2 Pro", type: "image" },
      {
        id: "anthropic/claude-sonnet-4",
        name: "Claude Sonnet 4",
        type: "language",
        created: 1755815280,
        released: 1747872000,
        context_window: 200000,
        tags: ["reasoning", "tool-use", "vision"],
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        supported_parameters: ["tools", "reasoning"],
        pricing: { input: "0.000003", output: "0.000015" },
      },
      {
        id: "anthropic/claude-sonnet-4-batch",
        name: "Claude Sonnet 4 (Batch)",
        type: "language",
      },
    ],
  });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({});

  expect(
    await rpcCode(
      api.agent.sendMessage({
        sessionId,
        content: "Hello",
        settings: { model: "vercel_gateway:anthropic/claude-sonnet-4" },
      }),
    ),
  ).toBe(Code.InvalidArgument);

  await api.providers.setApiKey({
    provider: ApiKeyProvider.VERCEL_GATEWAY,
    apiKey: "vck-api-test",
  });
  const balance = await api.providers.getProviderBalance({
    provider: ModelProvider.VERCEL_GATEWAY,
  });
  expect(balance.accountBalance).toBeCloseTo(12.5, 4);
  expect(balance.keyUsage).toBeCloseTo(3.25, 4);

  const catalog = await api.providers.getModelCatalog({
    provider: ModelProvider.VERCEL_GATEWAY,
  });
  expect(catalog.catalog?.modelsByPublisher.bfl).toBeUndefined();
  // Batch routes reject chat requests, so the catalog leaves them out.
  expect(catalog.catalog?.modelsByPublisher.anthropic?.models).toHaveLength(1);
  expect(catalog.catalog?.modelsByPublisher.anthropic?.models[0]).toMatchObject(
    {
      route: "anthropic/claude-sonnet-4",
      name: "Claude Sonnet 4",
      supportsTools: true,
      contextLength: 200000,
    },
  );

  await api.providers.setCatalogModelEnabled({
    provider: ModelProvider.VERCEL_GATEWAY,
    route: "anthropic/claude-sonnet-4",
    enabled: true,
  });
  await api.models.setFavorite({
    provider: ModelProvider.VERCEL_GATEWAY,
    modelId: "anthropic/claude-sonnet-4",
    favorite: true,
  });

  const listed = await api.models.listModels({});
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

  await api.agent.sendMessage({
    sessionId,
    content: "Hi Vercel",
    settings: { model: "vercel_gateway:anthropic/claude-sonnet-4" },
  });
  await events.next((event) => event.payload.case === "activationEnded");
  const { session } = await api.sessions.getSession({ id: sessionId });
  expect(session?.history.at(-1)?.content).toBe("Hello from Vercel Gateway.");
});

test("listModels queries Ollama, OpenRouter, and ChatGPT in parallel and reuses warm caches", async () => {
  const user = newUser();
  let ollamaTags = 0;
  let openrouterFetches = 0;
  let chatgptFetches = 0;
  let arrived = 0;
  const barrier = Promise.withResolvers<void>();
  const markArrived = () => {
    arrived += 1;
    if (arrived === 3) barrier.resolve();
    return barrier.promise;
  };

  net.on(/\/api\/tags$/, async () => {
    ollamaTags += 1;
    await markArrived();
    return Response.json({
      models: [
        {
          name: "llama3:latest",
          model: "llama3:latest",
          details: {
            parent_model: "",
            format: "gguf",
            family: "llama",
            families: ["llama"],
            parameter_size: "8B",
            quantization_level: "Q4_0",
          },
        },
      ],
    });
  });
  net.json(/\/api\/show$/, {
    capabilities: ["completion", "vision", "tools"],
  });
  net.on("https://openrouter.ai/api/v1/models", async () => {
    openrouterFetches += 1;
    await markArrived();
    return Response.json(SAMPLE_CATALOG);
  });
  net.on("https://api.openai.com/v1/models", async () => {
    chatgptFetches += 1;
    await markArrived();
    return Response.json({
      models: [
        { slug: "gpt-fast", display_name: "GPT Fast", visibility: "list" },
      ],
    });
  });

  await user.api.providers.updateOllamaConfig({
    host: "http://ollama.parallel.test",
  });
  await user.api.providers.setApiKey({
    provider: ApiKeyProvider.OPENROUTER,
    apiKey: "sk-or-parallel",
  });
  setOpenRouterModelEnabled(normalizeCatalog(SAMPLE_CATALOG)[1]!, true);
  saveChatGptCredential(user.id, {
    clientId: "cid",
    subject: "sub",
    email: "a@example.com",
    name: "A",
    picture: null,
    accessToken: "tok",
    refreshToken: "ref",
    idToken: "id",
    scopes: ["chatgpt.tokens.use.direct"],
    expiresAt: Date.UTC(2099, 0, 1),
  });

  const first = await user.api.models.listModels({});
  expect(arrived).toBe(3);
  expect(first.models.some((m) => m.provider === ModelProvider.OLLAMA)).toBe(
    true,
  );
  expect(
    first.models.some((m) => m.provider === ModelProvider.OPENROUTER),
  ).toBe(true);
  expect(first.models.some((m) => m.provider === ModelProvider.CHATGPT)).toBe(
    true,
  );
  expect([ollamaTags, openrouterFetches, chatgptFetches]).toEqual([1, 1, 1]);

  const second = await user.api.models.listModels({});
  expect(second.models.length).toBe(first.models.length);
  expect([ollamaTags, openrouterFetches, chatgptFetches]).toEqual([1, 1, 1]);
});
