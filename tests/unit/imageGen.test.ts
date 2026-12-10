import { describe, expect, test } from "bun:test";
import {
  ensureUserData,
  getAttachment,
  setOpenRouterApiKey,
  setVercelGatewayApiKey,
} from "../../src/db/index";
import { getUsageDashboard } from "../../src/db/usage";
import { updateUserPreferences } from "../../src/db/userPreferences";
import { ImageProvider as WireImageProvider } from "../../src/gen/euler/v1/preferences_pb";
import {
  generateAndStoreImage,
  listImageModels,
  resetImageModelCaches,
} from "../../src/imageGen/index";
import {
  openRouterImageProvider,
  vercelGatewayImageProvider,
} from "../../src/imageGen/providers";
import { seedSession } from "../support/factories";
import { TINY_PNG_BASE64, TINY_PNG_BYTES } from "../support/model";
import { net } from "../support/net";
import { newUser } from "../support/users";

const OPENROUTER_IMAGE_MODELS = {
  data: [
    {
      id: "black-forest-labs/flux.2-pro",
      name: "Black Forest Labs: FLUX.2 Pro",
      supported_parameters: {
        aspect_ratio: { values: ["1:1", "16:9"] },
      },
    },
    {
      id: "google/gemini-2.5-flash-image",
      name: "Google: Gemini 2.5 Flash Image",
      supported_parameters: {
        aspect_ratio: { values: ["1:1", "4:3"] },
      },
    },
  ],
};

const VERCEL_MODELS = {
  data: [
    {
      id: "bfl/flux-2-pro",
      name: "FLUX.2 Pro",
      type: "image",
      modalities: { output: ["image"] },
    },
    {
      id: "google/gemini-2.5-flash-image",
      name: "Gemini 2.5 Flash Image",
      type: "language",
      modalities: { output: ["text", "image"] },
    },
    {
      id: "anthropic/claude-sonnet-4",
      name: "Claude Sonnet 4",
      type: "language",
      modalities: { output: ["text"] },
    },
  ],
};

function registerCatalogRoutes() {
  const counts = { openrouter: 0, vercel: 0 };
  net.on("https://openrouter.ai/api/v1/images/models", () => {
    counts.openrouter += 1;
    return Response.json(OPENROUTER_IMAGE_MODELS);
  });
  net.on("https://ai-gateway.vercel.sh/v1/models", () => {
    counts.vercel += 1;
    return Response.json(VERCEL_MODELS);
  });
  return counts;
}

function usageTotals(ownerUuid: string) {
  return getUsageDashboard(ownerUuid, {
    days: 7,
    providers: [],
    grouping: "model",
    sorting: [{ column: "spend", direction: "descending" }],
    page: 1,
  });
}

describe("imageGen providers and core", () => {
  test("lists, filters, and caches models from OpenRouter and Vercel AI Gateway", async () => {
    const user = newUser();
    const counts = registerCatalogRoutes();

    const first = await listImageModels();
    expect(first.error).toBeUndefined();
    expect(
      first.models.map((m) => `${m.provider}:${m.id}:${m.endpoint}`),
    ).toEqual([
      "openrouter:black-forest-labs/flux.2-pro:images",
      "openrouter:google/gemini-2.5-flash-image:images",
      "vercel_gateway:bfl/flux-2-pro:images",
      "vercel_gateway:google/gemini-2.5-flash-image:chat",
    ]);
    expect(first.models[0]?.aspectRatios).toEqual(["1:1", "16:9"]);
    expect(counts).toEqual({ openrouter: 1, vercel: 1 });

    // Second lookup and provider-filtered RPC reuse the cached catalogs.
    await listImageModels();
    const vercelOnly = await user.api.providers.listImageModels({
      provider: WireImageProvider.VERCEL_GATEWAY,
    });
    expect(vercelOnly.models.map((m) => m.id)).toEqual([
      "bfl/flux-2-pro",
      "google/gemini-2.5-flash-image",
    ]);
    expect(counts).toEqual({ openrouter: 1, vercel: 1 });
  });

  test("generates via OpenRouter by default when configured and stores a session attachment", async () => {
    const user = newUser();
    ensureUserData(user.id);
    const sessionId = seedSession(user.id);
    setOpenRouterApiKey("sk-or-image-test");
    registerCatalogRoutes();

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    net.on("https://openrouter.ai/api/v1/images", (req) => {
      calls.push({ url: req.url.href, body: req.json() });
      return Response.json({
        data: [{ b64_json: TINY_PNG_BASE64 }],
        usage: { cost: 0.03 },
      });
    });

    const result = await generateAndStoreImage({
      ownerUuid: user.id,
      sessionId,
      prompt: "A red lighthouse at dusk",
      aspectRatio: "16:9",
    });

    expect(result.provider).toBe("openrouter");
    expect(result.model).toBe("black-forest-labs/flux.2-pro");
    expect(result.attachment).toMatchObject({
      kind: "image",
      name: "a-red-lighthouse-at-dusk.png",
      mimeType: "image/png",
    });
    expect(calls).toEqual([
      {
        url: "https://openrouter.ai/api/v1/images",
        body: {
          model: "black-forest-labs/flux.2-pro",
          prompt: "A red lighthouse at dusk",
          image_config: { aspect_ratio: "16:9" },
        },
      },
    ]);

    const stored = getAttachment(user.id, result.attachment.id);
    expect(stored?.mimeType).toBe("image/png");
    expect(stored?.data.byteLength).toBe(TINY_PNG_BYTES.byteLength);

    expect(usageTotals(user.id).totals.cost).toBeCloseTo(0.03, 5);
  });

  test("routes Vercel AI Gateway image models to /images/generations and language models to /chat/completions", async () => {
    const user = newUser();
    ensureUserData(user.id);
    const sessionId = seedSession(user.id);
    setVercelGatewayApiKey("vck-test-key");
    registerCatalogRoutes();

    const calls: Array<{
      url: string;
      body: Record<string, unknown>;
      auth: string;
    }> = [];
    net.on("https://ai-gateway.vercel.sh/v1/images/generations", (req) => {
      calls.push({
        url: req.url.href,
        body: req.json(),
        auth: req.headers.get("Authorization") ?? "",
      });
      return Response.json({
        data: [{ b64_json: TINY_PNG_BASE64 }],
        usage: { cost: 0.04 },
      });
    });
    net.on("https://ai-gateway.vercel.sh/v1/chat/completions", (req) => {
      calls.push({
        url: req.url.href,
        body: req.json(),
        auth: req.headers.get("Authorization") ?? "",
      });
      return Response.json({
        choices: [
          {
            message: {
              images: [
                {
                  image_url: {
                    url: `data:image/png;base64,${TINY_PNG_BASE64}`,
                  },
                },
              ],
            },
          },
        ],
        usage: { cost: 0.02 },
      });
    });

    // Auto-falls back to Vercel when only Vercel is configured; picks image model first.
    const flux = await generateAndStoreImage({
      ownerUuid: user.id,
      sessionId,
      prompt: "Mountain lake",
      aspectRatio: "4:3",
    });
    expect(flux.provider).toBe("vercel_gateway");
    expect(flux.model).toBe("bfl/flux-2-pro");
    expect(flux.attachment.mimeType).toBe("image/png");

    // Selecting a multimodal language model routes through /chat/completions.
    updateUserPreferences(user.id, {
      image: {
        provider: "vercel_gateway",
        model: "google/gemini-2.5-flash-image",
      },
    });
    const gemini = await generateAndStoreImage({
      ownerUuid: user.id,
      sessionId,
      prompt: "Paper crane",
    });
    expect(gemini.provider).toBe("vercel_gateway");
    expect(gemini.model).toBe("google/gemini-2.5-flash-image");
    expect(gemini.attachment.mimeType).toBe("image/png");

    expect(calls).toEqual([
      {
        url: "https://ai-gateway.vercel.sh/v1/images/generations",
        body: {
          model: "bfl/flux-2-pro",
          prompt: "Mountain lake",
          n: 1,
          response_format: "b64_json",
          aspect_ratio: "4:3",
        },
        auth: "Bearer vck-test-key",
      },
      {
        url: "https://ai-gateway.vercel.sh/v1/chat/completions",
        body: {
          model: "google/gemini-2.5-flash-image",
          messages: [{ role: "user", content: "Paper crane" }],
          modalities: ["text", "image"],
        },
        auth: "Bearer vck-test-key",
      },
    ]);

    const usage = usageTotals(user.id);
    expect(usage.totals.cost).toBeCloseTo(0.06, 5);
    expect(
      usage.providers.find((p) => p.key === "vercel_gateway")?.cost,
    ).toBeCloseTo(0.06, 5);
  });

  test("fails cleanly when selected provider has no key or provider returns invalid bytes", async () => {
    const user = newUser();
    ensureUserData(user.id);
    const sessionId = seedSession(user.id);

    await expect(
      generateAndStoreImage({
        ownerUuid: user.id,
        sessionId,
        prompt: "Anything",
      }),
    ).rejects.toThrow(/No image generation provider is configured/);

    setOpenRouterApiKey("sk-or-test");
    updateUserPreferences(user.id, {
      image: { provider: "vercel_gateway", model: "" },
    });
    await expect(
      generateAndStoreImage({
        ownerUuid: user.id,
        sessionId,
        prompt: "Anything",
      }),
    ).rejects.toThrow(/Vercel AI Gateway is selected/);

    // Invalid (non-image) base64 bytes are rejected by magic-byte validation.
    net.json("https://openrouter.ai/api/v1/images", {
      data: [{ b64_json: Buffer.from("not-an-image").toString("base64") }],
    });
    await expect(
      openRouterImageProvider.generate({
        model: "black-forest-labs/flux.2-pro",
        prompt: "Bad bytes",
      }),
    ).rejects.toThrow(/unsupported image format/);

    // Remote URL download works and validates magic bytes.
    net.json("https://openrouter.ai/api/v1/images", {
      data: [{ url: "https://cdn.example.test/gen.png" }],
    });
    net.on(
      "https://cdn.example.test/gen.png",
      () =>
        new Response(TINY_PNG_BYTES, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        }),
    );
    const downloaded = await openRouterImageProvider.generate({
      model: "black-forest-labs/flux.2-pro",
      prompt: "From URL",
    });
    expect(downloaded.mimeType).toBe("image/png");
    expect(downloaded.data.byteLength).toBe(TINY_PNG_BYTES.byteLength);

    // Provider error message is surfaced cleanly.
    setVercelGatewayApiKey("vck-test");
    resetImageModelCaches();
    net.json("https://ai-gateway.vercel.sh/v1/models", VERCEL_MODELS);
    net.json(
      "https://ai-gateway.vercel.sh/v1/images/generations",
      { error: { message: "Quota exceeded" } },
      429,
    );
    await expect(
      vercelGatewayImageProvider.generate({
        model: "bfl/flux-2-pro",
        prompt: "Rate limited",
      }),
    ).rejects.toThrow("Quota exceeded");
  });
});
