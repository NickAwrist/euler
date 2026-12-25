import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import {
  chatGptHostId,
  readChatGptCredential,
  saveChatGptCredential,
} from "../../../src/db/chatgpt";
import { DATA_ROOT } from "../../../src/db/constants";
import { ModelProvider } from "../../../src/gen/euler/v1/models_pb";
import {
  chatGptChunks,
  chatGptInput,
  streamChatGptChat,
} from "../../../src/llm/chatGptProvider";
import { resolveModelSelection } from "../../../src/llm/modelSelection";
import type { LlmStreamChunk } from "../../../src/llm/types";
import {
  chatGptAccessToken,
  chatGptModels,
  chatGptStatus,
  disconnectChatGpt,
  finishChatGptLogin,
  startChatGptLogin,
} from "../../../src/models/chatgpt";
import { T0 } from "../../support/factories";
import { gate } from "../../support/gate";
import { net } from "../../support/net";
import { newUser } from "../../support/users";

const credential = () => ({
  clientId: "oaiapp_test",
  subject: "account-a",
  email: "a@example.com",
  name: "Account A",
  picture: "https://images.example.com/account-a.png",
  accessToken: "private-access",
  refreshToken: "private-refresh",
  idToken: "private-identity",
  scopes: ["chatgpt.tokens.use.direct"],
  expiresAt: Date.UTC(2099, 0, 1),
});

async function collect(response: Response) {
  const chunks: LlmStreamChunk[] = [];
  for await (const chunk of chatGptChunks(response, "private-access"))
    chunks.push(chunk);
  return chunks;
}

const sse = (events: unknown[]) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""),
  );

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test("ChatGPT credentials are protected, scoped to a UUID, and status never exposes tokens", async () => {
  const owner = newUser().id;
  const other = newUser().id;
  saveChatGptCredential(owner, credential());
  expect(chatGptStatus(owner)).toEqual({
    connected: true,
    email: "a@example.com",
    name: "Account A",
    picture: "https://images.example.com/account-a.png",
    planEnabled: true,
  });
  expect(chatGptStatus(other).connected).toBe(false);
  expect(() => readChatGptCredential("../escape")).toThrow();
  expect(
    statSync(join(DATA_ROOT, "chatgpt", `${owner}.json`)).mode & 0o777,
  ).toBe(0o600);
  expect(chatGptHostId()).toBe(chatGptHostId());
  await expect(chatGptAccessToken(other)).rejects.toThrow("Connect ChatGPT");
  expect(resolveModelSelection("chatgpt:gpt-example")).toEqual({
    provider: "chatgpt",
    model: "gpt-example",
  });
});

type TestKeyPair = Promise<{
  privateKey: CryptoKey;
  jwk: Awaited<ReturnType<typeof exportJWK>>;
}>;
const KEY_PAIR_SYMBOL = Symbol.for("euler.test.chatgpt.keypair");
function getTestKeyPair(): TestKeyPair {
  const store = globalThis as Record<symbol, TestKeyPair | undefined>;
  const existing = store[KEY_PAIR_SYMBOL];
  if (existing) return existing;
  const created = generateKeyPair("RS256").then(async (pair) => ({
    privateKey: pair.privateKey,
    jwk: await exportJWK(pair.publicKey),
  }));
  store[KEY_PAIR_SYMBOL] = created;
  return created;
}

test("OAuth validates state, signed identity and nonce before activating a connection", async () => {
  const owner = newUser().id;
  const other = newUser().id;
  const { privateKey, jwk } = await getTestKeyPair();
  let expectedNonce = "";
  let codeExchanges = 0;
  let profilePicture = "https://images.example.com/account-a.png";

  net.on(
    (url) => url.pathname.endsWith("jwks.json"),
    () =>
      Response.json({
        keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }],
      }),
  );
  net.on(
    (url) =>
      url.hostname === "auth.openai.com" && !url.pathname.endsWith("jwks.json"),
    async (req) => {
      codeExchanges++;
      const form = new URLSearchParams(String(req.body));
      expect(form.get("client_id")).toBe("oaiapp_test");
      expect(form.get("code_verifier")?.length).toBeGreaterThan(40);
      const id = await new SignJWT({
        nonce: expectedNonce,
        email: "a@example.com",
        name: "Account A",
        picture: profilePicture,
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .setIssuer("https://auth.openai.com")
        .setAudience("oaiapp_test")
        .setSubject("account-a")
        .setExpirationTime("1h")
        .sign(privateKey);
      return Response.json({
        access_token: "access",
        refresh_token: "refresh",
        id_token: id,
        token_type: "Bearer",
        scope: "openid chatgpt.tokens.use.direct",
        expires_in: 3600,
      });
    },
  );

  let authorize = new URL(startChatGptLogin(owner).authorizationUrl);
  expect(authorize.searchParams.get("client_id")).toBe("dynamic_agent_client");
  const callback = new URL(authorize.searchParams.get("redirect_uri")!);
  callback.search = new URLSearchParams({
    code: "code",
    client_id: "oaiapp_test",
    state: authorize.searchParams.get("state") ?? "",
  }).toString();
  await expect(
    finishChatGptLogin(other, callback.toString()),
  ).rejects.toThrow();
  expect(codeExchanges).toBe(0);

  expectedNonce = "wrong-nonce";
  await expect(finishChatGptLogin(owner, callback.toString())).rejects.toThrow(
    "validation failed",
  );
  expect(chatGptStatus(owner).connected).toBe(false);

  authorize = new URL(startChatGptLogin(owner).authorizationUrl);
  callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  expectedNonce = authorize.searchParams.get("nonce") ?? "";
  expect(
    (await finishChatGptLogin(owner, callback.toString())).planEnabled,
  ).toBe(true);
  expect(chatGptStatus(owner)).toMatchObject({
    name: "Account A",
    picture: "https://images.example.com/account-a.png",
  });
  expect(JSON.stringify(chatGptStatus(owner))).not.toContain("accessToken");
  expect(chatGptStatus(other)).toMatchObject({ name: null, picture: null });
  await expect(
    finishChatGptLogin(owner, callback.toString()),
  ).rejects.toThrow();
  expect(
    new URL(startChatGptLogin(owner).authorizationUrl).searchParams.get(
      "client_id",
    ),
  ).toBe("oaiapp_test");

  profilePicture = "not-a-url";
  authorize = new URL(startChatGptLogin(owner).authorizationUrl);
  callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
  expectedNonce = authorize.searchParams.get("nonce") ?? "";
  expect(await finishChatGptLogin(owner, callback.toString())).toMatchObject({
    connected: true,
    name: "Account A",
    picture: null,
  });
});

test("refresh is serialized and cannot restore a disconnected connection", async () => {
  const owner = newUser().id;
  saveChatGptCredential(owner, { ...credential(), expiresAt: 0 });
  const refreshGate = gate<Response>();
  let refreshCount = 0;

  net.on(
    (url) => url.pathname.endsWith("revoke"),
    () => new Response(null, { status: 200 }),
  );
  net.on(
    (url) =>
      url.hostname === "auth.openai.com" && !url.pathname.endsWith("revoke"),
    () => {
      refreshCount++;
      return refreshGate.wait();
    },
  );

  const first = chatGptAccessToken(owner);
  const second = chatGptAccessToken(owner);
  const result = Promise.allSettled([first, second]);
  await refreshGate.reached;
  expect(refreshCount).toBe(1);

  await disconnectChatGpt(owner);
  refreshGate.open(
    Response.json({
      access_token: "new-token",
      token_type: "Bearer",
      expires_in: 3600,
    }),
  );
  expect((await result).every((item) => item.status === "rejected")).toBe(true);
  expect(readChatGptCredential(owner)).toBe(null);
});

test("Responses streams require completion, retain tool IDs and propagate midstream failures", async () => {
  const chunks = await collect(
    sse([
      {
        type: "response.created",
        response: { error: null, usage: null },
      },
      {
        type: "response.in_progress",
        response: { error: null, usage: null },
      },
      { type: "response.output_text.delta", delta: "Hello" },
      {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call-1",
          name: "read",
          arguments: '{"path":"x"}',
        },
      },
      {
        type: "response.completed",
        response: { usage: { input_tokens: 12, output_tokens: 3 } },
      },
    ]),
  );
  expect(chunks[0]?.contentDelta).toBe("Hello");
  expect(chunks.at(-1)?.toolCalls?.[0]?.id).toBe("call-1");
  expect(chunks.at(-1)?.metrics?.promptTokens).toBe(12);
  expect(
    await collect(
      sse([{ type: "response.completed", response: { usage: null } }]),
    ),
  ).toEqual([{ done: true }]);
  await expect(
    collect(sse([{ type: "response.output_text.delta", delta: "partial" }])),
  ).rejects.toThrow("before completion");
  await expect(
    collect(
      sse([
        {
          type: "response.failed",
          response: {
            error: { code: "subscription_sharing_usage_limit_exceeded" },
            usage: null,
          },
        },
      ]),
    ),
  ).rejects.toThrow("subscription_sharing_usage_limit_exceeded");
  expect(
    chatGptInput([{ role: "tool", content: "output", tool_call_id: "call-1" }]),
  ).toEqual([
    { type: "function_call_output", call_id: "call-1", output: "output" },
  ]);
});

test.each([
  [
    { type: "error", code: "rate_limit_exceeded", message: "Slow down." },
    "ChatGPT inference failed (rate_limit_exceeded): Slow down.",
  ],
  [
    { type: "error", code: null, message: "Something broke." },
    "ChatGPT inference failed (error): Something broke.",
  ],
  [
    { type: "error", error: { code: "server_error", message: "Try later." } },
    "ChatGPT inference failed (server_error): Try later.",
  ],
  [
    {
      type: "response.failed",
      response: {
        error: {
          code: "context_length_exceeded",
          message: "Your input exceeds the context window. private-access",
        },
      },
    },
    "ChatGPT inference failed (context_length_exceeded): Your input exceeds the context window. [redacted]",
  ],
  [
    {
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    },
    "ChatGPT inference failed (max_output_tokens)",
  ],
  [
    { type: "error", code: 500, message: "Broken.", error: "unexpected" },
    "ChatGPT inference failed (error): Broken.",
  ],
])(
  "a streamed ChatGPT failure carries its code and reason: %j",
  async (event, message) => {
    await expect(collect(sse([event]))).rejects.toThrow(new Error(message));
  },
);

const OVERSIZED = JSON.stringify({ error: { message: "x".repeat(70_000) } });

test.each([
  [
    "a reason",
    JSON.stringify({ error: { message: "Your input exceeds the context." } }),
    "Your input exceeds the context.",
  ],
  [
    "credentials",
    JSON.stringify({
      error: { message: "Bad token private-access in Bearer abc.def" },
    }),
    "Bad token [redacted] in [redacted]",
  ],
  ["HTML", "<html>Bad gateway</html>", "ChatGPT request failed (400)"],
  ["nothing", "", "ChatGPT request failed (400)"],
  [
    "a blank reason",
    '{"error":{"message":" "}}',
    "ChatGPT request failed (400)",
  ],
  ["an oversized body", OVERSIZED, "ChatGPT request failed (400)"],
])("a rejected ChatGPT request returning %s", async (_case, body, message) => {
  const owner = newUser().id;
  saveChatGptCredential(owner, credential());
  net.on(
    (url) => url.pathname.endsWith("/responses"),
    () => new Response(body, { status: 400 }),
  );
  await expect(
    streamChatGptChat({
      ownerUuid: owner,
      model: "gpt-example",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
    }),
  ).rejects.toThrow(new Error(message));
});

test("ChatGPT reports the context window it lists and nothing for a missing or invalid one", async () => {
  const user = newUser();
  saveChatGptCredential(user.id, credential());
  net.on(
    (url) => url.pathname.endsWith("/models"),
    () =>
      Response.json({
        models: [272_000, undefined, null, "large", 0].map(
          (context_window, index) => ({
            slug: `m${index}`,
            display_name: `M${index}`,
            visibility: "list",
            context_window,
          }),
        ),
      }),
  );
  const { models } = await user.api.models.listModels({});
  const listed = models.filter((m) => m.provider === ModelProvider.CHATGPT);
  expect(listed.map((m) => m.contextLimit)).toEqual([
    272_000,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  // The model pickers show contextLength.
  expect(listed.every((m) => m.contextLength === undefined)).toBe(true);
});

test("ChatGPT catalog exposes each model's supported API efforts and default", async () => {
  const owner = newUser().id;
  saveChatGptCredential(owner, credential());
  net.on(
    (url) => url.pathname.includes("/models"),
    () =>
      Response.json({
        models: [
          {
            slug: "gpt-example",
            display_name: "GPT Example",
            visibility: "list",
            default_reasoning_level: "medium",
            supported_reasoning_levels: [
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
              "ultra",
            ].map((effort) => ({ effort })),
          },
          {
            slug: "gpt-optional",
            display_name: "Optional reasoning",
            visibility: "list",
            default_reasoning_level: "none",
            supported_reasoning_levels: [
              { effort: "none" },
              { effort: "high" },
            ],
          },
          { slug: "plain", display_name: "Plain", visibility: "list" },
          { slug: "hidden", display_name: "Hidden", visibility: "hide" },
        ],
      }),
  );

  const models = await chatGptModels(owner);
  expect(models.map((model) => model.slug)).toEqual([
    "gpt-example",
    "gpt-optional",
    "plain",
  ]);
  expect(models[0]?.reasoning).toEqual({
    mandatory: true,
    defaultEnabled: true,
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
  });
  expect(models[1]?.reasoning).toEqual({
    mandatory: false,
    defaultEnabled: false,
    supportedEfforts: ["none", "high"],
    defaultEffort: "none",
  });
  expect(models[2]?.reasoning).toBeNull();
});

test("ChatGPT catalog caches per owner, serves stale while revalidating, and clears on disconnect", async () => {
  const owner = newUser().id;
  saveChatGptCredential(owner, credential());
  let calls = 0;
  let now = T0;
  let slug = "gpt-v1";
  let nextGate: ReturnType<typeof gate<Response>> | null = null;

  net.on(
    (url) => url.pathname.endsWith("revoke"),
    () => new Response(null, { status: 200 }),
  );
  net.on(
    (url) => url.pathname.includes("/models"),
    () => {
      calls++;
      if (nextGate) {
        const pending = nextGate;
        nextGate = null;
        return pending.wait();
      }
      return Response.json({
        models: [{ slug, display_name: slug, visibility: "list" }],
      });
    },
  );

  const [first, concurrent] = await Promise.all([
    chatGptModels(owner, { now: () => now }),
    chatGptModels(owner, { now: () => now }),
  ]);
  expect(calls).toBe(1);
  expect(first.map((m) => m.slug)).toEqual(["gpt-v1"]);
  expect(concurrent.map((m) => m.slug)).toEqual(["gpt-v1"]);

  // Warm hit within TTL does not refetch.
  expect(
    (await chatGptModels(owner, { now: () => now + 60_000 }))[0]?.slug,
  ).toBe("gpt-v1");
  expect(calls).toBe(1);

  // Past TTL returns stale immediately and refreshes in the background.
  const refreshGate = gate<Response>();
  nextGate = refreshGate;
  now += 6 * 60 * 1000;
  expect((await chatGptModels(owner, { now: () => now }))[0]?.slug).toBe(
    "gpt-v1",
  );
  await refreshGate.reached;
  expect(calls).toBe(2);
  refreshGate.open(
    Response.json({
      models: [{ slug: "gpt-v2", display_name: "gpt-v2", visibility: "list" }],
    }),
  );
  await flushMicrotasks();
  expect((await chatGptModels(owner, { now: () => now }))[0]?.slug).toBe(
    "gpt-v2",
  );

  // Disconnect clears the cached models.
  await disconnectChatGpt(owner);
  saveChatGptCredential(owner, credential());
  slug = "gpt-v3";
  expect((await chatGptModels(owner, { now: () => now }))[0]?.slug).toBe(
    "gpt-v3",
  );
  expect(calls).toBe(3);

  // Failed background revalidation evicts the stale cache so the next call surfaces the error.
  const failGate = gate<Response>();
  net.on(
    (url) => url.pathname.includes("/models"),
    () => {
      if (!failGate.isReached) return failGate.wait();
      return new Response(null, { status: 401 });
    },
  );
  now += 6 * 60 * 1000;
  expect((await chatGptModels(owner, { now: () => now }))[0]?.slug).toBe(
    "gpt-v3",
  );
  await failGate.reached;
  failGate.open(new Response(null, { status: 401 }));
  await flushMicrotasks();
  await expect(chatGptModels(owner, { now: () => now })).rejects.toThrow(
    "ChatGPT models unavailable",
  );
});

test("inference uses the selected user's credential and effort and disables storage", async () => {
  const owner = newUser().id;
  const other = newUser().id;
  saveChatGptCredential(owner, credential());
  let expectedEffort: string | undefined;
  let requests = 0;

  net.on(
    (url) => url.pathname.includes("/responses"),
    (req) => {
      requests++;
      expect(req.headers.get("Authorization")).toBe("Bearer private-access");
      const body = req.json<{
        store?: unknown;
        stream?: unknown;
        model?: unknown;
        reasoning?: unknown;
      }>();
      expect(body).toMatchObject({
        store: false,
        stream: true,
        model: "gpt-example",
      });
      expect(body.reasoning).toEqual(
        expectedEffort ? { effort: expectedEffort } : undefined,
      );
      return sse([{ type: "response.completed" }]);
    },
  );

  for (const effort of [undefined, "low", "xhigh", "max", "none"]) {
    expectedEffort = effort;
    const stream = await streamChatGptChat({
      ownerUuid: owner,
      model: "gpt-example",
      messages: [],
      tools: [],
      reasoningEffort: effort,
    });
    for await (const _chunk of stream) {
      /* consume */
    }
  }
  await expect(
    streamChatGptChat({
      ownerUuid: owner,
      model: "gpt-example",
      messages: [],
      tools: [],
      reasoningEffort: "ultra",
    }),
  ).rejects.toThrow("Unsupported ChatGPT thinking level");
  expect(requests).toBe(5);
  await expect(
    streamChatGptChat({
      ownerUuid: other,
      model: "gpt-example",
      messages: [],
      tools: [],
    }),
  ).rejects.toThrow();
});

test("encrypted reasoning survives the stateless tool loop", async () => {
  const item = {
    type: "reasoning",
    id: "rs-1",
    summary: [],
    encrypted_content: "opaque-reasoning",
  };
  const chunks = await collect(
    sse([
      { type: "response.output_item.done", item },
      { type: "response.completed" },
    ]),
  );
  expect(chunks[0]?.reasoningDetails).toEqual([item]);
  const input = chatGptInput([
    {
      role: "assistant",
      content: "",
      reasoning_details: chunks[0]?.reasoningDetails,
      tool_calls: [
        { id: "call-1", function: { name: "read", arguments: "{}" } },
      ],
    },
  ]);
  expect(input[0]).toEqual(item);
  expect(input[1]?.type).toBe("function_call");
});

test("disconnect clears tokens but retains the account registration for later sign-in", async () => {
  const owner = newUser().id;
  saveChatGptCredential(owner, credential());
  net.on(
    (url) => url.pathname.endsWith("revoke"),
    () => new Response(null, { status: 200 }),
  );
  expect(await disconnectChatGpt(owner)).toEqual({ revoked: true });
  expect(readChatGptCredential(owner)).toBe(null);
  expect(chatGptStatus(owner).connected).toBe(false);
  const authorize = new URL(startChatGptLogin(owner).authorizationUrl);
  expect(authorize.searchParams.get("client_id")).toBe("oaiapp_test");
  expect(authorize.searchParams.has("id_token_hint")).toBe(false);
  const fresh = new URL(startChatGptLogin(owner, true).authorizationUrl);
  expect(fresh.searchParams.get("client_id")).toBe("dynamic_agent_client");
  expect(fresh.searchParams.get("agent_name_hint")).toBe("Euler");
  expect(fresh.searchParams.has("id_token_hint")).toBe(false);
});
