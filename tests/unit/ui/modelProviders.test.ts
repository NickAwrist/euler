import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  InputCapability,
  ModelProvider,
  ModelSchema,
} from "../../../src/gen/euler/v1/models_pb";
import { groupModelProviders } from "../../../ui/components/modelProviders";
import type { ModelOption } from "../../../ui/types";

describe("groupModelProviders icon mapping", () => {
  const makeModel = (
    provider: "ollama" | "openrouter" | "vercel_gateway",
    lab: string,
    route?: string,
    name = "Test Model",
  ): ModelOption =>
    create(ModelSchema, {
      id: `${provider}:${route ?? lab}`,
      name,
      provider:
        provider === "ollama"
          ? ModelProvider.OLLAMA
          : provider === "vercel_gateway"
            ? ModelProvider.VERCEL_GATEWAY
            : ModelProvider.OPENROUTER,
      lab,
      route,
      inputCapabilities: [InputCapability.TEXT],
    });

  test("resolves provider icons by route org, lab-name fallback, Ollama, or undefined for unknown labs", () => {
    const models = [
      // Route-org hit
      makeModel("openrouter", "Anthropic", "anthropic/claude-3.5-sonnet"),
      makeModel("openrouter", "xAI", "x-ai/grok-4.5"),
      makeModel("openrouter", "Meta", "meta-llama/llama-3.3-70b"),
      // Lab-name fallback when route org has no icon mapping
      makeModel("openrouter", "Google", "custom-org/gemini-2.5-flash"),
      // Ollama built-in icon
      makeModel("ollama", "Ollama", undefined, "llama3"),
      // Unknown lab -> undefined
      makeModel("openrouter", "Cohere", "cohere/command-r"),
    ];
    const providers = groupModelProviders(models);
    const byName = new Map(providers.map((p) => [p.name, p.iconUrl]));

    expect(byName.get("Anthropic")).toBe("/icons/providers/claude.svg");
    expect(byName.get("xAI")).toBe("/icons/providers/xai.svg");
    expect(byName.get("Meta")).toBe("/icons/providers/meta.svg");
    expect(byName.get("Google")).toBe("/icons/providers/gemini.svg");
    expect(byName.get("Ollama")).toBe("/icons/ollama.svg");
    expect(byName.get("Cohere")).toBeUndefined();
  });

  test("groups Vercel AI Gateway models with lab icons and disambiguates overlapping labs", () => {
    const single = groupModelProviders([
      makeModel("vercel_gateway", "Anthropic", "anthropic/claude-sonnet-4"),
    ]);
    expect(single).toHaveLength(1);
    expect(single[0]?.id).toBe("vercel_gateway:anthropic");
    expect(single[0]?.name).toBe("Anthropic");
    expect(single[0]?.iconUrl).toBe("/icons/providers/claude.svg");

    const both = groupModelProviders([
      makeModel("openrouter", "Anthropic", "anthropic/claude-sonnet-4"),
      makeModel("vercel_gateway", "Anthropic", "anthropic/claude-sonnet-4"),
    ]);
    expect(both.map((p) => p.name)).toEqual([
      "Anthropic (OpenRouter)",
      "Anthropic (Vercel)",
    ]);
  });
});
