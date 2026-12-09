import {
  applyPublisherSubscriptions,
  listModelFavorites,
  listOpenRouterModels,
  listOpenRouterPublishers,
  refreshRegistryMetadata,
} from "../db/openrouter";
import type { CatalogProvider } from "../llm/types";
import { InputCapability } from "./modelCapabilities";
import { comparePublisherModels } from "./modelSort";
import { isNewModel } from "./newModels";
import {
  type CatalogModel,
  type CatalogResult,
  type GatewayCatalog,
  catalogForProvider,
  catalogFreshness,
  isBatchRoute,
  isInteractiveModel,
} from "./openRouterModels";
import { publisherName } from "./openRouterPublishers";

let syncedFetchAt = new WeakMap<GatewayCatalog, number>();

export function resetCatalogSyncState(): void {
  syncedFetchAt = new WeakMap();
}

export async function getCatalogPreferences(
  force = false,
  cachedOnly = false,
  service?: GatewayCatalog,
  provider: CatalogProvider = "openrouter",
  allowStale = false,
) {
  const target = service ?? catalogForProvider(provider);
  const sync = (catalog: CatalogResult) => {
    if (catalog.status === "fresh" && catalog.models) {
      refreshRegistryMetadata(catalog.models, provider);
      applyPublisherSubscriptions(catalog.models, provider);
      if (catalog.lastSuccessfulFetchAt !== null) {
        syncedFetchAt.set(target, catalog.lastSuccessfulFetchAt);
      }
    }
    return catalog;
  };
  if (cachedOnly) return target.peek();
  if (!force && allowStale) {
    const peeked = target.peek();
    if (peeked.models !== null) {
      if (peeked.status === "fresh") {
        if (
          peeked.lastSuccessfulFetchAt === null ||
          syncedFetchAt.get(target) !== peeked.lastSuccessfulFetchAt
        ) {
          return sync(peeked);
        }
        return peeked;
      }
      if (peeked.status === "stale") {
        void target
          .get(false)
          .then(sync)
          .catch(() => {});
      }
      return peeked;
    }
  }
  return sync(await target.get(force));
}
export function publisherModels(
  catalog: CatalogResult,
  publisherId: string,
  ownerUuid: string,
  provider: CatalogProvider = "openrouter",
) {
  const registered = listOpenRouterModels(provider).filter(
    (model) => model.publisher_id === publisherId,
  );
  const favorites = new Set(
    listModelFavorites(ownerUuid)
      .filter((row) => row.provider === provider)
      .map((row) => row.model_id),
  );
  const choices = new Map(registered.map((model) => [model.route, model]));
  const available = (catalog.models ?? []).filter(
    (model) => model.publisherId === publisherId && isInteractiveModel(model),
  );
  const availableRoutes = new Set(available.map((model) => model.route));
  const models = available.map((model) => ({
    ...model,
    enabled: choices.get(model.route)?.enabled === 1,
    favorite: favorites.has(model.route),
    availability: "available" as "available" | "unavailable" | "unverified",
    isNew: isNewModel(model.created),
  }));
  for (const saved of registered) {
    if (availableRoutes.has(saved.route)) continue;
    // Never present a saved batch route as an interactive selection.
    if (isBatchRoute(saved.route)) continue;
    models.push({
      route: saved.route,
      publisherId,
      name: saved.name,
      description: "",
      created: saved.catalog_created_at,
      contextLength: null,
      promptPricePerMillion: null,
      completionPricePerMillion: null,
      inputCapabilities: [InputCapability.Text],
      outputCapabilities: ["text"],
      supportsTools: false,
      enabled: saved.enabled === 1,
      favorite: favorites.has(saved.route),
      availability: catalog.models ? "unavailable" : "unverified",
      isNew: isNewModel(saved.catalog_created_at),
      reasoning: null,
    });
  }
  return models.sort(comparePublisherModels);
}
export function publisherOverview(
  catalog: CatalogResult,
  provider: CatalogProvider = "openrouter",
) {
  const selections = listOpenRouterModels(provider);
  return {
    catalog: catalogFreshness(catalog),
    publishers: listOpenRouterPublishers(provider).map((publisher) => ({
      id: publisher.id,
      name: publisher.name,
      subscribed: publisher.subscribed === 1,
      subscribedAt: publisher.subscribed_at,
      enabledCount: selections.filter(
        (model) => model.publisher_id === publisher.id && model.enabled === 1,
      ).length,
      recentCount:
        catalog.models === null
          ? null
          : catalog.models.filter(
              (model) =>
                model.publisherId === publisher.id &&
                isInteractiveModel(model) &&
                isNewModel(model.created),
            ).length,
    })),
  };
}
export function savedModelMetadata(
  model: ReturnType<typeof listOpenRouterModels>[number],
): Pick<CatalogModel, "route" | "publisherId" | "name" | "created"> {
  return {
    route: model.route,
    publisherId: model.publisher_id,
    name: model.name,
    created: model.catalog_created_at,
  };
}

export function catalogSettings(
  catalog: CatalogResult,
  ownerUuid: string,
  provider: CatalogProvider = "openrouter",
) {
  const overview = publisherOverview(catalog, provider);
  const tracked = new Set(overview.publishers.map((publisher) => publisher.id));
  const ids = new Set([
    ...tracked,
    ...(catalog.models ?? [])
      .filter(isInteractiveModel)
      .map((model) => model.publisherId),
  ]);
  return {
    ...overview,
    modelsByPublisher: Object.fromEntries(
      [...ids].map((id) => [
        id,
        publisherModels(catalog, id, ownerUuid, provider),
      ]),
    ),
    discoveredPublishers: discoveredPublishers(catalog, tracked),
  };
}

/** Every publisher with an interactive catalog model, or null without a catalog. */
export function discoveredPublishers(
  catalog: CatalogResult,
  tracked: ReadonlySet<string>,
) {
  if (catalog.models === null) return null;
  return [
    ...new Set(
      catalog.models
        .filter(isInteractiveModel)
        .map((model) => model.publisherId),
    ),
  ]
    .map((id) => ({ id, name: publisherName(id), tracked: tracked.has(id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
