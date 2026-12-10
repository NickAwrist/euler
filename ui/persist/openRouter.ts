import { ModelProvider } from "../../src/gen/euler/v1/models_pb";
import type { ModelCatalog } from "../../src/gen/euler/v1/providers_pb";
import { providerClient } from "../lib/rpc";

export async function loadProviderBalance(
  provider: ModelProvider = ModelProvider.OPENROUTER,
  signal?: AbortSignal,
) {
  return providerClient.getProviderBalance({ provider }, { signal });
}

export async function loadModelCatalog(
  provider: ModelProvider,
  force = false,
): Promise<ModelCatalog | null> {
  const { catalog } = force
    ? await providerClient.refreshModelCatalog({ provider })
    : await providerClient.getModelCatalog({ provider });
  return catalog ?? null;
}

export async function setCatalogModelEnabled(params: {
  provider: ModelProvider;
  route: string;
  enabled: boolean;
}): Promise<void> {
  await providerClient.setCatalogModelEnabled(params);
}

export async function setCatalogSubscription(params: {
  provider: ModelProvider;
  publisherId: string;
  subscribed: boolean;
}): Promise<void> {
  await providerClient.setCatalogSubscription(params);
}

export async function trackCatalogPublisher(
  provider: ModelProvider,
  publisherId: string,
): Promise<void> {
  await providerClient.trackCatalogPublisher({ provider, publisherId });
}

export async function removeCatalogPublisher(
  provider: ModelProvider,
  publisherId: string,
): Promise<void> {
  await providerClient.removeCatalogPublisher({ provider, publisherId });
}
