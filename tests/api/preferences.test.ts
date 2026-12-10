import { expect, test } from "bun:test";
import { ModelProvider } from "../../src/gen/euler/v1/models_pb";
import { Appearance_Theme } from "../../src/gen/euler/v1/preferences_pb";
import { preferences as toProto } from "../../src/preferences/wire";
import { userPreferencesSchema } from "../../src/schemas/userPreferences";
import { net } from "../support/net";
import { Code, rpc, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

test("preferences require identity, isolate users, merge partial patches, and reject invalid writes", async () => {
  const mine = newUser().api.preferences;
  const theirs = newUser().api.preferences;

  expect(await rpcCode(rpc(null).preferences.getPreferences({}))).toBe(
    Code.InvalidArgument,
  );
  expect((await mine.getPreferences({})).preferences).toEqual(
    toProto(userPreferencesSchema.parse({})),
  );

  await mine.updatePreferences({
    settings: { defaultModel: "model-a", name: "Nick" },
    appearance: { theme: Appearance_Theme.NORD },
    layout: { sidebarCollapsed: true },
  });
  await mine.updatePreferences({ settings: { showDebugButton: true } });

  const saved = (await mine.getPreferences({})).preferences;
  expect(saved?.settings).toMatchObject({
    defaultModel: "model-a",
    name: "Nick",
    showDebugButton: true,
  });
  expect(saved?.appearance?.theme).toBe(Appearance_Theme.NORD);
  expect(saved?.layout?.sidebarCollapsed).toBe(true);
  expect(
    (await theirs.getPreferences({})).preferences?.settings?.defaultModel,
  ).toBe("");

  await theirs.updatePreferences({ settings: { defaultModel: "model-b" } });
  expect(
    (await mine.getPreferences({})).preferences?.settings?.defaultModel,
  ).toBe("model-a");

  await mine.updatePreferences({ settings: { systemPrompt: "Be brief." } });
  expect(
    (await mine.getPreferences({})).preferences?.settings?.systemPrompt,
  ).toBe("Be brief.");
  await mine.updatePreferences({ settings: { systemPrompt: "" } });
  expect(
    (await mine.getPreferences({})).preferences?.settings?.systemPrompt,
  ).toBeUndefined();

  for (const patch of [
    { appearance: { theme: 99 as Appearance_Theme } },
    { layout: { artifactWidth: 100 } },
    { appearance: { sidebarAnimationMs: 601 } },
    { settings: { name: "n".repeat(1001) } },
  ]) {
    expect(await rpcCode(mine.updatePreferences(patch))).toBe(
      Code.InvalidArgument,
    );
  }
  expect(
    (await mine.getPreferences({})).preferences?.settings?.defaultModel,
  ).toBe("model-a");
});

test("model favorites are scoped to the requesting user", async () => {
  const a = newUser().api;
  const b = newUser().api;
  await a.providers.updateOllamaConfig({ host: "http://ollama.test" });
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

  await a.models.setFavorite({
    provider: ModelProvider.OLLAMA,
    modelId: "llama3:latest",
    favorite: true,
  });

  for (const [client, expected] of [
    [a, true],
    [b, false],
  ] as const) {
    const { models } = await client.models.listModels({});
    expect(models.find((model) => model.id === "llama3:latest")?.favorite).toBe(
      expected,
    );
  }
});
