import { expect, test } from "bun:test";
import { toBinary } from "@bufbuild/protobuf";
import { getOpenRouterApiKey } from "../../src/db";
import { ModelProvider } from "../../src/gen/euler/v1/models_pb";
import {
  ApiKeyProvider,
  GetApiKeyResponseSchema,
} from "../../src/gen/euler/v1/providers_pb";
import { Code, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

const provider = ApiKeyProvider.OPENROUTER;

test("balance requires a configured key", async () => {
  const { api } = newUser();
  expect(
    await rpcCode(
      api.providers.getProviderBalance({ provider: ModelProvider.OPENROUTER }),
    ),
  ).toBe(Code.InvalidArgument);
  expect(
    await rpcCode(
      api.providers.getProviderBalance({
        provider: ModelProvider.VERCEL_GATEWAY,
      }),
    ),
  ).toBe(Code.InvalidArgument);
});

test("API keys save trimmed, stay redacted on read, clear, and reject invalid input", async () => {
  const { api } = newUser();
  expect(
    (await api.providers.getApiKey({ provider })).state?.hasKey,
  ).toBeFalse();

  const saved = await api.providers.setApiKey({
    provider,
    apiKey: "  sk-or-test-key-12345  ",
  });
  expect(saved.state?.hasKey).toBeTrue();
  expect(getOpenRouterApiKey()).toBe("sk-or-test-key-12345");

  const read = await api.providers.getApiKey({ provider });
  expect(
    Buffer.from(toBinary(GetApiKeyResponseSchema, read)).toString(),
  ).not.toContain("sk-or-test-key-12345");
  expect(read.state?.hasKey).toBeTrue();

  await api.providers.setApiKey({ provider, apiKey: "sk-or-new-key-6789" });
  expect(getOpenRouterApiKey()).toBe("sk-or-new-key-6789");

  await api.providers.setApiKey({ provider, apiKey: "" });
  expect(getOpenRouterApiKey()).toBe("");
  expect(
    (await api.providers.getApiKey({ provider })).state?.hasKey,
  ).toBeFalse();

  await api.providers.setApiKey({ provider });
  expect(getOpenRouterApiKey()).toBe("");

  expect(await rpcCode(api.providers.getApiKey({}))).toBe(Code.InvalidArgument);
  expect(
    await rpcCode(
      api.providers.setApiKey({ provider, apiKey: "k".repeat(513) }),
    ),
  ).toBe(Code.InvalidArgument);
});
