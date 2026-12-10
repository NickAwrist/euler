import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRUB_PREFIXES = [
  "EULER_",
  "OPENROUTER_",
  "OLLAMA_",
  "BRAVE_",
  "AI_GATEWAY_",
  "JINA_",
  "APNS_",
  "BACKEND_",
  "FRONTEND_",
  "DEPLOYCTL_",
];

for (const key of Object.keys(process.env)) {
  if (
    key === "LOG_LEVEL" ||
    SCRUB_PREFIXES.some((prefix) => key.startsWith(prefix))
  ) {
    delete process.env[key];
  }
}

export const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), "euler-test-"));

process.env.NODE_ENV = "test";
process.env.EULER_DB_PATH = ":memory:";
process.env.EULER_DATA_ROOT = TEST_DATA_ROOT;
process.env.LOG_LEVEL = "silent";
process.env.TZ = "UTC";

if (new Date(0).getTimezoneOffset() !== 0) {
  throw new Error(
    `Expected TZ=UTC in test preload, got offset ${new Date(0).getTimezoneOffset()}`,
  );
}

process.once("exit", () => {
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

type EnvConfig = typeof import("../../src/env").envConfig;

const envConfigRestores: Array<() => void> = [];
const processEnvRestores: Array<() => void> = [];

let cachedEnvConfig: EnvConfig | undefined;

async function loadEnvConfig(): Promise<EnvConfig> {
  if (!cachedEnvConfig) {
    cachedEnvConfig = (await import("../../src/env")).envConfig;
  }
  return cachedEnvConfig;
}

/**
 * Patches `envConfig` fields for the current test and restores them in `afterEach`.
 * Prefer this over mutating `process.env` because `envConfig` is read once at import.
 */
export function useEnv(patch: Partial<EnvConfig>, target?: EnvConfig): void {
  const config = target ?? cachedEnvConfig;
  if (!config) {
    throw new Error(
      "envConfig is not bound yet; ensure preload initialized env bindings",
    );
  }
  const previous = new Map<keyof EnvConfig, EnvConfig[keyof EnvConfig]>();
  for (const key of Object.keys(patch) as Array<keyof EnvConfig>) {
    previous.set(key, config[key]);
    (config as Record<string, unknown>)[key] = patch[key];
  }
  envConfigRestores.push(() => {
    for (const [key, value] of previous) {
      (config as Record<string, unknown>)[key] = value;
    }
  });
}

export function bindEnvConfig(config: EnvConfig): void {
  cachedEnvConfig = config;
}

/** Patches a `process.env` entry (such as `PATH` or `LOG_LEVEL`) and restores it in `afterEach`. */
export function useProcessEnv(key: string, value: string | undefined): void {
  const hadKey = Object.prototype.hasOwnProperty.call(process.env, key);
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  processEnvRestores.push(() => {
    if (!hadKey) delete process.env[key];
    else process.env[key] = previous;
  });
}

export function restoreEnv(): void {
  while (envConfigRestores.length > 0) envConfigRestores.pop()?.();
  while (processEnvRestores.length > 0) processEnvRestores.pop()?.();
}

export function wipeDataRoot(): void {
  if (!existsSync(TEST_DATA_ROOT)) {
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
  }
  for (const entry of readdirSync(TEST_DATA_ROOT)) {
    const full = join(TEST_DATA_ROOT, entry);
    if (entry === "workspaces" || entry === "workspace-trash") {
      for (const child of readdirSync(full)) {
        rmSync(join(full, child), { recursive: true, force: true });
      }
    } else {
      rmSync(full, { recursive: true, force: true });
    }
  }
  mkdirSync(join(TEST_DATA_ROOT, "workspaces"), { recursive: true });
  mkdirSync(join(TEST_DATA_ROOT, "workspace-trash"), { recursive: true });
}

export { loadEnvConfig };
