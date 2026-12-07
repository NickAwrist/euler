import { type ListResponse, Ollama } from "ollama";
import { getOllamaHost } from "../db/index";
import { providerHostConfig } from "./providerHostConfig";
import { KeyedTtlCache } from "./ttlCache";

const OLLAMA_MODELS_TTL_MS = 30_000;

export type OllamaModelEntry = {
  model: ListResponse["models"][number];
  capabilities: string[];
};

let cached: { hostKey: string; client: Ollama } | null = null;
const modelCache = new KeyedTtlCache<readonly OllamaModelEntry[]>(
  OLLAMA_MODELS_TTL_MS,
  false,
);

function cacheKey(): string {
  return getOllamaHost() || "__default__";
}

/** Singleton client for the configured Ollama base URL (default matches ollama-js: http://127.0.0.1:11434). */
export function getOllamaClient(): Ollama {
  const key = cacheKey();
  if (!cached || cached.hostKey !== key) {
    const stored = getOllamaHost();
    const client = stored ? new Ollama({ host: stored }) : new Ollama();
    cached = { hostKey: key, client };
  }
  return cached.client;
}

/** Lists Ollama models with capabilities using a short TTL cache and in-flight dedupe. */
export async function listOllamaModels(options?: {
  cached?: boolean;
  now?: () => number;
}): Promise<readonly OllamaModelEntry[]> {
  const key = cacheKey();
  return modelCache.get(
    key,
    async () => {
      const client = getOllamaClient();
      const { models } = await client.list();
      const shown = await Promise.allSettled(
        models.map((model) => client.show({ model: model.name })),
      );
      return models.map((model, index) => {
        const details = shown[index];
        const capabilities =
          details?.status === "fulfilled" &&
          Array.isArray(details.value.capabilities)
            ? details.value.capabilities
            : [];
        return { model, capabilities };
      });
    },
    {
      cached: options?.cached,
      now: options?.now,
      canCommit: () => cacheKey() === key,
    },
  );
}

export function clearOllamaModelCache(): void {
  modelCache.clear();
}

export function invalidateOllamaClientCache(): void {
  cached = null;
  modelCache.clear();
}

/** The base URL ollama-js derives from `host`, or its default without one. */
export function normalizeOllamaHost(host = ""): string {
  // ollama-js keeps its normalized host on an untyped `config` field.
  const client = host ? new Ollama({ host }) : new Ollama();
  return (client as unknown as { config: { host: string } }).config.host;
}

export function getOllamaHostConfig(): {
  host: string;
  effectiveHost: string;
} {
  return providerHostConfig({
    host: getOllamaHost(),
    fallbackHost: normalizeOllamaHost(),
    normalize: normalizeOllamaHost,
  });
}
