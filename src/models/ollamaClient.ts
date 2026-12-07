import { type ListResponse, Ollama } from "ollama";
import { getOllamaHost } from "../db/index";
import { providerHostConfig } from "./providerHostConfig";

const OLLAMA_MODELS_TTL_MS = 30_000;

export type OllamaModelEntry = {
  model: ListResponse["models"][number];
  capabilities: string[];
};

let cached: { hostKey: string; client: Ollama } | null = null;
let modelCache: {
  hostKey: string;
  entries: readonly OllamaModelEntry[];
  fetchedAt: number;
} | null = null;
let modelInFlight: {
  hostKey: string;
  promise: Promise<readonly OllamaModelEntry[]>;
} | null = null;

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

async function fetchOllamaModels(
  key: string,
  now: () => number,
): Promise<readonly OllamaModelEntry[]> {
  if (modelInFlight && modelInFlight.hostKey === key) {
    return modelInFlight.promise;
  }
  const client = getOllamaClient();
  const promise = (async () => {
    const { models } = await client.list();
    const shown = await Promise.allSettled(
      models.map((model) => client.show({ model: model.name })),
    );
    const entries = models.map((model, index) => {
      const details = shown[index];
      const capabilities =
        details?.status === "fulfilled" &&
        Array.isArray(details.value.capabilities)
          ? details.value.capabilities
          : [];
      return { model, capabilities };
    });
    if (cacheKey() === key) {
      modelCache = { hostKey: key, entries, fetchedAt: now() };
    }
    return entries;
  })();
  modelInFlight = { hostKey: key, promise };
  try {
    return await promise;
  } finally {
    if (modelInFlight?.promise === promise) modelInFlight = null;
  }
}

/** Lists Ollama models with capabilities, using a short TTL cache and stale-while-revalidate. */
export async function listOllamaModels(options?: {
  cached?: boolean;
  now?: () => number;
}): Promise<readonly OllamaModelEntry[]> {
  const key = cacheKey();
  const now = options?.now ?? Date.now;
  if (modelCache && modelCache.hostKey === key) {
    const fresh = now() - modelCache.fetchedAt < OLLAMA_MODELS_TTL_MS;
    if (fresh || options?.cached) {
      return modelCache.entries;
    }
    void fetchOllamaModels(key, now).catch(() => {});
    return modelCache.entries;
  }
  return fetchOllamaModels(key, now);
}

export function invalidateOllamaClientCache(): void {
  cached = null;
  modelCache = null;
  modelInFlight = null;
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
