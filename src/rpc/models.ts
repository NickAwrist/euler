import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { ServiceImpl } from "@connectrpc/connect";
import {
  getOpenRouterApiKey,
  getVercelGatewayApiKey,
  listOpenRouterModels,
} from "../db/index";
import {
  listModelFavorites,
  listOpenRouterPublishers,
  setModelFavorite,
} from "../db/openrouter";
import {
  InputCapability,
  type Model,
  ModelProvider,
  ModelSchema,
  type ModelService,
} from "../gen/euler/v1/models_pb";
import { type CatalogProvider, gatewayModelId } from "../llm/index";
import { ollamaContextLimit, ollamaReasoning } from "../llm/ollamaProvider";
import { chatGptModels, chatGptStatus } from "../models/chatgpt";
import { listOllamaModels } from "../models/ollamaClient";
import { openRouterRouteSchema } from "../models/openRouterModels";
import {
  getCatalogPreferences,
  publisherModels,
} from "../models/openRouterPreferences";
import { publisherName } from "../models/openRouterPublishers";
import {
  AVAILABILITY,
  inputCapabilities,
  reasoning,
} from "../models/openRouterWire";
import { OperationError } from "../observability/errors";
import { errorMessage } from "../utils/errors";
import { ownerOf } from "./context";

const PROVIDERS = {
  [ModelProvider.OLLAMA]: "ollama",
  [ModelProvider.OPENROUTER]: "openrouter",
  [ModelProvider.CHATGPT]: "chatgpt",
  [ModelProvider.VERCEL_GATEWAY]: "vercel_gateway",
} as const;

const WIRE_CATALOG_PROVIDER: Record<CatalogProvider, ModelProvider> = {
  openrouter: ModelProvider.OPENROUTER,
  vercel_gateway: ModelProvider.VERCEL_GATEWAY,
};

async function ollamaModels(owner: string, cached: boolean): Promise<Model[]> {
  const favorites = listModelFavorites(owner);
  const entries = await listOllamaModels({ cached });
  return entries.map(({ model, capabilities, contextLength }) => {
    const modified = new Date(model.modified_at);
    return create(ModelSchema, {
      id: model.name,
      name: model.name,
      provider: ModelProvider.OLLAMA,
      lab: "Ollama",
      favorite: favorites.some(
        (row) => row.provider === "ollama" && row.model_id === model.name,
      ),
      size: Number.isSafeInteger(model.size) ? BigInt(model.size) : undefined,
      modifiedAt: Number.isNaN(modified.getTime())
        ? undefined
        : timestampFromDate(modified),
      digest: model.digest,
      configured: true,
      inputCapabilities: [
        InputCapability.TEXT,
        ...(capabilities.includes("vision") ? [InputCapability.IMAGE] : []),
      ],
      supportsTools: capabilities.includes("tools"),
      reasoning: reasoning(ollamaReasoning(capabilities, model.details.family)),
      contextLimit: ollamaContextLimit(contextLength),
    });
  });
}

function hasGatewaySelections(provider: CatalogProvider): boolean {
  return (
    listOpenRouterModels(provider).some((model) => model.enabled === 1) ||
    listOpenRouterPublishers(provider).some(
      (publisher) => publisher.subscribed === 1,
    )
  );
}

async function gatewayModels(
  provider: CatalogProvider,
  owner: string,
  cached: boolean,
) {
  if (!hasGatewaySelections(provider)) return [];
  const catalog = await getCatalogPreferences(
    false,
    cached,
    undefined,
    provider,
    !cached,
  );
  // Discovery may have enabled the first model for a subscribed publisher.
  const publishers = new Set(
    listOpenRouterModels(provider)
      .filter((model) => model.enabled === 1)
      .map((model) => model.publisher_id),
  );
  return [...publishers]
    .flatMap((id) => publisherModels(catalog, id, owner, provider))
    .filter((model) => model.enabled && model.availability !== "unavailable")
    .map((model) =>
      create(ModelSchema, {
        id: gatewayModelId(provider, model.route),
        name: model.name,
        provider: WIRE_CATALOG_PROVIDER[provider],
        lab: publisherName(model.publisherId),
        route: model.route,
        publisherId: model.publisherId,
        favorite: model.favorite,
        isNew: model.isNew,
        created: timestampFromDate(new Date(model.created * 1000)),
        supportsTools: model.supportsTools,
        contextLength: model.contextLength ?? undefined,
        contextLimit: model.contextLength ?? undefined,
        promptPricePerMillion: model.promptPricePerMillion ?? undefined,
        completionPricePerMillion: model.completionPricePerMillion ?? undefined,
        availability: AVAILABILITY[model.availability],
        configured: true,
        inputCapabilities: inputCapabilities(model.inputCapabilities),
        reasoning: reasoning(model.reasoning),
      }),
    );
}

async function chatgptModels(owner: string, cached: boolean) {
  const favorites = listModelFavorites(owner);
  return (await chatGptModels(owner, { cached })).map((model) =>
    create(ModelSchema, {
      id: `chatgpt:${model.slug}`,
      name: model.display_name,
      provider: ModelProvider.CHATGPT,
      lab: "OpenAI",
      favorite: favorites.some(
        (row) => row.provider === "chatgpt" && row.model_id === model.slug,
      ),
      configured: true,
      inputCapabilities: [InputCapability.TEXT],
      supportsTools: true,
      reasoning: reasoning(model.reasoning),
      contextLimit: model.contextWindow ?? undefined,
    }),
  );
}

/** Preloads configured gateway catalogs at server startup so early ListModels calls hit warm memory. */
export async function warmModelCatalogs(): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (getOpenRouterApiKey().length > 0 && hasGatewaySelections("openrouter")) {
    tasks.push(
      getCatalogPreferences(false, false, undefined, "openrouter").catch(
        () => {},
      ),
    );
  }
  if (
    getVercelGatewayApiKey().length > 0 &&
    hasGatewaySelections("vercel_gateway")
  ) {
    tasks.push(
      getCatalogPreferences(false, false, undefined, "vercel_gateway").catch(
        () => {},
      ),
    );
  }
  await Promise.all(tasks);
}

export const modelService: ServiceImpl<typeof ModelService> = {
  async listModels(request, context) {
    const owner = ownerOf(context);
    const cached = request.cachedCatalog;
    const openrouterConfigured = getOpenRouterApiKey().length > 0;
    const vercelGatewayConfigured = getVercelGatewayApiKey().length > 0;
    const chatgptConfigured = chatGptStatus(owner).planEnabled;

    const [ollamaResult, openrouter, vercelGateway, chatgptResult] =
      await Promise.all([
        ollamaModels(owner, cached).then(
          (models) => ({ models, error: undefined as string | undefined }),
          (error) => ({ models: [] as Model[], error: errorMessage(error) }),
        ),
        openrouterConfigured
          ? gatewayModels("openrouter", owner, cached)
          : Promise.resolve([]),
        vercelGatewayConfigured
          ? gatewayModels("vercel_gateway", owner, cached)
          : Promise.resolve([]),
        chatgptConfigured
          ? chatgptModels(owner, cached).then(
              (models) => ({ models, error: undefined as string | undefined }),
              (error) => ({
                models: [] as Model[],
                error: errorMessage(error),
              }),
            )
          : Promise.resolve({
              models: [] as Model[],
              error: undefined as string | undefined,
            }),
      ]);

    return {
      models: [
        ...ollamaResult.models,
        ...openrouter,
        ...vercelGateway,
        ...chatgptResult.models,
      ],
      providers: {
        chatgpt: { configured: chatgptConfigured, error: chatgptResult.error },
        ollama: {
          connected: ollamaResult.error === undefined,
          error: ollamaResult.error,
        },
        openrouter: { configured: openrouterConfigured },
        vercelGateway: { configured: vercelGatewayConfigured },
      },
    };
  },
  setFavorite(request, context) {
    const owner = ownerOf(context);
    const provider = PROVIDERS[request.provider as keyof typeof PROVIDERS];
    const modelId = request.modelId.trim();
    if (
      (provider === "openrouter" || provider === "vercel_gateway") &&
      (modelId.startsWith(`${provider}:`) ||
        !openRouterRouteSchema.safeParse(modelId).success)
    )
      throw new OperationError("INVALID_REQUEST", {
        message: "Use a raw model route",
      });
    setModelFavorite(owner, provider, modelId, request.favorite);
    return {};
  },
};
