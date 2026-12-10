import { expect, test } from "bun:test";
import { getOllamaHost, getOpenRouterApiKey } from "../../src/db";
import {
  ApiKeyProvider,
  OllamaContextWindow,
} from "../../src/gen/euler/v1/providers_pb";
import { useEnv } from "../support/env";
import { Code, rpc, rpcError } from "../support/rpc";
import { newUser } from "../support/users";

test("environment-managed Ollama host overrides storage, rejects writes, and unlocks when unset", async () => {
  const { api } = newUser();
  await api.providers.updateOllamaConfig({ host: "  http://saved.test  " });
  expect(getOllamaHost()).toBe("http://saved.test");

  useEnv({ ollamaHost: "http://environment.test" });
  expect(getOllamaHost()).toBe("http://environment.test");
  expect((await api.providers.getOllamaConfig({})).config?.host).toBe(
    "http://environment.test",
  );

  for (const host of ["", "http://replacement.test"]) {
    const rejected = await rpcError(api.providers.updateOllamaConfig({ host }));
    expect(rejected.code).toBe(Code.FailedPrecondition);
    expect(rejected.rawMessage).toBe(
      "This setting is managed by the environment.",
    );
  }
  // Saving an unchanged locked value is a no-op.
  await api.providers.updateOllamaConfig({ host: " http://environment.test " });

  useEnv({ ollamaHost: "" });
  expect(getOllamaHost()).toBe("http://saved.test");
  await api.providers.updateOllamaConfig({ host: "  " });
  expect(getOllamaHost()).toBe("");
});

test("environment-managed API keys redact secrets, reject writes, and unlock when unset", async () => {
  const { api } = newUser();
  await api.providers.setApiKey({
    provider: ApiKeyProvider.OPENROUTER,
    apiKey: "  sk-saved  ",
  });
  expect(getOpenRouterApiKey()).toBe("sk-saved");

  useEnv({ openrouterApiKey: "sk-env-secret" });
  expect(getOpenRouterApiKey()).toBe("sk-env-secret");
  const state = (
    await api.providers.getApiKey({ provider: ApiKeyProvider.OPENROUTER })
  ).state;
  expect(state).toMatchObject({ hasKey: true, environmentManaged: true });
  expect(JSON.stringify(state)).not.toContain("sk-env-secret");

  const rejected = await rpcError(
    api.providers.setApiKey({
      provider: ApiKeyProvider.OPENROUTER,
      apiKey: "sk-other",
    }),
  );
  expect(rejected.code).toBe(Code.FailedPrecondition);

  useEnv({ openrouterApiKey: "" });
  expect(getOpenRouterApiKey()).toBe("sk-saved");
  await api.providers.setApiKey({
    provider: ApiKeyProvider.OPENROUTER,
    apiKey: "   ",
  });
  expect(getOpenRouterApiKey()).toBe("");
});

test("environment ownership exposes only flags and leaves Ollama context window editable", async () => {
  const { api } = newUser();
  useEnv({ ollamaHost: "http://ollama.test" });
  expect(await rpc(null).preferences.getEnvironment({})).toMatchObject({
    ollamaHost: true,
  });

  const saved = await api.providers.setOllamaContextWindow({
    contextWindow: OllamaContextWindow.HIGH,
  });
  expect(saved.contextWindow).toBe(OllamaContextWindow.HIGH);
  expect((await api.providers.getOllamaConfig({})).contextWindow).toBe(
    OllamaContextWindow.HIGH,
  );
});
