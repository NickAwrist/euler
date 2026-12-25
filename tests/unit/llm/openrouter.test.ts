import { describe, expect, test } from "bun:test";
import { RunContext } from "../../../src/RunContext";
import { BaseAgent } from "../../../src/agents/BaseAgent";
import { setVercelGatewayApiKey } from "../../../src/db/index";
import {
  streamOpenRouterChat,
  streamVercelGatewayChat,
} from "../../../src/llm/openRouterProvider";
import type { LlmStreamChunk } from "../../../src/llm/types";
import { permissionService } from "../../../src/permissions/PermissionService";
import { useScriptedModel } from "../../support/model";

function sseData(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function collect(slug: string): Promise<LlmStreamChunk[]> {
  const stream = await streamOpenRouterChat({
    model: slug,
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
  });
  const chunks: LlmStreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe("OpenRouter provider", () => {
  test.each(["anthropic/claude-sonnet-4", "openai/gpt-5.4-mini"])(
    "uses default prompt caching only for Anthropic: %s",
    async (route) => {
      const model = useScriptedModel({ slug: route });
      model.reply({ text: "ok" });
      await collect(route);

      const body = model.requests[0]!.body;
      if (route.startsWith("anthropic/")) {
        expect(body.cache_control).toEqual({ type: "ephemeral" });
      } else {
        expect(body).not.toHaveProperty("cache_control");
      }
    },
  );

  test.each(["anthropic/claude-sonnet-4", "openai/gpt-5.4-mini"])(
    "asks Vercel AI Gateway to cache prompts only for Anthropic: %s",
    async (route) => {
      setVercelGatewayApiKey("vck-test");
      const model = useScriptedModel({ configureKey: false });
      model.reply({ text: "ok" });
      const stream = await streamVercelGatewayChat({
        model: route,
        messages: [{ role: "user", content: "Hello" }],
        tools: [],
      });
      for await (const _chunk of stream);

      const body = model.requests[0]!.body;
      expect(body).not.toHaveProperty("cache_control");
      if (route.startsWith("anthropic/")) {
        expect(body).toHaveProperty("providerOptions", {
          gateway: { caching: "auto" },
        });
      } else {
        expect(body).not.toHaveProperty("providerOptions");
      }
    },
  );

  test("streams content, usage, and authenticated provider metadata", async () => {
    const model = useScriptedModel({ apiKey: "sk-or-secret-test" });
    model.reply({
      text: ["Hello", " from OpenRouter."],
      usage: {
        prompt_tokens: 10,
        prompt_tokens_details: { cached_tokens: 8 },
        completion_tokens: 5,
        total_tokens: 15,
        cost: 0.00042,
      },
    });

    const chunks = await collect(model.slug);
    expect(chunks.map((chunk) => chunk.contentDelta ?? "").join("")).toBe(
      "Hello from OpenRouter.",
    );
    expect(chunks.at(-1)?.metrics).toMatchObject({
      cost: 0.00042,
      promptTokens: 10,
      cachedTokens: 8,
      outputTokens: 5,
    });
    expect(chunks.at(-1)?.metrics?.outputDurationMs).toBeGreaterThanOrEqual(0);
    expect(chunks.at(-1)?.metrics?.tokensPerSecond).toBeGreaterThan(0);

    const request = model.requests[0]!;
    expect(request.headers.get("authorization")).toBe(
      "Bearer sk-or-secret-test",
    );
    expect(request.body.model).toBe(model.slug);
    expect(request.body.stream).toBeTrue();
    expect(JSON.stringify(request.body)).not.toContain("sk-or-secret-test");
  });

  test("converts typed images to OpenRouter content parts", async () => {
    const model = useScriptedModel({ apiKey: "sk-or-image-test" });
    model.reply({ text: "A sample image." });
    const stream = await streamOpenRouterChat({
      model: model.slug,
      messages: [
        {
          role: "user",
          content: "Describe this image",
          images: [
            {
              id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              kind: "image",
              name: "sample.png",
              mimeType: "image/png",
              size: 3,
              data: "YWJj",
            },
          ],
        },
      ],
      tools: [],
    });
    for await (const _chunk of stream) {
      // Consume the response so the request is captured.
    }

    expect(model.requests[0]!.body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Describe this image" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,YWJj" },
          },
        ],
      },
    ]);
  });

  test("normalizes reasoning fields and split thinking tags", async () => {
    const model = useScriptedModel();
    model.reply(
      {
        sse: [
          sseData({
            choices: [
              { index: 0, delta: { reasoning: "Checking assumptions. " } },
            ],
          }),
          sseData({
            choices: [
              {
                index: 0,
                delta: {
                  reasoning_details: [
                    {
                      type: "reasoning.summary",
                      summary: "Comparing",
                      id: "reasoning-1",
                      format: "test",
                      index: 0,
                    },
                  ],
                },
              },
            ],
          }),
          sseData({
            choices: [
              {
                index: 0,
                delta: {
                  reasoning_details: [
                    {
                      type: "reasoning.summary",
                      summary: " options.",
                      id: "reasoning-1",
                      format: "test",
                      index: 0,
                    },
                  ],
                },
              },
            ],
          }),
          sseData({
            choices: [
              {
                index: 0,
                delta: { content: "Reasoned answer." },
                finish_reason: "stop",
              },
            ],
          }),
          "data: [DONE]\n\n",
        ],
      },
      {
        text: ["<tho", "ught>Private thought", "</thought>Public answer"],
      },
    );

    let chunks = await collect(model.slug);
    expect(chunks.map((chunk) => chunk.thinkingDelta ?? "").join("")).toBe(
      "Checking assumptions. Comparing options.",
    );
    expect(
      chunks.flatMap((chunk) => chunk.reasoningDetails ?? []),
    ).toHaveLength(1);
    expect(chunks.at(-1)?.reasoningDetails).toEqual([
      {
        type: "reasoning.summary",
        summary: "Comparing options.",
        id: "reasoning-1",
        format: "test",
        index: 0,
      },
    ]);

    chunks = await collect(model.slug);
    expect(chunks.map((chunk) => chunk.thinkingDelta ?? "").join("")).toBe(
      "Private thought",
    );
    expect(chunks.map((chunk) => chunk.contentDelta ?? "").join("")).toBe(
      "Public answer",
    );
  });

  test("records thinking time only for model calls that reason", async () => {
    const model = useScriptedModel();
    const thinkingDuration = async () => {
      const agent = new BaseAgent("test_agent", [], model.id, "Be concise.");
      const context = new RunContext(agent, permissionService.resolve());
      await agent.run("Hello", context);
      return context.steps.find((step) => step.kind === "llm_call")?.metrics
        ?.thinkingDurationMs;
    };

    model.reply(
      { text: "Reasoned answer.", reasoning: "Checking assumptions." },
      { text: "Plain answer." },
    );
    expect(await thinkingDuration()).toBeGreaterThanOrEqual(0);
    expect(await thinkingDuration()).toBeUndefined();
  });

  test("assembles tool fragments and preserves tool_call_id in the loop", async () => {
    const model = useScriptedModel();
    model.reply(
      {
        sse: [
          sseData({
            choices: [
              {
                index: 0,
                delta: {
                  reasoning_details: [
                    {
                      type: "reasoning.summary",
                      summary: "I should",
                      id: "tool-reasoning-1",
                      format: "test",
                      index: 0,
                    },
                  ],
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_test_1",
                      type: "function",
                      function: { name: "missing_", arguments: "" },
                    },
                  ],
                },
              },
            ],
          }),
          sseData({
            choices: [
              {
                index: 0,
                delta: {
                  reasoning_details: [
                    {
                      type: "reasoning.summary",
                      summary: " use a tool.",
                      id: "tool-reasoning-1",
                      format: "test",
                      index: 0,
                    },
                  ],
                },
              },
            ],
          }),
          sseData({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { name: "tool", arguments: '{"value":' },
                    },
                  ],
                },
              },
            ],
          }),
          sseData({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: "42}" } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
          "data: [DONE]\n\n",
        ],
      },
      { text: "Finished after tool." },
    );

    const agent = new BaseAgent("test_agent", [], model.id, "Be concise.");
    const context = new RunContext(agent, permissionService.resolve());

    expect(await agent.run("Use a tool", context)).toBe("Finished after tool.");
    expect(model.requests).toHaveLength(2);
    const secondMessages = model.requests[1]!.body.messages as Array<
      Record<string, unknown>
    >;
    expect(secondMessages.at(-1)).toEqual({
      role: "tool",
      content: "Error: tool missing_tool not found",
      tool_call_id: "call_test_1",
    });
    const assistantMessage = secondMessages.find(
      (message) => message.role === "assistant",
    );
    expect(assistantMessage?.reasoning_details).toEqual([
      {
        type: "reasoning.summary",
        summary: "I should use a tool.",
        id: "tool-reasoning-1",
        format: "test",
        index: 0,
      },
    ]);
    expect(assistantMessage?.reasoning).toBeUndefined();
    expect(
      agent.history.some(
        (message) =>
          message.reasoning !== undefined ||
          message.reasoning_details !== undefined,
      ),
    ).toBeFalse();
  });

  test("surfaces provider and stream errors without leaking the key", async () => {
    const apiKey = "sk-or-do-not-leak";
    const model = useScriptedModel({ apiKey });
    model.reply(
      { status: 401, message: "Invalid API key" },
      {
        sse: [
          sseData({ choices: [{ index: 0, delta: { content: "Hi" } }] }),
          "data: {not-json}\n\n",
        ],
      },
    );

    const authError = await collect(model.slug).catch((e: unknown) => e);
    expect(authError).toBeInstanceOf(Error);
    expect((authError as Error).message).toContain("Invalid API key");
    expect((authError as Error).message).not.toContain(apiKey);

    const streamError = await collect(model.slug).catch((e: unknown) => e);
    expect(streamError).toBeInstanceOf(Error);
    expect((streamError as Error).message).toContain(
      "invalid streaming response",
    );
    expect((streamError as Error).message).not.toContain(apiKey);
  });

  test("configures reasoning effort in payload when specified", async () => {
    const model = useScriptedModel();
    model.reply({ text: "a" }, { text: "b" }, { text: "c" });

    for (const reasoningEffort of ["high", "off", "on"] as const) {
      const stream = await streamOpenRouterChat({
        model: model.slug,
        messages: [{ role: "user", content: "Solve this" }],
        tools: [],
        reasoningEffort,
      });
      for await (const _chunk of stream) {
        // Consume stream.
      }
    }

    expect(model.requests[0]!.body.reasoning).toEqual({
      effort: "high",
      enabled: true,
    });
    expect(model.requests[1]!.body.reasoning).toEqual({
      enabled: false,
      effort: "none",
    });
    expect(model.requests[2]!.body.reasoning).toEqual({ enabled: true });
  });
});
