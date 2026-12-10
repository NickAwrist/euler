import type {
  ListModelsResponse,
  ModelProvider,
} from "../../src/gen/euler/v1/models_pb";
import { modelClient } from "../lib/rpc";

export async function listModels(
  cachedCatalog = false,
): Promise<ListModelsResponse> {
  return modelClient.listModels({ cachedCatalog });
}

export async function setModelFavorite(params: {
  provider: ModelProvider;
  modelId: string;
  favorite: boolean;
}): Promise<void> {
  await modelClient.setFavorite(params);
}
