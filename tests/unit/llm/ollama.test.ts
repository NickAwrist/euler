import { expect, test } from "bun:test";
import { setOllamaHost } from "../../../src/db";
import { getUsageDashboard, recordUsage } from "../../../src/db/usage";
import { OllamaContextWindow } from "../../../src/gen/euler/v1/providers_pb";
import {
  ollamaReasoning,
  streamOllamaChat,
} from "../../../src/llm/ollamaProvider";
import { listOllamaModels } from "../../../src/models/ollamaClient";
import { UsageQuery } from "../../../src/usage";
import { T0 } from "../../support/factories";
import { net } from "../../support/net";
import { Code, rpcCode } from "../../support/rpc";
import { newUser } from "../../support/users";

test("Ollama reports local tokens and zero API spend to usage tracking", async () => {
  const user = newUser();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(
        `${JSON.stringify({ model: "qwen3:8b", message: { role: "assistant", content: "Hello" }, done: true, prompt_eval_count: 100, eval_count: 20 })}\n`,
        { headers: { "Content-Type": "application/x-ndjson" } },
      ),
  });
  try {
    setOllamaHost(`http://127.0.0.1:${server.port}`);
    const stream = await streamOllamaChat({
      model: "qwen3:8b",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
    });
    for await (const chunk of stream) {
      if (chunk.metrics) recordUsage(user.id, "qwen3:8b", chunk.metrics);
    }
    expect(
      getUsageDashboard(user.id, UsageQuery.parse({})).breakdown.rows,
    ).toMatchObject([{ key: "qwen3:8b", input: 100, output: 20, cost: 0 }]);
  } finally {
    server.stop(true);
  }
});

test("Ollama maps the selected thinking level to the think option", async () => {
  const thinks: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      thinks.push(((await req.json()) as { think?: unknown }).think);
      return new Response(
        `${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true })}\n`,
        { headers: { "Content-Type": "application/x-ndjson" } },
      );
    },
  });
  try {
    setOllamaHost(`http://127.0.0.1:${server.port}`);
    for (const reasoningEffort of ["off", "on", "low", "xhigh", undefined]) {
      const stream = await streamOllamaChat({
        model: "m",
        messages: [{ role: "user", content: "Hello" }],
        tools: [],
        reasoningEffort,
      });
      for await (const _ of stream);
    }
    expect(thinks).toEqual([false, true, "low", undefined, undefined]);
  } finally {
    server.stop(true);
  }
});

test("Ollama loads models with the saved context window", async () => {
  const user = newUser();
  const sizes: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = (await req.json()) as { options?: { num_ctx?: unknown } };
      sizes.push(body.options?.num_ctx);
      return new Response(
        `${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true })}\n`,
        { headers: { "Content-Type": "application/x-ndjson" } },
      );
    },
  });
  const chat = async () => {
    const stream = await streamOllamaChat({
      model: "m",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
    });
    for await (const _ of stream);
  };
  try {
    setOllamaHost(`http://127.0.0.1:${server.port}`);
    expect((await user.api.providers.getOllamaConfig({})).contextWindow).toBe(
      OllamaContextWindow.LOW,
    );
    await chat();
    for (const contextWindow of [
      OllamaContextWindow.MEDIUM,
      OllamaContextWindow.HIGH,
    ]) {
      await user.api.providers.setOllamaContextWindow({ contextWindow });
      expect((await user.api.providers.getOllamaConfig({})).contextWindow).toBe(
        contextWindow,
      );
      await chat();
    }
    expect(sizes).toEqual([32_768, 131_072, 262_144]);
    expect(
      await rpcCode(
        user.api.providers.setOllamaContextWindow({
          contextWindow: OllamaContextWindow.UNSPECIFIED,
        }),
      ),
    ).toBe(Code.InvalidArgument);
  } finally {
    server.stop(true);
  }
});

test("Ollama thinking models get levels for gpt-oss and a toggle otherwise", () => {
  expect(ollamaReasoning(["completion", "tools"], "qwen3")).toBeUndefined();
  expect(ollamaReasoning(["thinking"], "qwen3moe")).toEqual({
    mandatory: false,
    defaultEnabled: true,
    supportedEfforts: [],
  });
  expect(ollamaReasoning(["thinking"], "gptoss")).toMatchObject({
    mandatory: true,
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium",
  });
});

test("an Ollama model's context limit follows the setting up to the model's own maximum", async () => {
  const { api } = newUser();
  const info: Record<string, unknown> = {
    "small:1b": {
      "general.architecture": "gemma4",
      "gemma4.context_length": 131_072,
      "gemma4.rope.scaling.original_context_length": 4096,
    },
    "unknown:1b": {},
  };
  net.on(
    (url) => url.hostname === "limits.ollama.test",
    (req) =>
      req.url.pathname.endsWith("/api/tags")
        ? Response.json({
            models: Object.keys(info).map((name) => ({ name, details: {} })),
          })
        : Response.json({
            capabilities: ["completion"],
            model_info: info[req.json<{ model: string }>().model],
          }),
  );
  setOllamaHost("http://limits.ollama.test");
  const limits = async (contextWindow: OllamaContextWindow) => {
    await api.providers.setOllamaContextWindow({ contextWindow });
    const { models } = await api.models.listModels({ cachedCatalog: true });
    // The model pickers show contextLength.
    expect(models.every((m) => m.contextLength === undefined)).toBe(true);
    return models.map((m) => m.contextLimit);
  };
  expect(await limits(OllamaContextWindow.LOW)).toEqual([32_768, 32_768]);
  expect(await limits(OllamaContextWindow.HIGH)).toEqual([131_072, 262_144]);
});

test("listOllamaModels coalesces calls, reuses TTL cache, surfaces disconnects, and isolates hosts", async () => {
  const user = newUser();
  let tagCalls = 0;
  let modelName = "qwen3:8b";
  let server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/api/tags")) {
        tagCalls++;
        return Response.json({
          models: [
            {
              name: modelName,
              model: modelName,
              details: { family: "qwen3" },
            },
          ],
        });
      }
      return Response.json({ capabilities: ["completion", "tools"] });
    },
  });
  let now = T0;
  try {
    setOllamaHost(`http://127.0.0.1:${server.port}`);
    const [first, second] = await Promise.all([
      listOllamaModels({ now: () => now }),
      listOllamaModels({ now: () => now }),
    ]);
    expect(tagCalls).toBe(1);
    expect(first.map((entry) => entry.model.name)).toEqual(["qwen3:8b"]);
    expect(second.map((entry) => entry.model.name)).toEqual(["qwen3:8b"]);

    // Within 30 s TTL reuses the cached models.
    modelName = "qwen3:14b";
    expect(
      (await listOllamaModels({ now: () => now + 10_000 })).map(
        (entry) => entry.model.name,
      ),
    ).toEqual(["qwen3:8b"]);
    expect(tagCalls).toBe(1);

    // After TTL expires, refreshes and reflects updated local models immediately.
    now += 31_000;
    expect(
      (await listOllamaModels({ now: () => now })).map(
        (entry) => entry.model.name,
      ),
    ).toEqual(["qwen3:14b"]);
    expect(tagCalls).toBe(2);

    // When a host becomes unreachable, checking health evicts the cache so ListModels reports disconnected.
    let reachable = true;
    net.on(
      (url) => url.hostname === "unreachable.ollama.test",
      (req) => {
        if (!reachable) return Promise.reject(new Error("ECONNREFUSED"));
        return req.url.pathname.endsWith("/api/tags")
          ? Response.json({
              models: [{ name: "cached:1b", details: { family: "qwen3" } }],
            })
          : Response.json({ capabilities: ["completion"] });
      },
    );
    setOllamaHost("http://unreachable.ollama.test");
    expect(
      (await listOllamaModels({ now: () => now })).map(
        (entry) => entry.model.name,
      ),
    ).toEqual(["cached:1b"]);

    reachable = false;
    expect((await user.api.providers.getOllamaHealth({})).connected).toBe(
      false,
    );
    const listed = await user.api.models.listModels({});
    expect(listed.providers?.ollama?.connected).toBe(false);
    expect(listed.models).toEqual([]);

    // Switching to another healthy host does not reuse stale state.
    server.stop(true);
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        new URL(req.url).pathname.endsWith("/api/tags")
          ? Response.json({
              models: [{ name: "gemma3:4b", details: { family: "gemma3" } }],
            })
          : Response.json({ capabilities: ["completion"] }),
    });
    setOllamaHost(`http://127.0.0.1:${server.port}`);
    expect(
      (await listOllamaModels({ now: () => now })).map(
        (entry) => entry.model.name,
      ),
    ).toEqual(["gemma3:4b"]);
  } finally {
    server.stop(true);
  }
});
